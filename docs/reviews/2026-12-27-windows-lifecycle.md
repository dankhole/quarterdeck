# Windows lifecycle review: opening the app should not require replacing it

**Recommendation:** keep strict runtime ownership. Stop replacing the files used by the previous launch. Install each Windows build in its own directory, select one verified build for new launches, and reclaim old directories separately. Do not ship the experimental exception that declares surviving processes independent from their executable paths.

This is a design review, not an adopted contract or an upgrade procedure. Baseline: `90602c19`, with the uncommitted Windows workload experiment evaluated separately. The installed 0.12.16 pair, the checkout and the isolated lab package are different evidence sources; the same version string does not establish identical bytes. Current operating instructions belong in the [desktop guide](../desktop.md) and [release guide](../desktop-release.md).

## What actually failed

Two incidents looked like the same failure because both mentioned processes that might still be running. They had different consequences and different remedies.

| Observation | What it established | What it did not establish |
| --- | --- | --- |
| Shutdown recorded `runtime.shutdown_processes_unconfirmed` with `snapshot_failed`. A subsequent start refused `unconfirmed_prior_custody`. | The runtime lacked a trustworthy account of previously launched work. The next runtime could not safely resume it. | That a particular process was still running, or that the installation was damaged. |
| Explicit maintenance recovery succeeded after confirmation. A later desktop/runtime shutdown completed, but `npm run link` waited. Firefox and descendants were still in a previous launch job. | The native launcher still protected the installed tree against replacement. | That Firefox had an app file open, that it was an agent, or that the runtime was still running. |
| Status reported `ready`, `pending: false`. With the old launcher still present, ordinary `quarterdeck` produced a responding window and a ready, authenticated runtime. Diagnostics doctor reported no findings. | Shared launch was possible while exclusive replacement was unavailable. No relink, process termination or additional recovery was necessary. | That the next Quit, update or relink will succeed, or that every saved agent resumed. |

**Use the narrowest remedy.** If a link was refused *before mutation* and the pair is verified, open the installed build. If the owner or build changed, repair the exact pair. If runtime recovery refuses, inspect runtime evidence; confirmation is only for an eligible unconfirmed shutdown after accounting for remaining work. Reinstallation cannot clear that evidence. Conversely, recovery cannot release a native install lock. Never delete markers or signal a process merely to make a check pass.

## Why the complexity keeps growing

There are four different questions. The first two need not have the same answer.

| Question | Authority today | Correct lifetime |
| --- | --- | --- |
| Which build may open? | npm owner, receipt, manifest, native entrypoint and physical app identity | One verified selection, pinned for a launch |
| May these files be removed? | Permanent installation lock, launch job, watcher, durable evidence and installer journal | Until users of **those bytes** are gone |
| Who may write state or start work? | Authenticated runtime generation for the canonical state home, or exclusive maintenance owner | Until fenced, quiescent release or proven owner death with recovery checks |
| Which conversations may resume? | Authoritative project/session state, task policy and provider identities | Per task and launch, independent of package version |

