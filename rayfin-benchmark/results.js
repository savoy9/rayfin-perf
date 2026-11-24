export const schema = 'rayfin-first-load';
export const metrics = [
  ['TTFB', 'ttfbMs'], ['FCP', 'fcpMs'], ['LCP', 'lcpMs'],
  ['All required visuals ready', 'allRequiredReadyMs'], ['LCP observed until', 'lcpObservedUntilMs']
];

const isObject = value => !!value && typeof value === 'object' && !Array.isArray(value);
const isTime = value => value === null || (Number.isFinite(value) && value >= 0);
const isId = value => typeof value === 'string' && value.trim().length > 0;
const fail = reason => { throw new Error(`Invalid benchmark result: ${reason}.`); };
const preceding = (previous, next) => previous === null || next === null || previous <= next;
const keys = value => isObject(value) ? Object.keys(value).sort() : [];
const canonical = value => Array.isArray(value) ? value.map(canonical) : isObject(value)
  ? Object.fromEntries(keys(value).map(key => [key, canonical(value[key])])) : value;
const same = (left, right) => JSON.stringify(canonical(left)) === JSON.stringify(canonical(right));
const statuses = ['success', 'auth-required', 'timeout', 'failure'];
const idList = values => Array.isArray(values) && values.every(isId) && new Set(values).size === values.length;
const sameIds = (left, right) => same([...left].sort(), [...right].sort());

function validateCohort(run, required) {
  const policy = run.conditions.visualPolicy;
  if (!policy) {
    if (run.cohort !== undefined) fail('cohort has no visual policy');
    return;
  }
  if (!['initial-viewport', 'explicit', 'in-viewport'].includes(policy.default) ||
      ![policy.declared, policy.include, policy.exclude].every(idList) ||
      policy.exclude.some(id => !policy.declared.includes(id) || policy.include.includes(id))) {
    fail('invalid visual policy');
  }
  const declared = [...new Set([...policy.declared, ...policy.include])];
  const candidates = declared.filter(id => !policy.exclude.includes(id));
  if (!candidates.length) fail('visual policy declares no candidates');
  if (policy.default !== 'initial-viewport') {
    if (run.cohort != null || !sameIds(candidates, required)) fail('required IDs contradict the visual policy');
    if (policy.default === 'in-viewport' && run.visuals.some(visual =>
      visual.state === 'ready' && visual.inViewport !== true && !policy.include.includes(visual.id))) {
      fail('legacy readiness contradicts the viewport policy');
    }
    return;
  }
  if (!run.cohort) {
    if (required.length || run.status === 'success') fail('required IDs lack initial viewport evidence');
    return;
  }
  const { atMs, visuals } = run.cohort;
  if (!isTime(atMs) || atMs === null || !preceding(atMs, run.conditions.timeoutMs) || !preceding(atMs, run.timings.lcpObservedUntilMs) ||
      run.timings.lcpObservedUntilMs === null || !Array.isArray(visuals) ||
      visuals.some(visual => typeof visual?.inViewport !== 'boolean') ||
      !idList(visuals.map(visual => visual.id)) || !sameIds(visuals.map(visual => visual.id), declared)) {
    fail('invalid initial viewport evidence');
  }
  if (!sameIds(required, visuals.filter(visual => candidates.includes(visual.id) &&
      (visual.inViewport || policy.include.includes(visual.id)))
    .map(visual => visual.id))) fail('required IDs contradict the initial viewport evidence');
}

