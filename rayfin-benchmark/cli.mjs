#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { chromium } from 'playwright-core';
import { capture } from './capture.mjs';
import { compareResults, createSuite, validateResult } from './results.js';

const require = createRequire(import.meta.url);
const playwrightVersion = require('playwright-core/package.json').version;
const emit = value => process.stdout.write(`${JSON.stringify(value)}\n`);

function reportUrl(value) {
  if (typeof value !== 'string') throw new Error('Report URLs must be absolute HTTP(S) URLs.');
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('Report URLs must be absolute HTTP(S) URLs without embedded credentials.');
  }
  return url.href;
}

function validate(config) {
  const url = reportUrl(config.url);
  const expectedUrl = config.expectedUrl === undefined ? url : reportUrl(config.expectedUrl);
  const { viewport, requiredVisuals, timeoutMs, settleMs = 500, auth = [], browser = {},
    cacheProfile = 'cold', runs } = config;
  const channel = browser.channel ?? (process.platform === 'linux' ? 'chromium' : 'msedge');
  const integer = (value, min, max) => Number.isInteger(value) && value >= min && value <= max;
  const visualIds = ids => Array.isArray(ids) && ids.every(id => typeof id === 'string' && id.trim()) &&
    new Set(ids).size === ids.length;
  if (!['fixture', 'protected-test'].includes(config.evidence) ||
      !['cold', 'cold-then-primed'].includes(cacheProfile) ||
      (runs !== undefined && (!integer(runs, 1, 30) || cacheProfile !== 'cold')) ||
      typeof config.label !== 'string' || !config.label.trim() ||
      !integer(viewport?.width, 1, 7680) || !integer(viewport?.height, 1, 4320) ||
      !visualIds(requiredVisuals) || !requiredVisuals.length ||
      !integer(timeoutMs, 250, 600000) || !integer(settleMs, 0, timeoutMs - 1) ||
      !['msedge', 'chrome', 'chromium'].includes(channel) ||
      (browser.headless !== undefined && typeof browser.headless !== 'boolean') ||
      (config.prepareModule !== undefined && typeof config.prepareModule !== 'string') ||
      !Array.isArray(auth)) throw new Error('Invalid configuration; see README for the required settings.');
  const scope = config.visualScope === undefined ? {} : config.visualScope;
  if (!scope || typeof scope !== 'object' || Array.isArray(scope)) throw new Error('Invalid visualScope.');
  const { include = [], exclude = [], mode = 'initial-viewport' } = scope;
  if (!['initial-viewport', 'explicit'].includes(mode) || !visualIds(include) || !visualIds(exclude) ||
      exclude.some(id => !requiredVisuals.includes(id) || include.includes(id))) {
    throw new Error('Invalid visualScope: exclusions must be declared and cannot also be included.');
  }
  const declaredVisuals = [...new Set([...requiredVisuals, ...include])];
  const effectiveVisuals = declaredVisuals.filter(id => !exclude.includes(id));
  if (!effectiveVisuals.length) throw new Error('At least one effective visual is required.');
  const rules = auth.map(rule => {
    if (!['host', 'app', 'identity'].includes(rule?.layer) ||
        !(rule.title || rule.selector || rule.urlPrefixes?.length) ||
        (rule.title !== undefined && typeof rule.title !== 'string') ||
        (rule.selector !== undefined && typeof rule.selector !== 'string') ||
        (rule.urlPrefixes !== undefined && !Array.isArray(rule.urlPrefixes))) {
      throw new Error('Invalid sign-in rule.');
    }
    return { ...rule, urlPrefixes: rule.urlPrefixes?.map(value => {
      const prefix = new URL(value);
      return { origin: prefix.origin, pathname: prefix.pathname };
    }) };
  });
  return { ...config, url, expectedUrl, settleMs,
    auth: [...rules, { layer: 'host', title: 'Sign in required' }], cacheProfile,
    viewport: { width: viewport.width, height: viewport.height },
    requiredVisuals: effectiveVisuals,
    layoutVisuals: declaredVisuals,
    visualPolicy: { default: mode, declared: requiredVisuals, include, exclude },
    browser: { channel, headless: browser.headless ?? true }
  };
}

