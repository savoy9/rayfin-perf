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
const nullableFinite = value => value === null || finite(value);
const close = (a, b) => Math.abs(a - b) < 0.01;
export const MAX_IDS = 100;
export const MAX_SPAN_BUDGET = 5000;
export const DEFAULT_SPAN_BUDGET = 2000;
const ids = value => Array.isArray(value) && value.length <= MAX_IDS && value.every(safeId) &&
  new Set(value).size === value.length;
export const metricNames = ['ttfbMs', 'fcpMs', 'lcpMs', 'reportReadyMs'];
export const channels = ['msedge', 'chrome', 'chromium'];
export const actions = ['click', 'select', 'type'];
// Phases are partitioned by the source that observed them; IDs never imply a source.
export const spanSources = {
  browser: ['dns', 'connect', 'request-to-response', 'response-to-dom-interactive', 'navigation-to-fcp',
    'longtask', 'long-animation-frame'],
  app: ['navigation-to-layout', 'query-wait', 'data-to-author-ready', 'custom'],
  runner: ['interaction']
};
export const phases = Object.values(spanSources).flat();
// Every reason belongs to exactly one status, so status and reason are always symmetric.
export const reasonStatus = {
  ready: 'complete',
  'browser-only': 'not-instrumented',
  deadline: 'incomplete', 'step-deadline': 'incomplete', 'no-paint': 'incomplete', 'paint-unsupported': 'incomplete',
  'auth-gate': 'auth-required',
  'wrong-report': 'failed', 'wrong-document': 'failed', 'http-error': 'failed', 'navigation-error': 'failed',
  'invalid-instrumentation': 'failed', 'visual-failed': 'failed', 'primer-failed': 'failed',
  'action-target-missing': 'failed', 'action-target-ambiguous': 'failed', 'action-not-observed': 'failed',
  'action-failed': 'failed'
};
export const statuses = ['complete', 'not-instrumented', 'incomplete', 'auth-required', 'failed'];
// Minimum export budget: browser navigation phases, layout and one interaction per step.
export const minSpanBudget = steps => 8 + steps;
const scrubbed = status => status === 'auth-required' || status === 'failed';

function validateConditions(c) {
  exact(c, ['mode', 'targetId', 'profile', 'runs', 'viewport', 'timeoutMs', 'settleMs', 'spanBudget',
    'browser', 'reportId', 'visualPool', 'requiredVisuals', 'steps']);
  invariant(['browser-only', 'instrumented'].includes(c.mode), 'invalid-mode');
  invariant(c.targetId === null || safeId(c.targetId), 'invalid-target-id');
  invariant(['cold', 'primed'].includes(c.profile), 'invalid-profile');
  invariant(Number.isInteger(c.runs) && c.runs >= 1 && c.runs <= 30, 'invalid-runs');
  exact(c.viewport, ['width', 'height']);
  invariant(Object.values(c.viewport).every(n => Number.isInteger(n) && n >= 200 && n <= 4000), 'invalid-viewport');
  invariant(Number.isInteger(c.timeoutMs) && c.timeoutMs >= 100 && c.timeoutMs <= 120000 &&
    Number.isInteger(c.settleMs) && c.settleMs >= 0 && c.settleMs < c.timeoutMs, 'invalid-window');
  exact(c.browser, ['channel', 'version']);
  invariant(channels.includes(c.browser.channel) && typeof c.browser.version === 'string' &&
    /^\d{1,5}(\.\d{1,6}){0,3}$/.test(c.browser.version), 'invalid-browser');
  invariant(ids(c.visualPool) && ids(c.requiredVisuals) &&
    c.requiredVisuals.every(id => c.visualPool.includes(id)), 'invalid-cohort');
  invariant(Array.isArray(c.steps) && c.steps.length <= 20, 'invalid-steps');
  if (c.mode === 'browser-only') {
    invariant(c.reportId === null && !c.visualPool.length && !c.requiredVisuals.length && !c.steps.length,
      'browser-only-conditions');
  } else invariant(safeId(c.reportId) && c.requiredVisuals.length, 'instrumented-conditions');
  const stepIds = new Set();
  for (const step of c.steps) {
    exact(step, ['id', 'action', 'timeoutMs', 'requiredVisuals']);
    invariant(safeId(step.id) && !stepIds.has(step.id) && actions.includes(step.action) &&
      Number.isInteger(step.timeoutMs) && step.timeoutMs >= 100 && step.timeoutMs <= c.timeoutMs &&
      ids(step.requiredVisuals) && step.requiredVisuals.length &&
      step.requiredVisuals.every(id => c.visualPool.includes(id)), 'invalid-step');
    stepIds.add(step.id);
  }
  invariant(Number.isInteger(c.spanBudget) && c.spanBudget >= minSpanBudget(c.steps.length) &&
    c.spanBudget <= MAX_SPAN_BUDGET, 'invalid-span-budget');
  return stepIds;
}

