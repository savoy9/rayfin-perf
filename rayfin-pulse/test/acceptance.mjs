import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { resolve, join, dirname, normalize, sep } from 'node:path';
import { mkdtemp, writeFile, readFile, readdir, rm, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
const exec = promisify(execFile);

// Resolve the Rayfin static folder exactly as the manifest declares it (relative to the package root).
async function manifestFolder(packageDir) {
  const yml = await readFile(join(packageDir, 'rayfin', 'rayfin.yml'), 'utf8');
  const field = name => yml.match(new RegExp(`^\\s+${name}:\\s*(.+)$`, 'm'))?.[1].trim();
  return { folder: join(packageDir, field('folder')), indexDocument: field('indexDocument'), buildCommand: field('buildCommand') };
}
// A plain static host that mounts the folder under a nested path, like a hosted Rayfin app would.
async function staticHost(folder, prefix) {
  const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json' };
  const server = createServer(async (request, response) => {
    const path = new URL(request.url, 'http://host').pathname;
    if (!path.startsWith(prefix)) { response.writeHead(404); response.end(); return; }
    const relative = path.slice(prefix.length) || 'index.html';
    const file = normalize(join(folder, relative));
    if (!file.startsWith(folder + sep)) { response.writeHead(403); response.end(); return; }
    try {
      const body = await readFile(file);
      response.writeHead(200, { 'Content-Type': types[file.slice(file.lastIndexOf('.'))] ?? 'application/octet-stream' });
      response.end(body);
    } catch { response.writeHead(404); response.end(); }
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  return { server, url: `http://127.0.0.1:${server.address().port}${prefix}` };
}

export async function acceptance(consumer = resolve(import.meta.dirname, '..')) {
  const require = createRequire(join(consumer, 'package.json'));
  const load = spec => import(pathToFileURL(require.resolve(spec)).href);
  const { run, capture, performStep, frameGate } = await load('@rayfin-pulse/cli/runner');
  const { openResults } = await load('@rayfin-pulse/cli/server');
  const { startFixture } = await load('@rayfin-pulse/cli/fixture');
  const { compare, validateResult, summarize, fitResult, serializeResult, MAX_RESULT_BYTES } = await load('@rayfin-pulse/sdk/schema');
  const playwright = await load('playwright-core');
  const { chromium } = playwright.default ?? playwright;
  const { createPulse, createRum } = await load('@rayfin-pulse/sdk');
  const packageDir = dirname(require.resolve('@rayfin-pulse/cli/runner'));
  const { scenario } = await import(pathToFileURL(join(packageDir, 'scenario.mjs')).href);
  const workspace = consumer === resolve(import.meta.dirname, '..');
  const binDir = join(consumer, 'node_modules', '.bin');
  const dir = await mkdtemp(join(tmpdir(), 'pulse-acceptance-'));
  const fixture = await startFixture();
  const browserChannel = process.platform === 'win32' ? 'msedge' : 'chromium';
  const config = {
    url: fixture.url, targetId: 'fixture-home', reportId: 'report', appId: 'fixture', environment: 'test',
    evidence: 'fixture', requiredVisuals: ['summary', 'trend'], runs: 2,
    timeoutMs: 2000, settleMs: 100, browserChannel,
    steps: [{ id: 'filter', action: 'click', selector: '#filter', requiredVisuals: ['summary', 'trend'] }]
  };
  let checks = 0;
  const check = (condition, message) => { assert.ok(condition, message); checks++; };
  // Invoke the installed npm bin aliases, not the underlying file.
  const alias = (name, args, options = {}) => {
    const opts = { cwd: dir, timeout: 60000, maxBuffer: 4 * 1024 * 1024, ...options };
    return process.platform === 'win32' ?
      exec(join(binDir, `${name}.cmd`), args, { ...opts, shell: true }) : exec(join(binDir, name), args, opts);
  };
  const runOne = (extra = {}) => run({ ...config, runs: 1, ...extra }).then(r => r.samples[0]);
  let browser, dashboard, nested;
  try {
    const sdkManifest = JSON.parse(await readFile(join(dirname(require.resolve('@rayfin-pulse/sdk')), 'package.json'), 'utf8'));
    check(Object.keys(sdkManifest.dependencies ?? {}).length === 0, 'SDK has zero runtime dependencies');
    const manifest = await manifestFolder(packageDir);
    check(manifest.buildCommand === 'node build.mjs' && manifest.indexDocument === 'index.html', 'manifest declares build and index');
    const index = await readFile(join(manifest.folder, manifest.indexDocument), 'utf8');
    const referenced = [...index.matchAll(/(?:href|src)="([^"]+)"/g)].map(m => m[1]);
    check(referenced.length >= 2 && referenced.every(r => r.startsWith('./')), 'dashboard assets are relative');
    check(/http-equiv="Content-Security-Policy"[^>]*default-src 'none'/.test(index), 'static meta CSP');
    const generated = ['schema.js', 'results.json'];
    if (!workspace || await stat(join(manifest.folder, 'schema.js')).then(() => true, () => false)) {
      for (const file of [...referenced.map(r => r.slice(2)), ...generated]) {
        check(await stat(join(manifest.folder, file)).then(s => s.isFile(), () => false), `manifest asset ${file}`);
      }
      check((await readFile(join(manifest.folder, 'schema.js'), 'utf8')) ===
        (await readFile(require.resolve('@rayfin-pulse/sdk/schema'), 'utf8')), 'Rayfin static schema parity');
      check(JSON.parse(await readFile(join(manifest.folder, 'results.json'), 'utf8')).length === 0, 'static results empty');
    }

    // Load capture, steps and pools.
    const cold = await run(config);
    check(cold.samples.every(s => s.status === 'complete' && s.reason === 'ready'), 'cold suite completes');
    check(cold.samples.every(s => s.steps[0].durationMs > 0 && s.spans.filter(x => x.phase === 'interaction').length === 1), 'dispatch-scoped interaction');
    check(cold.samples.every(s => s.spans.some(x => x.source === 'app' && x.phase === 'query-wait' && x.endMs > x.startMs)), 'app duration spans');
    check(cold.samples.every(s => s.spans.some(x => x.source === 'browser')), 'browser spans segregated');
    check(cold.samples.every(s => s.lcp.anchor === 'report-ready' && s.lcp.cutoffMs === s.lcp.anchorMs + 100 &&
      (s.metrics.lcpMs === null || s.metrics.lcpMs <= s.lcp.cutoffMs)), 'instrumented LCP anchored at report-ready');
    const primed = await run({ ...config, profile: 'primed', label: 'primed', runs: 1, steps: [
      { id: 'choice', action: 'select', selector: '#choice', value: 'b', requiredVisuals: ['summary', 'trend'] },
      { id: 'entry', action: 'type', selector: '#entry', value: 'DO-NOT-EXPORT', requiredVisuals: ['summary', 'trend'] }] });
    check(primed.samples[0].status === 'complete' && primed.samples[0].steps.length === 2, 'primed select/type');
    const etag = await runOne({ url: fixture.url + '/etag', profile: 'primed' });
    check(etag.status === 'complete' && etag.documentCache === 'revalidated' && fixture.stats.revalidated >= 1, 'primed 304 revalidation is a final document');
    const tabs0 = await run({ ...config, runs: 1, label: 'tabs', url: fixture.url + '/tabs', visualPool: ['summary', 'trend', 'detail'],
      steps: [{ id: 'tab', action: 'click', selector: '#tab', requiredVisuals: ['detail'] }] });
    const tabs = await runOne({ url: fixture.url + '/tabs', visualPool: ['summary', 'trend', 'detail'],
      steps: [{ id: 'tab', action: 'click', selector: '#tab', requiredVisuals: ['detail'] }] });
    check(tabs.status === 'complete' && tabs.steps[0].durationMs > 0, 'registered pool measures a visual absent at load');
    check((await runOne({ url: fixture.url + '/delayed' })).status === 'complete', 'early layout and delayed callbacks');
    check((await runOne({ url: fixture.url + '/hidden-frame' })).status === 'complete', 'hidden/zero-size frames are not the auth gate');
    const searchStep = { id: 'search', action: 'type', selector: '#entry', value: 'complete-search',
      requiredVisuals: ['summary', 'trend'], timeoutMs: 800 };
    const searchHeld = await runOne({ url: fixture.url + '/search-held', steps: [searchStep] });
    check(searchHeld.status === 'incomplete' && searchHeld.reason === 'step-deadline' &&
      searchHeld.metrics.reportReadyMs === null && searchHeld.steps[0].durationMs === null &&
      !searchHeld.spans.some(s => s.source === 'runner' && s.phase === 'interaction'),
    'held full-value search cannot be accepted as a completed prefix');
    const searchFinal = await runOne({ url: fixture.url + '/search-final', steps: [searchStep] });
    check(searchFinal.status === 'complete' && searchFinal.steps[0].durationMs >= 250,
      'search step duration includes the actual full-value request');
    const searchRejected = await runOne({ url: fixture.url + '/search-sanitized', steps: [searchStep] });
    check(searchRejected.status === 'failed' && searchRejected.reason === 'action-value-rejected' &&
      Object.values(searchRejected.metrics).every(n => n === null) && searchRejected.spans.length === 0,
    'sanitized value produces a scrubbed failed sample');
    check(!JSON.stringify([searchHeld, searchFinal, searchRejected]).includes(searchStep.value),
      'requested input stays ephemeral and out of result artifacts');
    const late = await runOne({ url: fixture.url + '/late-lcp', steps: [], timeoutMs: 2500 });
    check(late.status === 'complete' && late.metrics.lcpMs <= late.lcp.cutoffMs && late.metrics.lcpMs < 800, 'late LCP candidate after cutoff excluded');
    // Frames: a visible child 401/403 is a gate with no URL or marker; hidden or recovered children are not.
    for (const [path, status, reason] of [['/frame-denied', 'auth-required', 'auth-gate'], ['/frame-late-denied', 'auth-required', 'auth-gate'],
      ['/frame-denied-hidden', 'complete', 'ready'], ['/frame-recover', 'complete', 'ready'],
      ['/frame-same-recover', 'complete', 'ready'], ['/frame-held', 'auth-required', 'auth-gate'],
      ['/frame-written', 'complete', 'ready'], ['/frame-denied-written', 'auth-required', 'auth-gate']]) {
      const s = await runOne({ url: fixture.url + path });
      check(s.status === status && s.reason === reason, `frame ${path}: ${s.status}/${s.reason}`);
      if (status !== 'complete') check(!s.spans.length && Object.values(s.metrics).every(n => n === null), `frame ${path} scrubbed`);
    }
    check(fixture.stats.heldRequests > 0, 'denial remains gated after replacement request starts');
    fixture.releaseHeld();
    // Load metrics are frozen at the cutoff: first paint during a later step is not a load FCP.
    const lateFcp = await runOne({ url: fixture.url + '/late-fcp', timeoutMs: 1500 });
    check(lateFcp.status === 'complete' && lateFcp.metrics.fcpMs === null && lateFcp.metrics.lcpMs === null &&
      lateFcp.metrics.reportReadyMs !== null, 'late FCP during a step is not admitted to load metrics');
    // A window that cannot close before the deadline gives a valid partial sample.
    const near = await runOne({ url: fixture.url + '/late-paint', requiredVisuals: [], steps: [], targetId: null, timeoutMs: 1000, settleMs: 900 });
    check(near.status === 'incomplete' && near.reason === 'deadline' && near.metrics.lcpMs === null &&
      near.lcp.observedUntilMs <= 1000, 'near-deadline window yields partial sample');
    // Bench: a shell paint followed by a large visual stays inside the default bounded window, labelled window-limited.
    const { settleMs: _settle, ...benchDefaults } = config;
    const shell = (await run({ ...benchDefaults, runs: 1, url: fixture.url + '/late-lcp', requiredVisuals: [], steps: [], targetId: null, timeoutMs: 6000 })).samples[0];
    check(shell.status === 'not-instrumented' && shell.lcp.state === 'window-limited' && shell.lcp.windowMs === 3000 &&
      shell.metrics.lcpMs >= 900, 'bench LCP includes late large visual within the bounded window');
    // Non-secure plain-HTTP development host still gets a per-document nonce.
    {
      const insecure = await chromium.launch({ headless: true, args: ['--host-resolver-rules=MAP pulse.test 127.0.0.1'],
        ...(browserChannel === 'chromium' ? {} : { channel: browserChannel }) });
      try {
        const ctx = await insecure.newContext();
        const port = new URL(fixture.url).port;
        const s = await capture(ctx, scenario({ ...config, url: `http://pulse.test:${port}/`, runs: 1 }));
        check(s.status === 'complete' && s.reason === 'ready', `non-secure HTTP host captures: ${s.status}/${s.reason}`);
        const probe = await ctx.newPage(); await probe.goto(`http://pulse.test:${port}/browser`);
        check(await probe.evaluate(() => isSecureContext) === false, 'fixture host is a non-secure context');
        await ctx.close();
      } finally { await insecure.close(); }
    }

    // Fail-closed matrix.
    const short = { timeoutMs: 900 };
    for (const [name, extra, status, reason] of [
      ['auth', { url: fixture.url + '/auth' }, 'auth-required', 'auth-gate'],
      ['redirect', { url: fixture.url + '/redirect' }, 'auth-required', 'auth-gate'],
      ['late-auth', { url: fixture.url + '/late-auth' }, 'auth-required', 'auth-gate'],
      ['late-visible', { url: fixture.url + '/late-visible' }, 'auth-required', 'auth-gate'],
      ['primed-auth', { url: fixture.url + '/auth', profile: 'primed' }, 'auth-required', 'auth-gate'],
      ['wrong', { url: fixture.url + '/wrong' }, 'failed', 'wrong-report'],
      ['replace', { url: fixture.url + '/replace' }, 'failed', 'wrong-document'],
      ['expected', { expectedUrl: fixture.url + '/different' }, 'failed', 'wrong-document'],
      ['cohort', { url: fixture.url + '/wrong-cohort' }, 'failed', 'invalid-instrumentation'],
      ['primer', { url: fixture.url + '/wrong', profile: 'primed' }, 'failed', 'primer-failed'],
      ['ambiguous', { steps: [{ id: 'amb', action: 'click', selector: 'button', requiredVisuals: ['summary'] }] }, 'failed', 'action-target-ambiguous'],
      ['missing', { steps: [{ id: 'miss', action: 'click', selector: '#missing', requiredVisuals: ['summary'], timeoutMs: 500 }] }, 'failed', 'action-target-missing'],
      ['swallowed', { steps: [{ id: 'sw', action: 'click', selector: '#swallow', requiredVisuals: ['summary'] }] }, 'failed', 'action-not-observed'],
      ['incomplete', { url: fixture.url + '/incomplete', ...short }, 'incomplete', 'deadline'],
      ['stale', { url: fixture.url + '/stale', ...short }, 'incomplete', 'step-deadline'],
      ['reset', { url: fixture.url + '/reset', ...short }, 'failed', 'invalid-instrumentation'],
      ['reset-load', { url: fixture.url + '/reset-load', settleMs: 700 }, 'failed', 'invalid-instrumentation'],
      ['fail-late', { url: fixture.url + '/fail-late', settleMs: 700 }, 'failed', 'visual-failed'],
      ['unrelated', { url: fixture.url + '/unrelated', timeoutMs: 1500 }, 'incomplete', 'step-deadline'],
      ['unrelated-select', { url: fixture.url + '/unrelated-input', timeoutMs: 1600, steps: [
        { id: 'choice', action: 'select', selector: '#choice', value: 'b', requiredVisuals: ['summary', 'trend'] }] }, 'incomplete', 'step-deadline'],
      ['unrelated-type', { url: fixture.url + '/unrelated-input', timeoutMs: 1600, steps: [
        { id: 'entry', action: 'type', selector: '#entry', value: 'synthetic', requiredVisuals: ['summary', 'trend'] }] }, 'incomplete', 'step-deadline'],
      ['locked-select', { url: fixture.url + '/locked', steps: [
        { id: 'choice', action: 'select', selector: '#choice', value: 'b', requiredVisuals: ['summary'], timeoutMs: 500 }] }, 'failed', 'action-failed'],
      ['locked-type', { url: fixture.url + '/locked', steps: [
        { id: 'entry', action: 'type', selector: '#entry', value: 'x', requiredVisuals: ['summary'], timeoutMs: 500 }] }, 'failed', 'action-failed'],
      ['noop-select', { steps: [{ id: 'choice', action: 'select', selector: '#choice', value: 'a', requiredVisuals: ['summary'] }] }, 'failed', 'action-no-op'],
      ['noop-type', { steps: [{ id: 'entry', action: 'type', selector: '#entry', value: '', requiredVisuals: ['summary'] }] }, 'failed', 'action-no-op'],
      ['late-options', { url: fixture.url + '/late-options', timeoutMs: 1800, steps: [
        { id: 'choice', action: 'select', selector: '#choice', value: 'b', requiredVisuals: ['summary', 'trend'] }] }, 'complete', 'ready'],
      ['disabled-group', { url: fixture.url + '/disabled-group', steps: [
        { id: 'choice', action: 'select', selector: '#choice', value: 'b', requiredVisuals: ['summary'], timeoutMs: 300 }] }, 'failed', 'action-failed'],
      ['native-type', { steps: [
        { id: 'native', action: 'type', selector: '#native', value: '2026-02-03', requiredVisuals: ['summary'] }] }, 'failed', 'action-unsupported-control'],
      ['changing-type', { url: fixture.url + '/changing-type', steps: [
        { id: 'entry', action: 'type', selector: '#entry', value: '2026-02-03', requiredVisuals: ['summary'] }] }, 'failed', 'action-unsupported-control'],
      ['opacity-select', { url: fixture.url + '/opacity-select', steps: [
        { id: 'choice', action: 'select', selector: '#choice', value: 'b', requiredVisuals: ['summary', 'trend'] }] }, 'complete', 'ready']
    ]) {
      const s = await runOne(extra);
      check(s.status === status && s.reason === reason, `fail closed ${name}: ${s.status}/${s.reason}`);
      if (status !== 'complete') check(s.metrics.reportReadyMs === null && s.steps.every(x => x.durationMs === null), `no readiness ${name}`);
      if (['auth-required', 'failed'].includes(status)) {
        check(Object.values(s.metrics).every(n => n === null) && !s.spans.length && s.lcp.state === 'not-observed' &&
          s.documentCache === 'unknown', `scrubbed ${name}`);
      }
    }

    // Browser-only LCP is anchored at FCP so delayed paint does not consume the window.
    const latePaint = await runOne({ url: fixture.url + '/late-paint', requiredVisuals: [], steps: [], targetId: null });
    check(latePaint.status === 'not-instrumented' && latePaint.lcp.anchor === 'fcp' && latePaint.lcp.state === 'window-limited' &&
      latePaint.metrics.fcpMs >= 300, 'browser-only LCP anchored at FCP after delayed paint');
    const noPaint = await runOne({ url: fixture.url + '/no-paint', requiredVisuals: [], steps: [], targetId: null, timeoutMs: 600 });
    check(noPaint.status === 'incomplete' && noPaint.reason === 'no-paint' && noPaint.metrics.lcpMs === null, 'no-paint is incomplete');

    // Installed bin aliases.
    for (const name of ['pulse', 'rayfin-pulse']) {
      const { stdout } = await alias(name, ['--help']);
      check(stdout.includes('Rayfin Pulse beta') && stdout.includes('pulse compare'), `${name} alias help`);
    }
    await alias('pulse', ['init']);
    const init = JSON.parse(await readFile(join(dir, 'scenario.json'), 'utf8'));
    check(init.targetId === 'report-page' && init.requiredVisuals.length === 1, 'alias init writes scenario');
    const output = join(dir, 'browser.json');
    const benchRun = await alias('rayfin-pulse', ['bench', `${fixture.url}/browser?token=DO-NOT-EXPORT`, '--runs', '1',
      '--channel', browserChannel, '--out', output]);
    const bench = validateResult(JSON.parse(await readFile(output, 'utf8')));
    check(JSON.parse(benchRun.stdout).status === 'captured' && JSON.parse(benchRun.stdout).readyRate === null, 'alias bench prints honest status');
    check(bench.conditions.mode === 'browser-only' && bench.conditions.targetId === null &&
      bench.samples[0].status === 'not-instrumented' && bench.samples[0].metrics.reportReadyMs === null, 'honest browser-only');
    const serialized = JSON.stringify([cold, primed, bench, tabs, etag]);
    check(!serialized.includes('DO-NOT-EXPORT') && !serialized.includes(fixture.url) && !serialized.includes('127.0.0.1') &&
      !serialized.includes('selector') && !serialized.includes('Synthetic'), 'safe artifact shape');
    const scenarioFile = join(dir, 'run.json');
    await writeFile(scenarioFile, JSON.stringify({ ...config, runs: 1 }));
    await alias('pulse', ['run', scenarioFile, '--out', join(dir, 'run-output.json')]);
    check(JSON.parse(await readFile(join(dir, 'run-output.json'), 'utf8')).samples[0].status === 'complete', 'alias run');
    let started = Date.now();
    await assert.rejects(alias('pulse', ['bench', fixture.url, '--out', output, '--channel', 'chromium']), e =>
      e.code === 1 && e.stderr.includes('EEXIST'));
    check(Date.now() - started < 5000, 'collision preflight before browser launch');
    const before = (await readdir(dir)).sort();
    await assert.rejects(alias('pulse', ['bench', fixture.url, '--out', join(dir, 'retry.json'),     '--channel', 'chromium'],
          { env: { ...process.env, PLAYWRIGHT_BROWSERS_PATH: join(tmpdir(), `pulse-no-browsers-${process.pid}`) } }),
    e => e.code === 1 && /browser-launch-failed|check-arguments/.test(e.stderr));
    check(JSON.stringify((await readdir(dir)).sort()) === JSON.stringify(before), 'failed launch leaves no output or temp');

    // Comparison parity: CLI JSON equals library; partial coverage, cohorts and targets block.
    const base = join(dir, 'base.json'), candidate = join(dir, 'candidate.json'), third = join(dir, 'third.json');
    const partial = structuredClone(cold); partial.label = 'partial';
    partial.samples[1].support.lcp = false; partial.samples[1].lcp.state = 'unsupported'; partial.samples[1].metrics.lcpMs = null;
    await writeFile(base, JSON.stringify(cold)); await writeFile(candidate, JSON.stringify(partial)); await writeFile(third, JSON.stringify(primed));
    const expected = compare([cold, partial, primed]);
    const compared = JSON.parse((await alias('rayfin-pulse', ['compare', base, candidate, third, '--format', 'json'])).stdout);
    check(JSON.stringify(compared) === JSON.stringify(expected), 'multi-file CLI parity');
    check(expected[0].steps.filter.deltaMs !== null && expected[1].blocker === 'incompatible-conditions', 'steps compared; different steps blocked');
    const md = (await alias('pulse', ['compare', base, candidate, '--format', 'markdown'])).stdout;
    check(md.includes('incompatible-lcp-coverage') && md.includes('step:filter'), 'markdown coverage guard and steps');
    const cohort = structuredClone(cold); cohort.label = 'cohort'; cohort.conditions.requiredVisuals = ['summary'];
    check(compare([cold, cohort])[0].metrics.reportReadyMs.reason === 'incompatible-conditions', 'incompatible cohort');
    check(compare([bench, bench])[0].blocker === 'unidentified-target', 'bench default target blocks deltas');
    const tabsFile = join(dir, 'tabs.json'); await writeFile(tabsFile, JSON.stringify({ ...tabs0, label: 'tabs' }));
    const mismatch = (await alias('pulse', ['compare', base, tabsFile, '--format', 'markdown'])).stdout;
    check(/step:filter \| [\d.]+ \| n\/a \| n\/a \| \d+ \/ missing \| missing-in-candidate/.test(mismatch) &&
      /step:tab \| n\/a \| [\d.]+ \| n\/a \| missing \/ 1 \| missing-in-baseline/.test(mismatch), 'mismatched steps: ordered union, missing sides explicit');
    // Byte budget: a large valid suite is fitted, written and read by every reader.
    const big = structuredClone(cold); big.label = 'large'; big.conditions.runs = 30; big.conditions.spanBudget = 5000;
    big.samples = Array.from({ length: 30 }, () => {
      const s = structuredClone(cold.samples[0]);
      for (let i = s.spans.length; i < 5000; i++) s.spans.push({ source: 'app', id: 'summary', phase: 'query-wait', stepId: null, startMs: i % 50, endMs: i % 50 + 1 });
      return s;
    });
    check(Buffer.byteLength(serializeResult(big)) > MAX_RESULT_BYTES, 'large suite exceeds budget unfitted');
    const fitted = fitResult(big), bigFile = join(dir, 'large.json');
    const fittedBytes = Buffer.byteLength(serializeResult(fitted));
    check(fittedBytes <= MAX_RESULT_BYTES && fittedBytes > MAX_RESULT_BYTES - 64 * 1024 &&
      fitted.samples.every(s => s.spans.some(x => x.phase === 'interaction') && s.spans.length + s.truncatedSpans === 5000 + cold.samples[0].truncatedSpans),
      'fit keeps interactions, near the boundary, with truthful truncation counts');
    await writeFile(bigFile, serializeResult(fitted));
    check(JSON.parse((await alias('pulse', ['compare', base, bigFile, '--format', 'json'])).stdout)[0].candidate === 'large', 'CLI reads fitted large suite');
    const unfitted = join(dir, 'unfitted.json'); await writeFile(unfitted, serializeResult(big));
    await assert.rejects(alias('pulse', ['compare', base, unfitted]), e => e.code === 1 && e.stderr.includes('file-too-large'));

    let uploads = 0;
    const passive = createPulse({ reportId: 'report', visualIds: ['summary'] });
    check(await passive.flush() === undefined, 'SDK passive by default');
    const rum = createRum({ enabled: true, sampleRate: 1, appId: 'fixture', environment: 'test', routeIds: ['home'],
      onFlush: batch => { uploads++; check(batch.events[0].id === 'home', 'mock RUM transport'); } });
    rum.record({ kind: 'page', id: 'home' }); await rum.flush();
    check(uploads === 1, 'explicit mock transport only');

    // Local dashboard (open) parity.
    browser = await chromium.launch({ headless: true, ...(browserChannel === 'chromium' ? {} : { channel: browserChannel }) });
    // Document status persists until commit, including same-document history updates.
    {
      const ctx = await browser.newContext();
      await ctx.addInitScript(() => {
        const docId = Array.from(crypto.getRandomValues(new Uint8Array(16))).join('-');
        window.__pulseBrowser = () => ({ docId, responseStatus: performance.getEntriesByType('navigation')[0]?.responseStatus,
          authSeen: false });
      });
      const p = await ctx.newPage(), before = fixture.stats.heldRequests;
      await p.goto(fixture.url + '/frame-held', { waitUntil: 'domcontentloaded' });
      await p.waitForFunction(() => document.getElementById('child').style.display === '');
      const child = p.frames().find(f => f.parentFrame());
      const denied = await child.evaluate(() => ({ docId: window.__pulseBrowser().docId,
        status: performance.getEntriesByType('navigation')[0].responseStatus, path: location.pathname }));
      check(fixture.stats.heldRequests > before && denied.path === '/denied' && denied.status === 403,
        'owned held replacement has started while denied document is still committed');
      check(await frameGate(p, { auth: [] }), 'held replacement request does not clear denial');
      await child.evaluate(() => history.replaceState({}, '', '/denied#local'));
      check(await frameGate(p, { auth: [] }), 'same-document URL change does not clear denial');
      fixture.releaseHeld(true);
      await p.waitForFunction(() => document.getElementById('child').contentWindow.location.pathname === '/held-frame');
      const recovered = await child.evaluate(() => ({ docId: window.__pulseBrowser().docId,
        status: performance.getEntriesByType('navigation')[0].responseStatus }));
      check(recovered.docId !== denied.docId && recovered.status === 200 && !await frameGate(p, { auth: [] }),
        'committed recovery clears denial, not its request or body completion');
      fixture.releaseHeld(); await ctx.close();
    }
    // Typing uses only Playwright's keyboard path, never fill's live-type synthetic setter.
    {
      check(require('playwright-core/package.json').version === '1.58.2', 'input qualification uses installed Playwright 1.58.2');
      const ctx = await browser.newContext(), p = await ctx.newPage();
      await p.goto(fixture.url);
      await p.waitForFunction(() => window.__rayfinPulse);
      await p.locator('#native').fill('2026-02-03');
      check(await p.evaluate(() => document.getElementById('native').value === '2026-02-03' &&
        window.__fixtureLog.some(e => e.id === 'native' && !e.trusted)), 'native fill mutates via synthetic input in installed Playwright');
      await p.reload(); await p.waitForFunction(() => window.__rayfinPulse);
      await assert.rejects(performStep(p, { id: 'native', action: 'type', selector: '#native', value: '2026-02-03',
        requiredVisuals: ['summary'] }, 1, Date.now() + 500), { reason: 'action-unsupported-control' });
      check(await p.evaluate(() => document.getElementById('native').value === '2026-01-01' &&
        !window.__fixtureLog.some(e => e.id === 'native') && window.__rayfinPulse.scope.generation === 1),
      'rejected native type has unchanged value, no input and no armed scope');
      await p.goto(fixture.url + '/changing-type'); await p.waitForFunction(() => window.__rayfinPulse);
      check(await p.evaluate(() => document.getElementById('entry').type === 'text' &&
        document.getElementById('entry').disabled), 'changing input starts as disabled text');
      await assert.rejects(performStep(p, { id: 'entry', action: 'type', selector: '#entry', value: '2026-02-03',
        requiredVisuals: ['summary'] }, 1, Date.now() + 1500), { reason: 'action-unsupported-control' });
      check(await p.evaluate(() => window.__typeChanged && document.getElementById('entry').type === 'date' &&
        document.getElementById('entry').value === '2026-01-01' && window.__fixtureLog.length === 0 &&
        window.__rayfinPulse.scope.generation === 1),
      'text-to-date transition leaves date value, events and scope untouched');
      await p.goto(fixture.url); await p.waitForFunction(() => window.__rayfinPulse);
      await p.evaluate(() => {
        const entry = document.getElementById('entry');
        entry.addEventListener('focus', () => { entry.type = 'date'; entry.value = '2026-01-01'; }, { once: true });
      });
      await assert.rejects(performStep(p, { id: 'entry', action: 'type', selector: '#entry', value: '2026-02-03',
        requiredVisuals: ['summary'] }, 1, Date.now() + 500), { reason: 'action-unsupported-control' });
      check(await p.evaluate(() => document.getElementById('entry').value === '2026-01-01' &&
        window.__fixtureLog.length === 0 && window.__rayfinPulse.scope.generation === 1),
      'focus-time native type change cannot reach a synthetic setter');
      await p.goto(fixture.url); await p.waitForFunction(() => window.__rayfinPulse);
      const controls = ['text', 'email', 'number', 'password', 'search', 'tel', 'url', 'textarea', 'contenteditable'];
      await p.evaluate(controls => {
        for (const type of controls) {
          const element = document.createElement(type === 'textarea' ? 'textarea' : type === 'contenteditable' ? 'div' : 'input');
          element.id = `supported-${type}`;
          if (type === 'contenteditable') element.contentEditable = 'true';
          else if (type !== 'textarea') element.type = type;
          document.body.append(element);
        }
      }, controls);
      let generation = 1;
      for (const type of controls) {
        const value = type === 'number' ? '2' : 'probe';
        const outcome = await performStep(p, { id: `type-${type}`, action: 'type', selector: `#supported-${type}`,
          value, requiredVisuals: ['summary'] }, generation, Date.now() + 1000);
        generation = outcome.generation;
        check(await p.evaluate(({ id, value }) => {
          const events = window.__fixtureLog.filter(e => e.id === id);
          const element = document.getElementById(id);
          return events.length === 1 && events[0].trusted && events[0].type === 'input' && events[0].value === value &&
            ('value' in element ? element.value : element.textContent) === value;
        }, { id: `supported-${type}`, value }), `one trusted full-value input: ${type}`);
      }
      const empty = await performStep(p, { id: 'empty', action: 'type', selector: '#supported-text',
        value: '', requiredVisuals: ['summary'] }, generation, Date.now() + 1000);
      check(empty.generation === generation + 1 && await p.locator('#supported-text').inputValue() === '',
        'empty replacement uses trusted deletion');
      await assert.rejects(performStep(p, { id: 'empty', action: 'type', selector: '#supported-text',
        value: '', requiredVisuals: ['summary'] }, empty.generation, Date.now() + 500), { reason: 'action-no-op' });
      await ctx.close();
    }
    // Every trusted input starts work; there must be no prefix lifecycle in the final-value generation.
    {
      const ctx = await browser.newContext(), p = await ctx.newPage();
      for (const path of ['/search-final', '/search-held']) {
        await p.goto(fixture.url + path); await p.waitForFunction(() => window.__rayfinPulse);
        const outcome = await performStep(p, searchStep, 1, Date.now() + 1000);
        check(await p.evaluate(({ startMs, expected }) => {
          const input = window.__fixtureLog.filter(e => e.id === 'entry');
          return input.length === 1 && input[0].trusted && input[0].type === 'input' && input[0].value === expected &&
            startMs >= input[0].at && startMs - input[0].at < 50 &&
            window.__searchRequests.length === 1 && window.__searchRequests[0].full &&
            window.__rayfinPulse.scope.generation === 2;
        }, { startMs: outcome.startMs, expected: searchStep.value }), `one full-value dispatch arms exactly once: ${path}`);
        if (path === '/search-final') {
          await p.waitForFunction(() => Number.isFinite(window.__rayfinPulse.snapshot().visuals.trend?.readyMs));
          check(await p.evaluate(startMs => {
            const app = window.__rayfinPulse.snapshot(), request = window.__searchRequests[0];
            return request.committedMs >= startMs + 250 && app.visuals.summary.dataMs >= request.committedMs &&
              app.visuals.trend.readyMs >= request.committedMs;
          }, outcome.startMs), 'recorded data/ready boundaries belong to the full search request');
        } else {
          await p.waitForTimeout(300);
          check(await p.evaluate(() => window.__searchRequests[0].committedMs === null &&
            Object.values(window.__rayfinPulse.snapshot().visuals).every(v => v.dataMs === null && v.readyMs === null)),
          'held full search has no prefix data/ready lifecycle');
        }
      }
      await p.goto(fixture.url); await p.waitForFunction(() => window.__rayfinPulse);
      await p.locator('#entry').evaluate(e => e.maxLength = 3);
      await assert.rejects(performStep(p, { ...searchStep }, 1, Date.now() + 500), { reason: 'action-value-rejected' });
      check(await p.evaluate(() => window.__fixtureLog.filter(e => e.id === 'entry').length === 1 &&
        window.__rayfinPulse.scope.generation === 1), 'maxlength-sanitized input does not arm a generation');
      await p.goto(fixture.url); await p.waitForFunction(() => window.__rayfinPulse);
      await p.locator('#entry').evaluate(e => e.type = 'number');
      await assert.rejects(performStep(p, { ...searchStep }, 1, Date.now() + 500), { reason: 'action-value-rejected' });
      check(await p.evaluate(() => document.getElementById('entry').value === '' &&
        window.__rayfinPulse.scope.generation === 1), 'unaccepted numeric input is not reported as delivered');
      await p.goto(fixture.url); await p.waitForFunction(() => window.__rayfinPulse);
      const real = await p.locator('#entry').elementHandle();
      let evaluations = 0, insertions = 0;
      const proxy = {
        isVisible: () => real.isVisible(), isEditable: () => real.isEditable(),
        selectText: options => real.selectText(options), dispose: async () => {},
        evaluate: async (fn, args) => {
          if (++evaluations === 5) await new Promise(r => setTimeout(r, 200));
          return real.evaluate(fn, args);
        }
      };
      const delayedPage = { locator: () => ({ waitFor: async () => {}, elementHandle: async () => proxy }),
        keyboard: { insertText: async text => { insertions++; await p.keyboard.insertText(text); } } };
      await assert.rejects(performStep(delayedPage, searchStep, 1, Date.now() + 120), { reason: 'action-failed' });
      await p.waitForTimeout(250);
      check(insertions === 0 && await p.evaluate(() => document.getElementById('entry').value === '' &&
        window.__fixtureLog.length === 0 && window.__rayfinPulse.scope.generation === 1),
      'expired final preparation never sends insertText or arms later');
      await real.dispose(); await ctx.close();
    }
    // Select matches Playwright visibility: opacity does not hide a native overlay control.
    {
      const ctx = await browser.newContext(), p = await ctx.newPage();
      await p.goto(fixture.url + '/frame-written');
      const written = p.frames().find(f => f.parentFrame());
      check(await written.evaluate(() => location.href === parent.location.href &&
        performance.getEntriesByType('navigation')[0]?.name === 'about:blank' &&
        performance.getEntriesByType('navigation')[0]?.responseStatus === 0 &&
        !frameElement.hasAttribute('src') && !frameElement.hasAttribute('srcdoc')),
      'written initial frame inherits parent URL but has positive about-blank navigation evidence');
      await p.goto(fixture.url + '/opacity-select'); await p.waitForFunction(() => window.__rayfinPulse);
      check(await p.locator('#choice').isVisible(), 'opacity-zero select is visible by Playwright actionability');
      const selected = await performStep(p, { id: 'choice', action: 'select', selector: '#choice', value: 'b',
        requiredVisuals: ['summary'] }, 1, Date.now() + 500);
      check(selected.generation === 2 && await p.evaluate(() => document.getElementById('choice').value === 'b' &&
        window.__fixtureLog.filter(e => e.id === 'choice').map(e => e.type).join() === 'input,change'),
      'opacity-zero select dispatches once and arms');
      for (const hidden of ['display:none', 'visibility:hidden', 'width:0;height:0;padding:0;border:0']) {
        await p.goto(fixture.url); await p.waitForFunction(() => window.__rayfinPulse);
        await p.locator('#choice').evaluate((e, style) => e.style.cssText = style, hidden);
        await assert.rejects(performStep(p, { id: 'choice', action: 'select', selector: '#choice', value: 'b',
          requiredVisuals: ['summary'] }, 1, Date.now() + 100), { reason: 'action-failed' });
        check(await p.evaluate(() => document.getElementById('choice').value === 'a' &&
          window.__fixtureLog.length === 0 && window.__rayfinPulse.scope.generation === 1),
        `select still rejects hidden/zero-size control: ${hidden}`);
      }
      await ctx.close();
    }
    // Select waits for the requested option and inherited disabled state; it never arms while waiting.
    {
      const ctx = await browser.newContext(), p = await ctx.newPage();
      await p.goto(fixture.url + '/late-options'); await p.waitForFunction(() => window.__rayfinPulse);
      const outcome = await performStep(p, { id: 'choice', action: 'select', selector: '#choice', value: 'b',
        requiredVisuals: ['summary'] }, 1, Date.now() + 1500);
      check(await p.evaluate(start => window.__optionEnabledAt <= start &&
        window.__fixtureLog.filter(e => e.id === 'choice').length === 2 &&
        window.__fixtureLog.every(e => e.at >= window.__optionEnabledAt), outcome.startMs),
      'delayed option dispatch and arming occur only after it becomes enabled');
      await p.goto(fixture.url + '/disabled-group'); await p.waitForFunction(() => window.__rayfinPulse);
      await assert.rejects(performStep(p, { id: 'choice', action: 'select', selector: '#choice', value: 'b',
        requiredVisuals: ['summary'] }, 1, Date.now() + 150), { reason: 'action-failed' });
      check(await p.evaluate(() => document.getElementById('choice').value === 'a' &&
        window.__fixtureLog.length === 0 && window.__rayfinPulse.scope.generation === 1),
      'disabled optgroup remains unchanged, undispatched and unarmed');
      // Simulate a preparation evaluation queued until after the host race expires.
      const real = await p.locator('#choice').elementHandle();
      const queued = [];
      const proxy = { evaluate: async (fn, args) => {
        await new Promise(r => setTimeout(r, 200));
        const result = await real.evaluate(fn, args); queued.push(result); return result;
      }, dispose: async () => {} };
      const delayedPage = { locator: () => ({ waitFor: async () => {}, elementHandle: async () => proxy }) };
      await p.evaluate(() => document.querySelector('optgroup').disabled = false);
      const started = Date.now();
      await assert.rejects(performStep(delayedPage, { id: 'choice', action: 'select', selector: '#choice', value: 'b',
        requiredVisuals: ['summary'] }, 1, started + 50), { reason: 'action-failed' });
      check(Date.now() - started < 180, 'stalled preparation terminates at the existing step deadline');
      await p.waitForTimeout(250);
      check(queued[0]?.error === 'action-failed' && await p.evaluate(() =>
        document.getElementById('choice').value === 'a' && window.__fixtureLog.length === 0 &&
        window.__rayfinPulse.scope.generation === 1), 'late queued select evaluation cannot dispatch or arm');
      await real.dispose();
      await p.goto(fixture.url + '/locked'); await p.waitForFunction(() => window.__rayfinPulse);
      await assert.rejects(performStep(p, { id: 'filter', action: 'click', selector: '#filter',
        requiredVisuals: ['summary'] }, 1, Date.now() + 150), { reason: 'action-failed' });
      await p.evaluate(() => document.getElementById('filter').disabled = false);
      await p.locator('#filter').click();
      check(await p.evaluate(() => window.__rayfinPulse.scope.generation === 1),
        'expired listener cannot arm on a later trusted event');
      await ctx.close();
    }
    // Direct dispatch attribution: select is runner-dispatched, type is Playwright's trusted input; pre-dispatch app events never arm.
    {
      const ctx = await browser.newContext(), p = await ctx.newPage();
      await p.goto(fixture.url + '/unrelated-input');
      await p.waitForFunction(() => window.__fixtureLog.length >= 3);
      const sel = await performStep(p, { id: 'choice', action: 'select', selector: '#choice', value: 'b', requiredVisuals: ['summary'] }, 1, Date.now() + 3000);
      const typ = await performStep(p, { id: 'entry', action: 'type', selector: '#entry', value: 'synthetic', requiredVisuals: ['summary'] }, 2, Date.now() + 3000);
      const log = await p.evaluate(() => window.__fixtureLog);
      const pre = log.filter(e => !e.trusted && e.at < 1000);
      const selDispatch = log.filter(e => e.id === 'choice' && e.at >= 1000);
      const typDispatch = log.filter(e => e.id === 'entry' && e.at >= 1000);
      check(pre.some(e => e.id === 'choice' && e.value === 'b') && pre.some(e => e.id === 'entry' && e.value === 'synthetic'), 'pre-dispatch app events carried the requested values');
      check(sel.generation === 2 && typ.generation === 3 && sel.startMs >= 1000 && typ.startMs >= sel.startMs, 'arming happened at the runner dispatch, not before');
      check(selDispatch.map(e => `${e.type}:${e.trusted}:${e.value}`).join() === 'input:false:b,change:false:b', 'select: runner-owned input+change dispatch');
      check(typDispatch.length === 1 && typDispatch[0].type === 'input' && typDispatch[0].trusted &&
        typDispatch[0].value === 'synthetic', 'type: one trusted full-value input dispatch');
      await ctx.close();
    }
    dashboard = await openResults([cold, partial, cohort, { ...tabs0, label: 'tabs' }]);
    let context = await browser.newContext();
    let page = await context.newPage(); const requests = [], errors = [];
    page.on('request', r => requests.push({ url: r.url(), method: r.method() }));
    page.on('pageerror', e => errors.push(e.message));
    await page.goto(dashboard.url);
    await page.locator('.cards').waitFor();
    await page.locator('select').first().selectOption('1');
    let text = await page.locator('#content').innerText();
    check(text.includes('incompatible-lcp-coverage'), 'dashboard comparator parity');
    check(text.includes(`Statuses: complete ${partial.samples.length}`), 'dashboard status counts');
    const stepRow = page.locator('table tr', { hasText: 'filter' }).first();
    check((await stepRow.innerText()).includes(`${summarize(partial).steps.filter.p50.toFixed(1)} ms`), 'dashboard step summary parity');
    const reportCard = page.locator('.cards article').filter({ has: page.locator('h3', { hasText: 'reportReadyMs' }) });
    check((await reportCard.locator('strong').innerText()) === `${summarize(partial).metrics.reportReadyMs.p50.toFixed(1)} ms`, 'dashboard exact p50 parity');
    await page.locator('select').first().selectOption('2');
    text = await page.locator('#content').innerText();
    check(text.includes('deltas are withheld') && !/\d+ points/.test(text) && !/Delta \d/.test(text), 'blocked comparison shows no completion/timing deltas');
    await page.locator('select').first().selectOption('3');
    text = await page.locator('#content').innerText();
    check(text.includes('filter') && text.includes('tab') && /missing|not in this run/.test(text), 'viewer: mismatched steps render with missing sides');
    await page.locator('select').first().selectOption('1');
    await context.setOffline(true);
    await page.locator('#trace').click();
    check((await page.locator('#content').innerText()).includes('lower median of 2 report-ready samples'), 'accurate median label');
    check(await page.locator('.gantt rect.ghost').count() > 0, 'baseline overlay');
    const ranked = partial.samples.map((s, i) => [s.metrics.reportReadyMs, i]).sort((a, b) => a[0] - b[0]);
    const chosen = partial.samples[ranked[Math.ceil(ranked.length / 2) - 1][1]];
    const baseRanked = cold.samples.map((s, i) => [s.metrics.reportReadyMs, i]).sort((a, b) => a[0] - b[0]);
    const ghost = cold.samples[baseRanked[Math.ceil(baseRanked.length / 2) - 1][1]];
    const max = Math.max(1, ...[...chosen.spans, ...ghost.spans].map(s => s.endMs));
    const widths = await page.locator('.gantt rect.duration').evaluateAll(n => n.map(x => Number(x.getAttribute('width'))));
    check(widths.length === chosen.spans.length && widths.every((w, i) =>
      Math.abs(w - Math.max(.5, (chosen.spans[i].endMs - chosen.spans[i].startMs) / max * 640)) < .0001),
    'Gantt widths equal durations on a shared candidate/baseline scale');
    const labels = await page.locator('.gantt text').evaluateAll(n => n.map(x => x.textContent));
    check(labels.some(l => l.startsWith('browser /')) && labels.some(l => l.startsWith('app /')) &&
      labels.some(l => l.startsWith('runner /')), 'Gantt lanes segregated by source');
    await page.locator('#files').setInputFiles({ name: 'invalid.json', mimeType: 'application/json', buffer: Buffer.from('{"schema":"alpha"}') });
    await page.waitForFunction(() => document.querySelector('#error').textContent.includes('Invalid'));
    await page.locator('#files').setInputFiles({ name: 'large.json', mimeType: 'application/json', buffer: Buffer.from(serializeResult(fitted)) });
    await page.waitForFunction(() => document.querySelector('#content').textContent.includes('large'), null, { timeout: 30000 });
    check(!(await page.locator('#error').innerText()).trim(), 'viewer imports fitted large suite');
    check(requests.every(r => r.method === 'GET' && new URL(r.url).origin === dashboard.url), 'open: zero upload or external requests');
    check(errors.length === 0, 'open dashboard has no runtime errors');
    await context.close();

    // Static Rayfin folder under a nested path, offline, with file import.
    if (!workspace || await stat(join(manifest.folder, 'schema.js')).then(() => true, () => false)) {
      nested = await staticHost(manifest.folder, '/nested/app/');
      context = await browser.newContext();
      page = await context.newPage(); const nestedRequests = [], nestedErrors = [];
      page.on('request', r => nestedRequests.push({ url: r.url(), method: r.method() }));
      page.on('pageerror', e => nestedErrors.push(e.message));
      page.on('console', m => { if (m.type() === 'error') nestedErrors.push(m.text()); });
      await page.goto(nested.url);
      await page.waitForFunction(() => document.querySelector('#content').textContent.includes('Import one or more'));
      await context.setOffline(true);
      await page.locator('#files').setInputFiles([
        { name: 'base.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(cold)) },
        { name: 'partial.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(partial)) }]);
      await page.locator('.cards').waitFor();
      check((await page.locator('#content').innerText()).includes('Capture rate'), 'nested static import renders');
      const prefix = new URL(nested.url);
      check(nestedRequests.length >= 4 && nestedRequests.every(r => r.method === 'GET' && new URL(r.url).origin === prefix.origin &&
        new URL(r.url).pathname.startsWith(prefix.pathname)), 'nested static: only same-folder GETs, no outbound');
      check(nestedErrors.length === 0, `nested static has no errors ${nestedErrors.join(';')}`);
      await context.close();
    }

    // Fixture CLI guard works through a real path.
    const child = spawn(process.execPath, [join(packageDir, 'fixture.mjs')], { stdio: ['ignore', 'pipe', 'inherit'] });
    const line = await new Promise((resolveLine, reject) => {
      child.stdout.once('data', d => resolveLine(String(d))); child.once('error', reject);
      setTimeout(() => reject(new Error('fixture-no-output')), 10000);
    }).finally(() => child.kill());
    check(line.includes('Synthetic fixture: http://127.0.0.1:'), 'fixture entrypoint invokes main');

    return { status: 'passed', checks, browser: browser.version(), channel: browserChannel, platform: process.platform,
      cases: ['cold', 'primed', 'etag-304', 'click-select-type', 'pool-tab', 'delayed', 'hidden-frame', 'late-lcp',
        'auth', 'late-visible-gate', 'replacement-document', 'primer-failed', 'action-missing/ambiguous/not-observed',
        'unrelated-pre-dispatch', 'unrelated-select/type-same-control', 'locked/no-op-actions', 'direct-dispatch-attribution',
        'frame-visible-denied', 'frame-hidden-denied', 'frame-recover', 'frame-late-denied', 'late-fcp-frozen', 'near-deadline',
        'frame-held-before-commit', 'frame-same-url-recovery', 'delayed-options', 'disabled-optgroup',
        'trusted-type-allowlist', 'native-type-rejected-before-mutation', 'queued-preparation-deadline', 'expired-listener',
        'disabled-text-to-date', 'focus-type-transition', 'trusted-empty-replacement', 'script-written-initial-frame',
        'rewritten-denied-frame', 'opacity-zero-select',
        'held-full-search', 'final-value-search-duration', 'one-shot-trusted-input', 'rejected-sanitized-value',
        'expired-insertText-preparation',
        'shell-then-large-visual', 'non-secure-http', 'reset-load', 'fail-late', 'mismatched-steps', 'large-suite-budget', 'stale', 'browser-only-fcp-anchor', 'no-paint', 'bin-aliases', 'launch-failure-recovery',
        'multi-file-compare', 'open-dashboard', 'nested-static', 'no-local-upload', 'mock-rum'] };
  } finally {
    fixture.releaseHeld();
    await browser?.close();
    for (const s of [dashboard, nested, fixture]) if (s) await new Promise(r => s.server.close(r));
    await rm(dir, { recursive: true });
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  console.log(JSON.stringify(await acceptance(process.env.PULSE_CONSUMER), null, 2));
}
