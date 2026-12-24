# Task integrations: pull request, CI, and Jira status (implementation plan)

Status: implemented (first release). This is the architecture contract and deferred scope; user-facing behavior is in the [integrations guide](integrations.md). Deferred: automatic PR matching, creating/merging PRs, review-thread sync, agent-driven CI fixes, Jira transitions, `HTTPS_PROXY` support.

## Goal

A task card can carry one explicitly linked pull request and one Jira issue. When the project has an integration configured and reachable, the card shows what is stopping the PR from shipping (PR state, CI checks, review) and the Jira issue status. When nothing is configured, credentials are missing, or the host is unreachable (for example VPN down), **every existing Quarterdeck behavior is unchanged** and the card only shows the link plus a clearly labelled stale/unavailable status.

Hard product rules:

1. Integrations are additive. No board read, publication, project load, task start/stop, Git operation, or UI render may await, fail on, or slow down because of a Git host or Jira request.
2. Read-only on the hosts. Linking never pushes, comments, approves, merges, transitions Jira, or moves the task.
3. Status is never success by default. No checks, unknown, auth missing, unreachable, rate limited, or any error is never displayed as passed/approved/merged.
4. Checks belong to a commit. Checks shown are for the PR's current remote head commit; a newly pushed commit never inherits a previous commit's checks. Local divergence (uncommitted edits or local HEAD != checked commit) is called out.
5. Review state is exactly what the host reports; never inferred from checks.
6. A response for a replaced or removed link never updates a card.
7. Secrets live only in the OS credential store (macOS Keychain, Windows Credential Manager). Tokens are write-only over the API, never in `board.json`, settings files, diagnostics, logs, argv, or task-agent environments.

Out of scope: automatic PR matching by branch, creating/merging PRs, syncing review threads, asking agents to fix CI, Jira transitions.

## Data model

### Durable links (board cards)

Shared schemas are in `src/core/api/integrations.ts`:

- `pullRequestLink?: RuntimeTaskPullRequestLink | null` — `{ linkId, url, provider: github|bitbucket_server|unknown, host, namespace, repo, number, linkedAt }`.
- `jiraLink?: RuntimeTaskJiraLink | null` — `{ linkId, url, host, key, linkedAt }`.

Added as optional fields of `runtimeBoardCardSchema` (and therefore the persisted card schema). `linkId` is a client-generated UUID per link instance; replacing a link always issues a new one.

New non-lifecycle board command, written only through `ProjectBoardCommandService`:

```ts
{ kind: "set_task_links", taskId, expectedTaskCreatedAt?,
  pullRequestLink?: { expectedLinkId: string | null; value: RuntimeTaskPullRequestLink | null },
  jiraLink?:        { expectedLinkId: string | null; value: RuntimeTaskJiraLink | null },
  updatedAt }
```

Each part is a guarded compare-and-set: it applies only when the card's current `linkId` (or `null`) equals `expectedLinkId`; otherwise that part is a no-op. Omitted parts are untouched. `isLifecycleManagedBoardCommand` returns false. The browser's board diff derivation (`web-ui/src/hooks/project/project-board-command-sync.ts`) emits it when a card's link identity changes; no other command (`update_task`, `patch_task`, `move_task`, Trash/restore) may drop or alter links. Links survive Trash and restore.

`QUARTERDECK_RUNTIME_PROTOCOL_VERSION` is bumped because the browser now requires a new command kind and card fields. Downgrade note: older runtimes strip unknown card fields on their next write, losing links (not tasks). Document it next to the protocol bump.

### Per-project settings (no secrets)

`<project state dir>/integrations.json` (sibling of `config.json`, keyed by project ID so relocation is unaffected), validated by `runtimeProjectIntegrationSettingsSchema`:

```json
{ "repoHost": { "kind": "github" | "bitbucket_server", "baseUrl": "https://…" } | null,
  "jira": { "baseUrl": "https://…", "authMode": "bearer" | "basic", "username": "…" | null } | null }
```

A separate file avoids `writeRuntimeProjectConfigFile` rewriting `config.json` from known fields and dropping unknown keys, and keeps integration settings out of `RuntimeConfigResponse` and its many test fixtures. Missing/corrupt file reads as empty (integration off) with one logged warning; it never blocks project load.

