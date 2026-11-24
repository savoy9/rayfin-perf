# Rayfin Pulse beta

Tenant-neutral measurement toolkit, **`rayfin-pulse` v1** schema. This is a clean
break from `rayfin-first-load`; alpha files and pinned artifacts are unchanged
and cannot be imported. Measurement only: no optimization, correctness/pixel
assertions, caller budget enforcement, sign-in automation, or tenant writes.

## Local quickstart

Node 22 or newer and a supported installed Chromium browser are required. The
SDK has zero dependencies; Playwright is confined to the CLI.

```powershell
cd rayfin-pulse
npm ci --ignore-scripts --no-audit --no-fund
npm test
node test/packaged.mjs
```

In this managed environment use the already configured private npm feed. Never
copy its credentials or configuration into a consumer or artifact. On Windows,
the acceptance gate uses installed Edge; on Ubuntu it uses Playwright Chromium:
`node test/packaged.mjs --install-browser`. The latter downloads a browser and
requires the standard hosted Ubuntu system dependencies. It requires no tenant,
Windows machine, Fabric capacity or sign-in. No workflow runs are started by
these instructions. The existing private-main, manual-dispatch workflow retains
its billing and dispatch guardrails.

`artifacts/` contains three private package tarballs. Install all three explicitly
in a clean consumer (`npm install <sdk.tgz> <cli.tgz> <fabric.tgz>`). No publication
is needed or performed. The packaged gate installs exactly those tarballs,
checks their SHA-256 digests before and after the consumer run, and exercises the
installed binaries (both `pulse` and `rayfin-pulse` via `node_modules/.bin`), modules,
fixture and dashboard. Locally verified on Windows only (npm `.cmd` shims); the
POSIX symlink path is covered by design (`bin.mjs` always calls `cli()`) but
remains unverified until the manual hosted Ubuntu gate is run.

```powershell
pulse init
pulse bench http://127.0.0.1:5173 --channel msedge --out browser.pulse.json
pulse run scenario.json --channel msedge --label baseline --out baseline.pulse.json
pulse compare baseline.pulse.json candidate.pulse.json third.pulse.json --format markdown
pulse open baseline.pulse.json candidate.pulse.json
```

`bench` is deliberately **browser-only**, including on instrumented pages: it
does not guess your report identity or visual cohort. `reportReadyMs` remains
null, status is `not-instrumented`, and completion is not claimed. Use `run` to
declare the report and cohort. Bench LCP is **window-limited**: the largest
candidate observed within a bounded browser-clock window after FCP (default
3000 ms, tune with `--window-ms`; the run deadline must exceed FCP + window).
A shell paint followed by a quiet gap does not end the window early, but a
visual rendering after the window is not seen; window-limited LCP is labelled as
such in CLI, JSON and dashboard and is never presented as settled. Supported channels: `msedge`, `chrome`, `chromium`
(default Playwright-managed Chromium). No browser is silently downloaded.

Outputs are checked **before launching a browser**: existing files, missing
parent directories and non-writable paths fail immediately. Results are written
to an exclusive hidden `.<name>.<random>.partial` file in the same directory and
then linked/copied to the final name without overwriting; on any failure
(including `browser-launch-failed`) the temp file is removed and the destination
is never created, so the same command can be retried. Concurrent or user files at
the destination are never overwritten. `browser-launch-failed` prints install and
`--channel` guidance without echoing browser errors. `pulse` and `rayfin-pulse`
are installed through `bin.mjs`, which calls the exported `cli()` entrypoint (no
`import.meta`/argv self-detection, so POSIX npm symlinks invoke it). Exit codes: `0` captured or utility success, `1` invalid
input/setup, `2` captured suite with incomplete/gated/failed samples. CLI errors
use sanitized codes; browser errors, URLs and local paths are never echoed.

## Instrumentation contract

