import { parseArgs } from 'node:util';
import { readFile, open, stat, link, copyFile, unlink } from 'node:fs/promises';
import { dirname, resolve, basename, join } from 'node:path';
import { constants } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { compare, summarize, invariant, fitResult, serializeResult } from '@rayfin-pulse/sdk/schema';
import { scenario } from './scenario.mjs';
import { run } from './runner.mjs';
import { openResults, readResults } from './server.mjs';

const help = `Rayfin Pulse beta (measurement only)
  pulse init
  pulse bench <url> [--target-id safe-id] [--out file] [--runs 1..30] [--label safe-id] [--channel msedge|chrome|chromium]
              [--window-ms n] (default 3000; bench LCP = largest paint within this window after FCP)
  pulse run [scenario.json] [--out file] [--label safe-id] [--channel msedge|chrome|chromium]
  pulse compare <base.json> <candidate.json> [more...] [--format json|markdown|text]
  pulse open [files...]
bench LCP is window-limited: a quiet gap does not prove no later visual renders after the window.
bench without --target-id is never comparable. No upload, proxy, sign-in automation or budget enforcement.
Fabric is gated.
`;
export const guidance = {
  'browser-launch-failed': 'Browser launch failed. Install Microsoft Edge or Google Chrome and pass --channel msedge|chrome, ' +
    'or install Playwright Chromium (npx playwright-core install chromium) and pass --channel chromium. No output was written.',
  EEXIST: 'Output file already exists; choose a new --out path. Existing files are never overwritten.',
  ENOENT: 'An input file or the output directory does not exist.'
};
/**
 * Preflight before any browser work: the final path must be absent and its directory
 * writable. Capture is written to a private temp file and published with an exclusive
 * link/copy, so a failed run leaves nothing behind and a retry never overwrites.
 */