The fundamental design cost is **updating a mutable name in place**. An old process may open a DLL, script or helper by path long after its parent exits. Replacing the tree gives that path a new meaning. To prevent mixed execution the installer has to account for possible future users. A Windows job is a conservative proxy, but [child job membership normally follows process creation](https://learn.microsoft.com/en-us/windows/win32/procthread/job-objects), not file dependency or user intent. A browser can outlive its initiating shell by days. There is no correct timeout for that.

The runtime has a different hard problem: a vanished parent is not proof that its work stopped. Starting a second agent can duplicate real work. Avoiding mixed package bytes does not solve that problem. Combining the two systems into one global supervisor, lease or “everything stopped” flag would make the coupling worse.

### Where the waits enter the committed path

1. **Open.** `src/desktop-launcher.ts` verifies the npm pair and requests the stable root `Quarterdeck.exe`. Start menu launches also enter that native image. `launch_admitted` in `desktop/native/windows-installation-admission.c` takes shared admission before starting `host/Quarterdeck.exe`. Electron checks inherited admission and physical package identity, then uses its profile single-instance lock. The CLI reporting “launch requested” proves only spawn, not readiness.
2. **Run.** `desktop/src/runtime-supervisor.ts` passes the admitted descriptor to bundled Node over a separate stdio slot. `startAdmittedRuntime` in `src/server/runtime-launch.ts` authenticates an existing compatible owner or acquires the state-home lease. Attachment grants no stop authority. Previous custody is checked before cleanup, replay, project hydration or automatic resume. A supported generation marks custody dirty synchronously before its first covered spawn, not just before a user starts an agent.
3. **Quit.** The desktop guards drafts and requests shutdown. `src/server/shutdown-coordinator.ts` separates a bounded response from actual completion. It drains producers, fences spawns, captures process identities, stops descendants before parents and drains persistence. Only a safe outcome and write quiescence allow release. A timeout is not completion. Confirmed Force Quit can leave an unreleased claim; it is not an update or restart receipt.
4. **After Quit.** At baseline `quarterdeck_end_launch` in `desktop/native/windows-launch-custody.c` waits for exactly one active job process (itself). The backup watcher outside the job waits for zero if the launcher dies. Both protect admission; if proof is lost, durable records remain. There is no kill-on-close. Explorer delegation helps explicit desktop opens, not arbitrary commands run inside tasks. A detached console does not imply job breakaway.
5. **Change the pair.** `scripts/windows-link-admission.mjs` probes exclusive access before build and before changing the npm slot. The probes end with their disposable owners; they reserve nothing. `src/desktop-install/index.ts` must acquire real admission, recheck ownership, journal a backup, promote the candidate, publish receipt/manifest and shortcut, then clean up. A pending transaction blocks launch. The app's external npm worker independently waits for **both** Electron and the launcher before invoking npm (`desktop/src/npm-update-worker.ts`, `waitForParentExit`). Changing only the installer leaves two earlier blockers.

This explains why a clean desktop exit can coexist with a launcher in Task Manager, and why waiting longer or compiling a newer verifier cannot release an already running launcher's handles. The existing admission checks are reasonable **given in-place replacement**. The design mistake is requiring that operation for every changed build.

## Runtime reliability: fix independently, and first

### A failed startup can make the next startup harder

There is a second route to an unnecessary recovery prompt, independent of the observed failed snapshot. This is a source-level finding, not an assertion that it occurred in the incident.

- `createProjectRegistry` in `src/server/project-registry.ts` probes Git before checking `registerCwdProject`. The probe can reach `runGit` and the launch guard in `src/workdir/git-utils.ts`. Even a launch with no user task can therefore mark custody dirty.
- `startRuntime` in `src/server/runtime-bootstrap.ts` constructs a handle, then calls `onReady`. If ready publication fails, it can await **clean** shutdown of that handle and still throw the original startup error. The lease-owning `finish` in `runtime-launch.ts` is established only **after** `startRuntime` returns. No ordinary release follows that throw. A dirty, unreleased predecessor can block a same-boot retry despite completed rollback.
- Earlier construction failures are harder. `src/server/runtime-server.ts` races its own startup cleanup against a deadline. `runtime-bootstrap.ts` can then start registry cleanup while the first attempt is still running. A second snapshot cannot reconstruct lost children or replace the first attempt's uncertainty. An ordinary refusal before any covered launch is different: it need not create a fresh dirty generation.

**Use one finalizer for the lease, not one per exit route.** Give the lease owner the same completion object for normal stop and failed startup, retaining the original process-set evidence and errors. Begin with the fully constructed handle case. After fencing launches and writes, draining producers, deferred operations and admitted writes, confirming process and persistence outcomes, server closure and current ownership, release exactly once and still return the startup error. Keep partial construction, lost ownership, incomplete coverage and failed persistence unreleased until equivalent proof exists. Never release from a blanket `finally`. Remove the unnecessary cwd probe when registration is disabled if caller tests confirm it has no other purpose; do not exempt Git generally.

### Make uncertainty explicit instead of adding retries

`src/server/owned-process-shutdown.ts` distinguishes a missing initial forest from a failed later observation. A later query can retry against retained targets; it cannot recreate the original forest. Keep birth ordering, ConPTY launch verification, orphan coverage gaps and descendant-first ordering. Do not use the installation job as the kill set.

At this baseline `src/core/windows-process-timing.ts` allows 10 seconds cold, 1.5 seconds warm and an eight-second drain after initial capture. `desktop/src/recovery-helper.ts` allows 60 seconds on Windows. Those are budgets, not proof. The failed snapshot is established; the reason for every slow query is not. Keep bounded phase timings and distinguish cold start, query failure, invalid identity, incomplete coverage and remaining live targets. If cold PowerShell/CIM remains a measured problem, compare a fixed native metadata reader behind the same snapshot interface. Require equivalent identity precision and partial-enumeration refusal before switching. Do not add a persistent process-monitor service or a second source of truth.

`assertRuntimeRecoveryAdmission` checks history before saved evidence; `inspectRuntimeRecovery` also checks evidence and live processes before allowing confirmation. Share the decision rules, not stale probe results. Distinguish **clear**, **confirmation potentially required**, **live evidence**, and **unverifiable**. Revalidate under maintenance ownership before publishing acknowledgement. A receipt covers only its validated history and boot, never a subsequent dirty run. A verified different kernel can settle old process lifetime, not corrupt data. Preserve project work, Trash, exact conversation IDs and the [session recovery rules](../conventions/session-lifecycle.md#startup-recovery); never replay a prompt as a fallback.

## Disposition of the uncommitted experiment

| Change | Recommendation | Reason |
| --- | --- | --- |
| Verify an unchanged link before requesting exclusive admission | Keep separately | A genuine no-op needs no replacement lease. Retain checkout/runtime guards, input and output verification, exact owner and final status checks. An untracked source file or changed input defeats reuse; this would not clear the current changed checkout. |
| Fixed blocker categories and compiler-shell telemetry suppression | Revise / isolate | Keep bounded, non-sensitive hints and build-local suppression if useful. Lead with whether the installed app can still open. Job membership does not identify a lock holder or imply a browser must be closed. |
| Nested job, descriptor 197, `started/released/sealed`, survivor image classifier and early marker retirement | Do not merge as the safety boundary | Adds a second lifecycle protocol across C, Electron and Node without proving that replacing files is safe. Keep existing conservative protection until the replacement design is proven. |

The exact runtime handle, verified parent, clean exit and stable enumeration in `desktop/native/windows-workload.c` are useful checks, but they answer the wrong question. Consider a task starting an external helper. The helper is idle when `quarterdeck_only_external_workload` checks its image. The launcher retires its marker. The helper then invokes `node`, or reads a bundled script. `desktop/src/helper-path.ts` puts the bundled bin directory first; `desktop/scripts/stage-runtime.mjs` puts the interpreter there. The helper could now load new bytes or find the path missing. Even a perfect census cannot rule out the next open. An external executable may also already depend on installed resources.

The opposite race remains: runtime enrollment occurs **after** spawn, on a polled pipe. Earlier children do not retroactively join the nested job. They conservatively block drain. Invalid or missing handoff, host loss or watcher takeover also revert to full drain. A separate inherited admission handle can still block mutation. The pipe's inheritance and type checks do not establish resource independence.

The synthetic native test delays child creation and uses a waiting survivor. Packaged smoke exercises the clean handoff and an Explorer-launched target **outside** the job. Those passes matter, but neither tests an in-job survivor invoking bundled Node after classification. Keep that counterexample as a regression scenario, not the expectation that an external image permits deletion.

## Alternatives

| Approach | Benefit | Decisive cost |
| --- | --- | --- |
| Keep one mutable tree, improve messaging and no-op linking | Lowest risk immediately | A real replacement still waits for every descendant. |
| Breakaway, executable allowlists, browser brokers or more nested jobs | Helps selected launch paths | Cannot cover arbitrary task commands or prove future independence. Broad job termination risks user work. |
| Immutable generations with deferred removal | Old consumers keep old paths; publishing new bytes does not require their exit | Requires a stable entrypoint, selection protocol, disk budget and migration. **Recommended.** |
| Switch to an OS installer or Electron updater | Can outsource more of distribution if npm stops owning the desktop | Changes release, trust, shortcut and pairing policy; adding it alongside npm creates two update authorities. Does not solve runtime recovery. |

[Squirrel.Windows documents version directories and later cleanup](https://github.com/Squirrel/Squirrel.Windows/blob/develop/docs/using/update-process.md). Borrow the separation, not its feed or selection policy. [Electron's Windows updater](https://www.electronjs.org/docs/latest/api/auto-updater) depends on the packaging model. A native-first product with a thin CLI is worth reconsidering if npm ownership becomes optional; it is not a prerequisite for this repair.

## Proposed Windows design

**One public entrypoint, one authoritative selection, immutable physical paths.** Windows only; leave the macOS swap backend alone. A generation is a unique installation instance, not a semantic version, runtime generation or PID.

```text
Programs/Quarterdeck/Quarterdeck.exe              stable native dispatcher
Programs/Quarterdeck/versions/<installId>/app/   complete verified payload
Quarterdeck/installation/                        private coordination metadata
  admission.lock                                 permanent selector/maintenance gate
  current                                        sole committed selection
  generations/<installId>/                       immutable receipt + release proof
  transaction                                    unfinished activation only
  retired/                                       separate, resumable deletion evidence
```

Names are illustrative. No junction named `current`, path supplied by a renderer, highest-version scan, shared mutable runtime directory or automatic fallback to a surviving folder. Derive paths from a strictly validated identifier below a protected canonical root. Bind selection to receipt identity and digest. Verify each payload independently, not a parent containing every retired build. Reject reparse points, unsafe hard links, aliases, changed trees and unowned material. Keep existing package provenance, PE, fuse, archive and physical-file checks.

### Publish and launch

1. **Prepare without changing selection.** Verify the exact candidate in a private, same-volume stage. Publish into a fresh, never-overwritten generation directory. Keep its release manifest outside the hashed payload. Compare npm kind, prefix, logical slot, resolved root and build identity again at commit. Local pairs require the exact build ID; public platform builds match the clean release source and version under `desktopBuildsMatch`. Owner transfer remains explicit.
2. **Serialize selection, not all descendants.** Retain a permanent gate. A native launch acquires shared access *before* resolving selection. It verifies the protocol and selected target, establishes protection for those bytes before execution and passes the physical identity to the host. Serialize mutation against that handoff. For the first release, continue to require the desktop and its owned runtime/recovery helper to exit before changing selection. Scope that active-use lease to those exact participants, not the watcher or arbitrary descendants. Prove explicit handle inheritance, including crash paths. Stage while open if desired; do not support hot switching.
3. **Commit once.** Under exclusive access compare the expected prior selection, owner and candidate again. Publish one small selector referring to the sealed receipt. Flush first; use a tested same-volume replacement with recoverable intent for first creation, replacement and removal. Readers see a complete old or new selection or refuse. [Windows `ReplaceFileW`](https://learn.microsoft.com/en-us/windows/win32/api/winbase/nf-winbase-replacefilew) documents intermediate failure states and no supported write-through flag. “Atomic” is a reader contract, not a claim that a rename makes npm, files and metadata power-loss atomic.
4. **Pin every path.** Electron, ASAR, Node, native modules, recovery helpers, subprocess PATH and late resource opens resolve to that generation, never through a moving alias. Recheck the selected install ID, build and ASAR on restart, recovery, second-instance requests and update. An old request racing selection must retry or refuse, never open a different build silently. Keep the existing single-instance profile and state-home lease independent.
5. **Finish activation separately from deletion.** Once the selected pair and required presentation validate, an occupied old generation is a storage issue, not `pending`, `cleanupPending` or failed startup. Report retired count/bytes and why reclamation is deferred separately. No cleanup work is required to open the app.

### Retire conservatively; simplify the proof

Start with a deliberately simple proof: **record the verified kernel identity at retirement under the selector gate and retain the old bytes for that kernel's lifetime**. Once deselected, no supported entrypoint may newly admit that generation. On later maintenance, a proven different kernel excludes all consumers present at retirement. This avoids inferring future behavior from a process snapshot. Sleep, Fast Startup, loader GUID alone, elapsed time and missing job names are not proof. A missing, corrupt or ambiguous witness means retain, not delete. A retirement record must be committed or recoverably derivable before an old selection can be forgotten.

This works only if every supported path, including delayed native launches, helpers, PATH exposure and stale shortcuts, is covered. A process loaded before the switch must revalidate under admission or already hold its generation. Never publish old bin paths to new work. Reject stale entrypoints. Before collection, serialize against selection and repair, exclude active/rollback/transaction references, verify ownership, volume and directory identity and authorize deletion durably. Resume partial deletion only against that identity. On sharing violations or unknown files leave evidence and retry later. A failed recursive delete is **not** a probe for safety. If independent late entry cannot be excluded, retain protection for that generation; do not retire the existing mechanism on assumption.

The cost is real: one local x64 package measured about **535 MiB** of file content. Ten retained builds of that size cost roughly **5.2 GiB** before staging. For frequent source links, generation-scoped full-job drain provides an *earlier reclamation proof* without delaying activation. A busy or lost monitor can pin only its own build. Do not ship two mandatory monitor systems. Bound staging and retained storage, reserve free space before modifying the pair, and decline a new build with explicit disk guidance rather than evicting uncertain bytes. Never block opening an already verified selection for this reason.

Boot-only retirement also cannot prove immediate physical uninstall of a build used on this boot. A retirement witness alone says nothing about the still-selected build. For a first production migration, keep the existing full-drain proof per generation for deletion and complete uninstall, but remove it from activation. Do not drop that proof unless deferred uninstall with an independent cleanup path is accepted, or another proof covers the selected build. Needing a restart for every ordinary uninstall would be a regression.

If the retirement-only model passes those gates, the new layout no longer needs a lifetime launcher waiting on every descendant, backup watcher, per-launch drain markers or survivor classification for installer safety. The launch job may have other obligations; audit those before removal. Until proven, keep full protection scoped to the old bytes. Runtime custody records are **not** among the deletion candidates.

### Failure and compatibility boundaries

| Boundary | Required behavior |
| --- | --- |
| Candidate incomplete, concurrent installers or owner changed | Unique stages; commit only against the expected predecessor. Keep a verified matching old pair usable. Never promote abandoned bytes just because a directory exists. |
| Crash around publication | Recover the exact recorded selection, receipt and candidate under the gate. If ambiguous, retain both and require repair. Do not guess by timestamps. A committed selection survives interrupted old-tree cleanup. |
| npm changed first, scripts skipped or source `dist` rebuilt | Selection cannot roll back npm. Refuse a mismatched pair and give pinned repair instructions. Roll back only to a verified compatible owner/build and state format; never downgrade user data. |
| Explicit update | Keep the authenticated, external, exact-version worker, clean Quit and final authorization. Replace its old whole-launcher wait with proven app/helper exit plus authoritative selector admission. Do not just remove the wait. Keep tools outside all replaceable trees. |
| Source link | Replace both whole-job preflights with checks on actual mutable resources. Retain linked-runtime and checkout guards. Stage outputs away from live `dist` where possible; a global symlink to a mutating checkout is not an immutable CLI. Recheck after build and before slot mutation. |
| Uninstall | Initially keep strict, complete removal semantics: refuse before destructive changes if safe deletion cannot be proved. If later supporting logical removal, deselect first, remove only owned presentation, retain an external verified cleanup path and report residual files honestly before npm removal. Never erase the coordination lock, projects, settings or resume history. |

**Compatibility traps found in source:**

- The **old** worker's `verifyUpdatedPair` checks the original absolute `appPath`, release, architecture, owner and ready/no-pending status. Keep `appPath` the stable public root; introduce physical generation identity separately. Update the strict receipt and launch schemas, dependency-free `scripts/managed-installation-guard.mjs`, `desktopAppRoot`, preflight and `checkInstallationForRuntimeWork` together. Path plus version alone cannot distinguish two local rebuilds.
- The root executable is itself replaceable code. Keep its protocol small, independently verified and backward compatible. Update it rarely under a separate, drained maintenance operation; an incompatible dispatcher must refuse before execution. Today's packaged launcher and helper are byte-identical. A distinct dispatcher needs explicit manifest and verifier support. Preserve the stable Start menu/taskbar target, AppUserModelID, toast activation and working directory. Electron's same-name parent lookup can retarget a shortcut into a generation; test this on Windows, not just by reading `.lnk` once.
- The legacy receipt covers the **entire** fixed tree. Do not add `versions/` inside it before validating and migrating it. Recover any legacy journal first, require legacy exclusive admission and full drain once, then migrate through a recoverable external stage. Block old writers and unknown schemas explicitly, including a loaded legacy launcher. An existing waiting launcher cannot adopt a new protocol. Leave that installation usable until migration is safe.
- Separate packaging finding: `.github/scripts/desktop-release-artifacts.mjs` `finalize` resolves Windows checksums under `resources/`, while `artifact-manifest.mjs` and `verify-artifact.mjs` use `host/resources/`. On the local x64 artifact all 11 manifest entries existed only at the latter location. This is a likely release-path defect, **not** the observed launch failure. Exercise the real finalization path against a synthetic candidate before changing layout; no public release was attempted.

## Delivery order and decision gates

**First, protect opening the app.** Separate “installed and launchable” from “cannot replace yet” in the CLI. Keep verified no-op linking independent. Inject Git-only startup followed by ready-publication failure, then prove same-boot retry after complete rollback. Inject a partial startup timeout, missing initial snapshot, PID reuse, write failure and lost lease; prove no overlapping cleanup, false release or duplicate resume. Test a new dirty generation after acknowledgement. This work need not wait for a new installer.

**Then prove one Windows vertical slice in isolation.** Use the [packaged synthetic-home lane](../testing.md#change-to-validation-guide) with two builds of the same version. Have an in-job external helper survive clean Quit, then invoke Node from its original PATH *after* selection changes. It must see only A; the next desktop must see only B. Repeat with launcher loss, delayed starts, inherited handles and two competing installers. Demonstrate that disabling collection entirely changes disk use, not correctness. Measure retained bytes over repeated changed links before choosing boot-only or earlier reclamation.

**Migrate only after compatibility evidence.** Exercise legacy worker → new CLI, skipped hooks, owner transfer, corrupt selectors, interrupted commits, disk full, real shortcuts and notifications, stale pins, downgrade refusal, uninstall and retained state. Cover native x64 and ARM64, minimum supported Windows and actual shell behavior separately. Keep macOS and legacy recovery intact. Passing isolated smoke of the experiment is not evidence for this design.

The simplification is earned only when the new Windows path can delete the old-tree backup/promotion inference, global descendant waits in link and update, and replacement-time inspection of unrelated survivors. If normal activation still asks which browser a task opened, the design has not solved the problem.
