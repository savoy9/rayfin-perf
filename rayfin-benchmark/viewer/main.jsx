import { useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { compareResults, validateResult } from '../results.js';
import './viewer.css';

const ms = value => value == null ? 'Not measured' : `${value.toFixed(1)} ms`;
const delta = value => value === null ? '—' : `${value > 0 ? '+' : ''}${ms(value)}`;

function FileInput({ id, label, onResult }) {
  const generation = useRef(0);
  async function onChange(event) {
    const current = ++generation.current;
    const [file] = event.target.files;
    onResult({ run: null });
    if (!file) return;
    try {
      if (file.size > 1024 * 1024) throw new Error('The file exceeds 1 MB.');
      const run = validateResult(JSON.parse(await file.text()));
      if (current === generation.current) onResult({ run });
    } catch (error) {
      if (current === generation.current) {
        onResult({ run: null, error: error instanceof SyntaxError ? 'Invalid JSON.' : error.message });
      }
    }
  }
  return <label>{label}<input id={id} type="file" accept=".json,application/json" onChange={onChange} /></label>;
}

function Table({ title, headings, rows }) {
  return <div className="table-scroll"><table>
    <caption>{title}</caption>
    <thead><tr>{headings.map((heading, i) => <th key={i} scope="col">{heading}</th>)}</tr></thead>
    <tbody>{rows.map(({ values: [label, ...values], different }) =>
      <tr key={label} data-different={different ? '' : undefined}>
        <th scope="row">{label}</th>{values.map((value, i) => <td key={i}>{value}</td>)}
      </tr>)}</tbody>
  </table></div>;
}

function Waterfall({ title, samples }) {
  const [sampleIndex, setSample] = useState(0);
  const sample = samples[Math.min(sampleIndex, samples.length - 1)];
  if (!sample) return null;
  const { ttfbMs, fcpMs, lcpMs, allRequiredReadyMs, lcpObservedUntilMs } = sample.timings;
  const domain = Math.max(1, lcpObservedUntilMs ?? 0);
  const marker = (time, y, color, width = 4) => time === null ? null
    : <rect x={8 + 584 * time / domain - width / 2} y={y} width={width} height="12" rx="2" fill={color} />;
  return <section aria-label={`${title} waterfall`}>
    <h2>{title} waterfall</h2>
    <label>Sample <select value={sample.sample - 1} onChange={event => setSample(Number(event.target.value))}>
      {samples.map(item => <option key={item.sample} value={item.sample - 1}>{item.sample} — {item.status}</option>)}
    </select></label>
    <p>{sample.status}{sample.reason ? `: ${sample.reason}` : ''}. Scale: 0 to {ms(lcpObservedUntilMs)}.</p>
    {sample.status === 'success' && sample.lcpObservation === 'deadline' &&
      <p>LCP observation ended at the deadline before the requested settle window elapsed.</p>}
    <svg viewBox={`0 0 600 ${24 + sample.visuals.length * 22}`} width="600" role="img"
      aria-label="Browser and visual milestones; exact values follow in the tables">
      {marker(ttfbMs, 1, '#7070bd')}{marker(fcpMs, 1, '#aa559e')}{marker(lcpMs, 1, '#5a398d')}
      {marker(allRequiredReadyMs, 1, '#15825d')}
      {sample.visuals.map(({ id, dataMs, renderMs, failedMs }, i) => {
        const y = 23 + i * 22;
        return <g key={id}>{marker(dataMs, y, '#2466ba')}{marker(renderMs, y, '#15825d')}{marker(failedMs, y, '#bb453c')}</g>;
      })}
    </svg>
    <p>Blue: data committed · Green: author reported render ready · Red: failed</p>
    <Table title="Browser milestones" headings={['Observation', 'From navigation']}
      rows={[['TTFB', ttfbMs], ['FCP', fcpMs], ['LCP', lcpMs], ['All required visuals ready', allRequiredReadyMs]]
        .map(([name, value]) => ({ values: [name, ms(value)] }))} />
    <Table title="Per-visual observations" headings={['Visual', 'Data committed', 'Render ready', 'Failed', 'State']}
      rows={sample.visuals.map(visual => ({
        values: [visual.id, ms(visual.dataMs), ms(visual.renderMs), ms(visual.failedMs), visual.state]
      }))} />
  </section>;
}

function App() {
  const [baseline, setBaseline] = useState({ run: null });
  const [candidate, setCandidate] = useState({ run: null });
  const slots = [baseline, candidate];
  const names = ['Baseline', 'Comparison'];
  const result = compareResults(baseline.run, candidate.run);
  const selected = result.runs.some(Boolean);
  const changed = result.conditions.filter(row => row.different).length;
  const headings = ['Measure', ...names.map((name, i) => `${name}: ${result.runs[i]?.label ?? 'not loaded'}`)];
  const row = (label, value) => ({ values: [label, ...result.runs.map((run, i) => run ? value(run, i) : '—')] });
  const notices = slots.flatMap((slot, i) => slot.error ? [`${names[i]}: ${slot.error}`] : []);
  if (result.runs.some(run => run?.evidence === 'fixture')) notices.push('Fixture results are not evidence about a protected app.');
  if (result.runs.every(Boolean) && !result.comparable) notices.push('Deltas are hidden without comparable completed measurements.');
  if (result.cohortMismatch || result.runs.some(run => run?.cohorts.length > 1)) {
    notices.push('Required visual cohorts differ; readiness deltas are withheld.');
  }
  if (result.metrics.some(row => row.label.startsWith('LCP') && !row.label.startsWith('LCP observed') &&
      row.deltaReason === 'incompatible-lcp-coverage')) {
    notices.push('LCP delta is unavailable without comparable settled coverage.');
  }
  if (changed) notices.push(`${changed} conditions differ; deltas do not identify the cause.`);
  return <main>
    <header>
      <p className="eyebrow">Rayfin benchmark</p>
      <h1>First-load comparison</h1>
      <p>Open two run files. They are read in this browser and never uploaded.</p>
    </header>
    <div className="inputs">
      <FileInput id="baseline" label={names[0]} onResult={setBaseline} />
      <FileInput id="candidate" label={names[1]} onResult={setCandidate} />
    </div>
    <p role="status">{notices.join(' ') || (!selected ? 'Select a benchmark file to begin.' : '')}</p>
    {selected && <>
      <Table title="Runs" headings={headings} rows={[
        row('Evidence', run => run.evidence === 'fixture' ? 'Fixture only' : 'Protected test'),
        row('Status', run => run.status),
        row('Completed', run => `${run.complete}/${run.total}`),
        row('Completed cohorts', run => run.cohorts.map(({ ids, count }) => `${ids.join(', ')} (${count})`).join('; ') || '—'),
        row('LCP coverage (candidates / samples)', run => Object.entries(run.lcpCoverage)
          .map(([kind, { samples, candidates }]) => `${kind}: ${candidates.count}/${samples}`).join('; ')),
        row('Outcomes', run => Object.entries(run.outcomes).filter(([, count]) => count)
          .map(([outcome, count]) => `${outcome}: ${count}`).join(', ')),
        row('Reason', (_, i) => {
          const { samples, ...run } = slots[i].run;
          const counts = new Map();
          for (const { reason, authLayer } of samples ?? [run]) {
            if (!reason) continue;
            const key = [reason, authLayer].filter(Boolean).join(' / ');
            counts.set(key, (counts.get(key) ?? 0) + 1);
          }
          return Array.from(counts, ([reason, count]) => samples ? `${reason} (${count})` : reason).join('; ') || '—';
        })
      ]} />
      <Table title="Timings from navigation start" headings={[...headings, 'Difference']}
        rows={result.metrics.map(item => ({
          values: [item.label, ...item.values.map(ms), delta(item.delta)]
        }))} />
      <p>Suite LCP percentiles use settled samples only.</p>
      <Table title="Effective conditions" headings={headings}
        rows={result.conditions.map(item => ({
          values: [
            ({ viewport: 'Configured viewport (CSS px)', observedViewport: 'Observed viewport (CSS px)' })[item.key] ?? item.key,
            ...item.values.map(value => item.key === 'observedViewport' && value
              ? value.map(({ width, height, count }) =>
                `${width === null || height === null ? 'Not recorded' : `${width}×${height}`} (${count})`).join(', ')
              : JSON.stringify(value) ?? 'Not recorded')
          ], different: item.different
        }))} />
      {result.waterfalls.map((samples, i) => <Waterfall key={`${names[i]}:${result.runs[i]?.label}`}
        title={names[i]} samples={samples} />)}
    </>}
  </main>;
}

createRoot(document.getElementById('root')).render(<App />);
