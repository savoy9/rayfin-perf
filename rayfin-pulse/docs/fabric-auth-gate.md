# Rayfin Pulse – Fabric auth gate (Track 2)

Status: **desk research only.** Nothing here was probed live. No tenant, credential, grant, deployment or data operation was performed. Doc crawl dates are ~2026-11-13..24; re-check before any live probe.
Track 3 transport selection stays **GATED**. Mocked tests are **not** live evidence.

## Sources (primary/official only)

| ID | Source |
|---|---|
| R1 | Rayfin – Connectors overview: https://rayfin.ai/docs/connectors |
| R2 | Rayfin – Connector authentication: https://rayfin.ai/docs/connectors/auth |
| R3 | Rayfin – Eventhouse (KQL databases): https://rayfin.ai/docs/connectors/eventhouse |
| R4 | Rayfin – Fabric SQL sources: https://rayfin.ai/docs/connectors/sql-sources |
| R5 | Rayfin – Delegated and application access: https://rayfin.ai/docs/auth/delegated-access |
| R6 | Rayfin – Function connections: https://rayfin.ai/docs/functions/connections |
| R7 | Rayfin – Sign in with an Entra token: https://rayfin.ai/docs/auth/entra-token |
| R8 | Rayfin SDK ref `@microsoft/rayfin-connector-eventhouse`: https://rayfin.ai/docs/reference/sdk/rayfin-connector-eventhouse |
| F1 | Learn – Fabric SSO for Fabric apps: https://learn.microsoft.com/en-us/fabric/apps/fabric-authentication |
| F2 | Learn – Eventstream custom endpoint source: https://learn.microsoft.com/en-us/fabric/real-time-intelligence/event-streams/add-source-custom-app |
| F3 | Learn – Eventstream custom endpoint w/ Entra ID auth: https://learn.microsoft.com/en-us/fabric/real-time-intelligence/event-streams/custom-endpoint-entra-id-auth |
| F4 | Learn – Eventstream Eventhouse destination: https://learn.microsoft.com/en-us/fabric/real-time-intelligence/event-streams/add-destination-kql-database |
| F5 | Learn – Take ownership of Fabric items: https://learn.microsoft.com/en-us/fabric/fundamentals/item-ownership-take-over |

Note: `microsoft.github.io/rayfin/docs/guide/...` also surfaced in search (not fetched; treat as unverified mirror).

## Verified (from the docs above)

**Eventhouse connector (existing plan assumption CONFIRMED, with nuance)**
- New Eventhouse connector authoring is **held in Rayfin 2.0.0**: `connector add --type eventhouse` fails "not available in this release"; `connector types/search` omit it (R1, R3).
- Existing `eventhouse` connectors still validate, `rayfin up`, and answer calls; marked **Experimental**; shape "can still change"; do not remove (cannot re-add) (R3).
- Read-only by design: operations `executeQuery` + `executeCommand` only; "no entities, and no writes". Only **saved** KQL templates in `rayfin.yml` `additionalPayload` run; app code sends `queryId`+`parameters`, never KQL text. `executeCommand` limited to a fixed allow-list of `.show` commands (R3).
- Auth: **`application` only** (runs as app owner). Delegated is rejected; the 1.36 `kusto` type was delegated-only and is rejected as unsupported type (R2, R3). Consequence: RLS in KQL evaluates against the app owner; per-user access must be enforced in the app; any signed-in app user can run any saved query unless `roles` is set (R3).
- Errors to expect: `QUERY_POLICY_REQUIRED`, `INVALID_QUERY_POLICY` (one bad template breaks all), `INVALID_CONNECTOR_TARGET`, `QUERY_NOT_ALLOWED`, `INVALID_QUERY_INPUT`, `QUERY_ROLE_NOT_ALLOWED`, `EVENTHOUSE_UNREACHABLE`, `INVALID_CALLER_CONTEXT`; `connector inspect` unsupported; `connector invoke` needs a prior `rayfin up` (R3).
- `rayfin up` does not validate templates; docs say test every saved query from the deployed app (R3). CLI probe "proves source access, not the deployed path" (R1).
- `rayfin dev` does not wire connectors; test against a deployment (R1).
- Pulse implication: a **new** Pulse Eventhouse read connector cannot be authored via CLI today. Only viable if a pre-existing eventhouse connector entry is hand-written into `rayfin.yml` (R3 documents hand-migration from kusto; hand-authoring a fresh entry is undocumented/unsupported → unknown).

