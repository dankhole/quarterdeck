# Desktop environment resolution

On macOS, Quarterdeck checks common executable folders at startup and on **Refresh environment now**, even if your shell returns an incomplete PATH. By default, it also imports exported variables and executable paths from your interactive login shell. These checks run in parallel. If import fails, Quarterdeck reports the failure and uses inherited variables once capture cleanup is confirmed or not needed. Disable **Import Login Shell Environment** in **Settings → Runtime Environment** to skip the shell on the next startup or **Refresh Environment**. Explicit shell terminals still start their requested shell.

Windows uses the inherited process environment, with bundled Node first and saved executable folders before inherited PATH entries. PATH uses semicolon separators and case-insensitive folder deduplication; absolute drive and UNC paths are accepted. Windows does not run Unix login-shell import, so that control is hidden. Saved executable folders and guarded refresh remain available. The discovery and Keychain sections below describe macOS behavior.

On Windows, the bundled `node.exe` on PATH is the Node interpreter used by npm shims, agent subprocesses, and manual shells. The root `Quarterdeck.exe` holds native admission for the Electron and runtime process tree. An older package that placed its admission launcher on PATH could detect an installed agent but exit immediately when starting its interactive session.

## PATH construction

The app does not import shell aliases or functions; agent commands must resolve to executables. The macOS runtime uses the same priority order whether shell import succeeds, fails or is disabled:

1. Quarterdeck's bundled Node directory.
2. Executable folders explicitly saved in **Settings → Runtime Environment**.
3. Valid absolute entries from the imported PATH, in order. If the shell didn’t supply PATH or import failed or was disabled, Quarterdeck uses the app’s inherited PATH here instead.
4. Existing common user-installation folders: `~/.local/bin`, `~/.npm-global/bin`, `~/bin`, then `$VOLTA_HOME/bin` (or `~/.volta/bin`), and `~/.pi/agent/bin` if it contains an executable `pi` file or a symlink to one.
5. At most one selected nvm installation's `bin` directory.
6. Standard fallback folders: `/usr/local/bin`, `/opt/homebrew/bin`, `/usr/bin`, `/bin`, `/usr/sbin`, `/sbin`.

Duplicate folders are removed without changing the first occurrence. Empty, relative, or malformed PATH entries are excluded. Saved executable folders can override an earlier shell’s version selection without replacing the bundled Node interpreter. The app does not install agents or repair version-manager settings. Custom npm prefixes, unsupported manager layouts, and project-specific version selections can be configured with the folder picker.

Discovery uses the inherited absolute `HOME`, falling back to the operating-system home directory. An absolute `VOLTA_HOME` or `NVM_DIR` selects a custom installation root. Discovery reads directories and bounded regular metadata files; it never evaluates shell syntax or sources manager scripts. Optional discovery has a 1.5-second budget for the whole search. If a filesystem stalls, Quarterdeck keeps earlier matches, stops scheduling more checks and ignores late results. Environment values and file contents are not logged.

### nvm selection

The app examines `$NVM_DIR/versions/node` or `~/.nvm/versions/node`. It follows a bounded `alias/default` chain, including named and `lts/…` aliases, and selects the highest installed stable version matching an exact, major, or major/minor selector. `node` and `stable` select the highest installed stable version. An explicit `system` default contributes no nvm folder. With a missing, invalid, cyclic, or unavailable default, it falls back to the highest usable installed stable version. Numeric version ordering makes selection independent of filesystem enumeration order.

This is filesystem discovery, not the full nvm command contract: it does not inspect a project's `.nvmrc`, fetch releases, interpret arbitrary aliases, or choose a version separately for each task. Directory enumeration is capped at 512 entries, alias files at 1 KiB, and alias resolution at eight steps. Oversized or inaccessible installations are skipped; saved folders remain the escape hatch.

## Login-shell import

**Import Login Shell Environment** is enabled by default, including on existing installations that have not saved an explicit choice. An explicitly saved disabled choice remains disabled. The saved choice takes effect on the next app startup or after **Refresh Environment** completes. Import runs startup files, which can execute commands or request Keychain access. Disable it to prevent future startup captures; values already inherited from the launching process remain inherited.

Import uses a fixed interactive login command so setup in files such as `.zshrc` is included. It has no terminal: standard input, output, and error streams are discarded, and environment records use a separate private bounded channel. The shell must exit and that channel must close within five seconds. A background program that inherits the capture pipe can delay completion even after the shell exits. Quarterdeck does not retry shell startup automatically. Failed capture discards all captured values and leaves the saved import choice unchanged. Exported shell environment values remain in memory and are not written to preferences or diagnostics.

