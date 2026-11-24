import { performance } from 'node:perf_hooks';
import { writeFile } from 'node:fs/promises';
import { errors } from 'playwright-core';

const entraSignInOrigin = 'https://login.microsoftonline.com';

function observe({ requiredVisuals, layoutVisuals, policy, auth, deadline }) {
  const missing = () => ({ state: 'missing', atMs: null, inViewport: null, dataCommittedMs: null });
  const visuals = Object.fromEntries(requiredVisuals.map(id => [id, missing()]));
  let cohort = null;
  const visible = element => element.checkVisibility({
    visibilityProperty: true, opacityProperty: true, contentVisibilityAuto: true
  });
  if (policy.default === 'initial-viewport' && window === window.top) {
    window.addEventListener('rayfin:visual-layout', () => {
      const declared = Array.from(document.querySelectorAll('[data-rayfin-visual]'));
      const matches = layoutVisuals.map(id => declared.filter(element => element.dataset.rayfinVisual === id));
      if (matches.some(elements => elements.length !== 1)) return;
      const containers = matches.map(([element]) => element);
      const entries = new Map();
      const intersections = new IntersectionObserver(changes => {
        for (const entry of changes) {
          if (!entries.has(entry.target)) entries.set(entry.target, entry);
        }
        if (entries.size !== containers.length) return;
        intersections.disconnect();
        if (containers.some(element => !element.isConnected)) return;
        const atMs = Math.max(...Array.from(entries.values(), entry => entry.time));
        cohort = { atMs, visuals: containers.map((element, index) => {
          const { intersectionRect, isIntersecting } = entries.get(element);
          return { id: layoutVisuals[index],
            inViewport: visible(element) && isIntersecting && intersectionRect.width > 0 && intersectionRect.height > 0 };
        }) };
      });
      for (const element of containers) intersections.observe(element);
    }, { once: true });
  }
  window.addEventListener('rayfin:visual', ({ detail }) => {
    if (!detail || !Object.hasOwn(visuals, detail.id)) return;
    const atMs = performance.now();
    if (atMs > deadline) return;
    const visual = visuals[detail.id];
    if (detail.state === 'data' && visual.state === 'missing') {
      visual.dataCommittedMs ??= atMs;
    } else if (detail.state === 'failed') {
      Object.assign(visual, { state: 'failed', atMs, inViewport: null });
    } else if (detail.state === 'ready' && visual.state === 'missing') {
      const inViewport = typeof detail.inViewport === 'boolean' ? detail.inViewport : null;
      visual.inViewport = inViewport;
      Object.assign(visual, { state: 'ready', atMs });
    }
  });
  let lcp = null;
  const recordLcp = entries => {
    for (const entry of entries) if (entry.startTime <= deadline) lcp = entry.startTime;
  };
  let observer;
  if (PerformanceObserver.supportedEntryTypes.includes('largest-contentful-paint')) {
    observer = new PerformanceObserver(list => recordLcp(list.getEntries()));
    observer.observe({ type: 'largest-contentful-paint', buffered: true });
  }
  let authLayer = null;
  function checkAuth() {
    const matched = auth.find(rule =>
      (rule.title && rule.title === document.title) ||
      (rule.selector && Array.from(document.querySelectorAll(rule.selector)).some(visible)));
    const authMarker = Array.from(document.querySelectorAll('[data-rayfin-auth]')).find(marker =>
      ['host', 'app', 'identity'].includes(marker.dataset.rayfinAuth) && visible(marker));
    const current = matched?.layer ?? authMarker?.dataset.rayfinAuth ?? null;
    if (window !== window.top) return current;
    authLayer ??= current;
    return authLayer;
  }
  if (window === window.top) {
    const gateObserver = new MutationObserver(() => {
      checkAuth();
      if (authLayer) gateObserver.disconnect();
    });
    gateObserver.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
  }
  window.__rayfinBenchmarkAuthLayer = checkAuth;
  window.__rayfinBenchmarkSnapshot = readyUrl => {
    checkAuth();
    recordLcp(observer?.takeRecords() ?? []);
    const nav = performance.getEntriesByType('navigation')[0];
    const fcp = performance.getEntriesByName('first-contentful-paint', 'paint')[0]?.startTime;
    return {
      authLayer,
      readyDocument: location.href === readyUrl,
      documentParsed: document.readyState !== 'loading',
      viewport: { width: innerWidth, height: innerHeight },
      observedAtMs: Math.min(performance.now(), deadline),
      cohort: cohort?.atMs <= deadline ? cohort : null,
      timings: {
        ttfbMs: nav?.responseStart > 0 && nav.responseStart <= deadline ? nav.responseStart : null,
        fcpMs: fcp <= deadline ? fcp : null,
        lcpMs: lcp
      },
      visuals
    };
  };
}