function validateSample(run) {
  if (run?.schema !== schema || run.version !== 1) {
    throw new Error('Expected a Rayfin first-load JSON file, version 1.');
  }
  if (!isId(run.label) || !['fixture', 'protected-test'].includes(run.evidence) ||
      !isObject(run.conditions)) fail('invalid label, evidence, or conditions');
  const required = run.conditions.requiredVisuals;
  if (!idList(required) || (!required.length && run.conditions.visualPolicy?.default !== 'initial-viewport') ||
      !Array.isArray(run.visuals) || run.visuals.length !== required.length ||
      new Set(run.visuals.map(visual => visual?.id)).size !== required.length ||
      !run.visuals.every(visual => required.includes(visual?.id))) fail('visual observations do not match the required IDs');
  if (!metrics.every(([, key]) => isTime(run.timings?.[key]))) fail('invalid browser timing');
  validateCohort(run, required);
  const { ttfbMs, fcpMs, lcpMs, allRequiredReadyMs, lcpObservedUntilMs } = run.timings;
  const { timeoutMs, postReadyObservationMs: settleMs } = run.conditions;
  const observation = run.lcpObservation;
  if ((Object.hasOwn(run, 'cohort') || observation !== undefined) &&
      (!Number.isInteger(timeoutMs) || timeoutMs < 250 || timeoutMs > 600000 ||
        !Number.isInteger(settleMs) || settleMs < 0 || settleMs >= timeoutMs ||
        ![null, 'settled', 'deadline', 'stopped'].includes(observation) ||
        (observation === null) !== (lcpObservedUntilMs === null) ||
        lcpObservedUntilMs > timeoutMs ||
        (observation === 'stopped' && run.status === 'success') ||
        (observation === 'settled' && run.status !== 'success'))) fail('invalid LCP observation window');
  if (!preceding(ttfbMs, fcpMs) || !preceding(ttfbMs, lcpMs) || !preceding(fcpMs, lcpMs) ||
      [ttfbMs, fcpMs, lcpMs, allRequiredReadyMs].some(time => time !== null &&
        (lcpObservedUntilMs === null || time > lcpObservedUntilMs))) fail('browser timings are out of order');
  if (!run.visuals.every(visual => ['ready', 'missing', 'failed'].includes(visual.state) &&
      isTime(visual.atMs) && (visual.atMs === null) === (visual.state === 'missing') &&
      (visual.atMs === null || (lcpObservedUntilMs !== null && visual.atMs <= lcpObservedUntilMs)) &&
      (visual.dataCommittedMs === undefined || isTime(visual.dataCommittedMs) &&
        (visual.dataCommittedMs === null || (lcpObservedUntilMs !== null &&
          visual.dataCommittedMs <= lcpObservedUntilMs && preceding(visual.dataCommittedMs, visual.atMs)))))) {
    fail('invalid visual observation');
  }
  if (!statuses.includes(run.status)) fail('unknown status');
  const allReady = run.visuals.every(visual => visual.state === 'ready');
  if (run.status === 'success') {
    if (!required.length || !allReady || run.reason !== null || run.authLayer !== null ||
        allRequiredReadyMs !== Math.max(...run.visuals.map(visual => visual.atMs)) ||
        !Number.isInteger(run.httpStatus) || run.httpStatus < 200 || run.httpStatus >= 400) {
      fail('success contradicts the readiness or navigation observations');
    }
    const settled = lcpObservedUntilMs >= allRequiredReadyMs + settleMs;
    if ((Number.isFinite(timeoutMs) && allRequiredReadyMs > timeoutMs) ||
        (Number.isFinite(settleMs) && settled !== (observation !== 'deadline'))) {
      fail('success contradicts the LCP observation window');
    }
  } else if (!isId(run.reason) || allRequiredReadyMs !== null) {
    fail('incomplete run has a success headline or lacks a reason');
  }
  if (run.status === 'auth-required') {
    if (run.cohort != null || !['host', 'app', 'identity', 'unknown'].includes(run.authLayer) ||
        metrics.some(([, key]) => run.timings[key] !== null) ||
        run.visuals.some(visual => visual.state !== 'missing' || visual.dataCommittedMs != null)) {
      fail('a sign-in run cannot contain measurements');
    }
  } else if (run.authLayer !== null) {
    fail('unexpected sign-in layer');
  }
  return run;
}

function distribution(values) {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  const rank = p => sorted[Math.ceil(sorted.length * p) - 1] ?? null;
  return { count: sorted.length, p50: rank(0.5), p75: rank(0.75) };
}

function coverageOf(sample) {
  if (sample.lcpObservation === 'settled' || sample.lcpObservation === 'deadline') return sample.lcpObservation;
  // Older success files could only finish after settling, if they declared the window.
  return sample.lcpObservation === undefined && Number.isInteger(sample.conditions.postReadyObservationMs) &&
    sample.conditions.postReadyObservationMs >= 0 ? 'settled' : 'unknown';
}