```javascript
import { createPulse } from '@rayfin-pulse/sdk';

const pulse = window.__rayfinPulse = createPulse({
  reportId: 'sales-report',
  visualIds: ['summary', 'trend', 'detail'], // registered pool
  initialVisuals: ['summary', 'trend'],        // load cohort (default: whole pool)
  spanIds: ['boot'],
  maxSpans: 2000                                  // excess spans are dropped and counted
});
const scope = pulse.scope; // Capture before launching this generation's work.
pulse.startSpan('boot', scope);
pulse.visualLayoutReady(scope); // May precede asynchronous child mounts.
pulse.visualQueryStart('summary', scope);
// After query data has been committed to the visual:
pulse.visualDataCommitted('summary', scope);
// After the renderer's own async work has finished:
pulse.visualReady('summary', scope, element);
pulse.endSpan('boot', scope);
```

All required visuals must signal query start, data commit, and ready, in order.
The SDK records durations from **actual hook observations**, not an inferred
query engine interval. Ready is the author's signal after two animation-frame
opportunities with the element still connected and `isCurrent()` true; it is
**not proof of paint, visibility, pixel correctness or a causal critical path**.
`visualReady(id, scope, element, isCurrent)` handles null/detached refs without
throwing. `visualFailed(id, scope)` fails the sample. SDK calls on unregistered
IDs throw; stale tokens return false or are ignored. Snapshot copies never
expose DOM nodes or payload data.

Visual and custom-span IDs are disjoint and together limited to 100. Span
storage is bounded by `maxSpans`; excess spans are dropped and reported as
`droppedSpans` rather than throwing into app callbacks. A caller-supplied RUM
client is used as-is and a throwing RUM client only increments `rumErrors`.

For each declared interaction the runner arms `beginInteraction(step.id,
step.requiredVisuals)` bound to the input Pulse itself dispatches, never while
Playwright waits for actionability: `click` arms on the first trusted
`pointerdown` from Playwright's click on the resolved element; `type` waits until
the control is visible/editable and arms only on a trusted `input` carrying the
entire requested value. It selects the existing text, then sends one
`page.keyboard.insertText(value)` command (Backspace for an empty replacement),
**never `fill` or per-key typing**. On the qualified Chromium/Edge engine this
emits one trusted full-string input, so prefix queries cannot satisfy the
generation intended for the final request. The beta supports
only text-capable input types (`text`, `email`,
`number`, `password`, `search`, `tel`, `url`), textarea and contenteditable on
this trusted typing path. Other controls (including date/time/color/range) fail
with `action-unsupported-control` before typing; the type is rechecked after
actionability and focus/selection. There is no synthetic native-control setter
fallback, even if the live type changes. The value is checked ephemerally in the
input listener before arming and again after dispatch: sanitization, maxlength
truncation or rejected text fails `action-value-rejected`, without exporting the
requested/observed value. `insertText` does not emit per-key keydown/keyup;
apps requiring those events may time out rather than report readiness. Controls
must remain attached, focused and type-stable during dispatch. Arbitrary DOM,
focus or type changes after the final check are not deterministic and may cause
ordinary native input effects; they are not covered by the pre-dispatch
rejection guarantee. `select` is **runner-owned**: once the single-select control is visible
and enabled and the requested option exists and is enabled, one in-page call arms
the SDK, selects the option and dispatches `input` then `change` (bubbling,
**untrusted** events with ordinary DOM semantics). App-generated or earlier events
on the same control, even with the requested value, never arm a step. A
requested value equal to the current value is `action-no-op` (failed); a
control that never becomes actionable is `action-failed`. Select follows
Playwright visibility: `opacity:0` alone is allowed, but hidden, detached,
zero-size or disabled controls are not. Auth-frame visibility remains stricter.
Work completing after
a valid dispatch is attributed to the step's generation but is **not provably
caused** by the input. A step's cohort may name pool visuals absent at load (for example a tab). The app event handler captures
`pulse.scope` once before starting its new async work, then uses that token for
**all** callbacks and calls `visualLayoutReady(scope)` for the generation.
Never read the latest scope inside a delayed completion callback: that would
misattribute stale work. There is intentionally no compatibility fallback for
tokenless hooks. SDK initialization/reset, a foreign scope or a missing snapshot
after arming fails the sample (`invalid-instrumentation`). Final acceptance of
the load and each step re-reads the full SDK state (report, scope, generation,
cohort, visual failure and identical ready/start/layout timestamps) without
extending the observation window.