**Fabric SQL connectors (read/write)**
- `fabric-sqlanalytics` (Lakehouse SQL endpoint): read only. `fabric-warehouse`: CRUD, writes return `{result:"success"}`. `fabric-sqldatabase`: CRUD, returns persisted row (R1, R4).
- Auth: default `application`; `delegated` allowed (R2). Delegated uses on-behalf-of token exchange; the **user needs own permission on the Fabric workspace/item**; "Rayfin does not grant source access" (R2).
- Application: identity = **owner of the Fabric app item**; that identity needs source access (R2, R5, R6).
- Schema discovery at `connector add` runs as the **developer**; needs SQL endpoint permission on the source (R2).
- Writes require `operations:` listing the verb and the entity `@role()` granting it (R4).

**Functions**
- Function connections run only as the app identity (1.36+); `ctx.Tokens.{Sql,Storage,Fabric,AzureAI,ADO}`; custom audience in 2.0. `Kusto` is **not** an `AudienceType` (R6). So Functions cannot take a documented Kusto token; Fabric SQL via `ctx.Tokens.Sql` (+`mssql@^12.6.0`, `encrypt:true`) is supported (R6).
- Declaring an audience grants nothing; the app identity must be granted on the resource (R6). `ctx.getDataClient()` stays caller-scoped; `ctx.sql` is app-scoped/experimental (R5, R6).
- Functions "not available in every Fabric region or tenant" (R6).

**Sign-in / consent**
- Fabric SSO popup/embedded flows (F1). Direct `signInWithEntraToken` needs `externalEntraExchange: true`, a **delegated user** token (not app-only SP), Fabric/Power BI audience, scope `Item.Execute.All`, same tenant as item, user has **Execute** on the app item. "The SDK does not handle Entra consent or token acquisition" (R7, F1) → admin/user consent for `Item.Execute.All` is the caller's responsibility; whether it needs *admin* consent is **not stated**.
- Workspace roles: modify/deploy app (`rayfin up`) needs Contributor/Admin; granting users needs Admin (Rayfin app-backend guide, search snippet only; unverified).

**Eventstream / KQL ingest (outside Rayfin SDK)**
- Eventstream custom endpoint source accepts events by SAS keys or **Entra ID** auth (F3). Contributor+ to add source; **Member+ for Entra auth** (F2).
- Entra path prerequisites: tenant setting "Service principals can call Fabric public APIs" enabled (F3); F2 also lists "Service principals can use Fabric APIs" and "Allow service principals to create and use profiles" for the endpoint's managed identity (tenant admin). SP needs workspace **Contributor+** (F3). Client secret used in sample (F3).
- Eventhouse destination: Contributor+ on workspace and Eventhouse; "Direct ingestion" or "event processing" modes; Get-data step configures table/mapping (F4).
- Rayfin has **no** documented write/ingest path to Eventhouse or Eventstream (R3). Ingest = Eventstream (Event Hubs/Kafka/AMQP-compatible endpoint), separate from Rayfin.

**Expiring identities**
- Application identity = item owner (a user). Fabric docs: items may stop working if the owner leaves or doesn't sign in for >90 days; fix = Take over (Read+Write on item) (F5). Takeover doesn't move schedules/connections; connections using prior owner creds may break (F5). Eventstream items created via Real-Time hub can have non-takeable system child items (F5).
- Rayfin refresh: session refresh uses Rayfin refresh token; when refresh fails, a fresh Entra token must be exchanged (R7). Entra token lifetime itself not documented in these sources.
- F3's sample uses a client secret (expires per Entra policy; secret lifetime not documented in the page).
- SAS keys (F2): rotation/expiry behaviour not verified.

## Unknown / must not be assumed

