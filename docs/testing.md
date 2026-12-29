# Testing Strategy

Quarterdeck has several validation layers because its behavior spans pure domain logic, a long-lived runtime, an Electron renderer, PTYs, persistence, and external agent providers. Use the smallest layer that proves the changed invariant. More testing is useful only when it covers a distinct risk.

This document owns test selection. [`DEVELOPMENT.md`](../DEVELOPMENT.md) lists developer commands, [`test/README.md`](../test/README.md) owns root-test placement, and [`agent-functional-testing.md`](./agent-functional-testing.md) documents Agent Lab operation.

## Selection rules

- Start from the changed ownership boundary and the failure the test must detect.
- Prefer focused tests while implementing. Add one caller-path test when a pure unit test would miss wiring or ownership mistakes.
- Locally, run focused tests plus the typecheck for each changed lane. Leave full root, web, and desktop suites to CI: the real Git, filesystem, and process tests time out or race when a busy workstation runs them alongside parallel agents, so a local full-suite failure is weak evidence either way.
- Do not run an umbrella command and all of its constituent commands on the same unchanged tree.
- Re-run only validation affected by files changed since the last successful run.
- Reconcile or merge the final base before relying on a broad gate. A pre-merge full run does not validate the merged tree. CI on the pushed branch or pull request is the broad gate; dispatch the `Test` workflow for a branch without a pull request.
- Do not repeat validation after a squash or history-only rewrite when the resulting tree is identical.
- Treat documentation-only work as documentation work. It does not invalidate runtime or browser behavior.
- In the handoff, report what ran, why it was selected, and any relevant layer deliberately not used.

## Change-to-validation guide

| Changed boundary | Default validation | Escalate when |
| --- | --- | --- |
| Pure reducer, classifier, parser, or utility | Focused unit tests | Add one real caller-path test if integration or ownership wiring could be wrong. |
| Hook ingest, ordering, or state transition | Focused reducer plus API, manager, or controller tests | Add cross-process coverage when timing, persistence, or restart behavior changes. |
| Persistence, shutdown, startup, or recovery | Focused integration test that crosses the relevant process or filesystem boundary | Use Agent Lab cold restart only when the browser-visible projection or PTY recovery is part of the claim. |
| UI component, hook, or projection | Targeted web unit/integration tests | Run the complete web suite only for broad shared-state, provider, or application-shell changes. |
| Shared npm/macOS/Windows installer | Transaction fault injection, owner/build identity tests, lifecycle-hook tests, and isolated packed-artifact installation | Native bootstrap/helper changes require a packaged synthetic-home admission race proof. Windows also requires real job/lock, shortcut, and external PowerShell checks; native ARM64, minimum OS and actual shell approval remain separate gates. Developer ID/notarization gates apply only to the optional signed macOS lane. |
| CLI or launcher composition | Focused executable, adapter, or argument-construction tests | Use a real provider only when its actual CLI rejects or interprets the generated invocation differently from the fake. |
| Packaged macOS/Windows shell, helper, protocol, or lifetime | Focused desktop tests plus one relevant `agent:desktop` scenario against a freshly packaged app | Use visible native checks only for focus/window/dialog claims; signing, OS approval, architecture/minimum OS, and public updates have separate gates. |
| Renderer/runtime/PTY convergence | One narrow deterministic Agent Lab scenario | Add more scenarios only for separate regression classes. |
| Provider TUI, hook schema, event ordering, version compatibility, or launcher uncertainty | One narrow, explicitly authorized real-provider Agent Lab scenario | Keep fake coverage for deterministic product behavior; never make the real lane a general regression suite. |
| Visual layout, clipping, paint, stacking, contrast, or responsive behavior | Pixel screenshot at the affected viewport plus semantic state | Skip screenshots for lifecycle or semantic bugs whose visual rendering is not disputed. |
| Documentation only | Formatting, `check:agent-instructions` when its bridge changed, and validation of links added or changed | Run code tests only when documentation tooling or executable examples changed. |
| Broad final integration or release readiness | CI on the final reconciled, pushed tree | Run a local umbrella command only to reproduce a CI failure or when CI cannot cover the surface. Add web, E2E, or provider lanes only when those surfaces changed or the release gate requires them. |

