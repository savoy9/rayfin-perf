import playwright from 'playwright-core';
import { validateResult, invariant, reasonStatus } from '@rayfin-pulse/sdk/schema';
import { scenario, conditions } from './scenario.mjs';

const { chromium } = playwright;
// Runs in every frame before page scripts. Each document gets a nonce so a
// replacement document can never contribute evidence to an accepted sample.
function observe(auth) {
  const types = PerformanceObserver.supportedEntryTypes ?? [];
  const support = {
    navigation: types.includes('navigation'), paint: types.includes('paint'),
    lcp: types.includes('largest-contentful-paint'), longtask: types.includes('longtask'),
    loaf: types.includes('long-animation-frame')
  };
  const docId = crypto.randomUUID();
  const lcp = [], tasks = [];
  let droppedTasks = 0, seenAuth = false;
  const selectors = ['[data-rayfin-auth]', ...auth.flatMap(r => r.selector ? [r.selector] : [])];
  const visible = e => e.checkVisibility({ visibilityProperty: true, opacityProperty: true });
  // A visible gate latches for the life of this document, even if it later hides.
  const checkAuth = () => {
    seenAuth ||= selectors.some(selector => [...document.querySelectorAll(selector)].some(visible));
    return seenAuth;
  };
  new MutationObserver(checkAuth).observe(document, { subtree: true, childList: true, attributes: true });
  const observers = [];
  for (const type of ['largest-contentful-paint', 'longtask', 'long-animation-frame']) {
    if (!types.includes(type)) continue;
    const record = entries => {
      for (const e of entries) {
        // Retain every candidate (bounded) so selection can honour a timestamp cutoff later.
        if (type === 'largest-contentful-paint') { if (lcp.length < 1000) lcp.push(e.startTime); }
        else if (tasks.length < 500) tasks.push({ phase: type === 'longtask' ? 'longtask' : 'long-animation-frame',
          startMs: e.startTime, endMs: e.startTime + e.duration });
        else droppedTasks++;
      }
    };
    const observer = new PerformanceObserver(list => record(list.getEntries()));
    observer.observe({ type, buffered: true });
    observers.push({ observer, record });
  }
  const read = () => {
    observers.forEach(({ observer, record }) => record(observer.takeRecords()));
    const nav = performance.getEntriesByType('navigation')[0];
    const fcp = performance.getEntriesByName('first-contentful-paint')[0]?.startTime ?? null;
    const navSpans = [];
    const add = (phase, startMs, endMs) => {
      if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs && endMs > 0) {
        navSpans.push({ phase, startMs, endMs });
      }
    };
    if (nav) {
      add('dns', nav.domainLookupStart, nav.domainLookupEnd);
      add('connect', nav.connectStart, nav.connectEnd);
      add('request-to-response', nav.requestStart, nav.responseStart);
      add('response-to-dom-interactive', nav.responseStart, nav.domInteractive);
    }
    if (fcp !== null) add('navigation-to-fcp', 0, fcp);
    return { docId, authSeen: checkAuth(), support, now: performance.now(),
      ttfbMs: nav?.responseStart > 0 ? nav.responseStart : null, fcpMs: support.paint ? fcp : null,
      lcp: [...lcp], tasks: [...tasks], droppedTasks, navSpans,
      // Header-only transfer of a non-empty body means the document was revalidated (304) from cache.
      cacheHint: !nav ? 'unknown' : nav.transferSize > 0 && nav.transferSize < nav.encodedBodySize ? 'revalidated' :
        nav.transferSize > 0 ? 'network' : 'unknown' };
  };
  Object.defineProperty(window, '__pulseBrowser', { value: read, writable: false, configurable: false });
}
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
class Outcome extends Error {
  constructor(reason) { super(reason); this.reason = reason; }
}
function beforeDeadline(promise, deadline) {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Outcome('deadline')), Math.max(0, deadline - Date.now()));
  })]).finally(() => clearTimeout(timer));
}
const authUrl = (value, rules) => {
  let u;
  try { u = new URL(value); } catch { return false; }
  return u.hostname === 'login.microsoftonline.com' || rules.some(rule => {
    if (!rule.urlPrefix) return false;
    const p = new URL(rule.urlPrefix);
    return u.origin === p.origin && u.pathname.startsWith(p.pathname);
  });
};
// Sub-frames only count as the auth gate while every owning frame element is visibly rendered.
async function frameVisible(frame) {
  for (let f = frame; f.parentFrame(); f = f.parentFrame()) {
    const owner = await f.frameElement().catch(() => null);
    if (!owner) return false;
    try {
      const shown = await owner.evaluate(e => {
        const r = e.getBoundingClientRect();
        return e.checkVisibility({ visibilityProperty: true, opacityProperty: true }) && r.width >= 2 && r.height >= 2;
      }).catch(() => false);
      if (!shown) return false;
    } finally { await owner.dispose(); }
  }
  return true;
}
async function frameGate(page, c) {
  for (const frame of page.frames()) {
    if (frame === page.mainFrame() || !await frameVisible(frame)) continue;
    if (authUrl(frame.url(), c.auth)) return true;
    if (await frame.evaluate(() => window.__pulseBrowser?.().authSeen ?? false).catch(() => false)) return true;
  }
  return false;
}
function appState(snapshot, c, stepId, generation, required) {
  if (!snapshot) return { ready: false };
  if (snapshot.reportId !== c.reportId) return { error: 'wrong-report' };
  if (!Number.isInteger(snapshot.generation) || !Array.isArray(snapshot.requiredVisuals) ||
    !Array.isArray(snapshot.visualIds) || !snapshot.visuals || !Array.isArray(snapshot.spans) ||
    !c.visualPool.every(id => snapshot.visualIds.includes(id))) return { error: 'invalid-instrumentation' };
  if (snapshot.stepId !== stepId || snapshot.generation !== generation) return { ready: false };
  if (JSON.stringify([...snapshot.requiredVisuals].sort()) !== JSON.stringify([...required].sort())) {
    return { error: 'invalid-instrumentation' };
  }
  const visuals = required.map(id => snapshot.visuals[id]);
  if (visuals.some(v => v?.failed)) return { error: 'visual-failed' };
  const validTime = n => Number.isFinite(n) && n >= snapshot.startMs;
  const layoutOk = stepId !== null || validTime(snapshot.layoutMs);
  const ready = layoutOk && visuals.every(v =>
    v && validTime(v.queryMs) && validTime(v.dataMs) && validTime(v.readyMs) &&
    v.queryMs <= v.dataMs && v.dataMs <= v.readyMs);
  return { ready, readyMs: ready ? Math.max(stepId === null ? snapshot.layoutMs : 0, ...visuals.map(v => v.readyMs)) : null };
}
const emptySample = c => ({ status: 'incomplete', reason: 'deadline', documentCache: 'unknown',
  metrics: { ttfbMs: null, fcpMs: null, lcpMs: null, reportReadyMs: null },
  lcp: { state: 'not-observed', anchor: null, anchorMs: null, cutoffMs: null, observedUntilMs: null, windowMs: c.settleMs },
  spans: [], truncatedSpans: 0, steps: [],
  support: { navigation: false, paint: false, lcp: false, longtask: false, loaf: false } });
