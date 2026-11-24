import { safeId, invariant } from '@rayfin-pulse/sdk/schema';

export function scenario(input) {
  const allowed = ['url', 'expectedUrl', 'appId', 'environment', 'label', 'evidence', 'profile',
    'runs', 'viewport', 'timeoutMs', 'settleMs', 'reportId', 'requiredVisuals', 'steps', 'auth', 'browserChannel'];
  invariant(input && typeof input === 'object' && Object.keys(input).every(k => allowed.includes(k)), 'invalid-scenario-fields');
  const c = { appId: 'app', environment: 'test', label: 'baseline', profile: 'cold', runs: 5,
    viewport: { width: 1280, height: 720 }, timeoutMs: 10000, settleMs: 500,
    reportId: 'report', requiredVisuals: [], steps: [], auth: [], ...input };
  let url, expected;
  try { url = new URL(c.url); expected = new URL(c.expectedUrl ?? c.url); }
  catch { throw new Error('invalid-target'); }
  invariant([url, expected].every(u => ['http:', 'https:'].includes(u.protocol) && !u.username && !u.password), 'invalid-target');
  c.expectedUrl = expected.href;
  c.url = url.href;
  c.evidence ??= ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ? 'local-dev' : 'protected-test';
  invariant(['fixture', 'local-dev', 'protected-test'].includes(c.evidence), 'invalid-evidence');
  invariant([c.appId, c.environment, c.label, c.reportId].every(safeId), 'invalid-identifiers');
  invariant(['cold', 'primed'].includes(c.profile), 'invalid-profile');
  invariant(Number.isInteger(c.runs) && c.runs >= 1 && c.runs <= 30, 'invalid-runs');
  invariant(c.viewport && Object.keys(c.viewport).sort().join() === 'height,width' &&
    Object.values(c.viewport).every(n => Number.isInteger(n) && n >= 200 && n <= 4000), 'invalid-viewport');
  invariant(Number.isInteger(c.timeoutMs) && c.timeoutMs >= 100 && c.timeoutMs <= 120000 &&
    Number.isInteger(c.settleMs) && c.settleMs >= 0 && c.settleMs <= c.timeoutMs, 'invalid-timeout');
  const checkIds = ids => Array.isArray(ids) && ids.length <= 100 && ids.every(safeId) && new Set(ids).size === ids.length;
  invariant(checkIds(c.requiredVisuals), 'invalid-visuals');
  invariant(Array.isArray(c.steps) && c.steps.length <= 20, 'invalid-steps');
  const used = new Set();
  for (const step of c.steps) {
    invariant(step && Object.keys(step).every(k => ['id', 'action', 'selector', 'value', 'requiredVisuals', 'timeoutMs'].includes(k)) &&
      safeId(step.id) && !used.has(step.id) && ['click', 'select', 'type'].includes(step.action) &&
      typeof step.selector === 'string' && step.selector.length > 0 && step.selector.length <= 1000 &&
      checkIds(step.requiredVisuals) && step.requiredVisuals.length &&
      step.requiredVisuals.every(id => c.requiredVisuals.includes(id)), 'invalid-step');
    invariant(step.action === 'click' ? step.value === undefined : typeof step.value === 'string', 'invalid-step-value');
    invariant(step.timeoutMs === undefined || Number.isInteger(step.timeoutMs) &&
      step.timeoutMs >= 100 && step.timeoutMs <= c.timeoutMs, 'invalid-step-timeout');
    used.add(step.id);
  }
  invariant(!c.steps.length || c.requiredVisuals.length, 'steps-require-instrumentation');
  invariant(Array.isArray(c.auth) && c.auth.length <= 20 && c.auth.every(rule =>
    rule && Object.keys(rule).every(k => ['selector', 'urlPrefix'].includes(k)) &&
    ((typeof rule.selector === 'string' && rule.selector.length <= 1000) ||
      (typeof rule.urlPrefix === 'string' && /^https?:\/\//.test(rule.urlPrefix)))), 'invalid-auth');
  invariant(c.browserChannel === undefined || ['msedge', 'chrome', 'chromium'].includes(c.browserChannel), 'invalid-channel');
  return c;
}
export function conditions(c) {
  return Object.fromEntries(['profile', 'runs', 'viewport', 'timeoutMs', 'settleMs', 'reportId', 'requiredVisuals'].map(k => [k, c[k]])
    .concat([['steps', c.steps.map(({ id, requiredVisuals }) => ({ id, requiredVisuals }))]]));
}