### Desktop layout checks

Use the [main-window width priorities](conventions/ui-layout.md#desktop-width-priorities). For a broad layout change or review packet, lead with **1920 × 1080**, check **1440 × 900** for full support, and verify the affected workflows at **1280 × 720**. Heights are representative, not minimums. For a local fix, capture the affected view at the widths that exercise it; do not repeat an entire tour for one control.

Share design options or visual results as a small, self-contained HTML review packet outside the checkout. Open the local file in the user’s browser instead of posting images or links to images in chat. Show the affected screens first, keep original 1× captures available, and compare the same width and state when possible. Open previews in the packet, with Left/Right navigation and Escape or click-outside to close. Return keyboard focus to the thumbnail. Distinguish mockups from packaged captures. A review packet does not require a dev server or access to the running app.

A sub-1280px window is optional stress evidence, not a substitute for desktop coverage. Keep focused regression checks for narrow panes, resizing, scaling, focus and accessible controls. A failure that blocks an action or prevents recovery still matters; a different arrangement at 880px alone is not a reason to redesign the full-width view.

## Windows command execution

Keep routine agent work, builds and tests in the existing terminal. Invoke the tool directly rather than opening a new shell with `start`, `wt` or a bare `Start-Process`. If a PowerShell script is necessary, run it inline with `-NoProfile -NonInteractive`; those flags alone do not prevent a console window from appearing.

For noninteractive subprocesses, prevent the window at the **parent launch site**. In Node use `windowsHide: true` with `spawn` or `execFile`, prefer direct executable arguments, and keep output, exit status and cleanup under the test runner's control. Check nested launchers too: hiding Electron or the outer test runner does not hide a separate PowerShell child. Do not change the user's terminal settings or suppress errors to hide a flash.

If a check specifically requires visible interaction (for example, the external updater handoff), explain it and get approval before running it. Do not change an intentionally visible product workflow to make a test quiet.

## Command scopes

| Command | Actual scope | Not included |
| --- | --- | --- |
| `npm run check:agent-instructions` | `AGENTS.md`/`CLAUDE.md` bridge shape and routing checks | Formatting, types, or product tests |
| `npm run test:precommit` | Lightweight instruction-bridge check when its inputs are staged; retained command name for hook compatibility | Biome (run by the hook), typechecks, or test suites |
| `npm run test -- <paths...>` | Root Vitest tests, optionally focused by path | Web UI tests |
| `npm run test:fast` | `test/runtime` and `test/utilities` | `test/integration`, web UI tests |
| `npm run test:integration` | `test/integration` | Runtime unit tests, web UI tests |
| `npm run test:package` | Publishable tarball identity, isolated npm installation without acquiring the user's app, installed native PTY input/output/exit, internal authenticated runtime checks and graceful cleanup | Actual desktop installation, packaged Electron interaction or real providers |
| `npm run test:windows-smoke` | Packaged CLI plus focused native Windows integration checks; fails off Windows and requires a prior build | Full root/web suites and the remaining native acceptance gate |
| `npm run web:test -- <paths...>` | Web UI Vitest tests, optionally focused by path | Root tests, Playwright |
| `npm run typecheck` | Runtime TypeScript | Web UI TypeScript |
| `npm run web:typecheck` | Web UI TypeScript | Runtime TypeScript |
| `npm run build` | Web UI typecheck and production bundle, runtime build, packaged build-identity check | Unit, integration, or E2E tests |
| `npm --prefix web-ui run check:startup` | In-memory production build: checks the HTML entry stamp, startup imports and script preloads, and the Git shell’s static imports; reports startup and incremental Git JS sizes | Actual startup time, runtime-triggered imports, or first navigation in the packaged app |
| `npm run check` | Instruction bridge, repository Biome check, runtime typecheck, release policy tests, and all root Vitest tests | Web UI tests/typecheck, Playwright, Agent Lab |
| `npm run test:release-policy` | Node-only distribution capability, release manifest/publication, signing-preflight metadata and npm publication identity tests | Actual publication, signing, or application execution |
| `npm run agent:desktop -- smoke --app <path>` | Isolated packaged macOS/Windows app, hidden by default, with synthetic data and fake provider | Public ad-hoc/signed installation, OS approval/Keychain continuity, another architecture/OS version, or authorization for real providers |
| `npm --prefix desktop run check` | Desktop Biome, TypeScript, and Vitest checks | Root/web checks, actual packaged execution, signing, or Gatekeeper |

The pre-commit hook is an inexpensive commit-time gate: it runs the locally installed Biome on staged paths, followed by `npm run test:precommit`. Despite its retained name, that command does not run tests. It selects only `check:agent-instructions` when `AGENTS.md`, `CLAUDE.md`, `scripts/check-agent-instructions.mjs`, `docs/testing.md`, or `docs/conventions/structured-execution.md` changes. The last two paths are required by the bridge checker. NUL-delimited staged paths include both sides of renames, so removing a required input still selects the check.

Code, shared contracts, tooling, dependencies, and test changes never trigger typechecks or test suites automatically during a commit. Install root dependencies before using the hook; missing local Biome fails with setup guidance instead of fetching a tool during the commit. Web and desktop dependencies are needed only for their explicit validation commands.

Staged paths select checks against working-tree contents, not an isolated snapshot of the index. The hook never restages files. With partially staged edits, account for the difference between working-tree and index contents when reviewing and validating the intended commit. A passing hook is not evidence that types or behavior have been validated.

Run focused tests while implementing, then complete the typechecks and additional validation required by the changed boundary before handing the change off for review. Use the change-to-validation guide above; existing root, web, and desktop commands remain available. Shared changes require checking affected consumers. Reuse successful checks that still apply to the final tree rather than repeating them on every commit. Full root/web coverage remains in the Test CI workflow, and desktop typechecks/tests remain in the separate Desktop CI workflow.

Local root Vitest runs default to at most two workers to reduce contention from real filesystem and Git tests. CI retains Vitest's default parallelism (`CI=0` and `CI=false` count as local runs). Override deliberately with the standard CLI option, for example `npm run test -- test/runtime/git-history.test.ts --maxWorkers=1`. This limits workers in one root test invocation; it does not cap child processes, simultaneous runs in other worktrees, or web/desktop suites. Production Git timeouts are unchanged.

Pure web domain tests explicitly select the Node environment. Tests that require DOM rendering, browser event behavior, selection, or real React mounting retain jsdom. Do not infer environment from the `.ts` extension alone or disable module isolation globally. Focused web filters fail when they match no tests.

The 10,000-generation ownership traversal remains a real-filesystem integration stress test; the fast lane covers a smaller real chain. Desktop cleanup orchestration tests inject the polling wait and control deadline timers while asserting poll counts and fallback behavior. Production shutdown deadlines are unchanged.

`test:integration` and the root tests in `check` use Vitest's `integration` mode. Global setup compiles the current CLI and repeated IPC fixture entrypoints once into a disposable worktree-local directory, passes their paths through Vitest's provided context, and removes the build during teardown. Each case still starts fresh processes with its own state; no live runtime or previous build is reused. Plain `npm test -- <paths>` keeps the source/TSX path for focused iteration and comparison. Add `--mode integration` to opt a focused run into compilation. Source-bootstrap/import-safety cases deliberately remain source-based.

Package smoke explicitly isolates its npm prefix, configuration, state and native rebuilds, and suppresses the product installation lifecycle rather than selecting a browser mode. A temporary npm prefix alone does not isolate the user's desktop app. The packaged desktop Agent Lab separately exercises the shared installer with injected private paths and an explicitly synthetic owning package slot. `--release-source-sha <sha>` additionally requires clean immutable packed build provenance. Internal headless runtime execution remains available for tests; it must not restore cookie/bootstrap browser access.

Package smoke uses a cold temporary npm cache by default. `npm run test:package -- --npm-cache <directory>` reuses only npm package downloads; installation roots, npm configuration, lifecycle policy, state, and native PTY checks remain isolated. CI passes its cached npm directory explicitly. Never share a mutable `node_modules` tree between worktrees.

CI runs the production build (which includes the web typecheck), the checks covered by `npm run check`, and web unit tests on Ubuntu, macOS, and Windows. Linux remains a shared source/packaging validation host, not a supported graphical product. Standalone browser smoke and browser downloads are removed; packaged desktop smoke belongs to the native desktop workflow. On Windows, the build, packed npm artifact smoke and web tests run on a separate runner so they do not delay the required root checks. The root integration suite covers native ConPTY resize/reconnect/restore, long/case-sensitive Git paths, junction/copy worktrees, exact process ownership, DACLs, hook transport, host launch, and parent-disconnect shutdown. CI does not repeat the web typecheck as a separate step. Local validation should prove the change; it does not need to impersonate CI unless release or PR-readiness work explicitly calls for that gate. See the [native Windows guide](./windows-native-smoke.md) for the exact clean, focused, and manual commands.

The `Test` workflow runs `npm --prefix web-ui run check:startup` once on Ubuntu with Node 24 after installing dependencies. Focused Windows runs and legacy releases skip the check. For explicit release refs only, older tags may omit the script; a failing script still fails CI.

Exactly one dynamic import target from the startup graph must include `git/git-view.tsx` in its static graph. That Git shell must not pull in `@codemirror/view`, `DiffViewerPanel`, `ConflictResolutionPanel`, Files, History, or any other deferred view. The incremental Git total excludes chunks already loaded or preloaded at startup and does not follow further dynamic imports. Raw bytes and the sum of per-file gzip bytes are informational, not size or timing thresholds.

For Windows-only iteration from a non-Windows host, dispatch the reusable `Test` workflow with `focused_windows=true` against the working branch. That lane installs only root dependencies and runs `test/integration/windows-native-smoke.integration.test.ts`; it is an inner-loop diagnostic and does not replace the final required CI matrix.

## Focused test selection

For day-to-day local verification, aim for **under five minutes with dependencies already installed**. From the repository root, run the relevant lines below. Vitest's `--changed` uses Git and module imports to select affected tests, including on a branch whose edits are already committed. Use a current `origin/main` (or substitute the branch's actual base).

