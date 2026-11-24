import { validateResult, summarize, compare, metricNames, MAX_RESULT_BYTES } from './schema.js';
let results = [], mode = 'overview', selected = 0, selectedSample = null;
const content = document.querySelector('#content'), error = document.querySelector('#error');
const SVG = 'http://www.w3.org/2000/svg';
const node = (tag, text, parent = content, className) => {
  const e = document.createElement(tag); if (text !== null) e.textContent = text;
  if (className) e.className = className; parent.append(e); return e;
};
const ms = n => n === null || n === undefined ? 'n/a' : `${n.toFixed(1)} ms`;
const pct = n => n === null ? 'n/a' : `${(n * 100).toFixed(0)}%`;
const counts = o => Object.entries(o).map(([k, v]) => `${k} ${v}`).join(', ') || 'none';
function select(label, options, value, change) {
  const holder = node('label', `${label} `), control = node('select', null, holder);
  options.forEach(([text, id]) => { const o = node('option', text, control); o.value = id; });
  control.value = value;
  control.onchange = () => change(Number(control.value));
}
// Lower median of report-ready samples; otherwise the first sample, labelled as a fallback.
function representative(result) {
  const ready = result.samples.map((s, i) => [s.metrics.reportReadyMs, i]).filter(([n]) => n !== null).sort((a, b) => a[0] - b[0]);
  return ready.length ? { index: ready[Math.ceil(ready.length / 2) - 1][1], label: `lower median of ${ready.length} report-ready samples` } :
    { index: 0, label: 'fallback: first sample (no report-ready samples)' };
}
function svgEl(svg, tag, attrs, text) {
  const e = document.createElementNS(SVG, tag);
  Object.entries(attrs).forEach(([k, v]) => e.setAttribute(k, v));
  if (text) e.textContent = text; svg.append(e); return e;
}
function strip(values, baseValues, max, name) {
  const svg = document.createElementNS(SVG, 'svg');
  svg.setAttribute('viewBox', '0 0 240 50'); svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', `${name} samples on a shared scale up to ${ms(max)}`);
  const dot = (v, i, cls, row) => {
    const c = svgEl(svg, 'circle', { cx: 5 + v / max * 230, cy: row + (i % 2) * 6, r: 3, class: cls });
    const t = document.createElementNS(SVG, 'title'); t.textContent = ms(v); c.append(t);
  };
  baseValues.forEach((v, i) => dot(v, i, 'base-dot', 10));
  values.forEach((v, i) => dot(v, i, 'dot', 32));
  return svg;
}
function overview(result, summary, base, c) {
  if (c?.blocker) node('p', c.blocker === 'unidentified-target' ?
    'Target not identified (bench default): completion and timing deltas are withheld.' :
    `Different conditions (${c.differences.join(', ')}): completion and timing deltas are withheld.`, content, 'banner');
  const cards = node('div', null, content, 'cards');
  const rate = (title, name) => {
    const card = node('article', null, cards);
    node('h3', title, card); node('strong', pct(summary[name]), card);
    if (c) node('p', c[name].deltaPoints === null ? `Baseline ${pct(c[name].baseline)}; delta withheld` :
      `Baseline ${pct(c[name].baseline)}; ${c[name].deltaPoints.toFixed(0)} points`, card);
  };
  rate('Capture rate', 'captureRate');
  if (result.conditions.mode === 'instrumented') rate('Report-ready rate', 'readyRate');
  else node('p', 'Browser-only capture: report readiness is not measured.', node('article', null, cards));
  const status = node('article', null, cards);
  node('h3', 'Statuses / reasons', status);
  node('p', `Statuses: ${counts(summary.statusCounts)}`, status);
  node('p', `Reasons: ${counts(summary.reasonCounts)}`, status);
  if (summary.truncatedSamples) node('p', `${summary.truncatedSamples} samples hit the span budget`, status);
  const baseSummary = base ? summarize(base) : null;
  for (const name of metricNames) {
    const m = summary.metrics[name], b = baseSummary?.metrics[name];
    const card = node('article', null, cards);
    node('h3', name, card); node('strong', ms(m.p50), card);
    node('p', `p75 ${ms(m.p75)} | coverage ${m.count}/${result.samples.length}`, card);
    if (c) node('p', c.metrics[name].reason ? `Delta withheld: ${c.metrics[name].reason}` : `Delta ${ms(c.metrics[name].deltaMs)}`, card);
    if (name === 'lcpMs') node('p', summary.lcpWindow.limited ?
      `Window-limited: largest paint within ${ms(summary.lcpWindow.windowMs)} after FCP; later visuals may render after it` :
      `Settled ${ms(summary.lcpWindow.windowMs)} after report-ready`, card);
    const max = Math.max(1, ...m.values, ...(b?.values ?? []));
    card.append(strip(m.values, b?.values ?? [], max, name));
  }
  // Ordered union of baseline and candidate steps; a missing side is explicit and its delta withheld.
  const stepIds = c ? Object.keys(c.steps) : result.conditions.steps.map(s => s.id);
  if (stepIds.length) {
    node('h3', 'Declared steps (input dispatch to report ready)');
    const table = node('table'), head = node('tr', null, table);
    ['Step', 'Action', 'p50', 'p75', 'Coverage', ...(c ? ['Baseline p50', 'Delta'] : [])].forEach(x => node('th', x, head));
    for (const id of stepIds) {
      const declared = result.conditions.steps.find(s => s.id === id) ?? base?.conditions.steps.find(s => s.id === id);
      const s = summary.steps[id] ?? null, row = node('tr', null, table);
      const cells = [id, declared.action, s ? ms(s.p50) : 'missing', s ? ms(s.p75) : 'missing',
        s ? `${s.count}/${result.samples.length}` : 'not in this run'];
      if (c) {
        const d = c.steps[id];
        cells.push(d.baseline ? ms(d.baseline.p50) : 'missing', d.reason ? `withheld: ${d.reason}` : ms(d.deltaMs));
      }
      cells.forEach(x => node('td', x, row));
    }
  }
  if (c) {
    const details = node('details');
    node('summary', c.differences.length ? 'Condition/cohort differences' : 'Recorded conditions match (observational, not causal)', details);
    node('pre', JSON.stringify({ differences: c.differences, baseline: base.conditions, candidate: result.conditions }, null, 2), details);
  }
  const table = node('table'), head = node('tr', null, table);
  ['Sample', 'Status', 'Reason', 'Report ready', 'LCP'].forEach(x => node('th', x, head));
  result.samples.forEach((s, i) => {
    const row = node('tr', null, table);
    [i + 1, s.status, s.reason, ms(s.metrics.reportReadyMs),
      `${s.lcp.state}${s.lcp.anchor ? ` (anchor ${s.lcp.anchor}, window ${ms(s.lcp.windowMs)})` : ''}`].forEach(x => node('td', x, row));
  });
}
// Lanes are keyed by observed identity plus occurrence, so repeated intervals get their own lane
// and baseline-only intervals are shown rather than matched against an unrelated first interval.
function lanes(spans) {
  const seen = new Map();
  return spans.map(s => {
    const base = `${s.source}|${s.stepId ?? 'load'}|${s.id}|${s.phase}`;
    const n = (seen.get(base) ?? 0) + 1; seen.set(base, n);
    return [`${base}|${n}`, s];
  });
}
function trace(result, base) {
  const rep = representative(result);
  selectedSample ??= rep.index;
  select(`Sample (initially ${rep.label})`, result.samples.map((s, i) => [`${i + 1}: ${s.status}`, i]), selectedSample, i => { selectedSample = i; render(); });
  const sample = result.samples[selectedSample];
  const baseRep = base ? representative(base) : null;
  const ghost = baseRep ? base.samples[baseRep.index].spans : [];
  if (baseRep) node('p', `Outline: baseline sample (${baseRep.label}); observed timeline only, not a causal comparison.`);
  node('p', 'Bars are observed boundaries: query-wait ends at data commit; author-ready follows two rendering opportunities, not verified paint. Browser and app intervals are separate lanes. No critical path is inferred.');
  node('p', `Browser timing support: ${Object.entries(sample.support).map(([k, v]) => `${k}=${v}`).join(', ')}. Absent intervals were not measured.`);
  if (sample.truncatedSpans) node('p', `${sample.truncatedSpans} spans dropped by the span budget.`);
  const mine = new Map(lanes(sample.spans)), theirs = new Map(lanes(ghost));
  const keys = [...new Set([...mine.keys(), ...theirs.keys()])];
  const max = Math.max(1, ...[...sample.spans, ...ghost].map(s => s.endMs));
  const width = 1000, rowHeight = 30, left = 330, plot = 640;
  const svg = document.createElementNS(SVG, 'svg');
  svg.setAttribute('viewBox', `0 0 ${width} ${(keys.length + 2) * rowHeight}`); svg.setAttribute('class', 'gantt');
  for (let i = 0; i <= 4; i++) svgEl(svg, 'text', { x: left + i * plot / 4, y: 18 }, ms(max * i / 4));
  const box = (t, y) => ({ x: left + t.startMs / max * plot, y, width: Math.max(.5, (t.endMs - t.startMs) / max * plot), height: 20 });
  keys.forEach((key, i) => {
    const y = (i + 1) * rowHeight, s = mine.get(key), b = theirs.get(key);
    const [source, stepId, id, phase, n] = key.split('|');
    const only = !s ? ' (baseline only)' : !b && base ? ' (candidate only)' : '';
    svgEl(svg, 'text', { x: 0, y: y + 14 }, `${source} / ${stepId} / ${id} / ${phase}${n > 1 ? ` #${n}` : ''}${only}`);
    if (b) svgEl(svg, 'rect', { ...box(b, y), class: 'ghost' });
    if (s) {
      const rect = svgEl(svg, 'rect', { ...box(s, y), class: `duration ${source}` });
      const t = document.createElementNS(SVG, 'title'); t.textContent = `${ms(s.startMs)} - ${ms(s.endMs)} (${ms(s.endMs - s.startMs)})`; rect.append(t);
    }
  });
  content.append(svg);
}
function render() {
  content.replaceChildren(); error.textContent = '';
  if (!results.length) { node('p', 'Import one or more Rayfin Pulse v1 files.'); return; }
  select('Candidate', results.map((r, i) => [r.label, i]), selected, i => { selected = i; selectedSample = null; render(); });
  const result = results[selected], summary = summarize(result);
  const base = selected > 0 ? results[0] : null;
  const c = base ? compare([base, result])[0] : null;
  node('h2', `${result.label} / ${result.conditions.mode} / ${result.conditions.profile}`);
  node('p', `${result.evidence} | ${result.samples.length} samples | capture ${pct(summary.captureRate)}` +
    (summary.readyRate === null ? ' | report readiness not measured' : ` | report ready ${pct(summary.readyRate)}`));
  if (mode === 'overview') overview(result, summary, base, c); else trace(result, base);
}
document.querySelector('#overview').onclick = () => { mode = 'overview'; render(); };
document.querySelector('#trace').onclick = () => { mode = 'trace'; render(); };
document.querySelector('#files').onchange = async event => {
  try {
    const files = [...event.target.files]; if (files.length > 30) throw new Error('too-many-files');
    const loaded = await Promise.all(files.map(async f => {
      if (f.size > MAX_RESULT_BYTES) throw new Error('file-too-large');
      return validateResult(JSON.parse(await f.text()));
    }));
    results = loaded; selected = 0; selectedSample = null; render();
  } catch { error.textContent = 'Invalid or incompatible result file; nothing imported.'; }
};
try {
  const response = await fetch(new URL('./results.json', import.meta.url)); if (!response.ok) throw new Error('load-failed');
  results = (await response.json()).map(validateResult); render();
} catch { error.textContent = 'Could not load local results.'; }
