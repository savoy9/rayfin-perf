import playwright from 'playwright-core';
import { validateResult, invariant, reasonStatus, fitResult } from '@rayfin-pulse/sdk/schema';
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
  // getRandomValues (unlike randomUUID) is available in non-secure plain-HTTP documents too.
  const docId = Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2, '0')).join('');
  const initialNavigation = performance.getEntriesByType('navigation')[0];
  const initialBlankDocument = window !== window.top && location.href === 'about:blank' &&
    initialNavigation?.name === 'about:blank' && initialNavigation.responseStatus === 0;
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
      responseStatus: nav?.responseStatus ?? null,
      scriptCreatedInitial: initialBlankDocument && nav?.name === 'about:blank' && nav.responseStatus === 0 &&
        !!window.frameElement && !window.frameElement.hasAttribute('src') && !window.frameElement.hasAttribute('srcdoc'),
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
// 'unknown' means visibility could not be inspected on a still-attached frame.
async function frameVisibility(frame) {
  for (let f = frame; f.parentFrame(); f = f.parentFrame()) {
    if (f.isDetached()) return 'hidden';
    let owner;
    try { owner = await f.frameElement(); } catch { return f.isDetached() ? 'hidden' : 'unknown'; }
    try {
      const shown = await owner.evaluate(e => {
        const r = e.getBoundingClientRect();
        return e.checkVisibility({ visibilityProperty: true, opacityProperty: true }) && r.width >= 2 && r.height >= 2;
      });
      if (!shown) return 'hidden';
    } catch { return f.isDetached() ? 'hidden' : 'unknown'; }
    finally { await owner.dispose().catch(() => {}); }
  }
  return 'visible';
}
async function inspectFrame(frame, c) {
  if (frame.isDetached()) return 'clear';
  const visibility = await frameVisibility(frame);
  if (visibility !== 'visible') return visibility === 'hidden' ? 'clear' : 'unknown';
  if (authUrl(frame.url(), c.auth)) return 'gate';
  try {
    const document = await frame.evaluate(() => {
      const browser = window.__pulseBrowser?.();
      return { docId: browser?.docId, authSeen: browser?.authSeen,
        status: browser?.responseStatus, scriptCreatedInitial: browser?.scriptCreatedInitial,
        blank: ['about:blank', 'about:srcdoc'].includes(location.href) };
    });
    // Navigation timing belongs to the committed document, not a pending request/response.
    // It also survives same-document URL updates and changes on same-URL replacement.
    if (!document.docId) return 'unknown';
    if (document.authSeen || [401, 403].includes(document.status)) return 'gate';
    const writtenInitial = document.scriptCreatedInitial === true && document.status === 0;
    if (!document.blank && !writtenInitial && !(document.status > 0)) return 'unknown';
    return 'clear';
  } catch { return frame.isDetached() ? 'clear' : 'unknown'; }
}
// An inspection failure on a still-attached frame is never treated as confirmed absence.
export async function frameGate(page, c) {
  for (const frame of page.frames()) {
    if (frame === page.mainFrame()) continue;
    let result = await inspectFrame(frame, c);
    if (result === 'unknown') { await pause(50); result = await inspectFrame(frame, c); }
    if (result === 'gate') return true;
    if (result === 'unknown') throw new Outcome('frame-uninspectable');
  }
  return false;
}
// Once a token is armed, any other scope (reset, foreign interaction) is invalid instrumentation.
function appState(snapshot, c, stepId, generation, required) {
  if (!snapshot) return stepId === null ? { ready: false } : { error: 'invalid-instrumentation' };
  if (snapshot.reportId !== c.reportId) return { error: 'wrong-report' };
  if (!Number.isInteger(snapshot.generation) || !Array.isArray(snapshot.requiredVisuals) ||
    !Array.isArray(snapshot.visualIds) || !snapshot.visuals || !Array.isArray(snapshot.spans) ||
    !c.visualPool.every(id => snapshot.visualIds.includes(id))) return { error: 'invalid-instrumentation' };
  if (snapshot.stepId !== stepId || snapshot.generation !== generation) return { error: 'invalid-instrumentation' };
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
// Load metrics are frozen on the browser clock at a limit; later reads never overwrite them.
const freeze = (b, limit) => ({
  ttfbMs: b.ttfbMs !== null && b.ttfbMs <= limit ? b.ttfbMs : null,
  fcpMs: b.fcpMs !== null && b.fcpMs <= limit ? b.fcpMs : null,
  lcp: b.lcp.filter(t => t <= limit),
  navSpans: b.navSpans.filter(s => s.endMs <= limit)
});
export async function capture(context, c) {
  const page = await context.newPage();
  const sample = emptySample(c);
  let blocked = false, finalNavigations = 0, httpError = false, cache = 'unknown', docId = null, last = null;
  page.on('request', request => {
    if (!request.isNavigationRequest()) return;
    if (request.frame() !== page.mainFrame()) return;
    if (authUrl(request.url(), c.auth)) blocked = true;
  });
  page.on('response', response => {
    const r = response.request(), status = response.status();
    if (!r.isNavigationRequest()) return;
    const redirect = [301, 302, 303, 307, 308].includes(status);
    if (r.frame() !== page.mainFrame()) return;
    if ([401, 403].includes(status) || authUrl(r.url(), c.auth)) blocked = true;
    if (redirect) return;
    // 304 is a revalidated final document, not a redirect hop.
    finalNavigations++;
    cache = status === 304 ? 'revalidated' : 'network';
    httpError ||= status >= 400;
  });
  // Every read is tied to the first verified document and current gate state. It never writes metrics.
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
    if (cache !== 'revalidated') cache = last.cacheHint;
    return state;
  }
  const instrumented = c.requiredVisuals.length > 0;
  let loadLimit = null, layoutMs = null, generation = 1, sdkDropped = 0, navSpans = [];
  const appSpans = new Map(), stepWindows = [];
  const keepAppSpans = (snapshot, gen) => {
    appSpans.set(gen, snapshot.spans.filter(s => s.generation === gen));
    sdkDropped = Number.isInteger(snapshot.droppedSpans) && snapshot.droppedSpans >= 0 ? snapshot.droppedSpans : 0;
  };
  const done = () => finalize(sample, c, last, navSpans, appSpans, layoutMs, stepWindows, loadLimit, sdkDropped);
  const recheckBy = limit => Math.max(limit, Date.now() + 250);
  // Record a partial (deadline) load sample frozen at the last observation, never past timeoutMs.
  const partial = (anchor, anchorMs) => {
    const observedUntilMs = Math.min(last.now, c.timeoutMs);
    const f = freeze(last, observedUntilMs);
    const keep = anchor !== null && anchorMs <= observedUntilMs && (anchor !== 'fcp' || f.fcpMs !== null);
    sample.metrics = { ttfbMs: f.ttfbMs, fcpMs: f.fcpMs, lcpMs: null, reportReadyMs: null };
    sample.lcp = { state: last.support.lcp ? 'deadline' : 'unsupported', anchor: keep ? anchor : null,
      anchorMs: keep ? anchorMs : null, cutoffMs: keep ? anchorMs + c.settleMs : null, observedUntilMs, windowMs: c.settleMs };
    navSpans = f.navSpans; loadLimit = observedUntilMs;
    sample.documentCache = cache;
    sample.reason = !instrumented && last.support.paint && f.fcpMs === null ? 'no-paint' : 'deadline';
  };
  // Instrumented report readiness must stay identical (same scope, timestamps, visuals) until accepted.
  let ready = null;
  const stableLoad = app => {
    const a = appState(app, c, null, 1, c.requiredVisuals);
    if (a.error) throw new Outcome(a.error);
    if (!a.ready || a.readyMs !== ready.readyMs || app.startMs !== ready.startMs || app.layoutMs !== ready.layoutMs) {
      throw new Outcome('invalid-instrumentation');
    }
  };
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
        if (ready) stableLoad(state.app);
        else {
          const app = appState(state.app, c, null, 1, c.requiredVisuals);
          if (app.error) throw new Outcome(app.error);
          if (app.ready) {
            ready = { readyMs: app.readyMs, startMs: state.app.startMs, layoutMs: state.app.layoutMs };
            anchor = 'report-ready'; anchorMs = app.readyMs; layoutMs = state.app.layoutMs;
            keepAppSpans(state.app, 1);
          }
        }
      } else if (!b.support.paint) {
        throw new Outcome('paint-unsupported');
      } else if (anchor === null && b.fcpMs !== null) { anchor = 'fcp'; anchorMs = b.fcpMs; }
      // A window that cannot close before the deadline yields an honest partial sample now.
      if (anchor !== null && anchorMs + c.settleMs > c.timeoutMs) break;
      // The window is measured on the browser clock from its anchor, so slow DOM work cannot consume it.
      if (anchor !== null && b.now >= anchorMs + c.settleMs) { settled = true; break; }
      await pause(20);
    }
    if (!settled) {
      if (!last) return done();
      partial(anchor, anchorMs);
      return done();
    }
    const cutoffMs = anchorMs + c.settleMs, observedUntilMs = Math.min(last.now, c.timeoutMs);
    // Final acceptance re-checks gates, document and full SDK state without extending the window.
    const recheck = await beforeDeadline(verify(), recheckBy(deadline));
    if (instrumented) stableLoad(recheck.app);
    const f = freeze(last, cutoffMs);
    sample.metrics = { ttfbMs: f.ttfbMs, fcpMs: f.fcpMs,
      lcpMs: last.support.lcp && f.lcp.length ? f.lcp.at(-1) : null, reportReadyMs: null };
    sample.lcp = { state: !last.support.lcp ? 'unsupported' : instrumented ? 'settled' : 'window-limited',
      anchor, anchorMs, cutoffMs, observedUntilMs, windowMs: c.settleMs };
    navSpans = f.navSpans; loadLimit = cutoffMs;
    sample.documentCache = cache;
    if (!instrumented) {
      sample.status = 'not-instrumented'; sample.reason = 'browser-only';
      return done();
    }
    sample.metrics.reportReadyMs = anchorMs;
    for (const step of c.steps) {
      const stepDeadline = Date.now() + step.timeoutMs;
      sample.steps.push({ id: step.id, status: 'incomplete', durationMs: null });
      const outcome = await performStep(page, step, generation, stepDeadline);
      generation = outcome.generation;
      let stepReady = null;
      const stepState = app => {
        const a = appState(app, c, step.id, generation, step.requiredVisuals);
        if (a.error) throw new Outcome(a.error);
        if (app.startMs !== outcome.startMs) throw new Outcome('invalid-instrumentation');
        return a;
      };
      while (Date.now() < stepDeadline) {
        const state = await beforeDeadline(verify(), stepDeadline).catch(e => {
          if (e.reason === 'deadline') return null;
          throw e;
        });
        if (!state) break;
        const app = stepState(state.app);
        keepAppSpans(state.app, generation);
        if (app.ready) { stepReady = { startMs: state.app.startMs, readyMs: app.readyMs }; break; }
        await pause(20);
      }
      if (stepReady) {
        // Re-verify document, gates and the full step scope before accepting the step.
        const recheck = await beforeDeadline(verify(), recheckBy(stepDeadline));
        const again = stepState(recheck.app);
        if (!again.ready || again.readyMs !== stepReady.readyMs) throw new Outcome('invalid-instrumentation');
        Object.assign(sample.steps.at(-1), { status: 'complete', durationMs: stepReady.readyMs - stepReady.startMs });
        stepWindows.push({ id: step.id, startMs: stepReady.startMs, endMs: stepReady.readyMs });
      } else {
        sample.metrics.reportReadyMs = null;
        sample.reason = 'step-deadline';
        if (outcome.startMs !== null) stepWindows.push({ id: step.id, startMs: outcome.startMs, endMs: null });
        return done();
      }
    }
    sample.status = 'complete'; sample.reason = 'ready';
    return done();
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
        return done();
      }
      sample.metrics = emptySample(c).metrics;
      if (!last) { sample.lcp = emptySample(c).lcp; sample.reason = 'deadline'; return done(); }
      partial(null, null);
      return done();
    }
    return scrub(sample, c, reason);
  } finally { await page.close(); }
}
const until = async (check, deadline) => {
  while (Date.now() < deadline) {
    if (await beforeDeadline(check(), deadline)) return true;
    await pause(Math.min(20, Math.max(0, deadline - Date.now())));
  }
  return false;
};
// Each step is attributed to the input Pulse itself dispatches:
// - click: the first trusted pointerdown on the resolved target (Playwright's click);
// - type: one trusted input carrying the full replacement value; synthetic/prefix events never arm;
// - select: a runner-owned dispatch that arms the SDK and then sets the option and fires input/change.
// Work before dispatch cannot satisfy a step; unrelated work after a valid dispatch is not provably causal.
export async function performStep(page, step, generation, deadline) {
  const remaining = () => {
    const ms = deadline - Date.now();
    if (ms <= 0) throw new Outcome('action-failed');
    return ms;
  };
  const locator = page.locator(step.selector);
  let handle;
  try {
    await beforeDeadline(locator.waitFor({ state: 'attached', timeout: remaining() }), deadline);
    handle = await beforeDeadline(locator.elementHandle({ timeout: remaining() }), deadline);
  } catch (error) {
    throw new Outcome(/strict mode violation/i.test(error.message ?? '') ? 'action-target-ambiguous' : 'action-target-missing');
  }
  let arm;
  try {
    if (step.action === 'select') {
      const selection = await until(async () => {
        remaining();
        arm = await beforeDeadline(handle.evaluate((element, { id, required, value, expiresAt }) => {
          if (Date.now() >= expiresAt) return { error: 'action-failed' };
          if (!(element instanceof HTMLSelectElement) || element.multiple) return { error: 'action-unsupported-control' };
          const rect = element.getBoundingClientRect();
          if (!element.isConnected || !element.checkVisibility({ visibilityProperty: true }) ||
            rect.width < 2 || rect.height < 2 || element.matches(':disabled')) return { waiting: true };
          const option = [...element.options].find(o => o.value === value);
          if (!option || option.matches(':disabled')) return { waiting: true };
          if (element.value === value) return { error: 'action-no-op' };
          if (Date.now() >= expiresAt) return { error: 'action-failed' };
          let token, startMs;
          try {
            token = { ...window.__rayfinPulse.beginInteraction(id, required) };
            startMs = window.__rayfinPulse.snapshot().startMs;
          } catch { return { error: 'invalid-instrumentation' }; }
          option.selected = true;
          element.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
          element.dispatchEvent(new Event('change', { bubbles: true }));
          return { token, startMs };
        }, { id: step.id, required: step.requiredVisuals, value: step.value, expiresAt: deadline }), deadline);
        return !arm.waiting;
      }, deadline);
      if (!selection) throw new Outcome('action-failed');
      if (arm.error) throw new Outcome(arm.error);
    } else {
      const readType = () => beforeDeadline(handle.evaluate(element => ({
        supported: element instanceof HTMLInputElement ?
          ['text', 'email', 'number', 'password', 'search', 'tel', 'url'].includes(element.type) :
          element instanceof HTMLTextAreaElement || element.isContentEditable,
        value: 'value' in element ? element.value : element.textContent
      })), deadline);
      if (step.action === 'type') {
        if (!(await readType()).supported) throw new Outcome('action-unsupported-control');
        if (!await until(async () => await handle.isVisible() && await handle.isEditable(), deadline)) throw new Outcome('action-failed');
        const current = await readType();
        if (!current.supported) throw new Outcome('action-unsupported-control');
        if (current.value === step.value) throw new Outcome('action-no-op');
        await handle.selectText({ timeout: remaining() });
        if (!(await readType()).supported) throw new Outcome('action-unsupported-control');
      }
      remaining();
      await beforeDeadline(handle.evaluate((element, { id, required, type, expectedValue, expiresAt }) => {
        if (Date.now() >= expiresAt) return;
        window.__pulseArm?.cancel?.();
        const state = { token: null, error: false, startMs: null };
        Object.defineProperty(window, '__pulseArm', { value: state, configurable: true });
        let timer;
        state.cancel = () => { window.removeEventListener(type, listener, true); clearTimeout(timer); };
        const listener = event => {
          if (Date.now() >= expiresAt) { state.cancel(); return; }
          if (!event.isTrusted || !event.composedPath().includes(element)) return;
          state.cancel();
          if (type === 'input' && ('value' in element ? element.value : element.textContent) !== expectedValue) {
            state.error = 'action-value-rejected';
            return;
          }
          try {
            state.token = { ...window.__rayfinPulse.beginInteraction(id, required) };
            state.startMs = window.__rayfinPulse.snapshot().startMs;
          } catch { state.error = true; }
        };
        window.addEventListener(type, listener, true);
        timer = setTimeout(state.cancel, Math.max(0, expiresAt - Date.now()));
      }, { id: step.id, required: step.requiredVisuals, type: step.action === 'click' ? 'pointerdown' : 'input',
        expectedValue: step.action === 'type' ? step.value : null, expiresAt: deadline }), deadline);
      const options = { timeout: remaining() };
      if (step.action === 'click') await handle.click(options);
      if (step.action === 'type') {
        if (!(await readType()).supported) throw new Outcome('action-unsupported-control');
        // Never call fill: its live-type dispatch can switch to a synthetic native-control setter.
        if (step.value === '') await handle.press('Backspace', { timeout: remaining() });
        else {
          remaining();
          await beforeDeadline(page.keyboard.insertText(step.value), deadline);
        }
        const accepted = await readType();
        if (!accepted.supported) throw new Outcome('action-unsupported-control');
        if (accepted.value !== step.value) throw new Outcome('action-value-rejected');
      }
      arm = await beforeDeadline(page.evaluate(() => {
        const state = window.__pulseArm;
        return state ? { token: state.token, error: state.error, startMs: state.startMs } : null;
      }), deadline)
        .catch(() => { throw new Outcome('action-failed'); });
      if (!arm || arm.error) throw new Outcome(typeof arm?.error === 'string' ? arm.error :
        arm?.error ? 'invalid-instrumentation' : 'action-not-observed');
      if (!arm.token) throw new Outcome('action-not-observed');
    }
  } catch (error) {
    throw error instanceof Outcome && error.reason !== 'deadline' ? error : new Outcome('action-failed');
  } finally {
    if (step.action !== 'select' && Date.now() < deadline) {
      await beforeDeadline(handle.evaluate(() => window.__pulseArm?.cancel?.()), deadline).catch(() => {});
    }
    await handle.dispose().catch(() => {});
  }
  invariant(arm.token.generation === generation + 1 && arm.token.stepId === step.id, 'invalid-instrumentation');
  return { generation: arm.token.generation, startMs: arm.startMs };
}
// Assemble spans under one export budget: interactions and load structure first, then
// navigation phases, app spans and finally long tasks. Truncation is counted, never silent.
function finalize(sample, c, browser, navSpans, appSpans, layoutMs, stepWindows, loadLimit, droppedSdk) {
  const out = [];
  for (const w of stepWindows) if (w.endMs !== null) out.push({ source: 'runner', id: w.id, phase: 'interaction', stepId: w.id, startMs: w.startMs, endMs: w.endMs });
  if (layoutMs !== null && Number.isFinite(layoutMs)) out.push({ source: 'app', id: c.reportId, phase: 'navigation-to-layout', stepId: null, startMs: 0, endMs: layoutMs });
  for (const s of navSpans) out.push({ source: 'browser', id: 'navigation', phase: s.phase, stepId: null, startMs: s.startMs, endMs: s.endMs });
  const stepIds = new Set(c.steps.map(s => s.id));
  for (const spans of appSpans.values()) {
    for (const s of spans) {
      if (s.stepId !== null && !stepIds.has(s.stepId)) continue;
      out.push({ source: 'app', id: s.id, phase: s.phase, stepId: s.stepId, startMs: s.startMs, endMs: s.endMs });
    }
  }
  let dropped = droppedSdk + (browser?.droppedTasks ?? 0);
  for (const t of browser?.tasks ?? []) {
    // Long tasks are attributed only to the frozen load window or an observed step window.
    const window = loadLimit !== null && t.startMs <= loadLimit ? { id: null } :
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
    // Fit the shared reader byte budget so every returned result can be written and reopened.
    return fitResult({ schema: 'rayfin-pulse', version: 1, appId: c.appId,
      environment: c.environment, label: c.label, evidence: c.evidence,
      conditions: conditions(c, browser.version()), samples });
  } finally { await browser.close(); }
}