```sh
# Runtime or shared tooling
npm run typecheck && npm test -- --mode integration --changed origin/main
# Renderer
npm run web:typecheck && npm run web:test -- --changed origin/main
# Desktop (requires the separate desktop dependency tree)
npm --prefix desktop run typecheck && npm --prefix desktop test -- --changed origin/main
```

For shared changes, include the affected consumers. Native sources, subprocess entrypoints, generated files, and workflow YAML aren't all connected by module imports: name their focused tests explicitly, and run the release-policy checks for workflow changes. An empty selection is **not** proof that a change is covered. Use explicit test paths if a shared dependency selects most of a suite. Local verification doesn't build installers by default and doesn't replace the full CI matrix.

Choose test files by the owner changed, not by the size of the diff. Examples:

- A task classifier change starts with its classifier tests and one projection consumer.
- A transition-controller change starts with controller tests and the manager/API path that submits the event.
- A settings control starts with the settings form/domain test and the affected component test, not every web test.
- A recovery change uses the relevant startup or shutdown integration test; a browser refresh is not a substitute for a cold runtime restart.

If a focused run fails because another test is genuinely coupled to the changed contract, expand to that boundary and document what the failure revealed. Do not expand merely to produce a longer passing test list.

## Choosing a heavy lane

Use the repo-owned `quarterdeck-functional-testing` skill and packaged Agent Lab for renderer, terminal, Git, Files, lifecycle, persistence, host-integration or visual behavior that needs scenario control or diagnostic evidence. Keep meaningful shared behavior covered by focused tests and packaged scenarios; do not delete a regression merely because its original driver was a standalone browser.

