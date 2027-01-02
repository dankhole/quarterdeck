# Unified Diagnostics Contract

Quarterdeck has one diagnostics system for runtime, native desktop, renderer, terminal, and isolated Agent Lab evidence. Existing `browser` record names, bundle paths and the `--request-browser` flag refer to the web renderer inside Electron; they remain part of the diagnostics contract, not standalone browser product support. The system is designed for post-incident investigation: its lightweight recorder starts automatically, so a newly started agent can inspect recent behavior without asking the user to reproduce the problem after enabling logs.

For commands and operator workflow, see [Unified diagnostics](../DEVELOPMENT.md#unified-diagnostics). For deterministic UI and lifecycle testing, see [Agent functional testing](./agent-functional-testing.md). The completed design plan and migration record are retained in [history](./history/agent-diagnostics-plan.md).

## Stable invariants

- One recorder, schema family, journal, CLI, Diagnostics panel, and bundle format own retained support evidence. Do not introduce a second debug-log ring, WebSocket stream, subsystem buffer, or panel-owned capture path.
- The recorder is metadata-only and bounded by default. Production records exclude prompts, task text, terminal transcripts, file contents, diffs, environment values, full process arguments, request bodies, DOM text, and secrets.
- Deep recording is explicit, scoped, automatically expires within 15 minutes, and remains content-safe. Rich terminal, Git, screenshot, and trace evidence is limited to the synthetic Agent Lab profile.
- Subsystems expose bounded, metadata-only snapshot providers beside their existing state owner. Diagnostics observes those owners; it does not become a second state store or repair path.
- Explicit capture is the durable evidence boundary. A bundle flushes and merges the rotating journal with the memory tail, adds read-only doctor findings and provider snapshots, and records hashes in its manifest.
- Journal write failure retains a bounded pending queue and schedules capped retry without waiting for another event. The smaller memory ring and record-only filtering are not substitutes for the scoped durable bundle.
- Memory-ring and journal-pending overflow always increments an exact `droppedRecords` total, but the resulting `diagnostics.records_dropped` notice is coalesced to at most one per second, carrying `dropped` (the count since the last notice) and `totalDropped` (the exact running total); a trailing timer still reports a burst's final tail even when no later record would otherwise trigger it. That notice can never evict a retained warn/error record from the ring or the journal pending queue to make room for itself. Dropping a notice counts toward the total but cannot schedule another notice.
- In flight recording, the server admits essential browser startup, stream connection/reconnection and project hydration events only through their bounded metadata schemas. A renderer flag or mark kind cannot make arbitrary info records essential. Production warnings, errors and log summaries also use bounded schemas; preserve severity without retaining arbitrary names or content for unrecognized messages.
- Diagnostic reads must not connect as a board client, write project state, attach or resize a PTY, refresh Git, or repair runtime state.
- Live browser delivery is a replaceable projection for the open Diagnostics panel, not the recorder. Only the exact connection capability with the panel open subscribes; closing or revoking it unsubscribes, and browser refresh hydrates a bounded canonical tail explicitly rather than seeding every board WebSocket. Backpressure drops diagnostic traffic before primary runtime-state traffic.
- Production compatibility logs remain content-free even at warning and error levels. Prefer structured, bounded metadata and validated error classes over arbitrary logger payloads or thrown messages.
- Diagnostic filesystem privacy is enforced before content is written. POSIX directories/files remain owner-only; Windows directories receive a protected inheritable DACL granting full control only to the current user and LocalSystem. ACL failure must not write a descriptor, journal, bundle, Agent Lab manifest/evidence, or browser-profile tail into a broadly inherited directory. Generated evidence names must also remain Windows-safe after truncation (including device-name, alternate-data-stream, control-character, and trailing-dot/space checks), and path redaction must recognize drive/UNC paths containing spaces.
- Private directory preparation drains every started filesystem operation before reporting failure. Diagnostics can then retry or remove blocked storage without a leftover recursive `mkdir` recreating the path after recovery or teardown starts.

## Operator entry points

In the desktop app, open **Help → Diagnostics…** or **Settings → Diagnostics & AI setup → Open Diagnostics**. The Settings view returns to the same draft when closed. In the workspace, Diagnostics opens below a visible terminal to preserve columns. **Expand** gives the timeline more height. **Dock right** is available when there is enough width; it narrows the terminal, and some agents cannot redraw earlier output to fit.

Start an investigation with the CLI:

```text
quarterdeck diagnostics list
quarterdeck diagnostics status
quarterdeck diagnostics doctor
quarterdeck diagnostics capture
quarterdeck diagnostics watch
```

Use `record` only when the automatic lightweight history is insufficient, and use `mark` to place a bounded correlation point in the timeline. `doctor` and `capture` can request a fresh metadata-only browser snapshot when a connected browser is available.

Start bundle analysis at `manifest.json`, then correlate:

- `records.jsonl` for ordered runtime, browser, and lab events;
- `doctor.json` for scoped findings;
- provider snapshots for bounded current state: `git_processes` reports the total budget, foreground reservation, user-action cap, active counts by priority, and queued counts by priority. `project_metadata.remoteFetchLimit` reports actual global automatic-fetch admission counts and labels them `scope: "global"`, even in a project/task-scoped capture; project-specific cycle flags remain separately filtered. A fetch cycle can still be in flight after releasing its fetch slot while its home refresh finishes; and
- indexed evidence for synthetic lab screenshots, traces, Git state, and terminal viewport text.

Provider occupancy snapshots describe the capture instant, not historical queue pressure, subprocess rates, or badge freshness. Automatic-fetch pending counts can include retired callbacks still awaiting admission; those callbacks skip Git when admitted. Remote-fetch cycle durations include waiting for admission and the awaited post-fetch home refresh, not just network execution. Slow-success fetch events are nonessential and require matching deep recording; their absence from flight-tier records does not establish that no slow cycle occurred. Preserve these distinctions before using a capture to justify polling changes.

`pi.catalog_refresh_failed` records the sanitized failure category, elapsed milliseconds, and whether Quarterdeck fell back to a cached catalog. When known, `stage` distinguishes Pi installation verification (`installation`), discovery helper startup (`startup`), and settings or model metadata lookup (`lookup`). Older records and unclassified failures may omit the stage. The historical `probe` category refers to the former Pi CLI version check. Use `quarterdeck diagnostics watch --event pi.catalog_refresh_failed` to inspect recent failures. The event never includes paths, model names, native errors, helper output, or settings contents.

`runtime.startup_failed` distinguishes a failure before readiness from `runtime.shutdown_failed`. A recovery denial includes a fixed reason when recognized, never the error message. Older journals could label a startup refusal as a shutdown failure; check whether that instance ever became ready.

`runtime.shutdown_processes_unconfirmed` records a bounded sample of blocker PIDs, original/observed parents, identity precision, and fixed reasons such as changed ancestry, missing identity, snapshot failure, or continued liveness. Total target/blocker counts distinguish a truncated sample from complete evidence. Failed observations include the reader, initial/verification phase, fixed failure class and elapsed milliseconds. `runtime.shutdown_process_timing` summarizes the first and subsequent queries and total tree drain; `runtime.shutdown_phase_timing` covers producer preparation and final persistence, including whether the attempt was a process-only retry. These records contain no process arguments or environment values and grant no authority to signal a PID. A missing initial snapshot cannot be reconstructed from a later empty tree.

Diagnostics can report layout bounds and terminal metrics, but it cannot reconstruct historical pixels. Use Agent Lab screenshots or Playwright traces when visual truth matters.

## Desktop evidence

On Windows an admitted runtime writes its verified process creation identity into its first private diagnostic descriptor. Desktop journals use a separate bounded lookup. The source-link guard and runtime startup can compare the descriptor's own identity with the current process to detect PID reuse. A missing identity or failed lookup cannot prove reuse. Public descriptors and bundles omit this field.

Startup checks the current ownership claim first. A verified change in Windows kernel System process creation time can resolve an inaccessible PID across restarts. Once the latest claim is released or proven dead, older Windows runtime journals covered by the validated ownership chain do not independently block startup. This requires an explicit runtime role, matching instance directory and runtime claim PID, and matching creation identity when recorded. Older journals without a role default to runtime for display only. Diagnostic status alone never proves shutdown or authorizes installation replacement.

The native main process uses the same bounded recorder and private journal under the canonical state home. Its descriptor has `processKind: "desktop"` and no HTTP endpoint. Older descriptors without a role remain runtime evidence. Desktop evidence never participates in runtime admission, project ownership, relocation exclusion, or authenticated endpoint discovery.

Fixed metadata events cover startup, window/lifecycle decisions, helper generations, update authority, and shutdown outcomes. `desktop.shutdown` distinguishes a Windows session-end request (`system_shutdown`) from ordinary Quit; a requested event precedes the draft seal and does not mean shutdown IPC was sent. A final decision record is best effort: it may not persist before Windows or Electron exits. At `environment_resolved`, `desktop.startup` reports total environment resolution time and source. A fallback includes a fixed failure category and capture cleanup outcome. On timeout, `shellExitedBeforeTimeout` distinguishes an observed shell exit with the private pipe still open from a process that had not yet exited. It does not name the startup command or log shell output. On Windows, `desktop.startup` can report whether Windows confirmed the main process's requested shutdown priority. Each event carries a bounded observed state; no environment values, command arguments, arbitrary errors, prompts, or editor contents are accepted. A normal forced quit remains explicitly unconfirmed and does not report safe ownership release or app replacement. A clean `desktop.shutdown` outcome describes runtime cleanup; a clean exit mode describes the desktop decision to proceed with ordinary Quit. Neither proves that the Windows launcher and watcher finished or that installation admission was released. `runtime.recorder_closing` / `runtime.recorder_closed` and their desktop equivalents describe evidence finalization, not process cleanup or ownership release. Older runtime journals used the misleading names `runtime.shutdown_requested` / `runtime.shutdown_completed` for these same recorder events; do not treat them as clean-shutdown receipts. The update diagnostic schema retains historical updater phases for old evidence; current builds record `disabled` with `npm_managed` because npm owns replacement.

An owned helper receives validated desktop metadata over private parent IPC and records it in its existing recorder. Its desktop snapshot provider retains only the latest observed state and timestamp. Canonical main records can be replayed in batches of at most 100; transport backpressure may discard pending projection records while the main journal retains the evidence. Attached runtimes do not ingest another app's desktop records.

`diagnostics list` identifies desktop journals. `status`, `watch`, `doctor`, and `capture --instance <id>` read them locally, including failures before a helper becomes ready. Journal snapshots are explicitly last-observed evidence; current recorder health and subsystem state are unavailable through this path. The default selector prefers an authenticated runtime when present. `record` and `mark` require the owning runtime's authenticated endpoint and never write another process's journal.

Native desktop export uses a folder picker and the canonical bundle writer. It exports authenticated owned-helper evidence when that generation is still selected, otherwise the exact main-process journal. An attached desktop exports its own journal; use the shared Diagnostics UI or CLI to export the independent runtime. Export accepts no renderer-supplied destination, enables no unrestricted downloads, and cancellation produces no export effects. Bundle descriptors identify the exported role and omit credentials.

## Implementation ownership

The core schema, recorder, journal, bundle writer, doctor, and capture policy live under `src/diagnostics/`. Runtime discovery and authenticated read-only access are wired by the server. Native event admission and export live under `desktop/src/`, with fixed contracts in `src/core/api/desktop-diagnostics.ts`. Browser recording and panel projection live under `web-ui/src/diagnostics/`. Agent Lab enriches the shared bundle contract under `scripts/agent-lab/` without widening production capture.

When changing the system, preserve these ownership boundaries:

1. Record structured events at the subsystem that owns the state transition.
2. Keep queues, rings, snapshots, and payloads bounded.
3. Propagate project, task, session, operation, and connection identifiers when available.
4. Keep capture and doctor checks read-only.
5. Add synthetic-only evidence through Agent Lab's explicit evidence index.
6. Update the CLI and bundle schema together when the public diagnostic contract changes.

## Validation

Follow [`testing.md`](./testing.md). Validate schema and recorder changes with the focused diagnostics tests, adding the relevant HTTP, bundle, or browser-delivery boundary when it changed. Use isolated Agent Lab for synthetic browser delivery, terminal metrics, lifecycle races, or visual evidence only when those surfaces are part of the claim; never use the user's active Quarterdeck instance. A normal repository check is a final broad gate, not a required companion to every diagnostics test run.
