// Safe identifiers are caller-assigned opaque codes, never report titles or data.
export const safeId = value => typeof value === 'string' && /^[a-z][a-z0-9_-]{0,47}$/.test(value);
export function invariant(ok, code) {
  if (!ok) throw new Error(code);
}
const exact = (object, keys) => {
  invariant(object && typeof object === 'object' && !Array.isArray(object), 'invalid-object');
  invariant(Object.keys(object).every(key => keys.includes(key)) &&
    keys.every(key => Object.hasOwn(object, key)), 'invalid-fields');
};
const finite = value => Number.isFinite(value) && value >= 0 && value <= 3600000;
const ids = value => Array.isArray(value) && value.length <= 100 && value.every(safeId) &&
  new Set(value).size === value.length;
export const metricNames = ['ttfbMs', 'fcpMs', 'lcpMs', 'reportReadyMs'];
export const phases = ['dns', 'connect', 'request-to-response', 'response-to-dom-interactive',
  'navigation-to-fcp', 'navigation-to-layout', 'query-wait', 'data-to-author-ready',
  'custom', 'interaction', 'longtask', 'long-animation-frame'];
export function validateResult(value) {
  exact(value, ['schema', 'version', 'appId', 'environment', 'label', 'evidence', 'conditions', 'samples']);
  invariant(value.schema === 'rayfin-pulse' && value.version === 1, 'unsupported-schema');
  invariant([value.appId, value.environment, value.label].every(safeId), 'unsafe-identifier');
  invariant(['fixture', 'local-dev', 'protected-test'].includes(value.evidence), 'invalid-evidence');
  const c = value.conditions;
  exact(c, ['profile', 'runs', 'viewport', 'timeoutMs', 'settleMs', 'reportId', 'requiredVisuals', 'steps']);
  invariant(['cold', 'primed'].includes(c.profile), 'invalid-profile');
  invariant(Number.isInteger(c.runs) && c.runs >= 1 && c.runs <= 30, 'invalid-runs');
  exact(c.viewport, ['width', 'height']);
  invariant(Object.values(c.viewport).every(n => Number.isInteger(n) && n >= 200 && n <= 4000), 'invalid-viewport');
  invariant(finite(c.timeoutMs) && c.timeoutMs >= 100 && finite(c.settleMs) && c.settleMs <= c.timeoutMs, 'invalid-window');
  invariant(safeId(c.reportId) && ids(c.requiredVisuals), 'invalid-cohort');
  invariant(Array.isArray(c.steps) && c.steps.length <= 20, 'invalid-steps');
  const stepIds = new Set();
  for (const step of c.steps) {
    exact(step, ['id', 'requiredVisuals']);
    invariant(safeId(step.id) && !stepIds.has(step.id) && ids(step.requiredVisuals) && step.requiredVisuals.length, 'invalid-step');
    stepIds.add(step.id);
  }
  invariant(Array.isArray(value.samples) && value.samples.length === c.runs, 'invalid-samples');
  for (const sample of value.samples) {
    exact(sample, ['status', 'reason', 'metrics', 'lcp', 'spans', 'steps', 'support']);
    invariant(['complete', 'not-instrumented', 'incomplete', 'auth-required', 'failed'].includes(sample.status), 'invalid-status');
    invariant(['ready', 'browser-only', 'deadline', 'auth-gate', 'wrong-report', 'wrong-document',
      'http-error', 'navigation-error', 'invalid-instrumentation', 'step-deadline', 'visual-failed'].includes(sample.reason), 'invalid-reason');
    exact(sample.metrics, metricNames);
    invariant(Object.values(sample.metrics).every(n => n === null || (finite(n) && n <= c.timeoutMs)), 'invalid-metric');
    exact(sample.lcp, ['state', 'observedUntilMs', 'windowMs']);
    invariant(['settled', 'deadline', 'unsupported', 'interaction', 'not-observed'].includes(sample.lcp.state), 'invalid-lcp');
    invariant([sample.lcp.observedUntilMs, sample.lcp.windowMs].every(n => n === null || finite(n)), 'invalid-lcp-window');
    invariant(sample.lcp.observedUntilMs === null || sample.lcp.observedUntilMs <= c.timeoutMs, 'observation-outside-deadline');
    invariant(sample.lcp.windowMs === c.settleMs, 'inconsistent-lcp-window');
    if (sample.metrics.lcpMs !== null) invariant(sample.lcp.observedUntilMs >= sample.metrics.lcpMs, 'lcp-outside-window');
    exact(sample.support, ['navigation', 'paint', 'lcp', 'longtask', 'loaf']);
    invariant(Object.values(sample.support).every(v => typeof v === 'boolean'), 'invalid-support');
    if (!sample.support.lcp) invariant(sample.metrics.lcpMs === null, 'unsupported-lcp-timing');
    if (sample.lcp.state === 'settled') invariant(sample.support.lcp &&
      sample.lcp.observedUntilMs !== null &&
      (sample.metrics.reportReadyMs === null || sample.lcp.observedUntilMs >= sample.metrics.reportReadyMs + c.settleMs),
    'unsettled-lcp-window');
    if (sample.lcp.state === 'not-observed') invariant(sample.metrics.lcpMs === null &&
      sample.lcp.observedUntilMs === null, 'unobserved-lcp-timing');
    invariant(Array.isArray(sample.spans) && sample.spans.length <= 2000, 'invalid-spans');
    for (const span of sample.spans) {
      exact(span, ['id', 'phase', 'stepId', 'startMs', 'endMs']);
      invariant(safeId(span.id) && phases.includes(span.phase) && (span.stepId === null || stepIds.has(span.stepId)), 'invalid-span');
      invariant(finite(span.startMs) && finite(span.endMs) && span.endMs >= span.startMs, 'invalid-duration');
      invariant(span.endMs <= c.timeoutMs * (c.steps.length + 2), 'span-outside-capture');
    }
    invariant(Array.isArray(sample.steps) && sample.steps.length <= c.steps.length, 'invalid-step-results');
    sample.steps.forEach((step, index) => {
      exact(step, ['id', 'status', 'durationMs']);
      invariant(step.id === c.steps[index].id && ['complete', 'incomplete'].includes(step.status) &&
        (step.durationMs === null || finite(step.durationMs)), 'invalid-step-result');
      invariant((step.status === 'complete') === (step.durationMs !== null), 'inconsistent-step');
    });
    if (sample.status === 'complete') invariant(c.requiredVisuals.length && sample.reason === 'ready' &&
      sample.metrics.reportReadyMs !== null &&
      sample.steps.length === c.steps.length && sample.steps.every(s => s.status === 'complete'), 'inconsistent-complete');
    else invariant(sample.metrics.reportReadyMs === null, 'incomplete-readiness');
    if (sample.status === 'auth-required' || ['wrong-report', 'wrong-document', 'invalid-instrumentation'].includes(sample.reason)) {
      invariant(Object.values(sample.metrics).every(n => n === null) && !sample.spans.length &&
        sample.steps.every(s => s.durationMs === null), 'unsafe-gated-timing');
    }
    if (sample.status === 'not-instrumented') invariant(!c.requiredVisuals.length && !c.steps.length &&
      sample.reason === 'browser-only', 'instrumentation-required');
    if (sample.status === 'auth-required') invariant(sample.reason === 'auth-gate', 'inconsistent-auth');
  }
  return value;
}
export function percentile(values, p) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)];
}
export function summarize(result) {
  validateResult(result);
  return {
    completionRate: result.samples.filter(s => s.status === 'complete').length / result.samples.length,
    metrics: Object.fromEntries(metricNames.map(name => {
      const values = result.samples.map(s => s.metrics[name]).filter(n => n !== null);
      return [name, { count: values.length, p50: percentile(values, .5), p75: percentile(values, .75), values }];
    }))
  };
}
export function compare(results) {
  invariant(results.length >= 2 && results.length <= 30, 'need-two-to-thirty-results');
  results.forEach(validateResult);
  const base = results[0], baseSummary = summarize(base);
  return results.slice(1).map(candidate => {
    const summary = summarize(candidate);
    const differences = ['appId', 'environment', 'evidence'].filter(key => base[key] !== candidate[key]);
    for (const key of Object.keys(base.conditions)) {
      if (key !== 'runs' && JSON.stringify(base.conditions[key]) !== JSON.stringify(candidate.conditions[key])) differences.push(key);
    }
    return {
      baseline: base.label, candidate: candidate.label, differences,
      completionRate: { baseline: baseSummary.completionRate, candidate: summary.completionRate },
      metrics: Object.fromEntries(metricNames.map(name => {
        let reason = differences.length ? 'incompatible-conditions' : null;
        if (name === 'lcpMs' && [...base.samples, ...candidate.samples].some(s =>
          s.lcp.state !== 'settled' || s.metrics.lcpMs === null)) reason = 'incompatible-lcp-coverage';
        const a = baseSummary.metrics[name], b = summary.metrics[name];
        if (!reason && (a.count !== base.samples.length || b.count !== candidate.samples.length)) reason = 'partial-coverage';
        return [name, { baseline: a, candidate: b, deltaMs: reason ? null : b.p50 - a.p50, reason }];
      }))
    };
  });
}
