# Work: implementation plan

Status: implemented; kept as the module map and ownership contract until the first release ships, then archive under `docs/history/`. Product spec: [work-assistant-plan.md](work-assistant-plan.md). This file is the build contract for the parallel implementation: module ownership, shared interfaces, and acceptance checks. Fold the lasting parts into the owning guides and archive this file when the feature ships.

## Shape

```
browser (web-ui)                       runtime (src)
─────────────────                      ─────────────────────────────────────────────
Work main view  ──tRPC work.*──▶  work-router ─▶ WorkService
Settings → Work                                   ├─ WorkStore (state home, per profile)
Start task ──normal create_task──▶ board          ├─ WorkScheduler (per source, per profile)
          └──work.linkTask────────▶ WorkService   ├─ connectors: pull-requests │ jira │ slack   (read-only)
                                                  ├─ suggestions runner + review context      (read-only AI)
                                                  └─ action executors                          (approved writes only)
```

Shared contracts (already written, change only by agreement with the lead):

- `src/core/api/work.ts`: wire schemas for profiles, items, suggestions, actions, task drafts, and every request/response.
- `src/work/types.ts`: runtime-internal interfaces for connectors, the suggestion runner, the review context provider, and action executors.
- `src/work/actions/payload-hash.ts`: `hashWorkActionPayload` (canonical sha256), used by the service and executors.

If a contract is missing something, add an **optional** field or a new exported type in the contract file, keep existing names, and report the change to the lead in your final summary. Never rename or remove contract exports.

## Global decisions

- **Off by default.** Global config field `workEnabled` (boolean, default `false`). When false: no schedulers, no AI runs, queued runs cancelled, Work nav hidden. Stored data kept.
- **Storage.** `<state home>/work/` with `profiles.json` (settings, no secrets), `profiles/<profileId>/items.json`, `suggestions.json`, `actions.json`, `cursors.json`, `costs.json`. Use the repo's locked file system and runtime write admission (see `src/integrations/settings-store.ts` for the pattern). Private file permissions. Never inside a project board.
- **Credentials.** OS credential store via `src/integrations/credential-store.ts`, resource `Quarterdeck Work`, account `<profileId>:<slot>`. Write-only over the API.
- **HTTP.** Reuse `src/integrations/http-client.ts` behaviors (timeouts, size limits, no cross-host redirects, no credential logging) behind `WorkHttpClient`.
- **Updates to the browser.** Polling via React Query (`work.getState` every 30 s for the badge; `work.listItems`/`work.getItem` every 10 s while the Work view is visible, plus invalidation after mutations). No WebSocket protocol changes. No `QUARTERDECK_RUNTIME_PROTOCOL_VERSION` bump (new procedures are optional additions; the browser must treat a missing `work` router as "Work unavailable").
- **Task handoff.** Runtime builds a `WorkTaskDraft` (`work.buildTaskDraft`). The browser submits the task after explicit review in `TaskCreateDialog` or directly for eligible one-click templates. It stages the task and its PR/Jira links in one board-command batch, calls `work.linkTask`, then starts the agent through the existing lifecycle path. Work never writes board state directly.
- **Agent settings.** `WorkAgentSettings` reuses task launch option shapes (`claudeOptions.effort`, `codexOptions.reasoningEffort`, `piOptions.thinkingLevel`).
- **Organization-neutral.** No company hostnames, channel IDs, usernames, or repo names in code, defaults, docs, or fixtures. Fixtures use `example.com`, `ACME`, `alice`, `bob`.

## tRPC surface (`work.*`, not project-scoped)