function authUrlLayer(value, auth) {
  if (!value) return null;
  const candidate = new URL(value);
  return auth.find(rule => rule.urlPrefixes?.some(prefix =>
    candidate.origin === prefix.origin && candidate.pathname.startsWith(prefix.pathname)))?.layer ??
    (candidate.origin === entraSignInOrigin ? 'identity' : null);
}

function requestAuthLayer(request, auth) {
  for (let step = request; step; step = step.redirectedFrom()) {
    const layer = authUrlLayer(step.url(), auth);
    if (layer) return layer;
  }
  return null;
}

async function frameVisible(frame) {
  for (let child = frame; child.parentFrame(); child = child.parentFrame()) {
    const owner = await child.frameElement();
    try {
      const visible = await owner.evaluate(element => {
        const { width, height } = element.getBoundingClientRect();
        return element.isConnected && width > 0 && height > 0 && element.checkVisibility({
          visibilityProperty: true, opacityProperty: true, contentVisibilityAuto: true
        });
      });
      if (!visible) return false;
    } finally {
      await owner.dispose();
    }
  }
  return !frame.isDetached();
}

async function frameAuth(frame, auth) {
  const url = frame.url();
  if (!await frameVisible(frame)) return { layer: null, verified: true };
  if (url !== frame.url()) return { layer: null, verified: false };
  const urlLayer = authUrlLayer(url, auth);
  if (urlLayer) return { layer: urlLayer, verified: true };
  const layer = await frame.evaluate(() => window.__rayfinBenchmarkAuthLayer?.());
  return { layer, verified: layer !== undefined };
}

function timeoutAfter(promise, ms) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new errors.TimeoutError()), ms); })
  ]).finally(() => clearTimeout(timer));
}