For a packaged macOS or Windows boundary, the same skill routes to `agent:desktop`. Keep routine tests hidden; `--show-window` is reserved for native visibility/focus checks. Its lab-only mock keychain avoids modifying the user's macOS keychain. Record the actual app manifest and build identity, and inspect cleanup evidence even when the scenario fails. On Windows, run `npm run --silent agent:desktop -- smoke --app <absolute-path-to-Quarterdeck-win32-x64-or-arm64> --json`; the harness imports into a disposable native profile and tests actual locks, Chromium/crashpad job membership, shortcuts, ConPTY work, replacement, and uninstall. It never installs into the user's Start menu. See [scenario selection](./agent-functional-testing.md#scenario-selection) for platform support. Use an inspection-enabled local candidate: public production fuses disable the driver's inspector. See the [desktop ledger](./desktop-validation.md) for public installation and OS gates that a synthetic run cannot establish.

Packaged runs require native application, local socket, and process-inspection permission from the task runner. A restricted host sandbox can abort macOS application registration before Quarterdeck starts, displaying a system crash alert even for a hidden window. The driver checks process inspection before spawning Electron; if denied, use scoped permission for the isolated test rather than retrying the restricted launch. Hidden windows do not suppress macOS crash dialogs. The full fake smoke deliberately crashes the renderer to test recovery; use `--manual-shells --no-agent` or `--performance` for their separate checks without deliberate crashes. Explain possible system alerts before running an intentional crash scenario, and never change global crash-reporting settings to hide test effects.

For task terminals, saved commands, previews, and the terminal beside Git, use the crash-free `smoke --app <candidate> --task-workspace --json` scenario. Run it on both native macOS and Windows to verify process cleanup and port conflicts; a pass on one platform does not establish those behaviors on the other. The external-browser check records the simulated URL’s scheme, host, port, and path without launching a browser. The simulator intentionally redacts queries and fragments; preview unit tests cover handing the complete URL through the host boundary.

Within Agent Lab:

- default to the deterministic fake provider;
- exercise only the scenario needed for the changed behavior;
- drive only the isolated packaged app through the repo-owned Electron driver;
- use a runtime-recovery scenario only for cold hydration, persistence, startup recovery or exact-session restore claims;
- collect screenshots only for visual claims;
- capture extra traces, console, network, or checkpoints when needed to explain a failure, not as ceremony for every passing run; and
- always stop the run.

The removed `agent:lab`, `agent:browser` and standalone web E2E commands are not supported substitutes. Hidden Electron runs, synthetic provider modules, diagnostics, isolated runtime fixtures and useful Linux source checks remain internal testing infrastructure. Do not substitute an unrelated browser/profile or the user's active Quarterdeck instance.

Use `real-codex` or `real-claude` only with explicit user authorization and only when the uncertainty is that provider's real TUI, hooks, event ordering, version compatibility, or launcher interpretation. A real-provider run is nondeterministic and consumes the user's provider plan; it is not a stronger default version of a fake lane. Interactive Claude has no hard budget cap, so its low-cost `haiku` default and a tiny prompt reduce cost without enforcing a ceiling.

Never attach browser automation to the user's active Quarterdeck instance. Agent-driven functional work uses the isolated lab and synthetic data.

## Final validation and reporting

Before a broad final gate, confirm that base reconciliation is complete and identify what earlier successful evidence remains valid. Then run each required layer once.

A useful handoff states:

1. focused tests and static checks run;
2. integration, web, E2E, or Agent Lab scenarios run, if any;
3. why each heavy layer was necessary;
4. relevant validation intentionally skipped; and
5. whether validation applies to the final reconciled tree.
