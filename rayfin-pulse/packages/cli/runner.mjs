import { chromium } from 'playwright-core';
import { validateResult, invariant } from '@rayfin-pulse/sdk/schema';
import { scenario, conditions } from './scenario.mjs';

function observe(auth) {
  const types = PerformanceObserver.supportedEntryTypes;
  const state = { lcpMs: null, spans: [], support: {
    navigation: types.includes('navigation'), paint: types.includes('paint'),
    lcp: types.includes('largest-contentful-paint'), longtask: types.includes('longtask'),
    loaf: types.includes('long-animation-frame')
  } };
  const observers = [];
  let seenAuth = false;
  const checkAuth = () => {
    const selectors = ['[data-rayfin-auth]', ...auth.flatMap(r => r.selector ? [r.selector] : [])];
    seenAuth ||= selectors.some(selector => [...document.querySelectorAll(selector)].some(e =>
      e.checkVisibility({ visibilityProperty: true, opacityProperty: true })));
    return seenAuth;
  };
  window.__pulseAuth = checkAuth;
  new MutationObserver(checkAuth).observe(document, { subtree: true, childList: true, attributes: true });
  for (const type of ['largest-contentful-paint', 'longtask', 'long-animation-frame']) {
    if (!types.includes(type)) continue;
    const record = entries => {
      for (const e of entries) {
        if (type === 'largest-contentful-paint') state.lcpMs = e.startTime;
        else if (state.spans.length < 500) state.spans.push({
          id: 'browser', phase: type, stepId: null, startMs: e.startTime, endMs: e.startTime + e.duration
        });
      }
    };
    const observer = new PerformanceObserver(list => record(list.getEntries()));
    observer.observe({ type, buffered: true });
    observers.push({ observer, record });
  }
  window.__pulseBrowser = () => {
    observers.forEach(({ observer, record }) => record(observer.takeRecords()));
    const nav = performance.getEntriesByType('navigation')[0];
    const fcp = performance.getEntriesByName('first-contentful-paint')[0]?.startTime ?? null;
    const spans = [...state.spans];
    const add = (phase, startMs, endMs) => {
      if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs && endMs > 0) {
        spans.push({ id: 'browser', phase, stepId: null, startMs, endMs });
      }
    };
    if (nav) {
      add('dns', nav.domainLookupStart, nav.domainLookupEnd);
      add('connect', nav.connectStart, nav.connectEnd);
      add('request-to-response', nav.requestStart, nav.responseStart);
      add('response-to-dom-interactive', nav.responseStart, nav.domInteractive);
    }
    if (fcp !== null) add('navigation-to-fcp', 0, fcp);
    return { ...state, spans, now: performance.now(), metrics: {
      ttfbMs: nav?.responseStart > 0 ? nav.responseStart : null, fcpMs: fcp, lcpMs: state.lcpMs,
      reportReadyMs: null
    } };
  };
}
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
function beforeDeadline(promise, deadline) {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => {
    timer = setTimeout(() => {
      const error = new Error('capture-deadline');
      error.name = 'TimeoutError';
      reject(error);
    }, Math.max(0, deadline - Date.now()));
  })]).finally(() => clearTimeout(timer));
}
const authUrl = (value, rules) => {
  const u = new URL(value);
  return u.hostname === 'login.microsoftonline.com' || rules.some(rule => {
    if (!rule.urlPrefix) return false;
    const p = new URL(rule.urlPrefix);
    return u.origin === p.origin && u.pathname.startsWith(p.pathname);
  });
};
async function gate(page, c) {
  for (const frame of page.frames()) {
    if (frame.parentFrame()) {
      const owner = await frame.frameElement();
      const visible = await owner.isVisible();
      await owner.dispose();
      if (!visible) continue;
    }
    if (authUrl(frame.url(), c.auth)) return true;
    if (await frame.evaluate(rules => {
      if (window.__pulseAuth?.()) return true;
      const selectors = ['[data-rayfin-auth]', ...rules.flatMap(r => r.selector ? [r.selector] : [])];
      return selectors.some(selector => [...document.querySelectorAll(selector)].some(e =>
        e.checkVisibility({ visibilityProperty: true, opacityProperty: true })));
    }, c.auth)) return true;
  }
  return false;
}
function appState(snapshot, c, stepId, generation, required) {
  if (!snapshot) return { ready: false };
  if (snapshot.reportId !== c.reportId) return { error: 'wrong-report' };
  if (!Number.isInteger(snapshot.generation) || !Array.isArray(snapshot.requiredVisuals) ||
    !snapshot.visuals || !Array.isArray(snapshot.spans)) return { error: 'invalid-instrumentation' };
  if (snapshot.stepId !== stepId || (generation !== null && snapshot.generation !== generation) ||
    (stepId === null && snapshot.generation !== 1)) return { ready: false };
  if (JSON.stringify([...snapshot.requiredVisuals].sort()) !== JSON.stringify([...required].sort())) {
    return { error: 'invalid-instrumentation' };
  }
  const visuals = required.map(id => snapshot.visuals[id]);
  if (visuals.some(v => v?.failed)) return { error: 'visual-failed' };
  const validTime = n => Number.isFinite(n) && n >= snapshot.startMs;
  const ready = validTime(snapshot.layoutMs) && visuals.every(v =>
    v && validTime(v.queryMs) && validTime(v.dataMs) && validTime(v.readyMs) &&
    v.queryMs <= v.dataMs && v.dataMs <= v.readyMs);
  return { ready, readyMs: ready ? Math.max(snapshot.layoutMs, ...visuals.map(v => v.readyMs)) : null };
}
export async function capture(context, c) {
  const page = await context.newPage();
  const sample = { status: 'incomplete', reason: 'deadline',
    metrics: { ttfbMs: null, fcpMs: null, lcpMs: null, reportReadyMs: null },
    lcp: { state: 'not-observed', observedUntilMs: null, windowMs: c.settleMs },
    spans: [], steps: [], support: { navigation: false, paint: false, lcp: false, longtask: false, loaf: false } };
  let blocked = false, navigations = 0, httpError = false, initialDone = false;
  const scrub = (status, reason) => {
    Object.assign(sample, { status, reason, spans: [], steps: sample.steps.map(s => ({ ...s, status: 'incomplete', durationMs: null })) });
    Object.keys(sample.metrics).forEach(key => { sample.metrics[key] = null; });
    sample.lcp = { state: 'not-observed', observedUntilMs: null, windowMs: c.settleMs };
    return sample;
  };
  page.on('response', response => {
    const r = response.request();
    if (!r.isNavigationRequest()) return;
    if ([401, 403].includes(response.status()) || authUrl(r.url(), c.auth)) blocked = true;
    if (r.frame() === page.mainFrame() && !(response.status() >= 300 && response.status() < 400)) {
      navigations++;
      httpError ||= response.status() >= 400;
    }
  });
  page.on('request', request => {
    if (request.isNavigationRequest() && request.frame() === page.mainFrame() && authUrl(request.url(), c.auth)) blocked = true;
  });
  try {
    await page.addInitScript(observe, c.auth);
    const started = Date.now();
    await page.goto(c.url, { waitUntil: 'domcontentloaded', timeout: c.timeoutMs });
    async function read() {
      if (blocked || await gate(page, c)) return { error: 'auth-gate' };
      if (page.url() !== c.expectedUrl || navigations !== 1) return { error: 'wrong-document' };
      if (httpError) return { error: 'http-error' };
      return page.evaluate(() => ({
        browser: window.__pulseBrowser?.(),
        app: window.__rayfinPulse?.snapshot()
      }));
    }
    let firstApp = null;
    while (Date.now() - started < c.timeoutMs) {
      const state = await beforeDeadline(read(), started + c.timeoutMs);
      if (Date.now() - started >= c.timeoutMs) break;
      if (state.error) return scrub(state.error === 'auth-gate' ? 'auth-required' : 'failed', state.error);
      if (!state.browser) return scrub('failed', 'invalid-instrumentation');
      const b = state.browser;
      sample.support = b.support;
      sample.metrics = b.metrics;
      sample.spans = b.spans;
      sample.lcp = { state: b.support.lcp ? 'deadline' : 'unsupported', observedUntilMs: b.now, windowMs: c.settleMs };
      if (!c.requiredVisuals.length) {
        // Browser-only mode observes a fixed post-load window, never report readiness.
        if (Date.now() - started >= c.settleMs) {
          sample.status = 'not-instrumented'; sample.reason = 'browser-only';
          sample.lcp.state = b.support.lcp ? 'settled' : 'unsupported';
          return sample;
        }
      } else {
        const app = appState(state.app, c, null, null, c.requiredVisuals);
        if (app.error) return scrub('failed', app.error);
        if (app.ready) {
          firstApp = state.app;
          sample.metrics.reportReadyMs = app.readyMs;
          if (b.now >= app.readyMs + c.settleMs) {
            sample.lcp.state = b.support.lcp ? 'settled' : 'unsupported';
            initialDone = true;
            break;
          }
        }
      }
      await pause(20);
    }
    if (!initialDone) {
      sample.metrics.reportReadyMs = null;
      return sample;
    }
    sample.spans.push(...firstApp.spans, { id: c.reportId, phase: 'navigation-to-layout',
      stepId: null, startMs: 0, endMs: firstApp.layoutMs });
    let generation = firstApp.generation;
    for (const step of c.steps) {
      const token = await page.evaluate(({ id, required }) =>
        window.__rayfinPulse.beginInteraction(id, required), { id: step.id, required: step.requiredVisuals });
      invariant(token.generation === generation + 1 && token.stepId === step.id, 'invalid-instrumentation');
      generation = token.generation;
      const deadline = Date.now() + (step.timeoutMs ?? c.timeoutMs);
      const locator = page.locator(step.selector);
      if (step.action === 'click') await locator.click({ timeout: Math.max(1, deadline - Date.now()) });
      if (step.action === 'select') await locator.selectOption(step.value, { timeout: Math.max(1, deadline - Date.now()) });
      if (step.action === 'type') await locator.fill(step.value, { timeout: Math.max(1, deadline - Date.now()) });
      let completed = false;
      while (Date.now() < deadline) {
        const state = await beforeDeadline(read(), deadline);
        if (Date.now() >= deadline) break;
        if (state.error) return scrub(state.error === 'auth-gate' ? 'auth-required' : 'failed', state.error);
        const app = appState(state.app, c, step.id, generation, step.requiredVisuals);
        if (app.error) return scrub('failed', app.error);
        if (app.ready) {
          const durationMs = app.readyMs - state.app.startMs;
          sample.steps.push({ id: step.id, status: 'complete', durationMs });
          sample.spans = [...sample.spans.filter(s => s.phase === 'navigation-to-layout' || s.id === 'browser'),
            ...state.app.spans, ...sample.spans.filter(s => s.phase === 'interaction'),
            { id: step.id, phase: 'interaction', stepId: step.id, startMs: state.app.startMs, endMs: app.readyMs }];
          completed = true;
          break;
        }
        await pause(20);
      }
      if (!completed) {
        sample.steps.push({ id: step.id, status: 'incomplete', durationMs: null });
        sample.metrics.reportReadyMs = null;
        sample.reason = 'step-deadline';
        return sample;
      }
    }
    sample.status = 'complete'; sample.reason = 'ready';
    return sample;
  } catch (error) {
    if (blocked) return scrub('auth-required', 'auth-gate');
    try { if (await beforeDeadline(gate(page, c), Date.now() + 250)) return scrub('auth-required', 'auth-gate'); }
    catch { return scrub('failed', 'navigation-error'); }
    if (error.message === 'invalid-instrumentation') return scrub('failed', 'invalid-instrumentation');
    if (error.name === 'TimeoutError') {
      sample.metrics.reportReadyMs = null;
      sample.reason = initialDone ? 'step-deadline' : 'deadline';
      if (initialDone && sample.steps.length < c.steps.length) {
        sample.steps.push({ id: c.steps[sample.steps.length].id, status: 'incomplete', durationMs: null });
      }
      return sample;
    }
    return scrub('failed', 'navigation-error');
  } finally { await page.close(); }
}
export async function run(input) {
  const c = scenario(input);
  const browser = await chromium.launch({ headless: true,
    ...(c.browserChannel && c.browserChannel !== 'chromium' ? { channel: c.browserChannel } : {}) });
  const samples = [];
  try {
    for (let i = 0; i < c.runs; i++) {
      const context = await browser.newContext({ viewport: c.viewport, serviceWorkers: 'block' });
      try {
        if (c.profile === 'primed') {
          const prime = await capture(context, { ...c, steps: [] });
          if (prime.status !== 'complete' && prime.status !== 'not-instrumented') {
            samples.push(prime); continue;
          }
        }
        samples.push(await capture(context, c));
      } finally { await context.close(); }
    }
  } finally { await browser.close(); }
  return validateResult({ schema: 'rayfin-pulse', version: 1, appId: c.appId,
    environment: c.environment, label: c.label, evidence: c.evidence, conditions: conditions(c), samples });
}