function validateLcp(sample, c) {
  const { lcp, metrics, support } = sample;
  exact(lcp, ['state', 'anchor', 'anchorMs', 'cutoffMs', 'observedUntilMs', 'windowMs']);
  invariant(['settled', 'deadline', 'unsupported', 'not-observed'].includes(lcp.state), 'invalid-lcp');
  invariant([lcp.anchorMs, lcp.cutoffMs, lcp.observedUntilMs].every(nullableFinite) &&
    lcp.windowMs === c.settleMs, 'inconsistent-lcp-window');
  invariant(lcp.observedUntilMs === null || lcp.observedUntilMs <= c.timeoutMs, 'observation-outside-deadline');
  invariant([null, 'fcp', 'report-ready'].includes(lcp.anchor), 'invalid-lcp-anchor');
  invariant((lcp.anchor === null) === (lcp.anchorMs === null) && (lcp.anchor === null) === (lcp.cutoffMs === null),
    'invalid-lcp-anchor');
  if (lcp.anchor !== null) {
    // Browser-only windows start at first contentful paint; instrumented windows at report readiness.
    invariant(lcp.anchor === (c.mode === 'browser-only' ? 'fcp' : 'report-ready') &&
      close(lcp.cutoffMs, lcp.anchorMs + lcp.windowMs), 'invalid-lcp-anchor');
    if (lcp.anchor === 'fcp') invariant(metrics.fcpMs !== null && close(lcp.anchorMs, metrics.fcpMs), 'invalid-lcp-anchor');
    if (metrics.reportReadyMs !== null) invariant(close(lcp.anchorMs, metrics.reportReadyMs), 'invalid-lcp-anchor');
  }
  if (metrics.lcpMs !== null) invariant(lcp.state === 'settled', 'unsettled-lcp-timing');
  if (lcp.state === 'settled') {
    invariant(support.lcp && lcp.anchor !== null && lcp.observedUntilMs >= lcp.cutoffMs &&
      (metrics.lcpMs === null || metrics.lcpMs <= lcp.cutoffMs), 'unsettled-lcp-window');
  }
  if (lcp.state === 'deadline') invariant(support.lcp && lcp.observedUntilMs !== null &&
    (lcp.cutoffMs === null || lcp.observedUntilMs < lcp.cutoffMs), 'invalid-lcp-deadline');
  if (lcp.state === 'unsupported') invariant(!support.lcp, 'invalid-lcp-support');
  if (lcp.state === 'not-observed') invariant(lcp.anchor === null && lcp.observedUntilMs === null, 'unobserved-lcp-timing');
}