function summarize(samples) {
  const valid = samples.filter(sample => sample.status === 'success');
  const total = samples.length;
  const complete = valid.length;
  const cohorts = cohortCounts(valid);
  const lcpCoverage = Object.fromEntries(['settled', 'deadline', 'unknown'].map(kind => {
    const covered = valid.filter(sample => coverageOf(sample) === kind);
    return [kind, { samples: covered.length, candidates: distribution(covered.map(sample => sample.timings.lcpMs)),
      cutoffs: distribution(covered.map(sample => sample.timings.lcpObservedUntilMs)) }];
  }));
  return { total, complete, cohorts, lcpCoverage,
    outcomes: Object.fromEntries(statuses.map(status => [status, samples.filter(sample => sample.status === status).length])),
    metrics: Object.fromEntries(metrics.map(([, key]) => [key, key === 'lcpMs' ? lcpCoverage.settled.candidates :
      distribution(key === 'allRequiredReadyMs' && cohorts.length > 1 ? [] : valid.map(sample => sample.timings[key]))]))
  };
}

function cohortCounts(samples) {
  const counts = new Map();
  for (const sample of samples) {
    const ids = [...sample.conditions.requiredVisuals].sort();
    const key = JSON.stringify(ids);
    const row = counts.get(key) ?? { ids, count: 0 };
    row.count++;
    counts.set(key, row);
  }
  return [...counts.values()];
}

const suiteStatus = ({ total, complete }) => complete === total ? 'success' : complete ? 'partial' : 'incomplete';
function common({ observedViewport, requiredVisuals, ...conditions }) {
  return conditions.visualPolicy?.default === 'initial-viewport' ? conditions : { ...conditions, requiredVisuals };
}

export function createSuite(samples) {
  const [{ label, evidence, recordedAt, conditions }] = samples;
  const summary = summarize(samples);
  return validateResult({ schema, version: 2, label, evidence, recordedAt, conditions: common(conditions),
    status: suiteStatus(summary), summary, samples });
}

export function validateResult(result) {
  if (result?.schema === schema && result.version === 2) {
    if (!Array.isArray(result.samples) || !result.samples.length || result.samples.length > 30 ||
        !isObject(result.conditions) || result.conditions.httpCache !== 'cleared-before-open') {
      fail('invalid suite sample count or cache protocol');
    }
    for (const sample of result.samples) {
      validateSample(sample);
      if (sample.label !== result.label || sample.evidence !== result.evidence ||
          !same(common(sample.conditions), result.conditions)) fail('samples contradict the suite conditions');
    }
    const summary = summarize(result.samples);
    if (!Object.hasOwn(result.summary ?? {}, 'lcpCoverage')) {
      // Validate legacy summaries in their original shape, but never reuse their pooled LCP for comparison.
      delete summary.lcpCoverage;
      summary.metrics.lcpMs = distribution(result.samples.filter(sample => sample.status === 'success')
        .map(sample => sample.timings.lcpMs));
    }
    if (result.summary?.cohorts === undefined && result.conditions.visualPolicy?.default !== 'initial-viewport' &&
        result.samples.every(sample => !Object.hasOwn(sample, 'cohort'))) delete summary.cohorts;
    if (!same(summary, result.summary) || result.status !== suiteStatus(summary)) {
      fail('suite counts, percentiles, or status contradict the samples');
    }
    return result;
  }
  if (result?.schema !== schema || result.version !== 1) {
    throw new Error('Expected a Rayfin first-load JSON file, version 1 or 2.');
  }
  return validateSample(result);
}

const samplesOf = run => run ? run.samples ?? [run] : [];

function observedViewports(samples) {
  const counts = new Map();
  for (const { conditions: { observedViewport: viewport } } of samples) {
    const width = Number.isInteger(viewport?.width) && viewport.width > 0 ? viewport.width : null;
    const height = Number.isInteger(viewport?.height) && viewport.height > 0 ? viewport.height : null;
    const key = `${width}:${height}`;
    const row = counts.get(key) ?? { width, height, count: 0 };
    row.count++;
    counts.set(key, row);
  }
  return [...counts.values()].sort((a, b) => (a.width ?? 0) - (b.width ?? 0) ||
    (a.height ?? 0) - (b.height ?? 0));
}