| Procedure | Kind | Request schema → response schema |
| --- | --- | --- |
| `getState` | query | — → `workStateResponseSchema` |
| `setVisibility` | mutation | `workSetVisibilityRequestSchema` → ok |
| `setActiveProfile` | mutation | `workSetActiveProfileRequestSchema` → state |
| `createProfile` | mutation | `workCreateProfileRequestSchema` → `workProfileResponseSchema` |
| `getProfile` | query | `workProfileIdRequestSchema` → profile response |
| `saveProfile` | mutation | `workSaveProfileRequestSchema` → profile response |
| `deleteProfile` | mutation | `workDeleteProfileRequestSchema` → state |
| `setProfilePaused` | mutation | `workSetProfilePausedRequestSchema` → profile response |
| `exportProfileTemplate` | query | `workProfileIdRequestSchema` → `workExportTemplateResponseSchema` |
| `setCredential` / `clearCredential` | mutation | credential requests → profile response |
| `testConnection` | mutation | `workTestConnectionRequestSchema` → `workTestConnectionResponseSchema` |
| `listItems` | query | `workListItemsRequestSchema` → `workListItemsResponseSchema` |
| `getItem` | query | `workItemIdRequestSchema` → `workItemDetailResponseSchema` |
| `markSeen` | mutation | `workMarkSeenRequestSchema` → ok |
| `updateItemState` | mutation | `workUpdateItemStateRequestSchema` → item detail |
| `createWaiting` | mutation | `workCreateWaitingRequestSchema` → item detail |
| `refresh` | mutation | `workRefreshRequestSchema` → ok |
| `requestSuggestion` / `cancelSuggestion` | mutation | suggestion requests → `workSuggestionSchema` |
| `proposeAction` / `updateAction` | mutation | action requests → `workActionSchema` |
| `approveAction` | mutation | `workApproveActionRequestSchema` → `workActionSchema` |
| `discardAction` / `resolveUnknownAction` | mutation | action requests → `workActionSchema` |
| `listJiraTransitions` | query | `workJiraTransitionsRequestSchema` → `workJiraTransitionsResponseSchema` |
| `linkTask` / `unlinkTask` | mutation | link requests → item detail |
| `buildTaskDraft` | mutation | `workBuildTaskDraftRequestSchema` → `workTaskDraftSchema` |
| `taskLinks` | query | `workTaskLinksRequestSchema` → `workTaskLinksResponseSchema` |
| `feedback` | mutation | `workFeedbackRequestSchema` → `workFeedbackResponseSchema` |
| `actionHistory` | query | `workActionHistoryRequestSchema` → `workActionHistoryResponseSchema` |
| `deleteAllData` | mutation | `workDeleteAllDataRequestSchema` → ok |

`workEnabled=false` still allows profile/settings procedures (so Settings can be prepared), but `refresh`, `requestSuggestion`, and `approveAction` reject with a clear error and nothing runs in the background.

## Tracks and file ownership

Each track owns only its listed paths. Do not edit another track's files; report needed changes to the lead. Workers do not commit.

### T1. Runtime core (service, store, scheduler, router, wiring)

Owns: `src/work/` except `sources/`, `suggestions/`, `actions/` (but may import their fixed entry points below); `src/trpc/work-router.ts`; `src/trpc/work-api.ts`; the `workApi` addition in `src/trpc/app-router-context.ts` and `src/trpc/app-router.ts`; Work wiring in `src/server/runtime-server.ts`; the `workEnabled` field in `src/config/global-config-fields.ts`, `src/core/api/config.ts`, and `test/utilities/runtime-config-factory.ts`; tests under `test/runtime/work/core/`.

Delivers:

- `WorkStore`: atomic per-profile files, schema-normalized reads, revision counter, retention pruning, delete profile, delete all.
- Credentials adapter implementing `WorkCredentialAccess` plus set/clear/status.
- `WorkHttpClient` adapter over the integrations HTTP client.
- Reconciliation: observation → item by `sourceKey`; preserve user state unless `sourceVersion` changed in a way that needs you again; unread; change notes; `closedKeys` → `sourceClosed` (suggest Done, never auto-move linked tasks); snooze expiry and snooze-until-change; noise rules → hidden with `hiddenByRuleId`; "why" reasons.
- Cross-source grouping by `groupKeys`/`ownGroupKey` (Slack message mentioning a PR or Jira key becomes a child of that item).
- Scheduler: per profile per source; intervals from `schedule`, slowed when no window is visible; quiet hours; backoff on unreachable/rate limit; stop a source after `auth_required` until credentials change; catch-up from cursors after sleep; one checker per runtime; never runs on board load/task start paths; disposes cleanly on shutdown.
- Suggestion orchestration: queue, concurrency (`maxConcurrentRuns`), daily caps (`dailyAutomaticRuns`, `dailyCostCapUsd`) for automatic runs only, automatic triggers (triage on new items; `pr_review` for tracked repos with `autoReview`, filters for drafts/own/authors/size; rerun or mark out of date on new commit), out-of-date detection via `basedOnVersion`, cancellation when disabled or paused, cost ledger.
- Action orchestration: propose (compute `payloadHash` and preview via executor `describe`), update (new hash, back to proposed), approve (hash must match; profile not paused; Work enabled; `pr_review_status` blocked if PR head moved; practice mode uses draft variant or blocks), execute once, never auto-retry `unknown_outcome`, history.
- Task drafts from templates (placeholders, branch pattern sanitized to a valid Git branch, routing from tracked repo/Jira routes, PR/Jira links built with existing link schemas) and item↔task links; `taskLinks(projectId)` for task cards.
- Feedback → proposed noise rule (never applied automatically).
- Waiting items: manual creation; from `waiting_detection` suggestions; follow-up date.
- Daily summary digest input.
- Diagnostics metadata only (counts, timings, health); never content.

Fixed entry points T1 imports (other tracks must export exactly these):