async function main() {
  const args = process.argv.slice(2);
  if (args[0] === 'compare') return compareFiles(args.slice(1));
  if (args[0] === 'run') args.shift();
  const { values } = parseArgs({ options: {
    config: { type: 'string' }, out: { type: 'string', multiple: true }, help: { type: 'boolean' },
    'screenshots-dir': { type: 'string' }
  }, args });
  if (values.help) {
    console.log('rayfin-first-load run --config <scenario.json> --out <result.json> [--screenshots-dir <new-private-dir>]\n' +
      'rayfin-first-load compare <baseline.json> <candidate.json> [--format json|markdown]');
    return;
  }
  const outputs = values.out?.map(path => resolve(path));
  if (!values.config || !outputs?.length || outputs.length > 2 ||
      new Set(outputs).size !== outputs.length || outputs.includes(resolve(values.config))) {
    throw new Error('Supply --config and one or two distinct --out paths. See --help.');
  }
  const config = validate(JSON.parse(await readFile(values.config, 'utf8')));
  if (config.runs !== undefined && outputs.length !== 1) throw new Error('A repeated suite needs exactly one --out path.');
  const screenshotDir = values['screenshots-dir'] !== undefined ? resolve(values['screenshots-dir']) : null;
  if (screenshotDir) {
    const canonicalDir = join(await realpath(dirname(screenshotDir)), relative(dirname(screenshotDir), screenshotDir));
    for (const path of outputs) {
      let parent = dirname(path);
      // Resolve the closest existing ancestor to detect aliased output parents on Windows too.
      while (true) {
        try {
          const output = join(await realpath(parent), relative(parent, path));
          const nested = relative(canonicalDir, output);
          if (nested === '' || (!isAbsolute(nested) && nested !== '..' && !nested.startsWith(`..${sep}`))) {
            throw new Error('Screenshots and result JSON must use separate directories.');
          }
          break;
        } catch (error) {
          if (error.code !== 'ENOENT' || dirname(parent) === parent) throw error;
          parent = dirname(parent);
        }
      }
    }
    await mkdir(canonicalDir);
  }
  let prepare;
  if (config.prepareModule) {
    const file = isAbsolute(config.prepareModule)
      ? config.prepareModule : resolve(dirname(values.config), config.prepareModule);
    ({ prepare } = await import(pathToFileURL(file)));
    if (typeof prepare !== 'function') throw new Error('Preparation module must export prepare({ context, url }).');
  }
  const profile = await mkdtemp(join(tmpdir(), 'rayfin-first-load-'));
  try {
    const context = await chromium.launchPersistentContext(profile, {
      ...config.browser, viewport: config.viewport, serviceWorkers: 'block', deviceScaleFactor: 1,
      locale: 'en-US', timezoneId: 'UTC'
    });
    try {
      if (prepare) await prepare({ context, url: config.url });
      const url = new URL(config.url);
      const conditions = {
        documentIdentity: config.expectedUrl === config.url ? 'exact-url' : 'explicit-final-url',
        targetHasQueryOrFragment: !!(url.search || url.hash),
        ...config.browser,
        browserVersion: context.browser().version(),
        playwrightVersion,
        platform: process.platform,
        viewport: config.viewport,
        observedViewport: null,
        deviceScaleFactor: 1,
        locale: 'en-US',
        timezone: 'UTC',
        network: 'unthrottled',
        serviceWorkers: 'blocked',
        storage: 'fresh-temporary-profile-reused-within-suite',
        preparation: prepare ? 'operator-supplied-untimed' : 'none',
        upstreamCache: 'uncontrolled',
        timeoutMs: config.timeoutMs,
        postReadyObservationMs: config.settleMs,
        requiredVisuals: config.requiredVisuals,
        visualPolicy: config.visualPolicy
      };
      const samples = [];
      for (let index = 0; index < (config.runs ?? outputs.length); index++) {
        const primed = config.cacheProfile === 'cold-then-primed' && index === 1 && samples[0]?.status === 'success';
        const result = await capture(context, config, {
          ...conditions, httpCache: primed ? 'primed-by-previous-valid-open' : 'cleared-before-open'
        }, !primed, screenshotDir && index < 3 ? join(screenshotDir, `sample-0${index + 1}.png`) : null);
        validateResult(result);
        samples.push(result);
        if (config.runs === undefined) await writeFile(outputs[index], `${JSON.stringify(result, null, 2)}\n`, { flag: 'wx' });
      }
      const suite = config.runs === undefined ? null : createSuite(samples);
      if (suite) await writeFile(outputs[0], `${JSON.stringify(suite, null, 2)}\n`, { flag: 'wx' });
      const complete = samples.filter(sample => sample.status === 'success').length;
      const status = suite?.status ?? (samples.length === 1 ? samples[0].status
        : complete === samples.length ? 'success' : complete ? 'partial' : 'incomplete');
      emit({ status, total: samples.length, complete,
        outcomes: samples.map(({ status, reason, authLayer }) => ({ status, reason, authLayer })) });
      if (complete !== samples.length) process.exitCode = 2;
    } finally {
      await context.close();
    }
  } finally {
    await rm(profile, { recursive: true, force: true, maxRetries: 3 });
  }
}

