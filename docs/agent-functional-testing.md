# Agent Functional Testing

Quarterdeck's Agent Lab runs a packaged macOS or Windows app through the repo-owned Playwright Electron driver. Windows stay hidden and unfocused by default. Temporary state, Electron storage, synthetic projects, fake provider launchers, process tracking and cleanup are isolated from the user's app. This is internal headless testing, not a standalone browser product.

The lab is data/process isolation, not a hardened security sandbox. Use synthetic fixtures only and never attach automation to the user's active Quarterdeck instance. Use [testing strategy](testing.md) to select the smallest scenario; coding agents follow the repo-owned `quarterdeck-functional-testing` skill.

## Build and run

Use a freshly built inspection-enabled local package, not a stale installed app or a public production-fused artifact. Follow [local packaging](desktop-release.md#local-unsigned-candidate) for the current build procedure. Keep root, web and desktop dependency directories local to the worktree.

```bash
npm run --silent agent:desktop -- smoke --app <absolute-packaged-app-path> --json
```

On macOS the path points to `Quarterdeck.app`; on Windows it points to the packaged `Quarterdeck-win32-x64` or ARM64 directory. The harness imports the candidate into its disposable installation rather than overwriting the user's app or Start menu. It records exact build/artifact identity and always attempts shutdown.

Native execution requires application, local-socket and process-inspection permission. A restricted macOS runner can fail during OS application registration and display a system crash alert even for hidden windows. The driver checks process inspection before launch; this does not establish every required OS permission. Do not retry a denied native launch blindly or weaken global OS security settings.

The default fake-provider smoke deliberately crashes a renderer to check recovery and may display a system alert. Hidden windows do not suppress crash reporting. Explain this before running it. Select a narrow non-crash scenario when recovery is not the claim.

The former interactive standalone browser lab (`start`, named browser actions and `restart-runtime`), its wrapper and browser E2E commands are retired. The retained packaged lab is a scenario runner, not a drop-in interactive CLI replacement. Use its scenario modules to extend functional coverage. Source runtime fixtures remain available internally for focused integration tests; they do not create public browser bootstrap URLs or bypass desktop authentication.

## Scenario selection

Use `npm run agent:desktop -- smoke --help` for the exact current combinations. Windows supports the hidden fake-provider scenarios below except `--agent-discovery-recovery`, `--appearance`, `--npm-launch`, `--performance`, `--fake-pi`, `--main-loss`, and `--markdown-document`, which require macOS. The default Windows run includes typed same-instance launch handoff. Important boundaries:

| Scenario | Claim |
| --- | --- |
| Default fake-provider smoke | Packaged startup, task PTY/hooks, card/board/project lifecycle indicators, permissions and interruption, board, diagnostics, Files draft recovery, and graceful shutdown. On Windows, the task Restart action verifies exact provider resume, and the Settings shortcut checks terminal focus restoration. On macOS, the runtime restart verifies exact resume across runtime generations. |
| `--no-agent` | Startup/renderer subset; on Windows also exercise generation protection, selection and deferred cleanup with a surviving synthetic descendant. Not task PTY or provider compatibility. |
| `--windows-task-relaunch` | Hidden Windows Close and repeated Quit with two working fake tasks, including one injected Win32 `WM_QUERYENDSESSION` to the exact lab window with a live workspace shell. Quit again while both automatic resumes are held before SessionStart, then reopen against the same state home. Check the synchronous veto, exact shell exit, released ownership, one invocation per task per launch, no prompt replay, unchanged history and fresh PTY/hook evidence. Wait for the durable recovery flag to clear before treating a resume as complete. This test does not end the Windows session; use the [disposable-desktop gate](windows-native-smoke.md#manual-windows-session-end-acceptance) for actual OS behavior. |
| `--agent-discovery-recovery --no-agent` | Hidden macOS: fail fake agent checks, verify the Pi warning instead of onboarding, capture the workspace and Settings at the three desktop widths, restore the launchers, recheck without a restart, and prove guarded refresh preserves Pi for new tasks and Codex for setup. This does not run login-shell startup files. |
| `--npm-launch --no-agent` | Synthetic npm/app identity, project handoff and alternate-owner refusal |
| `--manual-shells --no-agent` | Home/Detail shell process survives Hide and viewer detach, explicit Terminate retires it, reopening creates a fresh shell. On macOS it also checks that native Close hides the workspace; on Windows it ends the run through the workspace Close handler and requires graceful Quit and released installation admission. |
| `--compare-window --no-agent` | Independent read-only comparison surface without taking editable/native-command authority |
| `--appearance --no-agent` | Built-in themes apply to the workspace and an open Compare window, survive reload, and can return to the original palette. Checks desktop theme contrast and separately probes narrow dialog fallback behavior. |
| `--markdown-document --no-agent` | Standalone macOS Markdown editor outside registered projects: preview, exact disk saves, external conflict and draft preservation, duplicate opens, dirty-close decisions, and New/Save As. Simulates a warm Electron `open-file` event and native dialog responses. Does not test Finder delivery, cold document launch, native focus, or physical dialogs. |
| `--notifications` | Hidden fake-task tone intent, Settings volume and muted events through the simulation ledger; not actual audible sound or OS banners |
| `--review-task` | Hidden, non-crash fake-provider scenario: Restore leaves a task without a saved chat stopped, and Save & Start uses the edited prompt. After Trash stops the agent, Restore alone reopens the exact saved chat in a new PTY; a follow-up produces terminal output and a current provider hook. |
| `--native-experience --no-agent` | Keyboard and enlarged-text behavior. On macOS, add `--show-window` for native focus, close, and reopen checks. |
| `--performance` | Desktop-only idle process CPU/RSS, task navigation and available terminal acknowledgements; excludes competing scenarios, reloads and crashes |
| `--fake-pi` | macOS packaged Pi task lifecycle and cold runtime recovery: exact saved Pi session, new PTY and current Pi work evidence. This uses the deterministic fake, not a native Pi release. |
| `--main-loss` | Fake-provider recovery after exact isolated main-process loss; no real-provider account access |
| `--session-recovery --no-agent` | Blocked unclean startup, cancellation, explicit acknowledgement and ordinary startup retry |
| `--windows-terminal-focus` | Windows-only, hidden, non-crash check: return to agent chat and dismiss New Task and Settings with Escape, then deliver input (including plain `c`) to the same task PTY each time without refocusing. Invokes the native menu commands, not physical accelerators. Also part of the default Windows smoke. |

`npm run agent:desktop -- desktop-all-tasks --app <absolute-packaged-app-path> --json` runs the hidden Activity scenario. It checks direct cross-project chat navigation and holds a synthetic worktree setup open to verify that an accepted task appears as **Starting…** before launch and is replaced by its real session afterward. `activity-switch-timings.json` records repeated same-project, cross-project and immediate return clicks between three synthetic tasks. The renderer observes the destination project and task in the URL, then focus inside the agent terminal without a loading overlay. `restoreReceivedMs` measures from that click to the lab observing the matching project/task control socket’s first restore frame. This includes automation delivery overhead, not the time to apply or paint the snapshot. Compare like-for-like runs after the fixture is warm. Hidden Chromium can throttle animation frames to one per second, so focus times are not foreground latency, PTY acknowledgements or release thresholds.

The separate [`windows-native-paste` command](windows-native-smoke.md#manual-physical-ctrlv-acceptance) requires an explicitly chosen disposable Windows desktop and physical keyboard input. The hidden CI smoke does not touch the OS clipboard.

Add `--show-window` only when visibility/focus is part of the claim; it can take focus. Do not infer physical Dock, taskbar, folder-picker, display, accessibility, sleep/wake or notification experience from hidden/simulated runs. Performance observations remain bounded samples, not proof of sustained use.

The lab-only mock keychain avoids modifying the user's macOS Keychain. Ordinary app launches retain native encryption. Never reset Keychain, strip quarantine, disable Gatekeeper, or relax production Electron fuses to make a test pass.

## Windows startup comparison

Build two distinct local, inspection-enabled packages in separate checkouts with the same architecture, Electron, bundled Node and runtime lockfile. Keep the host idle and use absolute paths:

```sh
npm run agent:desktop -- startup --baseline <original-package> --app <candidate-package> --pairs 4 --json
```

The default comparison uses clean repositories. Repeat the command with `--dirty` for a separate comparison: the lab makes the same uncommitted edit to `example.ts` before every baseline and candidate launch, and `gitMs` includes waiting for the added text to appear in the diff. `startup-comparison.json` records `fixture` as `clean` or `dirty`. Compare builds within each fixture; don't pool their timings.

Each pair uses the same Git/Files order in both builds, with a fresh hidden process, synthetic repository and profile per launch. The lab marks onboarding as completed in that profile before launching and rejects unexpected dialogs. Four pairs (the default, range 2–10) balance both launch and navigation order. No task agent runs. `startup-comparison.json` links raw samples to each run directory by `runId` and reports medians and ranges, including paired candidate-minus-baseline differences. Failed runs or cleanup abort the comparison. Treat timings as observations, not CI thresholds.

- `launchToBoardMs` runs from the Electron launch call to observing an interactive initial Board. It excludes fixture installation but includes the private bootstrap and driver process checks. `observationStartMs` shows how much time elapsed before the driver could check the renderer. `domContentLoadedMs` is relative to the product document’s navigation, not process launch.
- `gitMs` and `filesMs` run from DOM activation on the project Board to loaded content, not foreground paint. Read `gitFirst.gitMs` and `filesFirst.filesMs` for first repository use; the second view may reuse modules. Hidden launches do not clear OS caches or reproduce a normal user's profile.
- Each raw sample's `gitObservation` records document visibility (`visible`) at the Git click. `boardToGitMs` measures the interval from observing the initial Board to that click, including driver checks and any Files-first navigation. `resourceStartFromGitMs` and `responseEndFromGitMs` are the Git shell chunk's Resource Timing `startTime` (fetch initiation) and `responseEnd` relative to the click, not module evaluation times. When Chromium omits private scripts from Resource Timing, the probe estimates these offsets using Playwright’s request clock and the document time origin. Negative offsets indicate earlier events; `null` means no timing was available. These observations do not affect the measured UI durations.

## Providers

The default `fake` provider is deterministic, offline and suitable for CI. Packaged fake providers send hooks through the candidate’s bundled Node and `dist/hooks.js`, without loading the source CLI through TSX. A fake invocation receipt proves the process launched, not that the runtime accepted its current `SessionStart` hook. Reusable fixture/provider modules remain under `scripts/agent-lab/`; the terminal protocol is in the skill's `references/protocol.md`. Real provider availability does not authorize using it.

Use `--provider real-codex` or `--provider real-claude` only with explicit user/account authorization and only when the unresolved question depends on actual TUI behavior, hook schemas/order, exact resume, or launcher interpretation. First pass the fresh candidate through the fake scenario. Keep the real prompt tiny, synthetic and behind normal approval controls; never run real modes in CI. Interactive Claude has no hard budget ceiling, so its inexpensive model default is not an enforced spending limit.

Real scenarios hold a permission request without approving it, check the requested synthetic write did not occur, and use the board restart action to verify the exact provider session, fresh PTY and current launch hook. This proves an unapproved boundary, not an explicit Deny. Do not send guessed numeric choices or broaden the prompt to force progress. Real modes reject `--no-agent` and remove staged sign-in profiles even when other evidence is retained.

Packaged real-provider scenarios are macOS-only. On Windows, both real modes are rejected before fixture creation or authentication. A working host `codex --version` or `codex login status` does not validate the packaged lane: admission would require file-only credentials in a private disposable profile, the same pinned executable and isolated environment for preflight and task launches, and confirmed cleanup of the provider tree and copied credentials. The existing approval check uses a POSIX shell command; a Windows scenario must use a native fixture-only command and prove permission and exact resume without approving the write or changing host sandbox settings.

Real provider launchers isolate provider-owned history/configuration and suppress unmanaged integrations. They reuse only the scoped authenticated identity required by the selected lane; OS-backed credentials and organization policy remain real host boundaries. Never include credential values in artifacts or diagnostics. Inspect `scripts/agent-lab/provider-policy.ts`, `real-codex.ts`, `real-claude.ts` and `desktop-provider.ts` for the exact enforced policy rather than assuming old browser-lab command flags still exist.

Codex can defer its resume hook until the next turn. Its packaged scenario uses bounded, agent-reviewed screenshots before sending a fixed cancellation/no-tools follow-up. Inspect each actual PNG and write only the exact requested accept/refuse observation; an observation is not provider approval or new user authorization. A visible composer during “Resuming session…” is not readiness. Exact session identity and fresh native work evidence remain required; typed input alone never proves Running.

## Evidence and cleanup

For main-window visual evidence, use the [desktop layout checks](testing.md#desktop-layout-checks) and the shared [Agent Lab viewport presets](../scripts/agent-lab/desktop-main-window-viewports.ts). Record the measured renderer viewport, not just requested window bounds. Capture at 1× CSS scale and label the actual dimensions. A clamped window is not evidence for the requested width. Device emulation proves renderer layout, not native window geometry. Separate narrow fallback probes from the main desktop review.

Keep the returned `desktop-manifest.json`, artifact identity, checkpoints, diagnostic bundles and cleanup result. The runner's typed simulated host effects establish intent and outcome without launching a real IDE, opening user folders, playing sound or showing OS notifications. Never replace those assertions with claims about native presentation.

Normal acceptance requires confirmed graceful Quit, no remaining owned processes and no fallback termination. If closure is unconfirmed, preserve the fixture and exact identity evidence; do not delete state or kill processes by executable name. `--keep-temp` retains synthetic evidence, not authorization to leave processes running. Check cleanup even when the scenario fails.

Renderer-crash recovery reobserves the original captured document through an observation-only CDP client, bound to exact process/profile/WebContents/document identity. The original Electron application remains the Quit owner. A fresh unrelated browser or product window is not proof of recovering that document.

The smoke uses the Settings button’s test ID to detect the mounted toolbar. Modal dialogs can hide that toolbar from accessibility queries without unmounting it. Settings and project navigation use normal clicks and verify the destination dialog or board. Their action-scoped handler closes only the **Get started** dialog through its own close button: late agent availability results can show onboarding between Home and Open project, even after the recovered-draft review has closed. Verify and close recovered-draft review explicitly; dismissing onboarding does not count as agent readiness.

On Windows, native lab evidence covers actual installation locks, Chromium/crashpad job membership, ConPTY, replacement, shortcut replacement and uninstall under a private profile. The hidden fake/default or `--no-agent` smoke also verifies that an Explorer-brokered synthetic process stays alive outside the job through graceful Quit and replacement; see `windows-external-target.json` for its checkpoints and cleanup. The GitHub-hosted ARM64 shell is excluded from this success check because its Explorer automation is not reliably registered. An app manifest with `status: "stopped"` confirms the end of the application run. The runner may still be verifying or replacing the installation. Check `windows-installation-phase.json` for progress and `windows-installation-lifecycle.json` for the completed lifecycle receipt. It does not prove a real user's Start menu, SmartScreen, minimum Windows release or another architecture.

For `--no-agent`, inspect `windows-generation-survivor.json` as well. An in-job child outlives the original Electron and runtime processes. The stable launcher starts a new installation with its own Electron, ASAR, Node and CLI while the child can still run Node from the original PATH and read the original generation’s data. The two installations use separate private copies of the same candidate with distinct witness content. This checks physical isolation, not an npm version upgrade. `--windows-task-relaunch` records each active or held checkpoint and each shutdown in `windows-task-relaunch-*.json`.

The Windows lifecycle checks wait for xterm to acknowledge the task's synthetic output on the paired terminal sockets. This includes the historical redraw through its current prompt. The macOS checks use an inline OSC 52 receipt, which ConPTY did not deliver in the Windows lab. Both lanes check the Files clipboard action separately through the simulated host ledger.

Public installation, N-to-N+1 updating, actual OS approval, native architecture/minimum-OS coverage, provider compatibility and sustained daily use remain separate [desktop acceptance gates](desktop-validation.md). Report exact candidate scope and limitations; passing source tests or an old package is not current native acceptance.