```ts
// src/work/sources/pull-requests/index.ts
export function createPullRequestSourceConnector(): WorkSourceConnector;
// src/work/sources/jira/index.ts
export function createJiraSourceConnector(): WorkSourceConnector;
// src/work/sources/slack/index.ts
export function createSlackSourceConnector(): WorkSourceConnector;
// src/work/suggestions/index.ts
export function createWorkSuggestionRunner(): WorkSuggestionRunner;
export function createWorkReviewContextProvider(deps: {
  http: WorkHttpClient;
  credentialsFor: (profileId: string) => WorkCredentialAccess;
  resolveProjectPath: (projectId: string) => Promise<string | null>;
  stateHome: string;
}): WorkReviewContextProvider;
// src/work/actions/index.ts
export function createWorkActionExecutors(): WorkActionExecutor[];
```

### T2. Pull request source

Owns `src/work/sources/pull-requests/**`, `test/runtime/work/sources/pull-requests/**`.

- Bitbucket Server/Data Center and GitHub, per tracked repository, using the profile git host connection and `git_host:<id>` credential.
- Queues: needs my review (you are a reviewer and have not approved current head), mine (with blockers), waiting for replies, reply needed, needs verification (rules cannot decide: approval eligibility uncertain, failed/inconsistent task reads), tracked (open, not yours, not requesting you), recently closed (via `closedKeys` for previously open keys that are now merged/declined).
- Blockers: failed/pending checks on the current head commit only, conflicts, changes requested, missing approvals (from Bitbucket merge checks / GitHub review requirements where available), open tasks, unanswered comments, draft.
- Thread reconstruction across all activity pages: a reply needs you only if it replies within a thread you are in and comes after your last message on that branch; resolved threads and acknowledgements do not count.
- Pagination followed to the end (`isLastPage`/`nextPageStart`, GitHub `Link`); missing/repeated cursors or safety limits → `complete: false`, never treated as the end.
- `sourceVersion` = head commit + latest activity; `kind` per queue; `groupKeys`/`ownGroupKey` = `pr:<hostId>:<namespace>/<repo>#<number>`; Jira keys found in title/branch added as group keys.
- Reference for queue semantics (read-only, do not copy organization-specific settings or names): a local Python PR dashboard the user maintains, path given in the worker brief.

### T3. Jira source

Owns `src/work/sources/jira/**`, `test/runtime/work/sources/jira/**`.

- Cloud (email + token basic) and Server/DC (bearer PAT). Boards via Agile API (columns from board configuration) and filters via JQL search with full pagination; issues assigned to you → `jira_assigned` (`needs_you` for to-do/in-progress, `watching` otherwise); other board issues → `jira_board` in `watching` and never `needs_you` on their own.
- `statusCategory` mapping, labels, epic, priority, column; `sourceVersion` = `updated`; done issues previously open → `closedKeys`.
- Description converted to plain text/Markdown safely (ADF for Cloud, wiki text for Server rendered as text).
- `groupKeys`/`ownGroupKey` = `jira:<KEY>`.

### T4. Slack source

Owns `src/work/sources/slack/**`, `test/runtime/work/sources/slack/**`.

- Slack Web API with a user token (`xoxp-…`) from the `slack` slot. `auth.test` for identity.
- DMs/group DMs (`users.conversations` types im,mpim + `conversations.history`), mentions and user-group mentions (`search.messages` when permitted, otherwise history scan of joined channels limited to channel groups), threads you are in (`conversations.replies` for tracked threads), channel groups on their own intervals with rules all/questions/mentions.
- One item per conversation (DM) or thread; messages bounded; edited/deleted messages update the item with a change note; latest message from you → not needs you (and a candidate for Waiting).
- Rate limits honored (`Retry-After`), `complete: false` on partial reads, cursor per conversation (`latestTs`).
- `groupKeys`: PR URLs and Jira keys found in text (`pr:…`, `jira:…`) using the profile's git host and Jira base URLs.
- `kind` and `reason` in plain English ("Direct message from Sam").

### T5. AI suggestions and review context

Owns `src/work/suggestions/**`, `test/runtime/work/suggestions/**`.

- Headless one-shot runs for Claude Code (`claude -p`, JSON output, no write tools, read-only tools only when a review worktree is the cwd), Codex (`codex exec` read-only sandbox, JSON output), and Pi if it supports a safe headless print mode (otherwise `isAvailable` false for Pi with a clear reason). Respect model/effort/thinking settings. Reuse patterns from `src/title/claude-client.ts` and `src/title/codex-client.ts` (binary discovery, isolated env, timeouts) without changing those files' contracts.
- No credentials or Quarterdeck tokens in the child environment; strip `QUARTERDECK_*` and known secret variables.
- Prompts per feature with untrusted-content framing; output must parse against the feature's branch of `workSuggestionOutputSchema`; invalid output → failure with retry. One repair attempt at most.
- Cost: from provider JSON output when reported, otherwise null.
- Review context: bounded diff fetch for Bitbucket Server and GitHub; review worktrees only for repositories whose tracked entry has a `projectId`: fetch the PR head into `refs/quarterdeck-work/<itemId>`, `git worktree add --detach` under `<state home>/work/review-worktrees/`, never install/build/run scripts, one per PR, cap and idle cleanup, never touches user branches.