```json
{
  "url": "http://127.0.0.1:5173",
  "appId": "app",
  "environment": "test",
  "label": "baseline",
  "targetId": "sales-page",
  "reportId": "sales-report",
  "visualPool": ["summary", "trend", "detail"],
  "requiredVisuals": ["summary", "trend"],
  "profile": "cold",
  "runs": 5,
  "timeoutMs": 10000,
  "settleMs": 500,
  "viewport": { "width": 1280, "height": 720 },
  "steps": [{
    "id": "filter",
    "action": "click",
    "selector": "#filter-control",
    "requiredVisuals": ["summary", "trend"],
    "timeoutMs": 5000
  }],
  "auth": [{ "selector": "[data-sign-in]" }]
}
```

`select` and `type` use `value` (see native keyboard replacement and attribution
above). Each step must declare a
nonempty subset of `visualPool` (default: `requiredVisuals`). Optional
`targetId` is a reviewed safe code naming the target; it is never derived from
the URL, and comparisons of unidentified targets withhold deltas. `spanBudget`
(default 2000, at least 8 + steps, max 5000) is shared by browser, app and
interaction spans; lower-priority spans are dropped and counted in
`truncatedSpans`. Missing, ambiguous or failed actions are `failed` with
`action-target-missing`, `action-target-ambiguous`, `action-failed`, `action-no-op`,
`action-value-rejected`, or `action-not-observed` (dispatch produced no new
generation) and are distinct from
slow readiness (`step-deadline`). Step deadlines bound the whole attempt
including locator resolution, option arrival/enablement, preparation and
dispatch. A disabled optgroup also disables its options. The select dispatch
rechecks connection, visibility, enabled state and the deadline in-page before
arming or changing the value. Expired input listeners cannot arm a later event.
No insertion is sent after preparation exhausts the step deadline; dispatch and
its acceptance checks share that deadline. A native input command already sent
to the browser cannot be retracted if browser processing stalls; timeout fails
the attempt, and the capture closes its page rather than accepting late work.
Up to 20 steps / 100 visuals /
30 samples; a sample's page and context are always closed. Cold means a fresh
nonpersistent context per sample. Primed means a discarded successful load in
that same context before measurement; service workers remain blocked. A primer
that does not reach readiness fails the sample (`primer-failed`) with no
timings. Primed samples record `documentCache` (`network`, `revalidated` when
the navigation transferred only headers for a cached body, e.g. a 304 ETag
revalidation, or `unknown`); this is a browser-observed hint only. Neither
profile asserts server/engine-cache state. Step deadlines include action time.
The optional arbitrary-JS escape hatch is not shipped in this local candidate.

`expectedUrl` defaults to the exact target including query and fragment. Report
ID, document identity and visible sign-in markers are fail-closed. Known Entra
navigation, configured `auth.urlPrefix` navigation, HTTP 401/403 or visible
`[data-rayfin-auth]` markers suppress all timings; do not time sign-in. Add
application-specific selectors/prefixes for other supported sign-in flows.
This is not a universal authentication detector. Unverifiable frame/capture
errors fail rather than accepting a ready sample. Each capture is bound to the
verified main-frame document; a replaced document fails with `wrong-document`.
A visible gate that appears at any time during the sample is latched and
re-checked before acceptance; hidden or background frames are not treated as the
main auth gate. A visible child frame whose current document answered HTTP
401/403 is a gate even without a recognisable URL or marker; frame status is
read from the committed document's Navigation Timing `responseStatus`, not
pending requests or responses. A replacement request, redirect or same-document
URL update cannot clear a committed denial; an actually committed recovery
(including same-URL reload) can. Hidden and detached frames do not gate.
Missing/unsupported committed status fails closed for non-blank child documents.
A narrowly identified src-less initial frame populated by `document.open/write`
is allowed even if its URL inherits the parent's: its nonce must originate in
`about:blank`, its Navigation Timing entry must remain `about:blank` with status
0, and its owner must have no `src`/`srcdoc`. This does not exempt a real HTTP
navigation with unknown status or a rewritten 401/403 document.
A still-attached frame whose visibility or
content cannot be inspected is not treated as absence: the sample fails with
`frame-uninspectable` and no timings. The per-document nonce uses
`crypto.getRandomValues`, so plain-HTTP (non-secure) development hosts work. Auth/failed samples carry no timings or spans. Authentication setup and
account renewal remain human-owned; no delegated-auth qualification is claimed.