export function compareResults(baseline, candidate) {
  const runs = [baseline, candidate].map(run => run == null ? null : validateResult(run));
  const summaries = runs.map(run => run ? summarize(samplesOf(run)) : null);
  const typesComparable = runs.every((run, index) => summaries[index]?.complete > 0 && run.evidence === runs[0]?.evidence);
  const cohortMismatch = typesComparable && (summaries.some(summary => summary.cohorts.length !== 1) ||
    !sameIds(summaries[0].cohorts[0].ids, summaries[1].cohorts[0].ids));
  const suites = runs.some(run => run?.version === 2);
  const settle = runs[0]?.conditions.postReadyObservationMs;
  const sameLcpProtocol = Number.isInteger(settle) && settle >= 0 && settle === runs[1]?.conditions.postReadyObservationMs;
  const settledOnBoth = summaries.every(summary => summary?.lcpCoverage.settled.samples > 0);
  const fullySettled = settledOnBoth && summaries.every(summary => summary.lcpCoverage.settled.samples === summary.complete);
  const cohortReason = cohortMismatch ? 'different-required-cohorts' : null;
  const lcpReason = typesComparable && (!sameLcpProtocol || !settledOnBoth) ? 'incompatible-lcp-coverage' : null;
  const row = (label, values, deltaReason = null) => ({ label, values,
    delta: typesComparable && !deltaReason && values.every(value => value !== null) ? values[1] - values[0] : null,
    deltaReason });
  const conditionKeys = new Set(runs.flatMap(run => keys(run?.conditions)));
  if (runs.some(Boolean)) conditionKeys.add('observedViewport');
  const conditions = [...conditionKeys].sort().map(key => {
    if (key === 'observedViewport') {
      const values = runs.map(run => run ? observedViewports(samplesOf(run)) : undefined);
      const proportions = values.map((rows, i) => rows?.map(({ count, ...size }) =>
        ({ ...size, share: count / summaries[i].total })));
      return { key, values, different: runs.every(Boolean) && !same(...proportions) };
    }
    const values = runs.map(run => run ? Object.hasOwn(run.conditions, key) ? canonical(run.conditions[key]) : undefined : undefined);
    return { key, values, different: runs.every(Boolean) && JSON.stringify(values[0]) !== JSON.stringify(values[1]) };
  });
  const visuals = [...new Set(runs.flatMap(run => samplesOf(run).flatMap(sample => sample.conditions.requiredVisuals)))].map(id => {
    const observations = runs.map(run => suites ? null : run?.visuals.find(visual => visual.id === id) ?? null);
    if (suites) return { ...row(`${id} (p50)`, runs.map((run, i) => summaries[i]?.cohorts.length !== 1
      ? null : distribution(samplesOf(run)
      .filter(sample => sample.status === 'success')
      .map(sample => sample.visuals.find(visual => visual.id === id)?.atMs)).p50), cohortReason), observations: null };
    return { ...row(id, observations.map(visual => visual?.state === 'ready' ? visual.atMs : null), cohortReason), observations };
  });
  const metricRows = metrics.flatMap(([label, key]) => {
    const reason = key === 'allRequiredReadyMs' ? cohortReason : key === 'lcpMs' ? lcpReason
      : key === 'lcpObservedUntilMs' && typesComparable && (!sameLcpProtocol || !fullySettled) ? 'incompatible-lcp-coverage' : null;
    return suites
      ? ['p50', 'p75'].map(rank => row(`${label} (${rank})`, summaries.map(summary => summary?.metrics[key][rank] ?? null), reason))
      : [row(label, runs.map(run => run?.timings[key] ?? null), reason)];
  });
  const comparable = metricRows.some(metric => metric.delta !== null) || visuals.some(visual => visual.delta !== null);
  return { version: 1, comparable, cohortMismatch, conditions, visuals,
    waterfalls: runs.map(run => samplesOf(run).map(({ status, reason, timings, visuals, cohort, lcpObservation }, i) => ({
      sample: i + 1, status, reason, timings, cohort: cohort ?? null, lcpObservation: lcpObservation ?? null,
      visuals: visuals.map(visual => ({
        id: visual.id, state: visual.state, dataMs: visual.dataCommittedMs ?? null,
        renderMs: visual.state === 'ready' ? visual.atMs : null,
        failedMs: visual.state === 'failed' ? visual.atMs : null
      }))
    }))),
    runs: runs.map((run, i) => run ? { label: run.label, evidence: run.evidence, status: run.status, ...summaries[i] } : null),
    metrics: metricRows };
}