### T6. Action executors

Owns `src/work/actions/**` (except `payload-hash.ts`, which is shared and stable), `test/runtime/work/actions/**`.

- Executors for every payload kind in `workActionPayloadSchema` on Bitbucket Server, GitHub, Jira (Cloud and Server), and Slack.
- Fixed API calls with fixed argument shapes; no shell, no agents.
- Outcome classification: definite failure vs. `unknown_outcome` (timeouts after send, 5xx, connection reset after write) vs. `blocked` precondition (PR head moved for `pr_review_status`, thread missing).
- `describe` gives an exact human preview. `practiceVariant`: Bitbucket/GitHub pending review comments where supported, Slack drafts are not available via API (return null → blocked in practice mode), Jira none.
- `listJiraTransitions` read helper.

### T7. Web UI: Work view and task handoff

Owns `web-ui/src/components/work/**`, `web-ui/src/hooks/work/**`, and Work-only edits to `web-ui/src/resize/use-card-detail-layout.ts` (`MainViewId` adds `"work"`), `web-ui/src/components/terminal/detail-toolbar.tsx`, `web-ui/src/components/app/home-view.tsx`, `web-ui/src/App.tsx`, and the task card "From work item" indicator. Read `docs/conventions/web-ui.md`, `docs/conventions/ui-layout.md`, and `docs/conventions/frontend-hooks.md` first.

- Work main view: profile switcher, tabs (Needs you, Messages, Pull requests, Jira, Waiting; Hidden and Done reachable), list-detail with draggable divider, source health in place, cost and cap status, refresh.
- Item detail in spec order: what/why, source content rendered safely (no HTML), AI notes with out-of-date labels, proposed actions with edit + **Review and approve** confirmation showing exact payload preview, linked tasks, controls (Start task with template picker, Link to task, Ask a follow-up, Snooze, Done, Mute…, Not useful/Should have shown).
- Jira tab as board columns mirroring statuses with Start task.
- Start task: prefilled `TaskCreateDialog` or eligible one-click start; stage task and PR/Jira links, call `linkTask`, then start.
- Keyboard triage (j/k, e done, s snooze, t start task, o open source), search, daily summary view, action history view.
- Badge on the Work toolbar entry with needs-you count; optional desktop notification for configured kinds via existing notification seams.
- Hidden entirely when `workEnabled` is false or the runtime lacks the `work` router.

### T8. Web UI: Settings → Work

Owns `web-ui/src/components/settings/work-*.tsx`, `web-ui/src/components/work-settings/**`, `web-ui/src/hooks/work-settings/**`, and Work-only edits to `web-ui/src/components/settings/settings-navigation.ts`, `runtime-settings-dialog.tsx`, `web-ui/src/hooks/settings/settings-form.ts` (the `workEnabled` field).

- Enable Work toggle (global config field).
- Profiles: create/rename/delete (typed confirmation)/pause/set active/export and import template.
- Connections: git hosts, Jira, Slack; write-only credential entry; test connection with reported identity.
- Watch: tracked repositories (with project routing and auto-review), PR filters, Jira boards/filters and project routes, Slack toggles and channel groups.
- AI: default agent/model/effort, per-feature mode/agent override/prompt notes, apply triage automatically, review mode, rerun on new commit; privacy note that AI features send item content to the model provider.
- Templates editor; schedule and quiet hours; limits; practice mode; noise rules list; notifications; Delete Work data (typed confirmation).

## Validation per track

Follow `docs/testing.md`. Each track: focused Vitest tests for its own modules with synthetic fixtures, `npm run typecheck` (root) or `npm --prefix web-ui run typecheck` for web tracks, and Biome on changed files. Other tracks are editing concurrently; ignore type errors that originate only in files you do not own, and report them.

## Integration (lead)

1. Wire entry points, fix cross-track type mismatches.
2. Full typecheck for both lanes, focused test suites, Biome.
3. Isolated Agent Lab check of the Work view with a synthetic source (no real accounts).
4. Parallel reviews: security/approval boundaries, runtime ownership and scheduler correctness, UI readability and conventions. Address all findings.
5. Update `docs/work-assistant-plan.md` status, add a user guide section, link from `docs/README.md`.