## Data and comparison semantics

The shared SDK `./schema` validator is used by runner, CLI and dashboard. Files
have no query text, query/typed values, URL, selector, token, DOM text, screenshots
or raw report/visual names. Unknown fields and alpha schemas are rejected.
**Safe identifiers** match `[a-z][a-z0-9_-]{0,47}` and must be caller-assigned,
reviewed opaque codes (not user names, data, titles or an encoding of secrets).
A regex cannot establish that an identifier is non-sensitive; that remains the
integrator's responsibility.

Recorded conditions include profile, viewport, report/cohort and declared step
IDs, timeout and settling window, not selectors or values. They do **not** prove
identical data, filter values, report revisions, network, CPU or backend caches.
Use reviewed app/environment/label codes to organize runs; deltas are
observational, never causal. Compare withholds deltas for differing recorded
conditions and incomplete metric coverage. Any partially settled LCP suite,
unsupported LCP, missing LCP sample or differing observation-window policy
withholds LCP deltas, avoiding fastest-survivor comparisons. Readiness is never
substituted with LCP and LCP never marks a sample ready. LCP uses a browser-clock
anchor: FCP for browser-only and report-ready for instrumented runs. Its cutoff
is `anchorMs + settleMs`; all candidate entries are retained and those after
the cutoff are excluded, so a slow poll or delayed render cannot extend the
window. Instrumented samples are `settled`; browser-only samples are
`window-limited` (and compare only with window-limited suites of the same
window). TTFB, FCP, LCP and navigation spans are **frozen** at the cutoff (or at
the last observation for a deadline sample); later checks and step polls never
overwrite them, so a first paint during a step leaves load `fcpMs` null. A
window that cannot close before `timeoutMs` yields a valid `incomplete`
`deadline` sample. No FCP is `no-paint`/`paint-unsupported` (incomplete). LCP
observation stops before declared input; it is not navigation-lifetime LCP.
Beta.3 rejects beta.2 browser-only files labelled `settled` (prerelease break).

Statuses map one-to-one from reasons (`complete`, `not-instrumented`,
`incomplete`, `auth-required`, `failed`); contradictory status/reason/timing/span
combinations are rejected while honest incomplete samples remain valid.
Summaries report `captureRate` (any timing captured, including browser-only)
separately from `readyRate` (report-ready), plus status and reason counts and
per-step p50/p95 with coverage. Cohorts are canonicalized (sorted); steps keep
order. Step comparison uses the ordered union (baseline steps, then
candidate-only steps); a missing side is explicit (`missing-in-baseline` /
`missing-in-candidate`) and its delta withheld, in CLI and dashboard.

Every result file has one 10 MiB byte budget (`MAX_RESULT_BYTES`) shared by the
runner, `compare`, `open` and browser import. A result exceeding it is fitted
before writing: interaction spans are kept and optional spans are dropped from
the end of each sample under one per-sample cap, with `truncatedSpans` counting
every dropped span; if even no optional spans fit, the run fails
(`result-too-large`) rather than writing an unopenable file. Comparison is blocked (`unidentified-target`, `incompatible-conditions`)
for unidentified targets or different browser channel/version, step
action/deadline or cohorts; blocked comparisons show no completion or timing
deltas.

The dashboard uses these same comparison functions. Overview shows coverage,
individual-sample distributions and completion; Gantt auto-selects the lower median
report-ready sample (or labels a first-sample fallback), uses actual start/end
durations on one scale shared with the baseline, and overlays the baseline as
outlined bars. Lanes are keyed by source (browser/app/runner), step, ID, phase
and occurrence; repeated or baseline-only intervals get their own labelled lane.
Step-period Long Task/LoAF intervals are tagged with the step, not load. Unsupported Navigation/Paint/LCP/Long
Tasks/LoAF tracks are explicit. `request-to-response` is not isolated backend
time; `navigation-to-layout` includes framework/bootstrap/auth resume only as
an observed aggregate. No critical-path highlight is claimed without causal
evidence. Only completed hook intervals are displayed; missing intervals are
not fabricated. Trends, live RUM queries and backend-engine attribution remain
unavailable pending Track 2.

