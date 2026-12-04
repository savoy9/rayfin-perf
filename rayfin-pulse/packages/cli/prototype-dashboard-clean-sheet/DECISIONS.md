# PROTOTYPE: Rayfin Pulse dashboard, clean-sheet design

This folder holds a throwaway prototype and isn't shipped: it sits outside the CLI's npm `files` list.

- To view it, open `prototype.html` in a browser.
- `?v=A..E` switches the within-day panel variant.
- `?s=all|trend|trend7|trend90|ppe|local|compare|run|runx` switches the state.
- The draggable picker does the same.
- All data is mock data. The one exception is the Run Gantt, which uses the beta.6 primed Space Parts run.

The decisions below came from a five-round grill-design session with @savoy9. Each states the question it settled. The real dashboard should implement these decisions; this prototype code shouldn't be carried into it.

## Overall layout
- **A technical workbench, not a document.** There are no banners or headline sentences.
- **Top bar:**
  - report picker
  - tabs: All reports / Trend / Compare / Run
  - data source: Database / Localhost
- **Left explorer:** lists environments, the labels in each, and re-baselines.
- **Right panel:** shows the current selection and how to read the XmR chart.
- **Comparisons are always accepted.** The app can't know which variable the user changed, so it never warns that two sides aren't comparable.

## Data sources
- **Database mode** (the published report) reads Eventhouse. The data comes from every environment: production, PPE and CI.
- **Localhost mode** reads the database plus local CLI runs from `runs/`.
- **A version enters the database once its PR is raised.** Local runs of commits that may never become a PR stay local.
- **Runs are kept per report.** Reports are independent, but they're served from one shared team database.

## Environments and versions
- **The environment is a free-form label, not a fixed type.** It defaults to the Fabric workspace name, which every event logs. App config or a CLI `--env` option overrides it.
- **The version is also a free-form label:** a semver, build number or `pr-42`. It comes from build metadata or a CLI `--version` option. Release processes vary: some teams have only PRs, some only versions, and some PR into main with a slower release to production.
- **A release marker is drawn wherever the version label first appears in an environment.** The explorer lists each environment's labels in order of first appearance. There is no separate "Pull requests" category.
- **Each environment has an Over time | Versions view switch.** The default is Over time when the environment has at least 20 days with at least 5 timed loads; otherwise it's Versions.
- **Over time only plots runs that carry a version label.** PR runs appear only in the version lanes.

## SDK sampling
- **Usage events** carry a user ID and are logged on every load, unsampled, so DAU and MAU are exact. MAU is a key impact metric.
  - This is for internal use, and Entra aliases already appear in workspace-monitoring logs.
- **The perf sampling rate is set in app config, per environment.** The default is 10%; small workspaces such as PPE should use 100%, and CLI runs are always 100%. The selection panel shows the rates, e.g. "perf 100% · usage 100%".

## Trend tab: layout A, stacked
1. **X chart of the daily median** (Wheeler individuals chart, Day grain).
2. **Moving range chart:** the moving range is |xᵢ − xᵢ₋₁|, the gap between consecutive days, not a moving average.
3. **Within-day panel (variant B):**
   - every timed load as a dot
   - the daily median
   - a daily p90 line
   - the X chart's limits drawn as reference lines
4. **Usage:** DAU as an area chart, and MAU as a rolling 28-day count of distinct users.
5. **Version lanes:** grouped by version, one lane per environment, showing a Δ against the previous version.

## XmR rules
- **Grains:**
  - **Day** is the default and is the only grain that detects signals.
  - **Load** shows every timed load, with Day stages drawn as context. It has no limits or flags of its own.
  - There is no Week grain.
- **Limits are computed over each environment's full history.** The 7d/30d/90d range only crops the view.
- **Centre and limits:** the centre is the mean of a stage's first 20 or fewer days. The limits are centre ± 3.145 × median moving range (≈ 2.66 × mean moving range).
- **Two signals only:**
  - a point outside the limits, flagged red immediately
  - 8 days in a row on one side of the centre, which starts a new stage snapped to the version that began it
- **Dropped rules:**
  - Limits aren't recalculated on every release.
  - The "3 of 4" rule is gone.
- **Pending:** a version whose points sit mostly outside the limits shows "pending n/8" until the 8-day signal confirms. Red points and version lanes give early visibility, so the 8-day wait is accepted.
- **Weekends** are lightly shaded and handled like any other day. The 8-day rule keeps the weekly rhythm from moving the limits.
- **Quiet days** (fewer than 5 timed loads) are drawn hollow. They're left out of the limits, the 8-day count and the red flags.
- **Manual re-baseline** requires a note and shows as a ⟲ marker.
- **Daily and within-day cycles** are absorbed by using one day per point, following Wheeler's rational subgrouping and three-way chart.

## All reports
- **One small-multiple XmR chart per report,** each with a usage line, on a shared calendar axis with release markers per report.
- **Each report shows its environment with the most data.** You can switch all reports at once by environment label.
- **There is no side-by-side comparison of reports.**

## Getting from a number to a timeline
- **Clicking a day lists that day's timed loads,** slowest first, with p50 and p90.
- **Clicking a load opens it in the Run tab.** At Load grain, clicking a dot goes straight to that load.
- **"Back to Trend" keeps the day selected.**
- **Compare opens from a selection:** shift-click two version lanes, two days or two loads.
- **Compare shows** stage medians side by side and both timelines on a shared time axis.

## Run tab
- **A per-load Gantt** with expand/collapse levels of detail.
- **"Waiting for data" is split** into network, formula engine and storage engine segments once engine logs are available, through workspace monitoring or a trace.
- **Each query links to its query text and engine stats.**
- **The main-thread busy lane** (long tasks of 50 ms or more) is collapsed by default.

## Not covered by the prototype
- **The drill path** (day → load list → Run → back) and Compare from a selection are agreed, but the prototype doesn't implement them.