export async function preflightOutput(file) {
  const target = resolve(file);
  const exists = await stat(target).then(() => true, error => {
    if (error.code === 'ENOENT') return false;
    throw error;
  });
  if (exists) throw Object.assign(new Error('output-exists'), { code: 'EEXIST' });
  const temp = join(dirname(target), `.${basename(target)}.${randomBytes(6).toString('hex')}.partial`);
  const handle = await open(temp, 'wx', 0o600);
  let closed = false;
  const close = async () => { if (!closed) { closed = true; await handle.close(); } };
  return {
    async commit(text) {
      try {
        await handle.writeFile(text);
        await close();
        try { await link(temp, target); }
        catch (error) {
          if (error.code === 'EEXIST') throw error;
          await copyFile(temp, target, constants.COPYFILE_EXCL);
        }
      } finally { await close(); await unlink(temp).catch(() => {}); }
    },
    async abort() { await close(); await unlink(temp).catch(() => {}); }
  };
}
const escape = value => String(value).replace(/[|<>\\`]/g, c => `&#${c.charCodeAt(0)};`);
const pct = n => n === null ? 'n/a' : `${(n * 100).toFixed(0)}%`;
const counts = o => Object.entries(o).map(([k, v]) => `${k}=${v}`).join(', ') || 'none';
const table = rows => [
  '| Measure | Base p50 | Candidate p50 | Delta ms | Coverage | Reason |',
  '|---|---:|---:|---:|---|---|',
  // A side may be missing (step absent from one run); it is shown as missing, never as zero.
  ...rows.map(([name, m]) => `| ${escape(name)} | ${m.baseline?.p50 ?? 'n/a'} | ${m.candidate?.p50 ?? 'n/a'} | ` +
    `${m.deltaMs ?? 'n/a'} | ${m.baseline?.count ?? 'missing'} / ${m.candidate?.count ?? 'missing'} | ${escape(m.reason ?? 'full')} |`)
];
const lcpLabel = w => w.limited ? `window-limited ${w.windowMs} ms after FCP` : `settled ${w.windowMs} ms after report-ready`;
export function formatComparison(comparisons, format) {
  if (format === 'json') return JSON.stringify(comparisons, null, 2);
  return comparisons.map(c => [
    `${c.baseline} -> ${c.candidate}`,
    c.blocker === 'unidentified-target' ? 'Target not identified (bench default); deltas withheld.' :
      c.blocker ? `Different conditions: ${c.differences.join(', ')}; deltas withheld.` :
        'Same recorded conditions; observational, not causal.',
    `Capture: ${pct(c.captureRate.baseline)} -> ${pct(c.captureRate.candidate)}` +
      (c.captureRate.deltaPoints === null ? '' : ` (${c.captureRate.deltaPoints.toFixed(0)} points)`),
    `Report ready: ${pct(c.readyRate.baseline)} -> ${pct(c.readyRate.candidate)}` +
      (c.readyRate.deltaPoints === null ? '' : ` (${c.readyRate.deltaPoints.toFixed(0)} points)`),
    `LCP: ${lcpLabel(c.lcpWindow.baseline)} -> ${lcpLabel(c.lcpWindow.candidate)}`,
    `Statuses: ${escape(counts(c.statusCounts.baseline))} -> ${escape(counts(c.statusCounts.candidate))}`,
    `Reasons: ${escape(counts(c.reasonCounts.baseline))} -> ${escape(counts(c.reasonCounts.candidate))}`,
    ...table([...Object.entries(c.metrics), ...Object.entries(c.steps).map(([id, m]) => [`step:${id}`, m])])
  ].join('\n')).join('\n\n');
}
export async function main(args = process.argv.slice(2)) {
  const [command, ...rest] = args;
  const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: {
    help: { type: 'boolean' }, out: { type: 'string' }, format: { type: 'string' },
    runs: { type: 'string' }, label: { type: 'string' }, channel: { type: 'string' }, 'target-id': { type: 'string' }, 'window-ms': { type: 'string' }
  } });
  if (!command || command === '--help' || values.help) { console.log(help); return; }
  if (command === 'init') {
    invariant(!positionals.length, 'unexpected-arguments');
    const handle = await open('scenario.json', 'wx', 0o600);
    try { await handle.writeFile(JSON.stringify({ url: 'http://127.0.0.1:5173', targetId: 'report-page', appId: 'app',
      reportId: 'report', visualPool: ['summary'], requiredVisuals: ['summary'], runs: 5, profile: 'cold', steps: [] }, null, 2)); }
    finally { await handle.close(); }
    console.log("Created scenario.json. In your app:\nimport { createPulse } from '@rayfin-pulse/sdk';\nconst pulse = window.__rayfinPulse = createPulse({ reportId: 'report', visualIds: ['summary'] });\nconst scope = pulse.scope; // capture before async work\npulse.visualLayoutReady(scope);\npulse.visualQueryStart('summary', scope);\n// after data commit:\npulse.visualDataCommitted('summary', scope);\npulse.visualReady('summary', scope, element);");
    return;
  }
  if (command === 'compare') {
    const format = values.format ?? 'text';
    invariant(['text', 'markdown', 'json'].includes(format), 'invalid-format');
    console.log(formatComparison(compare(await readResults(positionals)), format));
    return;
  }
  if (command === 'open') {
    const { url } = await openResults(await readResults(positionals));
    console.log(`Rayfin Pulse local dashboard: ${url}\nCtrl+C to stop. No proxy or upload is enabled.`);
    return;
  }
  invariant(command === 'bench' || command === 'run', 'unknown-command');
  invariant(positionals.length <= 1, 'unexpected-arguments');
  let config;
  if (command === 'bench') {
    config = { url: positionals[0], requiredVisuals: [] };
    if (values['target-id'] !== undefined) config.targetId = values['target-id'];
    if (values['window-ms'] !== undefined) config.settleMs = Number(values['window-ms']);
  } else {
    invariant(values['target-id'] === undefined && values['window-ms'] === undefined, 'options-belong-in-scenario');
    const file = positionals[0] ?? 'scenario.json';
    invariant((await stat(file)).size <= 1024 * 1024, 'scenario-too-large');
    config = JSON.parse(await readFile(file, 'utf8'));
  }
  if (values.label !== undefined) config.label = values.label;
  if (values.runs !== undefined) config.runs = Number(values.runs);
  if (values.channel !== undefined) config.browserChannel = values.channel;
  config = scenario(config);
  const output = await preflightOutput(values.out ?? `${config.label}.pulse.json`);
  let result;
  try { result = await run(config); }
  catch (error) { await output.abort(); throw error; }
  // Written within the byte budget every reader accepts; optional spans are truncated and counted if needed.
  result = fitResult(result);
  await output.commit(serializeResult(result));
  const summary = summarize(result);
  const captured = result.samples.every(s => ['complete', 'not-instrumented'].includes(s.status));
  console.log(JSON.stringify({ status: captured ? 'captured' : 'incomplete', ...summary }, null, 2));
  if (!captured) process.exitCode = 2;
}
export function errorCode(error) {
  return ['EEXIST', 'ENOENT', 'EACCES', 'EPERM'].includes(error?.code) ? error.code :
    /^[a-z][a-z0-9-]{0,80}$/.test(error?.message ?? '') ? error.message : 'check-arguments-paths-and-browser';
}
export function cli(args) {
  return main(args).catch(error => {
    const code = errorCode(error);
    console.error(`pulse-command-failed: ${code}`);
    if (guidance[code]) console.error(guidance[code]);
    process.exitCode = 1;
  });
}
