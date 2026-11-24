import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const sourceDir = fileURLToPath(new URL('.', import.meta.url));
const name = 'rayfin-first-load';
const browserChannel = process.platform === 'linux' ? 'chromium' : 'msedge';
const entries = [
  'LICENSE', 'README.md', 'capture.mjs', 'cli.mjs', 'fixture.config.json', 'fixture.mjs',
  'package.json', 'rayfin/rayfin.yml', 'render-ready.js', 'results.js', 'viewer/dist/index.html'
];

function npm(cwd, ...args) {
  assert(process.env.npm_execpath, 'Run this suite through npm test.');
  return exec(process.execPath, [process.env.npm_execpath, ...args], { cwd, timeout: 120_000 });
}

async function archiveDigest(file) {
  return createHash('sha256').update(await readFile(file)).digest('hex');
}

async function startInstalledExample(t, installed) {
  // Bind the shipped example to a free port so other consumers can run the quickstart concurrently.
  const { startFixture } = await import(pathToFileURL(join(installed, 'fixture.mjs')).href);
  const { server, url } = await startFixture();
  t.after(() => new Promise(resolve => server.close(resolve)));
  const response = await fetch(url, { signal: AbortSignal.timeout(5_000) });
  assert.equal(response.status, 200);
  assert.match(await response.text(), /<title>Fixture report<\/title>/);
  return url;
}