### Credentials

`IntegrationCredentialStore` (`src/integrations/contracts.ts`) with platform implementations:

- macOS: `/usr/bin/security`. Writes use `security -i` with the command on **stdin** so the token never appears in argv; token charset is restricted to printable ASCII without spaces/quotes so interactive-mode quoting is safe (reject `"`, `\`, and `'` in the implementation in addition to the contract regex). Reads use `find-generic-password -w` (stdout). Service name `Quarterdeck Integrations`, account `<projectId>:<target>:<host>`.
- Windows: PowerShell `Windows.Security.Credentials.PasswordVault` with the secret passed on stdin, resource `Quarterdeck Integrations`, user name as above. Non-interactive, `-NoProfile`, bounded.
- Other platforms / tests / Agent Lab: `unavailable` store (status shows "credential store unavailable") plus an in-memory store injected by tests and isolated fixtures. Never fall back to plaintext files.

All calls: absolute executable path, `shell: false`, minimal env, 5 s timeout, never log stdout/stderr content. Keys include the normalized host, so changing the configured host never sends an old token to a new server. Capture the current settings before project removal deletes the settings file; use that snapshot for best-effort credential cleanup only after removal succeeds.

GitHub only: when no token is saved, `gh auth token --hostname <host>` is a read-only CLI fallback (`cli_fallback` state), bounded and cached briefly in memory.

## Runtime integration layer (`src/integrations/`)

- `link-parsing.ts` — pure parsers/normalizers: GitHub `https://<host>/<owner>/<repo>/pull/<n>` (trailing `/files`, `/checks`, query, fragment allowed); Bitbucket Server `https://<host>[/context]/projects/<KEY>/repos/<slug>/pull-requests/<n>` and `/users/<user>/repos/...` (`namespace = "~user"`); Jira `https://<host>[/context]/browse/<KEY-1>`, Cloud software project and service desk issue URLs, `selectedIssue=KEY-1` query, or bare `KEY-1` with configured base URL. Only `https:` (and `http:` links only for explicitly configured origins; authenticated HTTP is allowed only for loopback). Rejects credentials in URL. Provider classification uses the configured repo host: a URL on the configured host gets that provider; `github.com` is always `github`; anything else recognizable is `unknown` (link-only). Status requires both the configured origin and the installation context path; a link from another installation on the same server stays link-only.
- `http-client.ts` — one bounded JSON client (10 s timeout, manual redirects, capped body). It sends credentials only to the configured installation or its fixed GitHub API origin. 401/403 → `auth_rejected` unless the response indicates rate limiting; 404 → `not_found`; DNS/network/timeout → `unreachable`; certificate verification failures → `certificate_error`. A local deferral reports `busy`, not a host failure. Desktop and development launchers preserve an explicit `UV_THREADPOOL_SIZE`, otherwise give Node 16 threads so slow DNS does not compete with the default four-thread pool for file I/O. The bundled runtime trusts the OS certificate store; proxy support is separate.
- `providers/github.ts` — one GraphQL request to `https://api.github.com/graphql`, `https://api.<tenant>.ghe.com/graphql` for data residency, or `https://<host>/api/graphql` for GitHub Enterprise Server. Read PR state, branches, review decision, and `headRefOid`. Select a commit from `headRef.target` or `commits(last:1)` only if its OID equals `headRefOid`; the latter can lag the head on long PRs. A rollup-only GraphQL error keeps the PR and review data but makes checks unavailable. A null rollup or zero checks is `none`; failure takes precedence over pending, and passed requires at least one check with all outcomes success, neutral, or skipped. `CLOSED` is never merged. `reviewDecision` is authoritative; reviewer counts are unavailable.
- `providers/bitbucket-server.ts` — read PR state from `/rest/api/1.0/projects/{key}/repos/{slug}/pull-requests/{id}` and checks for `fromRef.latestCommit`. Try the repository-scoped `/rest/api/latest/projects/{key}/repos/{slug}/commits/{sha}/builds` first. Fall back to `/rest/build-status/1.0/commits/{sha}` on 404 or when the newer endpoint implements only the keyed single-build lookup (HTTP 400 without a key or a single-build response). Remember the endpoint preference for a bounded time. Read at most 100 checks and discard the observation if acquiring build pages is deferred by the local request budget. A build query failure leaves PR state intact and checks unavailable. DECLINED → closed. Any NEEDS_WORK reviewer means changes requested; approved requires at least one reviewer and all reviewers approved; otherwise reviewers present means review required, and no reviewers means none. Return counts for approvals, changes requested, and pending reviews.
- `providers/jira.ts` — `GET {base}/rest/api/2/issue/{key}?fields=summary,status,assignee,issuetype` (Server/DC bearer PAT; Cloud basic `email:token`). `status.statusCategory.key` new/indeterminate/done → todo/in_progress/done.
- `settings-store.ts`, `credential-store-*.ts`, `settings-service.ts` — implement the contracts; auth resolution.
- `status-service.ts` — `IntegrationStatusService`, runtime-owned:
  - Cache keyed by `(projectId, taskId, kind)` holding `{ linkId, lastSuccess, lastAttempt }`. An entry whose stored `linkId` differs from the requested one is treated as absent.
  - `getStatuses` reads saved links once, returns cached observations without waiting on network, and schedules the least recently checked links first across projects. The default refresh interval is 60 s and grows for busy origins. A rolling budget allows 30 automatic HTTP requests per minute per origin, including build pages; interval estimates weigh Bitbucket links by their typical HTTP call count. Honor server retry windows from `Retry-After` and `X-RateLimit-Reset`. Missing/rejected credentials pause that project target until the user saves settings, changes credentials, or tries Refresh or Test connection. An unavailable credential store uses a cooldown instead of an indefinite pause. A failed board read reports `observationFailed`, so the client retains its last data but marks it stale.
  - `refreshTask` forces a refresh for the task's **current** links (read from the board under the normal locked read) and awaits up to 12 s, then returns whatever is cached.
  - Late-response guard: batch completed requests by project, then check their links against one locked board read before saving. Ignore removed tasks and mismatched link IDs; the browser independently ignores results for links it no longer displays.
  - Concurrency: global cap 6, healthy-origin cap 3, single-flight per `(project, task, kind, linkId)`. Unknown or failing origins get at most one in-flight probe each, and at most two such probes run globally. Unreachable, TLS, and timeout failures reopen the breaker with per-origin exponential backoff from 30 s to 10 min. Any HTTP response establishes reachability and restores normal concurrency, even when its status indicates failure.
  - Stale: `lastSuccess == null || now - fetchedAt > 2 × freshness || lastAttempt.outcome !== "ok"`. An open or recovering connectivity breaker also makes cached status stale for the origin, without changing individual link attempts.
  - Last-known persistence: `<project state dir>/integration-status-cache.json`, atomic write, debounced, bounded (drop entries for tasks not on the board), loaded lazily; corrupt file → empty. Never part of board state.
  - Never throws to callers; logs coarse failures with outcome only (no URLs with tokens, no bodies).
- `integrations-api-impl.ts` (`IntegrationsApi` implementation) composes settings + status services and `link-parsing`; preview fetches the PR/issue once when the host is tracked and configured, returning `tracked:false` link-only results otherwise.

### tRPC and composition

- Router `src/trpc/integrations-router.ts`, mounted as `integrations` in `runtimeAppRouter`. All endpoints validate saved-project scope, then release project admission before waiting on the host or credential store. Saving integration settings re-enters admission for the durable file write only. Credential writes give the settings service the base URL the user saw; if it no longer matches, no token is changed.
  - queries: `getSettings`, `getTaskStatuses`
  - mutations: `saveSettings`, `setCredential`, `clearCredential`, `testConnection`, `previewPullRequestLink`, `previewJiraLink`, `refreshTask`
- `RuntimeTrpcContext.integrationsApi: IntegrationsApi` (interface in `src/trpc/integrations-api.ts`), constructed in the composition root (`src/server/runtime-server.ts` or wherever the other `*Api` objects are built). Status service disposal on shutdown (abort requests, stop timers, flush the cache file best-effort without blocking shutdown more than 1 s).
- Project removal: snapshot settings and the credential namespace before deleting the directory. As soon as deletion succeeds, cancel outstanding status work and enqueue credential and cache cleanup without waiting for the OS store. A late request cannot recreate the removed project’s status cache.

## Browser

- `web-ui/src/hooks/integrations/` — `useProjectIntegrationSettings` (query + mutations), `useTaskIntegrationStatuses(projectId, cards)`: collects linked cards in In Progress and Review (not Trash), polls `getTaskStatuses` every 30 s only while `document.visibilityState === "visible"` and at least one linked card exists; project-scoped (drop responses for other projects), ignores entries whose `linkId` mismatches the card. `useLinkTaskDialog` for preview → confirm → submit link via the board update path that emits `set_task_links`.
- Pure presentation helpers `web-ui/src/utils/integration-status-presentation.ts` (unit tested): summary text (`PR #142 · Checks failed · Changes requested`), stale/last-checked, local divergence: show "Local changes not included in these checks" when the task's worktree metadata has `changedFiles > 0` or `headCommit` is known and differs from `checks.commitSha` (or PR head). Unknown local state shows nothing rather than "in sync".
- Card: compact one-line summary under the existing card content with stale marker; link-only shows `PR #142` + open link and no status words.
- Task Git view: an integration panel with PR state + Open PR link, checks list (failing first, each linking to the host), review, Jira issue, Last checked, Refresh, Link/Replace/Unlink for PR and Jira.
- Settings: project-scoped **Integrations** section: repo host kind + base URL, Jira base URL + auth mode (+ username for basic), token fields (write-only; show Saved/Missing/Using gh login/Credential store unavailable), Test connection, Remove token. Saving settings never requires a successful test.

## Failure matrix (must hold)

| Situation | Card | Everything else |
| --- | --- | --- |
| No integration configured | Link-only (if linked) | Unchanged |
| Token missing | Link + "Not signed in" | Unchanged |
| VPN down / timeout | Last known + "Last checked …" + stale; or "Unavailable" | Unchanged, no blocking |
| TLS certificate cannot be verified | Last known status marked stale, or a certificate-specific message | Unchanged; TLS verification stays enabled |
| Host returns 0 checks | "No checks reported" | — |
| New commit pushed | Checks for new head (pending) | — |
| PR closed unmerged | "Closed" | — |
| Link replaced mid-fetch | Old result discarded | — |
| Credential store unavailable | "Credential store unavailable" in settings | Unchanged |

## Workstreams and file ownership

1. **Board links** — `src/core/api/board.ts`, `src/core/api/project-board-command.ts`, `src/core/project-board-command.ts`, `src/core/task-board-mutations.ts`, `src/core/api/runtime-protocol.ts`, `web-ui/src/hooks/project/project-board-command-sync.ts`, and their tests.
2. **Settings + credentials** — `src/integrations/settings-store.ts`, `src/integrations/credential-store*.ts`, `src/integrations/settings-service.ts`, tests under `test/runtime/integrations/`.
3. **Status + providers + API + wiring** — `src/integrations/link-parsing.ts`, `http-client.ts`, `providers/*`, `status-service.ts`, `integrations-api-impl.ts`, `src/trpc/integrations-router.ts`, `src/trpc/app-router.ts`, `src/trpc/app-router-context.ts`, composition root, tests.
4. **Web UI** — `web-ui/src/hooks/integrations/*`, `web-ui/src/utils/integration-status-presentation.ts`, `web-ui/src/components/integrations/*`, minimal edits to board card, git view/task detail, settings dialog, and tests.

Shared contracts (`src/core/api/integrations.ts`, `src/integrations/contracts.ts`, `src/trpc/integrations-api.ts`) are owned by the lead; workstreams request changes rather than editing them.

## Validation

Focused unit tests per module (parsers, provider mapping from recorded fixture JSON, status service with fake clock/fake fetch for backoff, late-response guard, stale rules, no-success-by-default, new-commit-no-inheritance), board reducer/derivation tests, presentation helper and component tests, and root + web-ui typechecks. No real network or real Keychain in tests. Agent Lab only if renderer/runtime boundary behavior needs proof beyond focused tests.