// Failed and gated outcomes keep only the support matrix and step identities.
function scrub(sample, c, reason) {
  const clean = emptySample(c);
  return { ...clean, status: reasonStatus[reason], reason, support: sample.support,
    steps: sample.steps.map(s => ({ id: s.id, status: 'incomplete', durationMs: null })) };
}
export async function capture(context, c) {
  const page = await context.newPage();
  const sample = emptySample(c);
  let blocked = false, finalNavigations = 0, httpError = false, cache = 'unknown', docId = null, last = null;
  page.on('request', request => {
    if (request.isNavigationRequest() && request.frame() === page.mainFrame() && authUrl(request.url(), c.auth)) blocked = true;
  });
  page.on('response', response => {
    const r = response.request(), status = response.status();
    if (!r.isNavigationRequest() || r.frame() !== page.mainFrame()) return;
    if ([401, 403].includes(status) || authUrl(r.url(), c.auth)) blocked = true;
    if ([301, 302, 303, 307, 308].includes(status)) return;
    // 304 is a revalidated final document, not a redirect hop.
    finalNavigations++;
    cache = status === 304 ? 'revalidated' : 'network';
    httpError ||= status >= 400;
  });
  // Every read is tied to the first verified document and current gate state.
  async function verify() {
    if (blocked) throw new Outcome('auth-gate');
    if (authUrl(page.url(), c.auth) || await frameGate(page, c)) throw new Outcome('auth-gate');
    if (page.url() !== c.expectedUrl || finalNavigations !== 1) throw new Outcome('wrong-document');
    if (httpError) throw new Outcome('http-error');
    let state;
    try {
      state = await page.mainFrame().evaluate(() => ({
        browser: window.__pulseBrowser?.() ?? null,
        app: window.__rayfinPulse?.snapshot?.() ?? null
      }));
    } catch {
      throw new Outcome(blocked ? 'auth-gate' : finalNavigations !== 1 ? 'wrong-document' : 'navigation-error');
    }
    if (!state.browser) throw new Outcome('invalid-instrumentation');
    docId ??= state.browser.docId;
    if (state.browser.docId !== docId || finalNavigations !== 1 || page.url() !== c.expectedUrl) throw new Outcome('wrong-document');
    if (blocked || state.browser.authSeen) throw new Outcome('auth-gate');
    last = state.browser;
    sample.support = last.support;
    sample.metrics.ttfbMs = last.ttfbMs;
    sample.metrics.fcpMs = last.fcpMs;
    if (cache !== 'revalidated') cache = last.cacheHint;
    return state;
  }
  const instrumented = c.requiredVisuals.length > 0;
  let loadCutoff = null, layoutMs = null, generation = 1, sdkDropped = 0;
  const appSpans = new Map(), stepWindows = [];
  const keepAppSpans = (snapshot, gen) => {
    appSpans.set(gen, snapshot.spans.filter(s => s.generation === gen));
    sdkDropped = Number.isInteger(snapshot.droppedSpans) && snapshot.droppedSpans >= 0 ? snapshot.droppedSpans : 0;
  };
  const done = cutoff => finalize(sample, c, last, appSpans, layoutMs, stepWindows, cutoff, sdkDropped);
  const recheckBy = limit => Math.max(limit, Date.now() + 250);
  try {
    await page.addInitScript(observe, c.auth);
    const started = Date.now(), deadline = started + c.timeoutMs;
    await beforeDeadline(page.goto(c.url, { waitUntil: 'commit', timeout: c.timeoutMs }), deadline);
    while (finalNavigations === 0 && !blocked && Date.now() < deadline) await pause(5);
    let anchor = null, anchorMs = null, settled = false;
    while (Date.now() < deadline) {
      const state = await beforeDeadline(verify(), deadline);
      const b = state.browser;
      if (instrumented) {
        const app = appState(state.app, c, null, 1, c.requiredVisuals);
        if (app.error) throw new Outcome(app.error);
        if (app.ready) {
          anchor = 'report-ready'; anchorMs = app.readyMs; layoutMs = state.app.layoutMs;
          keepAppSpans(state.app, 1);
        }
      } else if (!b.support.paint) {
        throw new Outcome('paint-unsupported');
      } else if (b.fcpMs !== null) { anchor = 'fcp'; anchorMs = b.fcpMs; }
      // The LCP window is measured on the browser clock from its anchor, so a slow
      // DOMContentLoaded or render cannot consume it in wall time.
      if (anchor !== null && b.now >= anchorMs + c.settleMs) { settled = true; break; }
      await pause(20);
    }
    if (settled) await beforeDeadline(verify(), recheckBy(deadline));
    const cutoffMs = anchor === null ? null : anchorMs + c.settleMs;
    sample.lcp = { state: !last?.support.lcp ? 'unsupported' : settled ? 'settled' : 'deadline', anchor, anchorMs,
      cutoffMs, observedUntilMs: last ? Math.min(last.now, c.timeoutMs) : null, windowMs: c.settleMs };
    if (!last) sample.lcp = emptySample(c).lcp;
    sample.documentCache = cache;
    if (settled && last.support.lcp) {
      const eligible = last.lcp.filter(t => t <= cutoffMs);
      sample.metrics.lcpMs = eligible.length ? eligible.at(-1) : null;
    }
    loadCutoff = cutoffMs;
    if (!settled) {
      sample.reason = !instrumented && last?.support.paint && last.fcpMs === null ? 'no-paint' : 'deadline';
      return done(loadCutoff);
    }
    if (!instrumented) {
      sample.status = 'not-instrumented'; sample.reason = 'browser-only';
      return done(loadCutoff);
    }
    sample.metrics.reportReadyMs = anchorMs;
    for (const step of c.steps) {
      const stepDeadline = Date.now() + step.timeoutMs;
      sample.steps.push({ id: step.id, status: 'incomplete', durationMs: null });
      const outcome = await performStep(page, step, generation, stepDeadline);
      generation = outcome.generation;
      let ready = null;
      while (Date.now() < stepDeadline) {
        const state = await beforeDeadline(verify(), stepDeadline).catch(e => {
          if (e.reason === 'deadline') return null;
          throw e;
        });
        if (!state) break;
        const app = appState(state.app, c, step.id, generation, step.requiredVisuals);
        if (app.error) throw new Outcome(app.error);
        keepAppSpans(state.app, generation);
        if (app.ready) { ready = { startMs: state.app.startMs, readyMs: app.readyMs }; break; }
        await pause(20);
      }
      if (ready) {
        // Re-verify the document and gates before accepting the step.
        const recheck = await beforeDeadline(verify(), recheckBy(stepDeadline));
        if (recheck.app?.generation !== generation) throw new Outcome('invalid-instrumentation');
        Object.assign(sample.steps.at(-1), { status: 'complete', durationMs: ready.readyMs - ready.startMs });
        stepWindows.push({ id: step.id, startMs: ready.startMs, endMs: ready.readyMs });
      } else {
        sample.metrics.reportReadyMs = null;
        sample.reason = 'step-deadline';
        if (outcome.startMs !== null) stepWindows.push({ id: step.id, startMs: outcome.startMs, endMs: null });
        return done(loadCutoff);
      }
    }
    sample.status = 'complete'; sample.reason = 'ready';
    return done(loadCutoff);
  } catch (error) {
    let reason = error instanceof Outcome ? error.reason :
      error?.message === 'invalid-instrumentation' ? 'invalid-instrumentation' : 'navigation-error';
    // Reclassify any failure as auth if a gate is or was visible.
    if (blocked) reason = 'auth-gate';
    else if (reason !== 'auth-gate') {
      const gated = await beforeDeadline((async () => authUrl(page.url(), c.auth) || await frameGate(page, c) ||
        await page.mainFrame().evaluate(() => window.__pulseBrowser?.().authSeen ?? false))(), Date.now() + 500)
        .catch(() => false);
      if (gated) reason = 'auth-gate';
    }
    if (reason === 'deadline') {
      if (sample.steps.length) {
        sample.metrics.reportReadyMs = null; sample.reason = 'step-deadline';
        return done(loadCutoff);
      }
      sample.lcp = last ? { state: last.support.lcp ? 'deadline' : 'unsupported', anchor: null, anchorMs: null,
        cutoffMs: null, observedUntilMs: Math.min(last.now, c.timeoutMs), windowMs: c.settleMs } : emptySample(c).lcp;
      sample.metrics.lcpMs = null; sample.metrics.reportReadyMs = null;
      sample.reason = !instrumented && last?.support.paint && last.fcpMs === null ? 'no-paint' : 'deadline';
      sample.documentCache = cache;
      return done(null);
    }
    return scrub(sample, c, reason);
  } finally { await page.close(); }
}
// The SDK generation is armed by the first matching input event on the resolved target,
// so work before dispatch, or an action that never dispatches, cannot satisfy the step.
async function performStep(page, step, generation, deadline) {
  const remaining = () => Math.max(1, deadline - Date.now());
  const locator = page.locator(step.selector);
  let handle;
  try {
    await beforeDeadline(locator.waitFor({ state: 'attached', timeout: remaining() }), deadline);
    handle = await beforeDeadline(locator.elementHandle({ timeout: remaining() }), deadline);
  } catch (error) {
    throw new Outcome(/strict mode violation/i.test(error.message ?? '') ? 'action-target-ambiguous' : 'action-target-missing');
  }
  const type = step.action === 'click' ? 'pointerdown' : 'input';
  try {
    await handle.evaluate((element, { id, required, type, trusted }) => {
      const arm = { token: null, error: false, startMs: null };
      Object.defineProperty(window, '__pulseArm', { value: arm, configurable: true });
      const listener = event => {
        if ((trusted && !event.isTrusted) || !event.composedPath().includes(element)) return;
        window.removeEventListener(type, listener, true);
        try {
          arm.token = { ...window.__rayfinPulse.beginInteraction(id, required) };
          arm.startMs = window.__rayfinPulse.snapshot().startMs;
        } catch { arm.error = true; }
      };
      window.addEventListener(type, listener, true);
    }, { id: step.id, required: step.requiredVisuals, type, trusted: step.action === 'click' });
    const options = { timeout: remaining() };
    if (step.action === 'click') await beforeDeadline(handle.click(options), deadline);
    if (step.action === 'select') await beforeDeadline(handle.selectOption(step.value, options), deadline);
    if (step.action === 'type') await beforeDeadline(handle.fill(step.value, options), deadline);
  } catch (error) {
    throw error instanceof Outcome && error.reason !== 'deadline' ? error : new Outcome('action-failed');
  } finally { await handle.dispose().catch(() => {}); }
  const arm = await beforeDeadline(page.evaluate(() => window.__pulseArm ?? null), deadline)
    .catch(() => { throw new Outcome('action-failed'); });
  if (!arm || arm.error) throw new Outcome(arm?.error ? 'invalid-instrumentation' : 'action-not-observed');
  if (!arm.token) throw new Outcome('action-not-observed');
  invariant(arm.token.generation === generation + 1 && arm.token.stepId === step.id, 'invalid-instrumentation');
  return { generation: arm.token.generation, startMs: arm.startMs };
}
// Assemble spans under one export budget: interactions and load structure first, then
// navigation phases, app spans and finally long tasks. Truncation is counted, never silent.
function finalize(sample, c, browser, appSpans, layoutMs, stepWindows, loadCutoff, droppedSdk) {
  const out = [];
  for (const w of stepWindows) if (w.endMs !== null) out.push({ source: 'runner', id: w.id, phase: 'interaction', stepId: w.id, startMs: w.startMs, endMs: w.endMs });
  if (layoutMs !== null && Number.isFinite(layoutMs)) out.push({ source: 'app', id: c.reportId, phase: 'navigation-to-layout', stepId: null, startMs: 0, endMs: layoutMs });
  for (const s of browser?.navSpans ?? []) out.push({ source: 'browser', id: 'navigation', phase: s.phase, stepId: null, startMs: s.startMs, endMs: s.endMs });
  const stepIds = new Set(c.steps.map(s => s.id));
  for (const spans of appSpans.values()) {
    for (const s of spans) {
      if (s.stepId !== null && !stepIds.has(s.stepId)) continue;
      out.push({ source: 'app', id: s.id, phase: s.phase, stepId: s.stepId, startMs: s.startMs, endMs: s.endMs });
    }
  }
  let dropped = droppedSdk + (browser?.droppedTasks ?? 0);
  for (const t of browser?.tasks ?? []) {
    // Long tasks are attributed only to the load window or an observed step window.
    const window = loadCutoff !== null && t.startMs <= loadCutoff ? { id: null } :
      stepWindows.find(w => t.startMs >= w.startMs && (w.endMs === null || t.startMs <= w.endMs));
    if (window) out.push({ source: 'browser', id: 'main-thread', phase: t.phase, stepId: window.id, startMs: t.startMs, endMs: t.endMs });
  }
  const maxEnd = c.timeoutMs * (c.steps.length + 2);
  const valid = out.filter(s => Number.isFinite(s.startMs) && Number.isFinite(s.endMs) && s.startMs >= 0 &&
    s.endMs >= s.startMs && s.endMs <= maxEnd);
  dropped += out.length - valid.length;
  const kept = valid.slice(0, c.spanBudget);
  dropped += valid.length - kept.length;
  // A dropped interaction span would contradict its step; budgets reserve room for them first.
  sample.spans = kept;
  sample.truncatedSpans = dropped;
  return sample;
}
export async function run(input) {
  const c = scenario(input);
  let browser;
  try {
    browser = await chromium.launch({ headless: true,
      ...(c.browserChannel !== 'chromium' ? { channel: c.browserChannel } : {}) });
  } catch { throw new Error('browser-launch-failed'); }
  const samples = [];
  try {
    for (let i = 0; i < c.runs; i++) {
      const context = await browser.newContext({ viewport: c.viewport, serviceWorkers: 'block' });
      try {
        if (c.profile === 'primed') {
          const prime = await capture(context, { ...c, steps: [] });
          if (prime.status !== 'complete' && prime.status !== 'not-instrumented') {
            // A failed primer never yields measured primed timings.
            samples.push(scrub({ ...prime, steps: [] }, c, prime.status === 'auth-required' ? 'auth-gate' : 'primer-failed'));
            continue;
          }
        }
        samples.push(await capture(context, c));
      } finally { await context.close(); }
    }
    return validateResult({ schema: 'rayfin-pulse', version: 1, appId: c.appId,
      environment: c.environment, label: c.label, evidence: c.evidence,
      conditions: conditions(c, browser.version()), samples });
  } finally { await browser.close(); }
}
