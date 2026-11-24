# Exact-package acceptance

Run from a clean, committed checkout with Git, PowerShell 7.4+, Node 22+ with its bundled npm, and the approved managed npm feed already configured outside the checkout. Windows uses installed Microsoft Edge. Linux uses Playwright's pinned Chromium; install it beforehand for a local run.

```powershell
pwsh -NoProfile -NonInteractive
# In PowerShell, from the checkout:
./rayfin-benchmark/ci/verify-package.ps1 `
  -OutputDirectory (Join-Path ([IO.Path]::GetTempPath()) "rayfin-evidence-$([guid]::NewGuid())")
```

The runner exports the commit into fresh scratch space outside Git, installs locked build dependencies there without lifecycle scripts, and calls `npm pack` once (its `prepack` builds the viewer). It leaves the resulting read-only `.tgz` and `outcome.json` in the new evidence directory. The existing suite copies the archive to a separate, fresh npm consumer, checks the digest before inspection and after install, and runs the installed CLI and production viewer through Playwright. Its read-only `npm pack --dry-run` inspects the supplied archive; it does not rebuild or produce another tarball. The runner rechecks the original archive after acceptance, including on failure. `-ExpectedSha256` can additionally require a separately supplied checksum.

Exit `0` means the archive passed; exit `1` means failure. `outcome.json` and the matching one-line console output include the commit, archive checksum/size when available, stage, per-command exit/timeout, and allowlisted test evidence. TAP failure indices are one-based within their suite; `depth` records the TAP indentation. No raw subprocess output, npm configuration, npm cache/logs, browser profile, screenshots, or fixture results are retained. The synthetic fixture makes no Fabric/tenant calls and this gate applies no performance thresholds.

## Activation checklist

- The hosted workflow runs only on a standard GitHub-hosted Ubuntu runner, with the public registry explicitly chosen for that environment. It has no managed feed credentials and never checks out PRs or accepts user-supplied archives. PowerShell, package lock integrity, and the acceptance suite are shared with Windows. The static viewer no longer requires a Fabric development adapter to build or serve locally.
- Verify the selected repository is private before activating the workflow. Dispatch the initial job against trusted `main`. Enable a `push` trigger for `main` only after confirming that the account blocks paid Actions overages. Do not treat this post-push verification as a pre-merge branch protection check.
- The lockfile uses npm's standard registry alias without feed details. The runner retains locked versions and integrity; outside GitHub-hosted CI, it rejects the default public registry and rewrites tarball paths in the disposable export to the runner's configured approved registry. The managed feed must support the standard npm tarball layout and provide all locked dependencies plus the pinned runtime dependency.
- `alpha.5` is a new archive, not a reproduction of the reviewed `alpha.4`. It removes protected-pilot details, adds Chromium support, and uses a portable build dependency set. Digest evidence is per build: Git line endings are normalized at export, but native toolchains and platform-specific asset bytes can still produce different Windows and Ubuntu digests.
- Confirm one real Actions execution and its retained outcome in the approved repository before relying on the gate. The template retains only `outcome.json`; the tarball stays local to the runner and is not published. Use a separate approved promotion/storage path if an artifact must leave the runner.
