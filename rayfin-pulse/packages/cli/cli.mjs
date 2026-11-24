#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { readFile, open, access, stat } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { constants } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { compare, summarize, invariant } from '@rayfin-pulse/sdk/schema';
import { scenario } from './scenario.mjs';
import { run } from './runner.mjs';
import { openResults, readResults } from './server.mjs';

const help = `Rayfin Pulse beta (measurement only)
  pulse init
  pulse bench <url> [--out file] [--runs 1..30] [--label safe-id] [--channel msedge|chrome|chromium]
  pulse run [scenario.json] [--out file] [--label safe-id] [--channel msedge|chrome|chromium]
  pulse compare <base.json> <candidate.json> [more...] [--format json|markdown|text]
  pulse open [files...]
No upload, proxy, sign-in automation or budget enforcement. Fabric is gated.
`;
export async function preflightOutput(file) {
  // Reserve before any browser work; retain exclusive creation to close races.
  await access(dirname(resolve(file)), constants.W_OK);
  return open(file, 'wx', 0o600);
}
const escape = value => String(value).replace(/[|<>\\`]/g, c => `&#${c.charCodeAt(0)};`);
export function formatComparison(comparisons, format) {
  if (format === 'json') return JSON.stringify(comparisons, null, 2);
  return comparisons.map(c => [
    `${c.baseline} -> ${c.candidate}`,
    c.differences.length ? `Different conditions: ${c.differences.join(', ')}; deltas withheld.` : 'Same recorded conditions; observational, not causal.',
    `Completion: ${c.completionRate.baseline * 100}% -> ${c.completionRate.candidate * 100}%`,
    '| Metric | Base p50 | Candidate p50 | Delta ms | Coverage / reason |',
    '|---|---:|---:|---:|---|',
    ...Object.entries(c.metrics).map(([name, m]) =>
      `| ${name} | ${m.baseline.p50 ?? 'n/a'} | ${m.candidate.p50 ?? 'n/a'} | ${m.deltaMs ?? 'n/a'} | ${escape(m.reason ?? 'full')} |`)
  ].join('\n')).join('\n\n');
}
export async function main(args = process.argv.slice(2)) {
  const [command, ...rest] = args;
  const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: {
    help: { type: 'boolean' }, out: { type: 'string' }, format: { type: 'string' },
    runs: { type: 'string' }, label: { type: 'string' }, channel: { type: 'string' }
  } });
  if (!command || command === '--help' || values.help) { console.log(help); return; }
  if (command === 'init') {
    invariant(!positionals.length, 'unexpected-arguments');
    const handle = await open('scenario.json', 'wx', 0o600);
    try { await handle.writeFile(JSON.stringify({ url: 'http://127.0.0.1:5173', appId: 'app',
      reportId: 'report', requiredVisuals: ['summary'], runs: 5, profile: 'cold', steps: [] }, null, 2)); }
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
  if (command === 'bench') config = { url: positionals[0], requiredVisuals: [] };
  else {
    const file = positionals[0] ?? 'scenario.json';
    invariant((await stat(file)).size <= 1024 * 1024, 'scenario-too-large');
    config = JSON.parse(await readFile(file, 'utf8'));
  }
  if (values.label !== undefined) config.label = values.label;
  if (values.runs !== undefined) config.runs = Number(values.runs);
  if (values.channel !== undefined) config.browserChannel = values.channel;
  config = scenario(config);
  const output = values.out ?? `${config.label}.pulse.json`;
  const outputHandle = await preflightOutput(output);
  let finished = false;
  try {
    const result = await run(config);
    await outputHandle.writeFile(JSON.stringify(result, null, 2));
    finished = true;
    const summary = summarize(result);
    console.log(JSON.stringify({ status: result.samples.every(s => ['complete', 'not-instrumented'].includes(s.status)) ? 'captured' : 'incomplete', ...summary }, null, 2));
    if (result.samples.some(s => !['complete', 'not-instrumented'].includes(s.status))) process.exitCode = 2;
  } finally {
    await outputHandle.close();
    // Keep an empty reserved file on failure: never erase a concurrent writer.
    if (!finished) console.error('capture-not-saved; reserved output is incomplete');
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(error => {
    const code = ['EEXIST','ENOENT','EACCES','EPERM'].includes(error.code) ? error.code :
      /^[a-z][a-z0-9-]{0,80}$/.test(error.message) ? error.message : 'check-arguments-paths-and-browser';
    console.error(`pulse-command-failed: ${code}`); process.exitCode = 1;
  });
}