The strict version-1 preference file remains compatible with existing folder-only records: an absent import choice means enabled. Adding or resetting folder overrides preserves the choice. Recovering malformed preferences explicitly clears saved folders and disables import, as the recovery dialog explains; this deliberate recovery action avoids running shell startup files while repairing configuration. The Runtime Environment section in Settings distinguishes the saved preference from the configuration used by the current runtime. Its controls save immediately, independently of the main Settings Save button. Saving alone does not restart a runtime.

### If an agent is unavailable

Open the top-bar warning or **Settings → Runtime environment**. **Check agents again** retries temporary checks without restarting the runtime. **Refresh environment now** restarts an app-owned runtime to apply PATH or shell changes; it protects drafts and asks before stopping live sessions. An attached runtime uses its owning CLI’s environment instead. Ready means Quarterdeck detected a compatible executable, not that provider authentication or shell-only credentials are available.

An unavailable agent doesn’t erase your saved choice for new tasks or reopen onboarding. The picker names any temporary replacement before launch. If no alternative is available, it keeps your saved choice visible. The runtime still verifies launch eligibility when you start a task.

### If macOS asks for folder access

The macOS prompt names the responsible app, which can include work done by a shell, Git, or an agent it launched. Projects on Desktop, in Documents or Downloads, and a linked development checkout in those folders can require access. App replacement can change an ad-hoc build’s identity, so macOS may ask again. A folder prompt is separate from a Keychain prompt. Grant only access you expect; do not grant Full Disk Access to troubleshoot discovery.

To isolate shell startup, disable import and refresh. Shell-free discovery checks known executable locations and nvm metadata, not a recursive scan of your home directory. This setting does not disable explicit terminals, project access or agents. If another prompt appears, note its time, named app, folder and what you were doing.

### If import times out

- **You don’t need shell exports:** Disable **Import Login Shell Environment**, then choose **Refresh Environment**. The runtime still discovers executables; add a folder only if a command is still missing.
- **You need shell exports:** Move slow commands, prompts, and long-running background jobs out of shell startup, or guard terminal-only commands with a terminal check. Checking only whether the shell is interactive is not enough: Quarterdeck requests interactive startup files without attaching a terminal. Then choose **Refresh Environment** to try import again.
- **Quarterdeck cannot confirm capture cleanup:** Startup remains blocked. This is not a missing executable, and changing PATH does not make it safe to start. If you cannot verify that the startup commands stopped, restart your Mac before reopening Quarterdeck. Change the shell startup files before retrying if they keep causing the timeout.

Synthetic Agent Lab startup skips ambient discovery and shell capture, preserving its fixture environment.

## Ownership and validation

`desktop/src/executable-path-discovery.ts` owns bounded filesystem discovery. `launch-environment.ts` sanitizes and combines the results. `shell-capture.ts` runs the fixed login command under a private bundled Node supervisor. The supervisor stays alive across shell exit and signals only its own process group. The app requires the group to disappear and the capture pipe to close; when interrupting a running capture it also verifies observed descendants. This is not a sandbox for startup scripts: a daemon that has already detached and closed its descriptors can outlive the capture. `environment-preferences.ts` owns private preference storage and explicit folder precedence. `runtime-environment.ts` composes those policies for both startup and refresh; `main.ts` owns runtime lifetime and applied-configuration status. The native controller serializes saved intents and accepts only a typed import toggle, native folder picker, folder reset, explicit preference recovery, and guarded refresh. The optional preload namespace binds requests and replies to the current admitted renderer document and runtime generation. Renderer IPC never accepts executable paths, commands, or arbitrary environment values.

Focused tests cover real filesystem layouts, alias limits and special files, default login-shell import, legacy preferences, explicit opt-out, fallback, and override priority through the production composition. Packaged Agent Lab checks validate bundled startup and lifecycle separately; its isolated environment does not prove discovery against a user's home directory.

## Keychain prompts and signing

Shell startup files can request unrelated credentials, such as Horizon credentials. Shell-free startup avoids running those files during desktop environment resolution. A **Quarterdeck Safe Storage** prompt comes from Electron/Chromium encrypted storage and has a separate signing boundary.

Cookie encryption remains enabled. Local ad-hoc builds may require renewed Keychain permission after replacement because macOS cannot reliably recognize them as the same application across builds. Stable Developer ID signing is the distribution solution. See [Keychain continuity acceptance](./desktop-release.md#keychain-continuity) for the external signed-update checks; changing PATH does not establish their result.