1. Whether delegated `Item.Execute.All` needs tenant **admin consent** in the target tenant (depends on tenant policy; not in Rayfin docs).
2. Exact permission the app-owner identity needs on a KQL database for the connector (docs say only "app identity needs source access"; presumably Viewer/Reader — unverified).
3. Whether a hand-authored new `eventhouse` entry deploys (only migration of existing entries is documented).
4. Whether Pulse's tenant/region has Fabric Apps/Functions enabled (tenant admin must enable the Fabric data app workload per the Rayfin guide snippet).
5. Behavior when item owner expires on a Rayfin app (app item) – ownership docs are generic; Rayfin-specific recovery not documented.
6. Real latency/limits of Category B calls beyond "wait up to 5 min, per-call `timeoutMs`" (R1).
7. Eventstream SAS key and service-principal-secret lifetimes/rotation for the Pulse design.
8. Any Rayfin-native write to KQL: none documented → treat as unsupported.

## Minimum isolated synthetic resources for a live probe (to be provisioned by an authorized human, NOT done here)

- A dedicated **non-production tenant** (or dedicated isolated workspace on a dev tenant) with Fabric capacity/trial; tenant admin has enabled Fabric Apps, Functions (if tested) and the SP settings in F2/F3.
- One workspace `pulse-probe-<date>`; no production items.
- Eventstream with a **Custom endpoint** source (Entra auth variant) → Eventhouse **direct ingestion** destination.
- One Eventhouse + KQL database + table with **synthetic rows only** (no real data).
- One Fabric SQL Database (or Warehouse) with a synthetic table, for SQL read/write.
- One Fabric app item (Rayfin) deployed from a minimal probe app, with: (a) an **existing** `eventhouse` connector entry (only if authoring can be justified, see Unknown 3), (b) a `fabric-sqldatabase` connector with `auth: application`, optionally a second with `delegated`, (c) one Function with `AudienceType.Sql` and `Fabric`.
- Saved queries: 1–2 trivially bounded (`take min_of(maxRows, 1000)`) plus `.show tables`.

## Approved identity needed (must be explicitly authorized by a human owner)

- **Probe owner (dedicated test user)** – owns the Fabric app item (= application identity); Contributor/Admin on probe workspace; deliberately a disposable account so expiry/takeover (F5) can be tested without risk.
- **Probe end-user** (second test user, no workspace role, Execute on app item) – to prove delegated behavior and that application-auth/Eventhouse ignores caller identity.
- **Probe service principal** (optional) – Contributor on workspace for Eventstream Entra ingest (F3); short-lived secret, stored in a vault, never in repo.
- **Tenant admin approval** for: tenant settings above, and any consent for `Item.Execute.All` if the tenant requires it.
- No use of real user/production credentials. Record the approval (who/when/scope/expiry) before starting.

## Probe checklist (when approved; each step records pass/fail + error code)

1. Read: deployed-app call of each saved Eventhouse query (R3 test-every-query procedure); expect rows; capture `clientRequestId`.
2. Negative: call with caller-identity different from owner → confirm app-owner data returned (R3).
3. Read/write SQL: `application` vs `delegated` create/read/update/delete on the synthetic table; confirm user lacking item permission fails under delegated.
4. Ingest: send N synthetic events via Eventstream custom endpoint (Entra) → confirm they appear via the saved query.
5. Consent: perform `signInWithEntraToken` with `Item.Execute.All`; record whether admin consent was demanded.
6. Expiry: disable/remove the probe owner (or simulate) → record app failure mode; run **Take over** (F5); record recovery; verify schedule/connection need re-auth.
7. Cleanup: delete workspace, SP, secrets, test users.

## Gate decisions for Track 3

- Transport selection: **remains gated** until probes 1, 3, 4, 5 pass in the isolated tenant under approved identity.
- Rayfin Eventhouse connector: treat as **read-only, application-auth, experimental, authoring held**. Pulse must not depend on adding a new one.
- Writes/ingest: Fabric SQL via connector/Functions (documented) or Eventstream custom endpoint (documented, outside Rayfin). Not via Eventhouse connector.
- Mocked/contract tests may proceed but must be labelled "mocked" and never counted as live verification.
