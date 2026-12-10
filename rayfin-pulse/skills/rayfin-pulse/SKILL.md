---
name: rayfin-pulse
description: Instrument Rayfin apps with native App Insights pulse.* performance telemetry (readiness, structured failure codes, build-time versions, static DAX tags) or pull telemetry into Pulse snapshots.
---

# Rayfin Pulse

For pulling or inspecting snapshots without changing app instrumentation, skip to [step 4](#4-pull-and-inspect-a-snapshot).

## 1. Map the app and choose identifiers

Read the [event schema](SCHEMA.md#event-envelope-and-fields) and the copy-in tracker ([templates/pulse-tracker.ts](templates/pulse-tracker.ts)).
Identify where the app initializes Rayfin telemetry, where its version lives if it has one (for example `package.json`, `version.xml`, or a CI build tag), where routing and interactions happen, where DAX queries run, and which visuals must finish rendering for each view to count as ready.

Choose static, lowercase IDs for every `view`, `visualId`, `queryName`, and interaction `target` (for example `overview`, `sales-chart`, `overview-data`—never usernames, URLs, or business data). Track queries and visuals as separate siblings under each load or interaction rather than pairing queries to visuals.

**Done:** telemetry init, version source (or chosen scheme), router, query call sites, static IDs, and required visuals per view are explicit.

## 2. Wire up telemetry and lifecycle tracking

- **Initialize telemetry and privacy:** Copy [templates/pulse-tracker.ts](templates/pulse-tracker.ts) into the app unchanged. `await initTelemetry(...)` from `@microsoft/rayfin-telemetry/browser` before passing `logs` from `@opentelemetry/api-logs` into `createPulseTracker`. Pass a versioned `measurement` boundary label (for example `visuals-ready-v1` or `above-the-fold-v1`), and bump its version (for example `visuals-ready-v2`) to mark different experiments or instrumentation configurations (not for pure code version changes). Follow [Initializer and privacy](SCHEMA.md#initializer-and-privacy): inspect the installed package types, explicitly turn off automatic user, session, and page-view collection (disabling browser storage alone still leaves in-memory session tags), and opt into native uncaught-JS `exceptions`.
- **Stamp the app version at build time:** Follow [Build-time version stamp](SCHEMA.md#build-time-version-stamp) to inject a fixed version string into the bundle. Reuse the app's existing version source if it has one (`package.json` `version`, `version.xml`, or CI build tag); if it does not have a versioning scheme yet, propose a simple default (such as SemVer `1.2.0` or date-based `2026.12.07.1` for releases, and `pr-42-a1b2c3d` for PR previews) so every served bundle carries its own fixed version string.
- **Track loads and interactions:** Follow [Tracker lifecycle](SCHEMA.md#tracker-lifecycle). Create one tracker that lives for the lifetime of the router, start one `pulse.load(...)` for initial app startup, and start `pulse.operation(destinationView, ...)` for subsequent user interactions (filter, drill, Back, tab, refresh) so the destination view's work attaches to that operation instead of firing a second load.
  - Record drill-downs with `history.pushState` (not only `replaceState`) so the browser Back button can be tracked as a `back` operation.
  - Create `scope.query(name)` and `scope.visual(id)` handles before starting async work, and wrap production DAX with `tagDaxQuery(name, dax)` using the same static query name.
  - After a visual renders into the DOM, call `visual.commit()` then `visual.ready()`, which waits two animation frames before marking the visual ready and completing the parent once all required visuals finish.
  - Call `scope.cancel(...)` synchronously when navigating away or unmounting so abandoned work closes immediately and late responses cannot emit success or failure.
- **Record structured failures:** Follow [Structured failures](SCHEMA.md#structured-failures). Inspect semantic-model response bodies—including HTTP 200 responses, which can still contain DAX errors—and classify failures with the fixed `errorCode` list. Call `query.fail(code, httpStatus)` for failed queries, plus `scope.fail(code)` when a required query fails. Wrap visuals in React Error Boundaries that call `visual.fail('render-error')` (never pass error messages or stack traces).

**Done:** initial load emits one `pulse.load` and each interaction emits one `pulse.operation`, readiness waits for every required visual and two animation frames, failures carry valid error codes, and abandoned work closes synchronously.

## 3. Verify instrumentation offline

Build and serve the real production bundle. To prove the version was baked into the bundle rather than read at serve time, start the preview server with a different valid `PULSE_APP_VERSION` (for example `preview-check`) without rebuilding.

Follow [Offline exporter interception](SCHEMA.md#offline-exporter-interception) in Playwright: before navigating, intercept both the primary Application Insights ingestion URL and the separate SDK Stats URL, respond locally, and leave the real telemetry exporter enabled. A mock logger or the optional `window.__pulse` diagnostic bridge does not prove real exporter delivery.

Drive initial load, filter, drill, browser Back, and a navigation while work is still in flight. Assert:
- All four event types (`pulse.load`, `pulse.operation`, `pulse.visual`, `pulse.query`) are emitted and pass `validateNativeEvent` from `pulse-tracker.ts` with no disallowed or leaked user/session/page-view fields.
- Filter, drill, and Back each emit a completed `pulse.operation`, and every child `parentId` matches its parent `loadId` or `operationId` UUID.
- Readiness waits for all required visuals plus two animation frames; mid-flight navigation cancels synchronously with no late success afterward.
- Automated runs report `cohort: "automated"` (`navigator.webdriver === true`), and every event keeps the original build-time `appVersion`.
- HTTP-200 DAX error bodies emit `query.fail` + `scope.fail`, and a React Error Boundary catching a required visual crash emits `visual.fail('render-error')` and fails its parent.

**Done:** build/test commands and passing sanitized intercepted evidence (no stacks, connection strings, or raw wire dumps) are recorded, and zero telemetry reaches live endpoints.

## 4. Pull and inspect a snapshot

Read [Pulling and inspecting snapshots](SCHEMA.md#pulling-and-inspecting-snapshots) and run `pulse pull --help` for flags.
- **Offline:** pass `--input <file>` with explicit `--app`, `--workspace`, and `--environment` flags.
- **Online:** verify `rayfin/.deployments.json` has an explicit `active` deployment, bound the query time window and row limit, and write to a new output file.

Run `pulse open <snapshot.pulse.json>` and inspect the pull metadata (source, window, truncation flag), view/environment/`measurement` groupings, query and visual drill-downs, and comparisons across versions or views.

**Done:** the validated snapshot opens cleanly; empty successful results, failed queries, unjoined child events, and row-limit truncation stay distinct, and different `measurement` definitions appear as separate series.

## Hard guardrails

- **Static DAX tags only:** Pass static, lowercase query names to `tagDaxQuery`. Never put dynamic UUIDs or user/business data in production DAX comments.
- **Allowlisted `pulse.*` fields only:** Emit only fields validated by `pulse-tracker.ts`—never user IDs, URLs, tokens, DAX text, stack traces, or business data (`pulse pull` supplies `app` and `workspace` context).
- **Preserve live telemetry and history:** Keep existing telemetry enabled and deployment history intact. Never disable telemetry and deploy over live history; obtain separate explicit approval before changing live telemetry or deployments.
