# Work: Jenkins, PagerDuty, Datadog, and Outlook sources (build contract)

Status: implemented (browser sign-in, rebuild-parameter binding, and per-controller Jenkins health were added after review; see [work.md](work.md) for current behavior). Extends [work-implementation-plan.md](work-implementation-plan.md); every rule there still applies (read-only sources, approved actions only, organization-neutral fixtures, no commits by workers, file ownership).

Contracts already added by the lead:

- `src/core/api/work.ts`: source kinds `jenkins|pagerduty|datadog|outlook`; connections (`jenkins[]`, `pagerduty`, `datadog`, `outlook`); credential slots `jenkins:<id>`, `pagerduty`, `datadog_api`, `datadog_app`, `outlook`; watch settings; schedule intervals; item kinds `build_failed|build_mine|incident_assigned|incident_watching|oncall_shift|monitor_alert|mail|meeting`; facets; tabs `builds|alerts|calendar`; noise rule kinds `sender|service`; suggestion feature `meeting_prep`; action payloads `jenkins_rebuild|pagerduty_acknowledge|pagerduty_resolve|pagerduty_note`; device-code sign-in schemas.
- `src/core/api/work-notification.ts`: notification kinds `incident_assigned|monitor_alert|build_failed|meeting_soon`.
- `src/work/types.ts`: optional `WorkCredentialAccess.rotate("outlook", …)` for OAuth refresh-token rotation.

## Placement

| Source | Tab | Needs you when | Otherwise |
| --- | --- | --- | --- |
| Jenkins | **Builds** | A build you caused or started failed; a watched branch (e.g. main) started failing | Other failing builds on watched jobs → watching. Recovered builds close the item. PR builds also group under the PR item (`pr:<hostId>:<ns>/<repo>#<n>`). |
| PagerDuty | **Alerts** | Triggered/acknowledged incident assigned to you | Team/service incidents → watching; on-call shifts → watching (`oncall_shift`). Resolved → closed. |
| Datadog | **Alerts** | Monitor in a watched state at or above `needsYouMaxPriority` | Lower priority → watching. Back to OK → closed. |
| Outlook mail | **Messages** | Rule state `needs_you`, flagged mail | Rule state otherwise. Read/unflagged/moved out of scope → out of scope. |
| Outlook calendar | **Calendar** | `prepMinutesBefore` before start | Watching until then; done after end. |

## Tracks and ownership

| Track | Owns | Delivers |
| --- | --- | --- |
| **S1 Jenkins** | `src/work/sources/jenkins/**`, `src/work/actions/jenkins.ts`, tests under `test/runtime/work/sources/jenkins/`, `test/runtime/work/actions/jenkins*` | `createJenkinsSourceConnector()`; `createJenkinsActionExecutor(): WorkActionExecutor` for `jenkins_rebuild` (crumb, identity check, block if a newer build exists). |
| **S2 PagerDuty** | `src/work/sources/pagerduty/**`, `src/work/actions/pagerduty.ts`, tests | `createPagerDutySourceConnector()`; `createPagerDutyActionExecutor()` for acknowledge/resolve/note (From header, identity check, block if already resolved/reassigned). |
| **S3 Datadog** | `src/work/sources/datadog/**`, tests | `createDatadogSourceConnector()` (read only; no actions). |
| **S4 Outlook** | `src/work/sources/outlook/**`, tests | `createOutlookSourceConnector()`; `src/work/sources/outlook/device-login.ts` exporting `startOutlookDeviceLogin`, `pollOutlookDeviceLogin`, `refreshOutlookAccessToken` (pure HTTP over `WorkHttpClient`, no storage). |
| **C Core** | everything T1 owned, plus `src/work/actions/index.ts` registration, AI feature exhaustiveness in `src/work/suggestions/**` for `meeting_prep` prompts and new facets, synthetic connector, existing action modules' exhaustiveness fixes | Registry wiring; scheduler intervals; health; tabs/counts; identity-change auth reset; template export stripping (`jenkins[].username`, PagerDuty email, Outlook account); read-only HTTP allowlist additions (Graph token POST to `login.microsoftonline.com/<tenant>/oauth2/v2.0/{devicecode,token}` only); device-login procedures `work.startDeviceLogin|pollDeviceLogin|cancelDeviceLogin` storing the refresh token via the credential store (`rotate` only for `outlook`); meeting state timing; task drafts for new kinds; synthetic items for every new source. |
| **U Renderer** | everything T7/T8 owned | Tabs, facet rendering, new action buttons (Rebuild, Acknowledge, Resolve, Add note) via the existing propose/approve flow, Settings connections/watch/schedule editors, Outlook sign-in UI (code + link + polling; never shows tokens), notification kinds, docs/work.md updates. |

Fixed entry points C imports:

```ts
// src/work/sources/{jenkins,pagerduty,datadog,outlook}/index.ts
export function createJenkinsSourceConnector(): WorkSourceConnector;
export function createPagerDutySourceConnector(): WorkSourceConnector;
export function createDatadogSourceConnector(): WorkSourceConnector;
export function createOutlookSourceConnector(): WorkSourceConnector;
// src/work/actions/jenkins.ts, src/work/actions/pagerduty.ts
export function createJenkinsActionExecutor(): WorkActionExecutor;
export function createPagerDutyActionExecutor(): WorkActionExecutor;
// src/work/sources/outlook/device-login.ts
export function startOutlookDeviceLogin(http: WorkHttpClient, connection: WorkOutlookConnection, signal: AbortSignal): Promise<…>;
export function pollOutlookDeviceLogin(http, connection, deviceCode, signal): Promise<{ status: "pending" } | { status: "succeeded"; refreshToken: string; account: string } | { status: "expired" | "denied" | "failed"; message: string }>;
export function refreshOutlookAccessToken(http, connection, refreshToken, signal): Promise<{ ok: true; accessToken: string; refreshToken: string | null; expiresAt: number } | { ok: false; failure: WorkSourceFailure }>;
```

## Source rules

- Every list read paginates to the end or reports `complete: false`; resumable cursors; request budgets honored; `partialResult` on auth/rate-limit failures; `attentionVersion` only for changes that need the user; `closedKeys` only for positively observed recovery/resolution; `outOfScopeKeys` only from complete reads.
- Identity: each connector's `testConnection` reports the account (Jenkins `/me/api/json`, PagerDuty `/users/me`, Datadog `/api/v1/validate` + current user if the app key allows, Graph `/me`).
- Content is bounded text, never HTML: Jenkins console tail (last ~200 lines, ANSI stripped) only when a build failed; Outlook mail body via `Prefer: outlook.body-content-type="text"`; PagerDuty incident body/notes; Datadog monitor message.
- Outlook scopes: `offline_access Mail.Read Calendars.Read User.Read` only.