export async function capture(context, config, conditions, clearHttpCache, screenshotPath) {
  const page = await context.newPage();
  try {
    if (clearHttpCache) {
      const cdp = await context.newCDPSession(page);
      try {
        await cdp.send('Network.clearBrowserCache');
      } finally {
        await cdp.detach();
      }
    }
    await page.addInitScript(observe, {
      requiredVisuals: config.requiredVisuals, layoutVisuals: config.layoutVisuals, policy: config.visualPolicy,
      auth: config.auth, deadline: config.timeoutMs
    });
    const start = performance.now();
    const result = {
      schema: 'rayfin-first-load',
      version: 1,
      label: config.label,
      evidence: config.evidence,
      recordedAt: new Date().toISOString(),
      conditions,
      cohort: null,
      lcpObservation: null,
      status: 'timeout',
      reason: 'visual-deadline',
      authLayer: null,
      httpStatus: null,
      timings: { ttfbMs: null, fcpMs: null, lcpMs: null, allRequiredReadyMs: null, lcpObservedUntilMs: null },
      visuals: []
    };
    if (config.visualPolicy.default === 'initial-viewport') result.conditions.requiredVisuals = [];
    else result.visuals = config.requiredVisuals.map(id =>
      ({ id, state: 'missing', atMs: null, inViewport: null, dataCommittedMs: null }));
    let authNavigation = null;
    let frameRouteAuth = null;
    let frameCheckError = null;
    let pendingFrameChecks = 0;
    const frameRequests = new WeakMap();
    let frameRevision = 0;
    for (const event of ['frameattached', 'framenavigated', 'framedetached']) {
      page.on(event, () => { frameRevision++; });
    }
    page.on('request', request => {
      if (!request.isNavigationRequest() || request.resourceType() !== 'document') return;
      let frame;
      try { frame = request.frame(); } catch { return; }
      if (frame === page.mainFrame()) return;
      let navigation = request;
      while (navigation.redirectedFrom()) navigation = navigation.redirectedFrom();
      frameRequests.set(frame, navigation);
      const layer = authUrlLayer(request.url(), config.auth);
      if (!layer) return;
      frameRevision++;
      pendingFrameChecks++;
      // Sample the owner now; a later visible neutral document is not evidence of a visible gate.
      void frameVisible(frame).then(visible => {
        if (visible && frameRequests.get(frame) === navigation) frameRouteAuth ??= layer;
      }).catch(error => {
        if (!frame.isDetached() && frameRequests.get(frame) === navigation) frameCheckError ??= error;
      }).finally(() => { pendingFrameChecks--; });
    });
    let documentResponses = 0;
    page.on('response', response => {
      const request = response.request();
      if (!request.isNavigationRequest() || request.resourceType() !== 'document') return;
      let frame;
      try { frame = request.frame(); } catch { return; } // Earlier than frame creation.
      if (frame !== page.mainFrame()) return;
      authNavigation ??= requestAuthLayer(request, config.auth);
      if (response.status() >= 300 && response.status() < 400) return;
      documentResponses++;
      if ([401, 403].includes(response.status())) authNavigation ??= 'unknown';
    });
    const finish = (status, reason, authLayer = null) => Object.assign(result, { status, reason, authLayer });
    try {
      const response = await page.goto(config.url, { waitUntil: 'commit', timeout: config.timeoutMs });
      result.httpStatus = response?.status() ?? null;
      const remaining = () => Math.ceil(start + config.timeoutMs - performance.now());
      const readyUrl = config.expectedUrl;
      let verifiedReady = null;
      let verifiedRevision = null;
      while (remaining() > 0) {
        if (authNavigation) return finish('auth-required', 'sign-in-document', authNavigation);
        authNavigation ??= authUrlLayer(page.url(), config.auth);
        if (authNavigation) return finish('auth-required', 'sign-in-url', authNavigation);
        let snapshot, frames;
        const revision = frameRevision;
        try {
          [snapshot, frames] = await timeoutAfter(Promise.all([
            page.evaluate(url => window.__rayfinBenchmarkSnapshot?.(url), readyUrl),
            Promise.all(page.frames().filter(frame => frame.parentFrame()).map(frame => frameAuth(frame, config.auth)))
          ]), remaining());
        } catch (error) {
          if (error instanceof errors.TimeoutError) break;
          if (!/Execution context was destroyed|Frame was detached|Cannot find context/i.test(error.message)) throw error;
        }
        verifiedReady = null;
        if (authNavigation) return finish('auth-required', 'sign-in-document', authNavigation);
        if (frameRouteAuth) return finish('auth-required', 'sign-in-frame', frameRouteAuth);
        if (frameCheckError) return finish('failure', 'unverified-frame');
        const frameGate = frames?.find(frame => frame.layer);
        if (frameGate) return finish('auth-required', 'sign-in-frame', frameGate.layer);
        if (snapshot) {
          if (snapshot.authLayer) return finish('auth-required', 'sign-in-page', snapshot.authLayer);
          if (result.httpStatus >= 400) return finish('failure', 'http-error');
          if (!response || !snapshot.readyDocument || page.url() !== readyUrl) {
            if (snapshot.documentParsed) return finish('failure', 'unexpected-document');
            await new Promise(resolve => setTimeout(resolve, Math.min(25, Math.max(0, remaining()))));
            continue;
          }
          if (documentResponses > 1) {
            return finish('failure', 'document-changed');
          }
          result.conditions.observedViewport = snapshot.viewport;
          Object.assign(result.timings, snapshot.timings, { lcpObservedUntilMs: snapshot.observedAtMs });
          result.lcpObservation = 'deadline';
          if (config.visualPolicy.default === 'initial-viewport') {
            if (!snapshot.cohort) {
              result.reason = 'visual-cohort-unverified';
              await new Promise(resolve => setTimeout(resolve, Math.min(25, Math.max(0, remaining()))));
              continue;
            }
            result.cohort = snapshot.cohort;
            result.conditions.requiredVisuals = snapshot.cohort.visuals
              .filter(visual => !config.visualPolicy.exclude.includes(visual.id))
              .filter(visual => visual.inViewport || config.visualPolicy.include.includes(visual.id))
              .map(visual => visual.id);
            if (!result.conditions.requiredVisuals.length) return finish('failure', 'visual-cohort-empty');
            result.reason = 'visual-deadline';
          }
          result.visuals = result.conditions.requiredVisuals.map(id => ({ id, ...snapshot.visuals[id] }));
          if (result.visuals.some(visual => visual.state === 'failed')) return finish('failure', 'visual-failed');
          if (result.visuals.every(visual => visual.state === 'ready')) {
            const lastReady = Math.max(...result.visuals.map(visual => visual.atMs));
            if (!pendingFrameChecks && frameRevision === revision && frames.every(frame => frame.verified)) {
              verifiedReady = lastReady;
              verifiedRevision = revision;
              if (snapshot.observedAtMs >= lastReady + config.settleMs) {
                result.lcpObservation = 'settled';
                result.timings.allRequiredReadyMs = lastReady;
                return finish('success', null);
              }
            }
            result.reason = verifiedReady === null ? 'unverified-frame' : 'visual-deadline';
          }
        }
        await new Promise(resolve => setTimeout(resolve, Math.min(25, Math.max(0, remaining()))));
      }
      if (authNavigation) return finish('auth-required', 'sign-in-document', authNavigation);
      if (frameRouteAuth) return finish('auth-required', 'sign-in-frame', frameRouteAuth);
      if (frameCheckError) return finish('failure', 'unverified-frame');
      if (result.httpStatus >= 400) return finish('failure', 'http-error');
      if (verifiedReady !== null && !pendingFrameChecks && verifiedRevision === frameRevision && page.url() === readyUrl) {
        result.timings.allRequiredReadyMs = verifiedReady;
        return finish('success', null);
      }
      if (verifiedReady !== null) return finish('timeout', 'unverified-frame');
      return result;
    } catch (error) {
      if (authNavigation) return finish('auth-required', 'sign-in-document', authNavigation);
      if (error instanceof errors.TimeoutError) return finish('timeout', 'navigation-deadline');
      return finish('failure', result.httpStatus === null ? 'navigation-error' : 'capture-error');
    } finally {
      if (result.status === 'failure' && result.lcpObservation !== null) result.lcpObservation = 'stopped';
      if (result.status === 'auth-required' || ['unexpected-document', 'document-changed'].includes(result.reason)) {
        for (const metric of Object.keys(result.timings)) result.timings[metric] = null;
        for (const visual of result.visuals) {
          Object.assign(visual, { state: 'missing', atMs: null, inViewport: null, dataCommittedMs: null });
        }
        result.conditions.observedViewport = null;
        result.cohort = null;
        result.lcpObservation = null;
        if (config.visualPolicy.default === 'initial-viewport') {
          result.conditions.requiredVisuals = [];
          result.visuals = [];
        }
      }
      if (screenshotPath && result.status === 'success') {
        try {
          const png = await page.screenshot({ timeout: 2000 });
          await writeFile(screenshotPath, png, { flag: 'wx' });
        } catch {
          console.error('Private screenshot could not be saved; benchmark measurements are unchanged.');
        }
      }
    }
  } finally {
    await page.close();
  }
}