async function compareFiles(args) {
  const { values, positionals } = parseArgs({
    args, allowPositionals: true, options: { format: { type: 'string', default: 'json' } }
  });
  if (positionals.length !== 2 || !['json', 'markdown'].includes(values.format)) {
    throw new Error('Usage: rayfin-first-load compare <baseline.json> <candidate.json> [--format json|markdown].');
  }
  const comparison = compareResults(...await Promise.all(positionals.map(async path => {
    const file = JSON.parse(await readFile(path, 'utf8'));
    if (!file) throw new Error('Invalid benchmark result: empty file.');
    return file;
  })));
  if (values.format === 'json') emit(comparison);
  else {
    const text = value => String(value).replace(/[\\`*_<>|[\]\r\n]/g, char => /\s/.test(char) ? ' ' : `\\${char}`);
    const ms = value => value === null ? 'Not measured' : `${value.toFixed(1)} ms`;
    const [baseline, candidate] = comparison.runs;
    const differences = comparison.conditions.filter(condition => condition.different);
    const viewports = comparison.conditions.find(row => row.key === 'observedViewport');
    const configured = comparison.conditions.find(row => row.key === 'viewport')?.values ?? [];
    const size = viewport => Number.isInteger(viewport?.width) && Number.isInteger(viewport?.height)
      ? `${viewport.width}×${viewport.height}` : 'not recorded';
    const viewportText = rows => rows.map(({ width, height, count }) =>
      `${size({ width, height })} (${count})`).join(', ');
    const truncated = comparison.waterfalls.some(samples => samples.some(sample =>
      sample.status === 'success' && sample.lcpObservation === 'deadline'));
    const coverage = run => Object.entries(run.lcpCoverage)
      .map(([kind, { samples, candidates }]) => `${kind}: ${candidates.count}/${samples} candidates`).join(', ');
    const lcpWithheld = comparison.metrics.some(row => row.label.startsWith('LCP') &&
      !row.label.startsWith('LCP observed') && row.deltaReason === 'incompatible-lcp-coverage');
    const lines = ['# Rayfin first-load comparison', '',
      `Baseline: ${text(baseline.label)} (${baseline.complete}/${baseline.total} complete)`,
      `Comparison: ${text(candidate.label)} (${candidate.complete}/${candidate.total} complete)`, '',
      ...(comparison.cohortMismatch ? ['Required visual cohorts differ; readiness deltas withheld.', ''] : []),
      ...(truncated ? ['LCP observation ended at the deadline in at least one completed sample.', ''] : []),
      ...(lcpWithheld ? ['LCP delta is unavailable without comparable settled coverage.', ''] : []),
      ...(differences.length ? [`Different conditions (${differences.map(condition => text(condition.key)).join(', ')}); deltas are not causal.`, ''] : []),
      `Configured viewport (CSS px): ${size(configured[0])} → ${size(configured[1])}`,
      `Observed viewport (CSS px, sample counts): ${viewportText(viewports.values[0])} → ${viewportText(viewports.values[1])}`, '',
      `LCP coverage (candidates/completed samples by window): ${coverage(baseline)} → ${coverage(candidate)}. Suite LCP percentiles use settled samples only.`, '',
      ...(!comparison.comparable ? ['No comparable completed measurements.', ''] : []),
      '| Metric | Baseline | Comparison | Difference |', '|---|---:|---:|---:|',
      ...comparison.metrics.map(row => `| ${text(row.label)} | ${ms(row.values[0])} | ${ms(row.values[1])} | ${ms(row.delta)} |`)];
    process.stdout.write(`${lines.join('\n')}\n`);
  }
  if (!comparison.comparable) process.exitCode = 2;
}

main().catch(error => {
  console.error(`Could not complete benchmark: ${error.message}`);
  emit({ status: 'error', message: error.message });
  process.exitCode = 1;
});