## Offline Rayfin dashboard and server boundary

One dashboard app is shipped under the CLI's `dashboard/` with a Rayfin static
app manifest. `npm pack --ignore-scripts=false` runs `prepack` to build the local schema
asset and empty results asset; `rayfin/rayfin.yml` declares that
`buildCommand` and the package-relative `dashboard` folder. All app assets are
relative (`./app.js`, `./style.css`, `./schema.js`, `./results.json`) with a
static meta CSP, so the folder works under a nested static path.
It requires no shared storage or connector. `pulse open` serves only fixed
bundled assets and validated, preloaded result objects, bound to `127.0.0.1` on
an OS-selected port; it does not serve the filesystem. Host/Origin/fetch-site
checks reject foreign callers, non-GET requests and unknown routes. No proxy,
upload endpoint, dynamic path resolution, CORS or browser auto-launch is
provided. Anyone on the same local machine can access the loopback viewer;
use only approved sanitized artifacts.

Import local JSON files in the browser or preload them on the CLI. After initial
static loading, comparisons and trace rendering work offline. All rendering
uses text nodes/typed SVG attributes and an external-script CSP. This is local
JSON mode of the same app; the future Eventhouse mode is gated, **not mocked as
a live connector**.

## Production RUM: explicit opt-in, no bundled network transport

Synthetic SDK use never uploads. To enable production telemetry supply `rum`
to `createPulse` or use `createRum` directly. `enabled` defaults to false;
`sampleRate` defaults to `0.1` **only once enabled**. A sampled client chooses
one uniform cryptographic sample decision for its lifetime, never per-event or
per-metric sampling. Keep one client alive across the application's session
and route changes; recreating it starts a new session. No storage/cookie,
browser fingerprint or user identity is read.

```javascript
const pulse = createPulse({
  reportId: 'sales-report', visualIds: ['summary', 'trend'],
  rum: {
    enabled: true, sampleRate: 0.1, appId: 'app', environment: 'prod',
    routeIds: ['home'], eventIds: ['filter'],
    onFlush: async batch => approvedTransport(batch)
  }
});
pulse.recordPage('home'); // Registered route code, never location.href.
pulse.recordUsage('filter');
await pulse.flush();
// On consent withdrawal / end of session:
pulse.dispose();
```

The caller supplies consent, endpoint authorization, permission review, secure
transport, flush cadence, rate policy and retention. There is **no** default
fetch/beacon/unload handler, secret or tenant identity. `onFlush` is a permission
boundary: the toolkit cannot constrain what custom caller code does.
Events are schema-projected to registered IDs and durations. Default queue:
100 events / 32768 bytes per batch (hard maxima 500 / 65536); at most one flush
in flight. Overflow is counted as `dropped`; transport errors propagate, with
no hidden retry and no failed-batch retention. Explicit `flush()` is required.
`dispose()` drops queued events and disables future records/flushes.

Session UUIDs and optional cohort hashes are **pseudonymous, not anonymous**.
They remain subject to the team's privacy and retention requirements.
`cohortKeyHash` is absent by default and requires
`allowPseudonymousCohort: true` plus a caller-supplied 64-character lowercase
hex digest. The SDK never accepts/hashes raw identities or persists these IDs.

## Fabric status

`@rayfin-pulse/fabric` is an explicit gated package boundary. `push`, `setupdb`,
DDL, ingest, local Fabric proxy and Trends are **not implemented**. Current
official docs do not establish an Eventhouse token audience for Rayfin
Functions; transport selection cannot follow the original relay assumption
without a live authorized probe. See [the authorization gate](docs/fabric-auth-gate.md)
for sources, approved identity/resource prerequisites and remaining questions.
No tenant settings, consent grants, live data or deployments were changed.
