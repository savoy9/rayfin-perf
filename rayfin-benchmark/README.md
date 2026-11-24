# Rayfin first-load benchmark alpha

`rayfin-first-load` measures direct browser navigation, browser paint milestones, and when the app reports its required visuals are ready. It never clicks a sign-in gate during measurement. The Rayfin comparison viewer reads run files locally without uploading them.

## Quickstart: install, run, compare

1. **Install in a new folder.** Requires Node 22+, npm (with access to `playwright-core` through your configured feed), and Microsoft Edge on Windows or Playwright Chromium on Linux. For Google Chrome, add `"browser": { "channel": "chrome" }` to the copied scenarios. Save `rayfin-first-load-0.1.0-alpha.5.tgz` in a new folder, then run these commands in PowerShell from that folder:

   ```powershell
   npm init -y
   npm install ./rayfin-first-load-0.1.0-alpha.5.tgz
   Copy-Item .\node_modules\rayfin-first-load\fixture.config.json .\scenario.json
   $candidate = Get-Content .\scenario.json -Raw | ConvertFrom-Json
   $candidate.label = "Candidate fixture"
   $candidate | ConvertTo-Json -Depth 6 | Set-Content .\candidate.json
   ```

   On Linux, install the Chromium version pinned by the package with `npm exec --no -- playwright-core install --with-deps --no-shell chromium` if your environment permits the browser and OS dependencies to be installed.

2. **Start the tenant-neutral example.** Leave this terminal running. The fixture serves a synthetic report on loopback port 4177 and already calls the author hook for `summary` and `trend`. It requires no Fabric account.

   ```powershell
   node .\node_modules\rayfin-first-load\fixture.mjs
   ```

3. **Produce and compare two five-sample suites.** Open a second PowerShell terminal in the same folder:

   ```powershell
   npm exec --no -- rayfin-first-load run --config .\scenario.json --out .\baseline.suite.json
   npm exec --no -- rayfin-first-load run --config .\candidate.json --out .\candidate.suite.json
   npm exec --no -- rayfin-first-load compare .\baseline.suite.json .\candidate.suite.json --format markdown
   Start-Process http://127.0.0.1:4177/viewer/
   ```

   Choose `baseline.suite.json` as **Baseline** and `candidate.suite.json` as **Comparison**. Expect `5/5` complete in each suite. The Rayfin app serves its static assets on loopback, then reads the selected files in the browser without any network requests for their contents. It also works with the browser offline after the app loads. The sample selector shows a browser and per-visual waterfall. These results verify the workflow, not protected-app performance. Stop the fixture with Ctrl+C when done. Use fresh output names for repeat runs; the CLI will not overwrite a file.

## Add the hook to your app

Install the same tarball in the app project and import the hook in the browser bundle. The synthetic fixture's source (`node_modules\rayfin-first-load\fixture.mjs`) shows the plain DOM equivalent. Give each declared container a stable ID and reserve its initial layout space even before its chart renders:

```html
<section data-rayfin-visual="trend" style="min-height: 280px"></section>
```

```js
import { visualLayoutReady, visualDataCommitted, visualReady, visualFailed } from 'rayfin-first-load/render-ready';

// Call once after mounting the declared containers and applying their initial
// layout, without waiting for chart data or render callbacks.
visualLayoutReady();

function onTrendDataCommitted() {
  visualDataCommitted('trend');
}

// Call this from the chart renderer's completion callback, after the overlay is gone.
function onInitialTrendRendered(chartElement) {
  visualReady('trend', chartElement);
}

// Call this from the terminal error path for the same visual.
function onTrendFailed() {
  visualFailed('trend');
}
```

Use stable IDs that match the scenario's visual IDs. The browser freezes membership at the first intersection observations after `visualLayoutReady()`; keep the initial container layout stable through that update. A positive intersection of a CSS-visible container counts. Later scrolling, movement, and render callbacks do not change membership. For a replaceable render, pass `visualReady` a third argument that returns whether the render is still current. That hook reports **author-reported readiness after a rendering opportunity**, not proof of pixel paint or data correctness. Neither a data commit nor a missing loading placeholder is enough.

## Configure the scenario and sign-in

Copy the fixture config and set `label`, `evidence` (`fixture` or `protected-test`), the direct `url`, `viewport` in CSS pixels, nonempty `requiredVisuals`, and `timeoutMs`. Optional `settleMs` defaults to 500. `browser` accepts `channel` (`msedge` or `chrome`) and `headless` (default `true`). Use the same browser version and app initial state when comparing like-for-like runs.