function validateSample(sample, c, stepIds) {
  exact(sample, ['status', 'reason', 'documentCache', 'metrics', 'lcp', 'spans', 'truncatedSpans', 'steps', 'support']);
  invariant(statuses.includes(sample.status), 'invalid-status');
  invariant(Object.hasOwn(reasonStatus, sample.reason), 'invalid-reason');
  invariant(reasonStatus[sample.reason] === sample.status, 'inconsistent-reason');
  invariant(['network', 'revalidated', 'unknown'].includes(sample.documentCache), 'invalid-document-cache');
  exact(sample.support, ['navigation', 'paint', 'lcp', 'longtask', 'loaf']);
  invariant(Object.values(sample.support).every(v => typeof v === 'boolean'), 'invalid-support');
  exact(sample.metrics, metricNames);
  invariant(Object.values(sample.metrics).every(n => n === null || (finite(n) && n <= c.timeoutMs)), 'invalid-metric');
  if (!sample.support.lcp) invariant(sample.metrics.lcpMs === null, 'unsupported-lcp-timing');
  if (!sample.support.paint) invariant(sample.metrics.fcpMs === null, 'unsupported-paint-timing');
  invariant((sample.status === 'complete') === (sample.metrics.reportReadyMs !== null), 'inconsistent-readiness');
  validateLcp(sample, c);
  invariant(Number.isInteger(sample.truncatedSpans) && sample.truncatedSpans >= 0, 'invalid-truncation');
  invariant(Array.isArray(sample.spans) && sample.spans.length <= c.spanBudget, 'span-budget-exceeded');
  for (const span of sample.spans) {
    exact(span, ['source', 'id', 'phase', 'stepId', 'startMs', 'endMs']);
    invariant(Object.hasOwn(spanSources, span.source) && spanSources[span.source].includes(span.phase) &&
      safeId(span.id) && (span.stepId === null || stepIds.has(span.stepId)), 'invalid-span');
    invariant(finite(span.startMs) && finite(span.endMs) && span.endMs >= span.startMs, 'invalid-duration');
    invariant(span.endMs <= c.timeoutMs * (c.steps.length + 2), 'span-outside-capture');
    if (c.mode === 'browser-only') invariant(span.source === 'browser', 'browser-only-span');
    if (span.phase === 'interaction') invariant(span.stepId === span.id, 'invalid-interaction-span');
  }
  invariant(Array.isArray(sample.steps) && sample.steps.length <= c.steps.length, 'invalid-step-results');
  sample.steps.forEach((step, index) => {
    exact(step, ['id', 'status', 'durationMs']);
    invariant(step.id === c.steps[index].id && ['complete', 'incomplete'].includes(step.status) &&
      nullableFinite(step.durationMs) && (step.durationMs === null || step.durationMs <= c.steps[index].timeoutMs),
    'invalid-step-result');
    invariant((step.status === 'complete') === (step.durationMs !== null), 'inconsistent-step');
    const interactions = sample.spans.filter(s => s.phase === 'interaction' && s.stepId === step.id);
    invariant(step.status === 'complete' ? interactions.length === 1 &&
      close(interactions[0].endMs - interactions[0].startMs, step.durationMs) : !interactions.length,
    'step-span-mismatch');
  });
  const recorded = new Set(sample.steps.map(s => s.id));
  invariant(sample.spans.every(s => s.phase !== 'interaction' || recorded.has(s.stepId)), 'step-span-mismatch');
  const allComplete = sample.steps.every(s => s.status === 'complete');
  switch (sample.reason) {
    case 'ready':
      invariant(c.mode === 'instrumented' && sample.steps.length === c.steps.length && allComplete &&
        ['settled', 'unsupported'].includes(sample.lcp.state), 'inconsistent-complete');
      break;
    case 'browser-only':
      invariant(c.mode === 'browser-only' && ['settled', 'unsupported'].includes(sample.lcp.state) &&
        sample.lcp.anchor === 'fcp', 'inconsistent-browser-only');
      break;
    case 'no-paint': case 'paint-unsupported':
      invariant(c.mode === 'browser-only' && sample.metrics.fcpMs === null && sample.lcp.anchor === null &&
        (sample.reason === 'no-paint') === sample.support.paint, 'inconsistent-paint');
      break;
    case 'deadline':
      invariant(!sample.steps.length, 'inconsistent-deadline');
      break;
    case 'step-deadline':
      invariant(c.mode === 'instrumented' && sample.steps.length >= 1 &&
        sample.steps.slice(0, -1).every(s => s.status === 'complete') && sample.steps.at(-1).status === 'incomplete',
      'inconsistent-step-deadline');
      break;
    default:
      break;
  }
  if (scrubbed(sample.status)) {
    // Gated and failed samples carry no timing, spans or cache evidence from an unverified document.
    invariant(Object.values(sample.metrics).every(n => n === null) && !sample.spans.length &&
      sample.truncatedSpans === 0 && sample.steps.every(s => s.durationMs === null) &&
      sample.lcp.state === 'not-observed' && sample.documentCache === 'unknown', 'unsafe-gated-timing');
  }
}

export function validateResult(value) {
  exact(value, ['schema', 'version', 'appId', 'environment', 'label', 'evidence', 'conditions', 'samples']);
  invariant(value.schema === 'rayfin-pulse' && value.version === 1, 'unsupported-schema');
  invariant([value.appId, value.environment, value.label].every(safeId), 'unsafe-identifier');
  invariant(['fixture', 'local-dev', 'protected-test'].includes(value.evidence), 'invalid-evidence');
  const stepIds = validateConditions(value.conditions);
  invariant(Array.isArray(value.samples) && value.samples.length === value.conditions.runs, 'invalid-samples');
  for (const sample of value.samples) validateSample(sample, value.conditions, stepIds);
  return value;
}

