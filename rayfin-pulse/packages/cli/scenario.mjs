import { safeId, invariant, canonical, minSpanBudget, MAX_IDS, MAX_SPAN_BUDGET, DEFAULT_SPAN_BUDGET, channels, actions }
  from '@rayfin-pulse/sdk/schema';

const checkIds = ids => Array.isArray(ids) && ids.length <= MAX_IDS && ids.every(safeId) && new Set(ids).size === ids.length;
export const defaultChannel = () => process.platform === 'win32' ? 'msedge' : 'chromium';
export function scenario(input) {
  const allowed = ['url', 'expectedUrl', 'targetId', 'appId', 'environment', 'label', 'evidence', 'profile',
    'runs', 'viewport', 'timeoutMs', 'settleMs', 'spanBudget', 'reportId', 'visualPool', 'requiredVisuals',
    'steps', 'auth', 'browserChannel'];
  invariant(input && typeof input === 'object' && Object.keys(input).every(k => allowed.includes(k)), 'invalid-scenario-fields');
  const c = { targetId: null, appId: 'app', environment: 'test', label: 'baseline', profile: 'cold', runs: 5,
    viewport: { width: 1280, height: 720 }, timeoutMs: 10000, spanBudget: DEFAULT_SPAN_BUDGET,
    reportId: 'report', requiredVisuals: [], steps: [], auth: [], browserChannel: defaultChannel(), ...input };
  // Browser-only runs observe a bounded window after FCP (default 3 s); instrumented runs settle 500 ms after readiness.
  c.settleMs ??= c.requiredVisuals?.length ? 500 : 3000;
  let url, expected;
  try { url = new URL(c.url); expected = new URL(c.expectedUrl ?? c.url); }
  catch { throw new Error('invalid-target'); }
  invariant([url, expected].every(u => ['http:', 'https:'].includes(u.protocol) && !u.username && !u.password), 'invalid-target');
  c.expectedUrl = expected.href;
  c.url = url.href;
  c.evidence ??= ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ? 'local-dev' : 'protected-test';
  invariant(['fixture', 'local-dev', 'protected-test'].includes(c.evidence), 'invalid-evidence');
  // targetId is a caller-chosen safe code; it is never derived from the URL.
  invariant(c.targetId === null || safeId(c.targetId), 'invalid-target-id');
  invariant([c.appId, c.environment, c.label, c.reportId].every(safeId), 'invalid-identifiers');
  invariant(['cold', 'primed'].includes(c.profile), 'invalid-profile');
  invariant(Number.isInteger(c.runs) && c.runs >= 1 && c.runs <= 30, 'invalid-runs');
  invariant(c.viewport && Object.keys(c.viewport).sort().join() === 'height,width' &&
    Object.values(c.viewport).every(n => Number.isInteger(n) && n >= 200 && n <= 4000), 'invalid-viewport');
  invariant(Number.isInteger(c.timeoutMs) && c.timeoutMs >= 100 && c.timeoutMs <= 120000 &&
    Number.isInteger(c.settleMs) && c.settleMs >= 0 && c.settleMs < c.timeoutMs, 'invalid-timeout');
  invariant(checkIds(c.requiredVisuals), 'invalid-visuals');
  c.visualPool ??= c.requiredVisuals;
  invariant(checkIds(c.visualPool) && c.requiredVisuals.every(id => c.visualPool.includes(id)), 'invalid-visual-pool');
  invariant(Array.isArray(c.steps) && c.steps.length <= 20, 'invalid-steps');
  const used = new Set();
  c.steps = c.steps.map(step => {
    invariant(step && Object.keys(step).every(k => ['id', 'action', 'selector', 'value', 'requiredVisuals', 'timeoutMs'].includes(k)) &&
      safeId(step.id) && !used.has(step.id) && actions.includes(step.action) &&
      typeof step.selector === 'string' && step.selector.length > 0 && step.selector.length <= 1000 &&
      checkIds(step.requiredVisuals) && step.requiredVisuals.length &&
      step.requiredVisuals.every(id => c.visualPool.includes(id)), 'invalid-step');
    invariant(step.action === 'click' ? step.value === undefined : typeof step.value === 'string', 'invalid-step-value');
    invariant(step.timeoutMs === undefined || Number.isInteger(step.timeoutMs) &&
      step.timeoutMs >= 100 && step.timeoutMs <= c.timeoutMs, 'invalid-step-timeout');
    used.add(step.id);
    return { ...step, timeoutMs: step.timeoutMs ?? c.timeoutMs };
  });
  invariant(!c.steps.length || c.requiredVisuals.length, 'steps-require-instrumentation');
  invariant(c.requiredVisuals.length || !c.visualPool.length, 'pool-requires-initial-cohort');
  invariant(Number.isInteger(c.spanBudget) && c.spanBudget >= minSpanBudget(c.steps.length) &&
    c.spanBudget <= MAX_SPAN_BUDGET, 'invalid-span-budget');
  invariant(Array.isArray(c.auth) && c.auth.length <= 20 && c.auth.every(rule =>
    rule && Object.keys(rule).every(k => ['selector', 'urlPrefix'].includes(k)) &&
    ((typeof rule.selector === 'string' && rule.selector.length <= 1000) ||
      (typeof rule.urlPrefix === 'string' && /^https?:\/\//.test(rule.urlPrefix)))), 'invalid-auth');
  invariant(channels.includes(c.browserChannel), 'invalid-channel');
  return c;
}
// Only safe codes and numeric settings are exported; URLs, selectors and typed values never are.
export function conditions(c, browserVersion) {
  const instrumented = c.requiredVisuals.length > 0;
  const version = /^\d{1,5}(\.\d{1,6}){0,3}$/.test(browserVersion) ? browserVersion : '0';
  return canonical({
    mode: instrumented ? 'instrumented' : 'browser-only', targetId: c.targetId, profile: c.profile, runs: c.runs,
    viewport: c.viewport, timeoutMs: c.timeoutMs, settleMs: c.settleMs, spanBudget: c.spanBudget,
    browser: { channel: c.browserChannel, version },
    reportId: instrumented ? c.reportId : null, visualPool: c.visualPool, requiredVisuals: c.requiredVisuals,
    steps: c.steps.map(({ id, action, timeoutMs, requiredVisuals }) => ({ id, action, timeoutMs, requiredVisuals }))
  });
}