- The measured URL must match `url` exactly, including query parameters and fragments. For a known HTTP redirect or deterministic initial history update, set `expectedUrl` to the exact final URL. A full second document load is not part of the same sample. Use a safe label to identify your report: the CLI records the identity policy but does not serialize either URL.
- By default, `requiredVisuals` declares candidates. An ID is required if its container was initially in view or `visualScope.include` forces it in, unless `visualScope.exclude` removes it. Includes can add IDs; exclusions must be declared and cannot also be included. Each declared or included ID needs exactly one container in the main document. Missing or ambiguous membership yields `visual-cohort-unverified`; an empty frozen cohort yields `visual-cohort-empty`, never a duration. An initially visible chart that never reports readiness stays required. To keep a fixed list in an app not yet wired for initial layout, set `"visualScope": { "mode": "explicit" }`; the list plus overrides is required regardless of visibility, and no cohort observation is claimed. Raw results record the effective `conditions.requiredVisuals`, declared `conditions.visualPolicy`, and the frozen `cohort` (timestamp and observed membership). The measured `conditions.observedViewport` is separate from the requested `conditions.viewport` (width and height only). A render callback's `visuals[].inViewport` is a separate observation, not cohort evidence.
- Set `runs` to an integer from 1 to 30 for a version 2 suite. Suites use one protocol: `cacheProfile: "cold"` clears the browser HTTP cache before every open. The browser uses new tabs in the same temporary profile with service workers blocked. This does not reset site storage, connections, or upstream/model caches. Earlier one/two-file calls without `runs` still emit version 1, including the legacy `cold-then-primed` pair.
- **Already signed in:** For a protected app, use approved hosting enrollment **before** timing in the same temporary browser context. An optional private `prepareModule` (path relative to the scenario) exports `async function prepare({ context, url })`. It can open and close a setup tab using the normal hosting and app sign-in flows, if needed. During the timed direct open, the app should silently resume its existing delegated session through its supported SDK. It must not need a click. The CLI does not reuse a personal profile or export/import browser state. Keep your module, tenant-specific scenario, and real results private.
- **Sign-in required:** Configure `auth` rules with a `layer` (`host`, `app`, or `identity`) and any of an exact `title`, visible CSS `selector`, or absolute `urlPrefixes` (origin and path prefix). The CLI checks the main page and visible embedded frames, including known auth URLs in their document redirect chains. Built-in checks recognize the host title `Sign in required` and the exact standard Entra origin `https://login.microsoftonline.com`; configure any other identity origins explicitly. Your app can mark its gate with `data-rayfin-auth="app"`. A known gate or a top-level HTTP 401/403 produces `auth-required` with null timings, even when the top-level document returns HTTP 200. An unrecognized gate with no ready signals may be a timeout or an unexpected document, never a successful load. To try it locally, change the fixture scenario's `url` to `http://127.0.0.1:4177/host`; expect exit 2, an `incomplete` suite, and `status: "auth-required"`, `authLayer: "host"`, and `httpStatus: 200` for every sample.

Unattended sign-in, relaunch, and renewal are not qualified in this alpha.

## Interpret the output

Version 2 results store every raw sample and summarize total/complete counts, outcomes, completed counts by required cohort, and per-metric p50/p75. The percentiles use nearest rank (`ceil(p × n)` in ascending order), counting only non-null observations from completed samples. Empty distributions have count 0 and null percentiles. A suite with multiple completed cohorts keeps raw readiness samples but does not pool report readiness. Different or varying cohorts suppress readiness deltas, not comparable browser timings. The compare command and viewer validate both file versions and reject contradictory observations or summaries before displaying a delta. They show configured viewport separately from observed viewport, including counts by observed size or missing observation. Genuine condition differences are shown; any delta describes the samples and does not identify a cause. Use the current CLI/viewer to open new suites.

Times are milliseconds from navigation start. TTFB and FCP are browser timings; LCP is the last observed candidate, or null if none was observed. It never stands in for report readiness. `lcpObservedUntilMs` is the actual observation cutoff; `lcpObservation` is `settled` when the requested post-readiness interval elapsed, `deadline` when observation ended at the budget, or null if no observation was recorded. An early visual failure can also end observation (`stopped`). A successful sample can have a shorter LCP window and still preserve its measured readiness. `dataCommittedMs` measures an optional app signal; `allRequiredReadyMs` uses the last required author-reported render completion, or null when the sample is incomplete. Neither confirms exact pixel paint or data correctness.

`summary.lcpCoverage` reports completed-sample counts, candidate percentiles, and cutoff percentiles separately for settled, deadline-limited, and unknown windows. The main suite LCP percentile includes only settled candidates. LCP deltas require settled candidates on both sides and the same requested post-readiness interval. Deadline-limited candidates and actual cutoffs remain available in raw samples and the waterfall. An unavailable LCP delta does not suppress otherwise comparable metrics.

Non-interactive capture writes one JSON status line to stdout. Exit 0 means all samples completed; exit 2 means one or more samples did not finish successfully (see `status` and `outcomes`); exit 1 means setup, validation, or output failed. Compare emits one JSON line by default (`--format json`); `--format markdown` opts into a human report. Compare exits 0 when at least one measured metric has a delta, 2 when none do, and 1 on invalid input. There are no performance thresholds.

**Optional private diagnostics:** Add `--screenshots-dir .\private-diagnostics` to `run` to save viewport PNGs for successful samples among the first three opens. Select a new directory under an existing parent, separate from the result files. Capture occurs after timing and is off by default. Screenshots can contain private report pixels; keep them local. No image or path is stored in result JSON, and sign-in and other incomplete samples are not captured.

## Build from source

From the benchmark package directory, run `npm ci` using your configured managed feed, then `npm run build:fabric` to build the static-only app described in `rayfin/rayfin.yml` using the React/Vite frontend from the Rayfin blank-app scaffold. Auth, data, storage and functions are disabled for this viewer; no backend or tenant is needed. `npm test` packs, inspects and installs the artifact in a fresh temporary npm project. It runs the installed CLI, drives the production viewer and checks for no network requests during result import. To test an existing archive, set `RAYFIN_ACCEPTANCE_TARBALL` to its absolute path before `npm test`. The gate reports SHA-256. To build a local handoff archive, use `npm pack --pack-destination <output-directory>`. The package is marked private.