test('the distributable works in a fresh npm project', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'rayfin-consumer-'));
  try {
    let tarball;
    if (process.env.RAYFIN_ACCEPTANCE_TARBALL) {
      const candidate = resolve(process.env.RAYFIN_ACCEPTANCE_TARBALL);
      tarball = join(cwd, basename(candidate));
      await copyFile(candidate, tarball);
    } else {
      const { stdout } = await npm(sourceDir, 'pack', '--json', '--pack-destination', cwd);
      tarball = join(cwd, JSON.parse(stdout)[0].filename);
    }
    const sha256 = await archiveDigest(tarball);
    const expected = process.env.RAYFIN_ACCEPTANCE_SHA256;
    if (expected !== undefined) {
      assert(process.env.RAYFIN_ACCEPTANCE_TARBALL, 'A verified digest requires an existing tarball.');
      assert.match(expected, /^[a-f0-9]{64}$/, 'Expected a lowercase SHA-256 digest.');
      assert.equal(sha256, expected, 'Consumer tarball SHA-256 mismatch before inspection or installation.');
    }
    t.diagnostic(`Archive: ${basename(tarball)}; SHA-256: ${sha256}`);
    const { stdout } = await npm(cwd, 'pack', '--dry-run', '--json', tarball);
    const [manifest] = JSON.parse(stdout);
    assert.equal(manifest.name, name);
    const paths = manifest.files.map(entry => entry.path).sort();
    const assets = paths.filter(file => /^viewer\/dist\/assets\/[\w-]+\.(js|css)$/.test(file));
    assert.deepEqual(assets.map(file => file.split('.').at(-1)).sort(), ['css', 'js']);
    assert.deepEqual(paths.filter(file => !assets.includes(file)), entries);

    await npm(cwd, 'init', '-y');
    await npm(cwd, 'install', '--ignore-scripts', '--no-audit', '--no-fund', tarball);
    assert.equal(await archiveDigest(tarball), sha256, 'Consumer tarball changed during installation.');
    const installed = join(cwd, 'node_modules', name);
    await exec(process.execPath, ['--input-type=module', '-e', `
      import assert from 'node:assert/strict';
      import { visualDataCommitted, visualReady, visualFailed, visualLayoutReady } from 'rayfin-first-load/render-ready';
      assert.equal(typeof visualLayoutReady, 'function');
      assert.equal(typeof visualDataCommitted, 'function');
      assert.equal(typeof visualReady, 'function');
      assert.equal(typeof visualFailed, 'function');
    `], { cwd });

    const readJson = async file => JSON.parse(await readFile(join(cwd, file), 'utf8'));
    await copyFile(join(installed, 'fixture.config.json'), join(cwd, 'scenario.json'));
    const scenario = await readJson('scenario.json');
    await t.test('installed fixture, bin, and offline viewer complete the quickstart', async t => {
      scenario.url = await startInstalledExample(t, installed);
      await writeFile(join(cwd, 'scenario.json'), JSON.stringify(scenario));
      const { runs: _runs, ...single } = scenario;
      await writeFile(join(cwd, 'pair.json'), JSON.stringify({ ...single, cacheProfile: 'cold-then-primed' }));
      const run = (config, ...outputs) => npm(cwd, 'exec', '--no', '--', name, 'run', '--config', config,
        ...outputs.flatMap(file => ['--out', file]));
      const measure = async (file, path, config = {}, exit = 2) => {
        const url = new URL(path, scenario.url).href;
        await writeFile(join(cwd, `${file}.json`), JSON.stringify({ ...single, url, ...config }));
        const command = run(`${file}.json`, `${file}.run.json`);
        if (exit) await assert.rejects(command, { code: exit });
        else await command;
        return readJson(`${file}.run.json`);
      };
      const [coldFile, primedFile] = ['cold.run.json', 'primed.run.json'];
      await run('pair.json', coldFile, primedFile);
      const [cold, primed] = await Promise.all([readJson(coldFile), readJson(primedFile)]);
      for (const result of [cold, primed]) {
        assert.equal(result.schema, name);
        assert.equal(result.version, 1);
        assert.equal(result.evidence, 'fixture');
        assert.equal(result.status, 'success');
        assert.equal(result.httpStatus, 200);
        assert.equal(result.conditions.channel, browserChannel);
        assert.deepEqual(result.conditions.viewport, { width: 1440, height: 900 });
        assert(result.timings.ttfbMs > 0 && result.timings.fcpMs >= result.timings.ttfbMs);
        assert(result.timings.lcpMs >= result.timings.fcpMs);
        assert.deepEqual(result.visuals.map(({ id, state }) => [id, state]), [['summary', 'ready'], ['trend', 'ready']]);
        const [summary, trend] = result.visuals;
        assert(summary.atMs > 0 && trend.atMs >= summary.atMs);
        assert.equal(result.timings.allRequiredReadyMs, trend.atMs);
        assert(result.timings.lcpObservedUntilMs >= trend.atMs + scenario.settleMs);
      }
      assert.equal(cold.conditions.httpCache, 'cleared-before-open');
      assert.equal(primed.conditions.httpCache, 'primed-by-previous-valid-open');
      t.diagnostic(`Measured with ${cold.conditions.channel} ${cold.conditions.browserVersion}; ` +
        `Playwright ${cold.conditions.playwrightVersion}; Node ${process.version}; ${process.platform}/${process.arch}`);

      const require = createRequire(join(cwd, 'package.json'));
      const { chromium } = require('playwright-core');
      const browser = await chromium.launch({ channel: browserChannel });
      t.after(() => browser.close());
      const page = await browser.newPage();
      await page.goto(new URL('/viewer/', scenario.url).href);
      await page.getByRole('heading', { name: 'First-load comparison' }).waitFor();
      const importRequests = [];
      page.on('request', request => importRequests.push(`${request.method()} ${request.url()}`));
      await page.locator('#baseline').setInputFiles(join(cwd, coldFile));
      const comparison = page.locator('#candidate');
      await comparison.setInputFiles(join(cwd, primedFile));
      await page.getByText('1 conditions differ', { exact: false }).waitFor();
      assert.equal(await page.getByRole('cell', { name: 'success', exact: true }).count(), 2);
      const timingsTable = page.getByRole('table', { name: 'Timings from navigation start' });
      const readiness = timingsTable.getByRole('row', { name: /^All required visuals ready/ });
      const delta = primed.timings.allRequiredReadyMs - cold.timings.allRequiredReadyMs;
      assert.deepEqual(await readiness.getByRole('cell').allTextContents(), [
        `${cold.timings.allRequiredReadyMs.toFixed(1)} ms`, `${primed.timings.allRequiredReadyMs.toFixed(1)} ms`,
        `${delta > 0 ? '+' : ''}${delta.toFixed(1)} ms`
      ]);
      await comparison.setInputFiles({
        name: 'markup.json', mimeType: 'application/json',
        buffer: Buffer.from(JSON.stringify({ ...primed, label: '<img src=x>' }))
      });
      await page.getByRole('columnheader', { name: 'Comparison: <img src=x>', exact: true }).first().waitFor();
      assert.equal(await page.locator('img').count(), 0);
      for (const invalid of [
        { ...primed, conditions: { ...primed.conditions, requiredVisuals: ['not-reported'] } },
        { ...primed, status: 'auth-required', reason: 'sign-in-page', authLayer: 'app' },
        { ...primed, timings: { ...primed.timings, fcpMs: 200000, lcpMs: 100000 } }
      ]) {
        await comparison.setInputFiles({
          name: 'contradictory.json', mimeType: 'application/json',
          buffer: Buffer.from(JSON.stringify(invalid))
        });
        await page.getByText('Invalid benchmark result:', { exact: false }).waitFor({ timeout: 2000 });
        assert.deepEqual((await readiness.getByRole('cell').allTextContents()).slice(1), ['Not measured', '—']);
      }
      await comparison.setInputFiles({
        name: 'future.json', mimeType: 'application/json', buffer: Buffer.from('{"version":2}')
      });
      await page.getByText('Expected a Rayfin first-load JSON', { exact: false }).waitFor();
      assert.deepEqual(importRequests, [], 'local result imports must not send network requests');
      await page.context().setOffline(true);

      await t.test('only the declared report identity can yield a successful measurement', async () => {
        const path = '/?state=select-report&selector=fixture-private-origin';
        const expectedUrl = new URL('/?state=other-report&selector=fixture-private-destination', scenario.url).href;
        for (const [file, url] of [['redirected-report', path], ['replacement-report', '/?state=change-report']]) {
          const result = await measure(file, url);
          assert.equal(result.status, 'failure');
          assert.equal(result.reason, 'unexpected-document');
          assert(Object.values(result.timings).every(value => value === null));
        }
        const accepted = await measure('expected-report', path, { expectedUrl }, 0);
        assert.equal(accepted.status, 'success');
        assert.equal(accepted.conditions.documentIdentity, 'explicit-final-url');
        assert(!JSON.stringify(accepted).includes('fixture-private-'));
      });

      await t.test('default Entra recognition uses a strict origin and no live sign-in', async () => {
        await writeFile(join(cwd, 'stub-entra.mjs'), `
          import { appendFile } from 'node:fs/promises';
          export async function prepare({ context, url }) {
            const local = new URL(url).origin;
            await context.route(candidate => candidate.origin !== local, async route => {
              const { origin, pathname } = new URL(route.request().url());
              if (pathname !== '/fixture-sign-in') return route.abort();
              await appendFile('stubbed-entra.log', origin + '\\n');
              await route.fulfill({ contentType: 'text/html', body: '<title>Stub identity</title><p>Local stub</p>' });
            });
          }
        `);
        const prepareModule = './stub-entra.mjs';
        const gate = await measure('entra-default', '/entra-redirect', { prepareModule });
        assert.equal(gate.status, 'auth-required');
        assert.equal(gate.authLayer, 'identity');
        assert(Object.values(gate.timings).every(value => value === null));
        const lookalike = await measure('entra-lookalike', '/entra-lookalike', { prepareModule });
        assert.equal(lookalike.reason, 'unexpected-document');
        assert.equal(lookalike.authLayer, null);
        const overridden = await measure('entra-override', '/entra-redirect', {
          prepareModule, auth: [{ layer: 'app', urlPrefixes: ['https://login.microsoftonline.com/fixture-sign-in'] }]
        });
        assert.equal(overridden.authLayer, 'app');
        assert.deepEqual((await readFile(join(cwd, 'stubbed-entra.log'), 'utf8')).trim().split('\n'), [
          'https://login.microsoftonline.com', 'https://login.microsoftonline.com.invalid', 'https://login.microsoftonline.com'
        ]);
      });

      await t.test('installed bin and viewer do not treat sign-in or incomplete renders as valid', async () => {
        const outcome = (file, path) => measure(file, path, { timeoutMs: 2500, auth: [
          ...scenario.auth, { layer: 'identity', urlPrefixes: [new URL('/identity', scenario.url).href] }
        ] });
        for (const [file, layer, httpStatus] of [
          ['host', 'host', 200], ['app', 'app', 200], ['redirect', 'identity', 200], ['forbidden', 'unknown', 403],
          ['selector-gate', 'app', 200], ['frame-gate', 'app', 200]
        ]) {
          const result = file === 'selector-gate' || file === 'frame-gate'
            ? await measure(file, `/?state=${file}`, { auth: [{ layer: 'app', selector: '.gate' }] })
            : await outcome(file, `/${file}`);
          assert.equal(result.status, 'auth-required');
          assert.equal(result.authLayer, layer);
          assert.equal(result.httpStatus, httpStatus);
          assert(Object.values(result.timings).every(value => value === null));
          assert(result.visuals.every(({ state, atMs }) => state === 'missing' && atMs === null));
        }
        const hidden = await measure('hidden-frame', '/?state=hidden-frame', {}, 0);
        assert.equal(hidden.status, 'success');
        const failed = await outcome('failed', '/?state=failure');
        assert.equal(failed.status, 'failure');
        assert.equal(failed.reason, 'visual-failed');
        assert.equal(failed.visuals[1].state, 'failed');
        assert.equal(failed.timings.allRequiredReadyMs, null);
        const timedOut = await outcome('missing', '/?state=missing');
        assert.equal(timedOut.status, 'timeout');
        assert.equal(timedOut.timings.allRequiredReadyMs, null);
        assert.deepEqual(timedOut.visuals.map(({ state }) => state), ['ready', 'missing']);
        assert.equal(timedOut.visuals[1].atMs, null);

        await comparison.setInputFiles(join(cwd, 'host.run.json'));
        await page.getByText('Deltas are hidden', { exact: false }).waitFor();
        assert.equal(await page.getByRole('cell', { name: 'auth-required', exact: true }).count(), 1);
        assert.deepEqual((await readiness.getByRole('cell').allTextContents()).slice(1), ['Not measured', '—']);
      });

      await t.test('required visuals default to in-viewport and explicit scope is recorded', async () => {
        const path = '/?state=offscreen';
        const initial = await measure('offscreen-trend', path, { timeoutMs: 2500 }, 0);
        assert.equal(initial.status, 'success');
        assert.deepEqual(initial.conditions.requiredVisuals, ['summary']);
        assert.equal(initial.timings.allRequiredReadyMs, initial.visuals[0].atMs);
        assert.deepEqual(initial.cohort.visuals, [
          { id: 'summary', inViewport: true }, { id: 'trend', inViewport: false }
        ]);
        const moved = await measure('late-move', '/?state=late-move', {}, 0);
        assert.deepEqual(moved.conditions.requiredVisuals, ['summary']);
        assert.equal(moved.cohort.visuals[1].inViewport, false);
        const included = await measure('included-trend', path, {
          visualScope: { include: ['trend'] },
          viewport: { ...scenario.viewport, fixturePrivateMetadata: 'never-export-this' }
        }, 0);
        assert.deepEqual(included.conditions.requiredVisuals, ['summary', 'trend']);
        assert.deepEqual(included.conditions.visualPolicy, {
          default: 'initial-viewport', declared: ['summary', 'trend'], include: ['trend'], exclude: []
        });
        assert.deepEqual(included.conditions.viewport, { width: 1440, height: 900 });
        assert.deepEqual(included.conditions.observedViewport, { width: 1440, height: 900 });
        assert(!JSON.stringify(included).includes('never-export-this'));
        assert.equal(included.cohort.visuals.find(({ id }) => id === 'trend').inViewport, false);
        const excluded = await measure('excluded-trend', path, { visualScope: { exclude: ['trend'] } }, 0);
        assert.deepEqual(excluded.conditions.requiredVisuals, ['summary']);
        assert.deepEqual(excluded.visuals.map(({ id }) => id), ['summary']);
        assert.deepEqual(excluded.cohort.visuals, initial.cohort.visuals);
        const noLayout = await measure('no-layout', '/?state=no-layout', { timeoutMs: 1200 });
        assert.equal(noLayout.reason, 'visual-cohort-unverified');
        assert.equal(noLayout.timings.allRequiredReadyMs, null);
        const explicit = await measure('explicit', '/?state=no-layout', { visualScope: { mode: 'explicit' } }, 0);
        assert.equal(explicit.cohort, null);
        assert.deepEqual(explicit.conditions.requiredVisuals, ['summary', 'trend']);
        const bogus = structuredClone(included);
        bogus.conditions.visualPolicy.include = [];
        await writeFile(join(cwd, 'cohort-bogus.json'), JSON.stringify(bogus));
        const cmp = (a, b) => npm(cwd, 'exec', '--no', '--', name, 'compare', a, b);
        await assert.rejects(cmp(coldFile, 'cohort-bogus.json'), { code: 1 });
        const legacy = structuredClone(cold);
        delete legacy.cohort;
        delete legacy.lcpObservation;
        legacy.conditions.visualPolicy.default = 'in-viewport';
        await writeFile(join(cwd, 'legacy.json'), JSON.stringify(legacy));
        assert.equal(JSON.parse((await cmp(coldFile, 'legacy.json')).stdout).comparable, true);
        legacy.visuals[1].inViewport = false;
        await writeFile(join(cwd, 'legacy.json'), JSON.stringify(legacy));
        await assert.rejects(cmp(coldFile, 'legacy.json'), { code: 1 });
        const different = JSON.parse((await cmp(coldFile, 'offscreen-trend.run.json')).stdout);
        assert.equal(different.comparable, true);
        assert.equal(different.cohortMismatch, true);
        assert(Number.isFinite(different.metrics.find(row => row.label === 'TTFB').delta));
        assert(Number.isFinite(different.metrics.find(row => row.label === 'FCP').delta));
        assert.equal(different.metrics.find(row => row.label === 'All required visuals ready').deltaReason,
          'different-required-cohorts');
        await comparison.setInputFiles(join(cwd, 'offscreen-trend.run.json'));
        await page.getByText('Required visual cohorts differ', { exact: false }).waitFor();
        assert.equal((await readiness.getByRole('cell').allTextContents()).at(-1), '—');
        await comparison.setInputFiles(join(cwd, 'cohort-bogus.json'));
        await page.getByText('Invalid benchmark result:', { exact: false }).waitFor();
        assert.deepEqual((await readiness.getByRole('cell').allTextContents()).slice(1), ['Not measured', '—']);
      });

      await t.test('embedded sign-in redirects are withheld and truncated LCP does not erase readiness', async () => {
        const auth = [{ layer: 'identity', urlPrefixes: [new URL('/identity', scenario.url).href] }];
        const gate = await measure('embedded-redirect', '/?state=frame-redirect', { auth, settleMs: 500 });
        assert.equal(gate.status, 'auth-required');
        assert.equal(gate.authLayer, 'identity');
        assert(Object.values(gate.timings).every(value => value === null));
        assert.equal(gate.cohort, null);
        const hidden = await measure('hidden-redirect', '/?state=hidden-frame-redirect', { auth }, 0);
        assert.equal(hidden.status, 'success');
        await writeFile(join(cwd, 'reveal-neutral.mjs'), `
          export async function prepare({ context }) {
            await context.addInitScript(() => {
              if (window !== window.top) return;
              document.addEventListener('DOMContentLoaded', () => {
                const frame = document.querySelector('#embedded');
                frame.addEventListener('load', () => {
                  if (frame.getAttribute('src') === '/identity/transient') {
                    setTimeout(() => { frame.hidden = false; }, 75);
                  }
                });
              });
            });
          }
        `);
        const revealed = await measure('neutral-after-hidden-auth', '/?state=hidden-frame-redirect', {
          auth, prepareModule: './reveal-neutral.mjs', settleMs: 800
        }, 0);
        assert.equal(revealed.status, 'success');
        assert.equal(revealed.authLayer, null);

        const short = await measure('short-observation', '/', { timeoutMs: 1800, settleMs: 1750 }, 0);
        assert.equal(short.status, 'success');
        assert.equal(short.lcpObservation, 'deadline');
        assert.equal(short.timings.allRequiredReadyMs, short.visuals[1].atMs);
        assert(short.timings.lcpObservedUntilMs < short.timings.allRequiredReadyMs + 1750);
        await comparison.setInputFiles(join(cwd, 'short-observation.run.json'));
        await page.getByText('LCP observation ended at the deadline', { exact: false }).waitFor();

        short.lcpObservation = 'settled';
        await writeFile(join(cwd, 'impossible-settle.json'), JSON.stringify(short));
        const result = await npm(cwd, 'exec', '--no', '--', name, 'compare', coldFile, 'impossible-settle.json').catch(error => error);
        assert.equal(result.code, 1);
        assert.match(JSON.parse(result.stdout).message, /observation window/);
        await comparison.setInputFiles(join(cwd, 'impossible-settle.json'));
        await page.getByText('Invalid benchmark result:', { exact: false }).waitFor();
        assert.deepEqual((await readiness.getByRole('cell').allTextContents()).slice(1), ['Not measured', '—']);
      });

      await t.test('optional screenshots stay bounded and separate from shareable results', async () => {
        assert.equal((await readdir(cwd)).filter(path => path.endsWith('.png')).length, 0);
        assert(!JSON.stringify(cold).includes('screenshot'));
        const runWithScreenshots = (config, output, dir) => npm(cwd, 'exec', '--no', '--', name, 'run',
          '--config', config, '--out', output, '--screenshots-dir', dir);
        await assert.rejects(runWithScreenshots('scenario.json', 'private-mixed/run.json', 'private-mixed'), { code: 1 });
        const { stdout } = await runWithScreenshots('scenario.json', 'diagnostic.suite.json', 'local-private');
        assert.equal(JSON.parse(stdout).complete, 5);
        const images = (await readdir(join(cwd, 'local-private'))).sort();
        assert.deepEqual(images, ['sample-01.png', 'sample-02.png', 'sample-03.png']);
        const png = await readFile(join(cwd, 'local-private', images[0]));
        assert.equal(png.subarray(1, 4).toString(), 'PNG');
        assert.equal(png.readUInt32BE(16), scenario.viewport.width);
        assert.equal(png.readUInt32BE(20), scenario.viewport.height);
        assert(!/local-private|screenshot|\.png/i.test(await readFile(join(cwd, 'diagnostic.suite.json'), 'utf8')));
        await assert.rejects(runWithScreenshots('host.json', 'blocked-diagnostic.json', 'blocked-private'), { code: 2 });
        assert.deepEqual(await readdir(join(cwd, 'blocked-private')), []);
      });

      await t.test('incompatible LCP windows hide only the LCP delta in installed consumers', async () => {
      const short = await measure('lcp-cutoff', '/', { timeoutMs: 1800, settleMs: 1750 }, 0);
      assert.equal(short.lcpObservation, 'deadline');
      assert(Number.isFinite(short.timings.lcpMs));
      const cmd = await npm(cwd, 'exec', '--no', '--', name, 'compare', coldFile, 'lcp-cutoff.run.json');
      const result = JSON.parse(cmd.stdout);
      assert.equal(result.comparable, true);
      const rows = Object.fromEntries(result.metrics.map(row => [row.label, row]));
      assert.equal(rows.LCP.delta, null);
      assert.equal(rows.LCP.deltaReason, 'incompatible-lcp-coverage');
      assert.equal(result.waterfalls[1][0].timings.lcpMs, short.timings.lcpMs);
      assert(Number.isFinite(rows['All required visuals ready'].delta));
      await page.locator('#baseline').setInputFiles(join(cwd, coldFile));
      await comparison.setInputFiles(join(cwd, 'lcp-cutoff.run.json'));
      await page.getByText('LCP delta is unavailable', { exact: false }).waitFor({ timeout: 3000 });
      assert.equal((await timingsTable.getByRole('row', { name: /^LCP / }).first().getByRole('cell').allTextContents()).at(-1), '—');
      });

      await t.test('installed CLI summarizes mixed results and compares different conditions without inventing values', async () => {
        const collect = async (label, state, settings, exitCode) => {
          const file = `${label}.suite.json`;
          await writeFile(join(cwd, `${label}.json`), JSON.stringify({
            ...scenario, label, cacheProfile: 'cold', runs: 3, timeoutMs: 1800, settleMs: 200,
            url: new URL(state, scenario.url).href, ...settings
          }));
          const completed = await run(`${label}.json`, file).catch(error => error);
          assert.equal(completed.code ?? 0, exitCode);
          const line = completed.stdout.trim().split(/\r?\n/);
          assert.equal(line.length, 1);
          return { file, result: await readJson(file), output: JSON.parse(line[0]) };
        };
        const mixed = await collect('mixed', '/?state=mixed', {}, 2);
        assert.equal(mixed.output.status, 'partial');
        const { result } = mixed;
        assert.equal(result.version, 2);
        assert.equal(result.conditions.httpCache, 'cleared-before-open');
        assert.deepEqual(result.samples.map(sample => sample.status), ['success', 'timeout', 'success']);
        assert.deepEqual([result.summary.total, result.summary.complete], [3, 2]);
        const scores = result.samples.filter(sample => sample.status === 'success')
          .map(sample => sample.timings.allRequiredReadyMs);
        const missingTrend = result.samples[1].visuals.find(visual => visual.id === 'trend');
        assert(missingTrend.dataCommittedMs > 0);
        assert.equal(missingTrend.atMs, null);
        for (const sample of result.samples.filter(sample => sample.status === 'success')) {
          assert(sample.visuals.every(visual => visual.dataCommittedMs > 0 && visual.dataCommittedMs < visual.atMs));
        }
        assert.deepEqual(result.summary.metrics.allRequiredReadyMs, {
          count: 2, p50: Math.min(...scores), p75: Math.max(...scores)
        });
        const complete = await collect('complete', '/', { runs: scenario.runs, viewport: { width: 1280, height: 900 } }, 0);
        assert.deepEqual([complete.result.summary.total, complete.result.summary.complete], [5, 5]);
        const mixedCoverage = await collect('mixed-coverage', '/?state=mixed-lcp-coverage',
          { runs: 2, timeoutMs: 3000, settleMs: 1900 }, 0);
        const [settledSample, deadlineSample] = mixedCoverage.result.samples;
        assert.equal(settledSample.lcpObservation, 'settled');
        assert.equal(deadlineSample.lcpObservation, 'deadline');
        const { lcpCoverage, metrics: coverageMetrics } = mixedCoverage.result.summary;
        assert.deepEqual(coverageMetrics.lcpMs, {
          count: 1, p50: settledSample.timings.lcpMs, p75: settledSample.timings.lcpMs
        });
        assert.equal(lcpCoverage.deadline.candidates.p50, deadlineSample.timings.lcpMs);
        assert.equal(lcpCoverage.deadline.cutoffs.p50, deadlineSample.timings.lcpObservedUntilMs);
        assert.equal(coverageMetrics.allRequiredReadyMs.count, 2);
        const blocked = await collect('blocked', '/host', { runs: 2 }, 2);
        assert.equal(blocked.output.status, 'incomplete');
        assert.deepEqual(blocked.result.summary.outcomes, { success: 0, 'auth-required': 2, timeout: 0, failure: 0 });
        assert.deepEqual(blocked.result.summary.metrics.allRequiredReadyMs, { count: 0, p50: null, p75: null });
        await comparison.setInputFiles(join(cwd, blocked.file));
        await page.getByRole('cell', { name: /sign-in-page \/ host \(2\)/ }).waitFor();
        const compare = (left, right, format) => npm(cwd, 'exec', '--no', '--', name, 'compare',
          left.file, right.file, '--format', format);
        const mixedLcpSelf = JSON.parse((await compare(mixedCoverage, mixedCoverage, 'json')).stdout);
        assert.equal(mixedLcpSelf.metrics.find(row => row.label === 'LCP (p50)').delta, 0);
        assert.equal(mixedLcpSelf.metrics.find(row => row.label === 'LCP observed until (p50)').delta, null);
        const variable = await collect('variable', '/?state=variable-cohort', { runs: 2 }, 0);
        assert.deepEqual(variable.result.summary.cohorts, [
          { ids: ['summary', 'trend'], count: 1 }, { ids: ['summary'], count: 1 }
        ]);
        assert.deepEqual(variable.result.summary.metrics.allRequiredReadyMs, { count: 0, p50: null, p75: null });
        const variableComparison = JSON.parse((await compare(variable, variable, 'json')).stdout);
        assert.equal(variableComparison.comparable, true);
        assert.equal(variableComparison.cohortMismatch, true);
        for (const label of ['TTFB (p50)', 'FCP (p50)', 'LCP (p50)']) {
          assert.equal(variableComparison.metrics.find(row => row.label === label).delta, 0);
        }
        assert.equal(variableComparison.metrics.find(row => row.label === 'All required visuals ready (p50)').deltaReason,
          'different-required-cohorts');
        assert.match((await compare(variable, variable, 'markdown')).stdout, /readiness deltas withheld/i);
        const json = JSON.parse((await compare(mixed, complete, 'json')).stdout.trim());
        assert.equal(json.comparable, true);
        assert.equal(json.waterfalls[0][1].visuals.find(visual => visual.id === 'trend').renderMs, null);
        assert(json.conditions.some(condition => condition.key === 'viewport' && condition.different));
        const same = JSON.parse((await compare(mixed, mixed, 'json')).stdout.trim());
        assert(same.conditions.every(condition => !condition.different));
        const resized = structuredClone(complete);
        resized.file = 'resized.suite.json';
        resized.result.samples[0].conditions.observedViewport = { width: 1200, height: 900 };
        await writeFile(join(cwd, resized.file), JSON.stringify(resized.result));
        const observed = JSON.parse((await compare(complete, resized, 'json')).stdout);
        assert.equal(observed.comparable, true);
        assert.equal(observed.conditions.find(condition => condition.key === 'viewport').different, false);
        assert.deepEqual(observed.conditions.find(condition => condition.key === 'observedViewport'), {
          key: 'observedViewport', different: true, values: [
            [{ width: 1280, height: 900, count: 5 }],
            [{ width: 1200, height: 900, count: 1 }, { width: 1280, height: 900, count: 4 }]
          ]
        });
        assert.match((await compare(complete, resized, 'markdown')).stdout, /Observed viewport.*1200/);
        await page.locator('#baseline').setInputFiles(join(cwd, complete.file));
        await comparison.setInputFiles(join(cwd, resized.file));
        const viewportRow = page.getByRole('row', { name: /^Observed viewport/ });
        await viewportRow.getByText(/1200/).waitFor({ timeout: 3000 });
        assert.match(await viewportRow.innerText(), /1280/);
        assert.match((await compare(mixed, complete, 'markdown')).stdout, /different conditions/i);
        const unavailable = await compare(mixed, blocked, 'json').catch(error => error);
        assert.equal(unavailable.code, 2);
        assert.equal(JSON.parse(unavailable.stdout).comparable, false);
        const impossible = { ...result, summary: { ...result.summary, complete: 3 } };
        await writeFile(join(cwd, 'impossible.json'), JSON.stringify(impossible));
        const rejected = await compare({ file: 'impossible.json' }, complete, 'json').catch(error => error);
        assert.equal(rejected.code, 1);
        assert.match(JSON.parse(rejected.stdout).message, /Invalid benchmark result/);
        await page.locator('#baseline').setInputFiles(join(cwd, mixed.file));
        await comparison.setInputFiles(join(cwd, complete.file));
        await timingsTable.getByRole('row', { name: 'All required visuals ready (p50)', exact: false }).waitFor();
        const waterfall = page.getByRole('region', { name: 'Baseline waterfall' });
        await waterfall.getByLabel('Sample').selectOption('1');
        const trend = waterfall.getByRole('row', { name: /^trend/ });
        assert.match(await trend.innerText(), /ms\s+Not measured\s+Not measured\s+missing/);
      });
    });
  } finally {
    await rm(cwd, { recursive: true, force: true, maxRetries: 3 });
  }
});