const unordered = new Set(['visualPool', 'requiredVisuals']);
// Canonical form: sorted object keys and sorted unordered cohorts; step order is preserved.
export function canonical(value, key = null) {
  if (Array.isArray(value)) {
    const items = value.map(item => canonical(item));
    return unordered.has(key) ? items.sort() : items;
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(k => [k, canonical(value[k], k)]));
  }
  return value;
}
export function percentile(values, p) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)];
}
const distribution = values => ({ count: values.length, p50: percentile(values, .5), p75: percentile(values, .75), values });
const counts = values => values.reduce((acc, v) => { acc[v] = (acc[v] ?? 0) + 1; return acc; }, {});
export function summarize(result) {
  validateResult(result);
  const n = result.samples.length, c = result.conditions;
  const captured = result.samples.filter(s => ['complete', 'not-instrumented'].includes(s.status)).length;
  return {
    mode: c.mode, samples: n,
    // Capture means the declared observation finished; only instrumented runs measure report readiness.
    captureRate: captured / n,
    readyRate: c.mode === 'instrumented' ? result.samples.filter(s => s.status === 'complete').length / n : null,
    statusCounts: counts(result.samples.map(s => s.status)),
    reasonCounts: counts(result.samples.map(s => s.reason)),
    truncatedSamples: result.samples.filter(s => s.truncatedSpans > 0).length,
    metrics: Object.fromEntries(metricNames.map(name =>
      [name, distribution(result.samples.map(s => s.metrics[name]).filter(v => v !== null))])),
    steps: Object.fromEntries(c.steps.map(step => [step.id, distribution(result.samples
      .map(s => s.steps.find(r => r.id === step.id)?.durationMs ?? null).filter(v => v !== null))]))
  };
}
export function comparability(base, candidate) {
  const differences = ['appId', 'environment', 'evidence'].filter(key => base[key] !== candidate[key]);
  const a = canonical(base.conditions), b = canonical(candidate.conditions);
  for (const key of Object.keys(a)) {
    if (key !== 'runs' && JSON.stringify(a[key]) !== JSON.stringify(b[key])) differences.push(key);
  }
  const blocker = base.conditions.targetId === null || candidate.conditions.targetId === null ? 'unidentified-target' :
    differences.length ? 'incompatible-conditions' : null;
  return { differences, blocker };
}
export function compare(results) {
  invariant(Array.isArray(results) && results.length >= 2 && results.length <= 30, 'need-two-to-thirty-results');
  results.forEach(validateResult);
  const base = results[0], baseSummary = summarize(base);
  const coverageReason = (a, b, nA, nB) => a.count !== nA || b.count !== nB ? 'partial-coverage' : null;
  return results.slice(1).map(candidate => {
    const summary = summarize(candidate);
    const { differences, blocker } = comparability(base, candidate);
    const rate = name => ({ baseline: baseSummary[name], candidate: summary[name],
      deltaPoints: blocker || baseSummary[name] === null || summary[name] === null ? null :
        (summary[name] - baseSummary[name]) * 100 });
    const delta = (a, b, reason) => ({ baseline: a, candidate: b, deltaMs: reason ? null : b.p50 - a.p50, reason });
    return {
      baseline: base.label, candidate: candidate.label, differences, blocker,
      captureRate: rate('captureRate'), readyRate: rate('readyRate'),
      statusCounts: { baseline: baseSummary.statusCounts, candidate: summary.statusCounts },
      reasonCounts: { baseline: baseSummary.reasonCounts, candidate: summary.reasonCounts },
      metrics: Object.fromEntries(metricNames.map(name => {
        const a = baseSummary.metrics[name], b = summary.metrics[name];
        let reason = blocker;
        if (!reason && name === 'lcpMs' && [...base.samples, ...candidate.samples].some(s =>
          s.lcp.state !== 'settled' || s.metrics.lcpMs === null)) reason = 'incompatible-lcp-coverage';
        reason ??= coverageReason(a, b, base.samples.length, candidate.samples.length);
        return [name, delta(a, b, reason)];
      })),
      steps: Object.fromEntries(base.conditions.steps.map(step => {
        const a = baseSummary.steps[step.id], b = summary.steps[step.id] ?? distribution([]);
        const reason = blocker ?? coverageReason(a, b, base.samples.length, candidate.samples.length);
        return [step.id, delta(a, b, reason)];
      }))
    };
  });
}
