# User guide

Start with the [README](../README.md) for installation and a quick overview. This guide covers agent setup, optional configuration, everyday use, and troubleshooting. For app installation, updates, window behavior, and removal, see the [desktop guide](./desktop.md#using-the-app).

## Set Up an Agent

The commands below are the shortest macOS/Linux setup path. Follow the linked official guide for platform-specific alternatives, then restart the owning runtime after installing a CLI. In the desktop app, use **Quarterdeck → Runtime Environment…** to add an executable folder or refresh discovery; see [desktop environment setup](./desktop-environment.md).

| Agent | Install | Sign in | Verify | Version required by Quarterdeck |
| --- | --- | --- | --- | --- |
| [Claude Code](https://code.claude.com/docs/en/getting-started) | `curl -fsSL https://claude.ai/install.sh \| bash` | Run `claude` and follow the browser prompt | `claude auth status` | 2.1.198+ |
| [OpenAI Codex](https://developers.openai.com/codex/cli) | `curl -fsSL https://chatgpt.com/codex/install.sh \| sh` | `codex login` | `codex login status` | 0.157.0+ with native hooks and auto-review support |
| [Pi 1.12.0](https://www.npmjs.com/package/@earendil-works/pi-coding-agent/v/1.12.0) | `npm install -g --ignore-scripts @earendil-works/pi-coding-agent@1.12.0` | Run `pi`, then enter `/login` | Start `pi` successfully | 1.12.0, 1.11.0, 1.10.0, 1.9.0, 1.8.0, 1.7.0, or 1.6.0 on macOS |

On native Windows, run the installer from PowerShell:

| Agent | PowerShell install |
| --- | --- |
| Claude Code | `irm https://claude.ai/install.ps1 \| iex` |
| OpenAI Codex | `powershell -ExecutionPolicy ByPass -c "irm https://chatgpt.com/codex/install.ps1 \| iex"` |
| Pi 1.12.0 (not validated on Windows) | `npm install -g --ignore-scripts @earendil-works/pi-coding-agent@1.12.0` |

Codex supports ChatGPT sign-in with `codex login`. For API-key authentication, set `OPENAI_API_KEY`, then run `printenv OPENAI_API_KEY | codex login --with-api-key` on macOS/Linux or `$env:OPENAI_API_KEY | codex login --with-api-key` in PowerShell. Claude Code requires an account or provider-backed authentication supported by Claude Code. Pi lets you choose a provider during `/login`.

With Codex 0.175.0, **Approve for me** applies to the conversation a task starts or resumes. Switching conversations later with Codex's `/new` or `/resume` uses its normal launch settings. **Inherit Codex config** may also use automatic review when Codex selects it; choose **Ask me** if you want to answer eligible approval requests yourself. After upgrading Quarterdeck, restart existing Codex tasks to load updated lifecycle hooks for persistent forks.

Claude launch permissions are configurable under Settings → All projects → Agents → Claude Code for new or restarted sessions. Quarterdeck can inherit Claude's configured default or explicitly start in Claude's native default, accept-edits, plan, auto-preview, don't-ask, or bypass mode; provider-managed policy remains authoritative.

When creating a Claude Code task, you can choose a starting model alias (Fable, Opus, Sonnet, or Haiku) and an effort level (low, medium, high, extra high, or max); Claude default inherits your configured Claude settings. Codex new-task choices apply only to a fresh conversation, because a Codex thread keeps its model on resume. Claude task choices also apply on resume, restart, and startup recovery, because `claude --resume` otherwise reverts to the configured default. Task choices replace any `--model` or `--effort` in the configured Claude arguments.

When creating a Pi task, search the installed Pi CLI’s available models and optionally choose a starting thinking level, or leave either choice on **Default** to inherit Pi’s settings. New task previews the destination project’s model and thinking level (for example, **Default · high**) and doesn’t list that value again below. This is not a fixed selection: Pi resolves the defaults again at launch. If a value can’t be determined, the field says **Pi default**. Choices are saved with single and bulk tasks, including tasks started later. Explicit choices replace the corresponding configured `--provider`, `--model`, `--models`, or `--thinking` on fresh launches only; resume and restart keep the saved Pi session’s model and thinking level. When Pi reports which thinking levels a model supports, the picker shows only those levels. Switching to a model that doesn’t support your selected level resets the choice to the inherited level.

The searchable picker follows Pi’s `enabledModels` shortlist using the installed Pi’s own pattern matching and ordering. Configure it with Pi’s `/scoped-models` command or in Pi’s `settings.json`; project `.pi/settings.json` overrides the user-level list, and an empty or missing effective list shows all available models. Provider/model identifiers are preserved exactly: gateway aliases such as `global.anthropic.claude-opus-5-5` are distinct from `claude-opus-5-5`, even if both describe Opus. Availability does not guarantee your gateway grants access to every catalog entry.

**New task** refreshes Pi’s model list in the background when you open the dialog or switch projects. You can use the destination project’s last loaded choices while the picker checks the current defaults. If you change Pi’s settings while the dialog is open, reopen it to pick up the changes.

Discovery reads installed Pi metadata offline without starting a session, loading extensions or MCP, changing Pi settings, or installing packages. It requires the supported npm installation’s SDK files; unsupported wrappers and standalone installations leave **Pi default** available. Extension-defined and uncached models may be absent: use Pi default or Pi’s native `/model` selector for those. If discovery fails or the configured shortlist has no available matches, task creation still works with Pi default.

Quarterdeck supports only the exact Pi releases listed above, not every patch release. If a stopped chat shows an unsupported Pi version, check for a Quarterdeck update or switch to a listed version using your Pi installation method. **Copy command** copies the recommended npm install command without running it. Verify `pi --version`, restart the owning runtime after changing versions, then choose **Resume chat**.

Pi runs with its native tools, extensions, and project-trust settings. Quarterdeck adds no tool approval dialogs or project-trust override. Existing Pi tasks must be restarted to pick up this change. The retired `piToolApprovalsEnabled` setting is ignored and removed on the next configuration save. After upgrading Quarterdeck, restart the desktop app and owning runtime to load the matching configuration protocol.

## Environment Variables

Quarterdeck does not require a `.env` file for core usage. On macOS, the desktop app imports your interactive login shell by default. To avoid running shell startup files during discovery, turn off **Import login-shell environment** in **Settings → Runtime environment**, then refresh. The app still checks common executable folders, but variables exported only in your shell won’t be imported. An app attached to an existing CLI runtime uses that runtime's environment. See [desktop environment resolution](./desktop-environment.md) for details.

Your chosen agent CLI (`claude`, `codex`, or `pi`) must be available to the runtime and already authenticated.

Optional variables:

| Variable | Purpose |
| --- | --- |
| `QUARTERDECK_STATE_HOME` | Override the runtime state directory. Defaults to `~/.quarterdeck`. |
| `QUARTERDECK_BACKUP_HOME` | Override the state backup directory. Defaults to `~/.quarterdeck-backups`. |
| `QUARTERDECK_RUNTIME_HOST` / `QUARTERDECK_RUNTIME_PORT` | Internal runtime fixture/development settings, not desktop launch options or a standalone browser mode. Desktop-owned helpers select loopback endpoints. |
| `QUARTERDECK_DEBUG_MODE` | Enable extra debug behavior for agent availability checks. `DEBUG_MODE` and `debug_mode` are also recognized. |
| `QUARTERDECK_TITLE_PROVIDER` | Select task-title generation: `codex` (default; tries Codex, then Claude, then gateway), `claude` (tries Claude, then gateway; skips Codex), `llm` (gateway only), or `local` (no model call). Initial generation falls back to deterministic local text; failed follow-up generation keeps the current title. |
| `QUARTERDECK_CODEX_TITLE_MODEL` | Override the Codex model used for task titles. Defaults to `gpt-6-luna`. |
| `QUARTERDECK_CLAUDE_TITLE_MODEL` | Override the Claude model used for task titles. Defaults to `haiku`. |
| `QUARTERDECK_LLM_BASE_URL` | Base URL for an optional LiteLLM or other OpenAI-compatible helper gateway. |
| `QUARTERDECK_LLM_API_KEY` | Bearer token for the optional helper gateway. Prefer a scoped LiteLLM virtual key over a shared master key. |
| `QUARTERDECK_LLM_MODEL` | Model name or gateway alias. Required for generic gateways; legacy base URLs ending in `/bedrock` retain the `bedrock/us.anthropic.claude-haiku-4-5-20251001-v1:0` fallback. |

Titles, branch names, and commit messages first use the installed Codex CLI’s saved login (including ChatGPT sign-in), with `gpt-6-luna` in an ephemeral, read-only invocation. If Codex is missing, signed out, times out, or returns no usable text, generation tries the installed Claude Code CLI’s saved login next, with its `haiku` model in a `--safe-mode`, no-tools, non-persistent invocation that runs from a private, per-call temporary directory (removed again afterward) and loads only user-level settings (`--setting-sources user`): CLAUDE.md, skills, plugins, hooks, custom commands, and project/local settings and MCP servers are all disabled, while a configured auth method (including an OAuth/keychain login or a user-level settings API key or `apiKeyHelper`) keeps working normally. **If `claude` is on PATH and already signed in, Quarterdeck automatically uses that login—and so your Claude subscription or API usage—for these background calls once Codex is unavailable, with no separate opt-in.** If Claude is also missing, signed out, times out, or returns no usable text, generation falls back to the configured OpenAI-compatible gateway. No gateway is needed when Codex or Claude succeeds. Codex and Claude each own their saved credentials; Quarterdeck does not read or copy them. A saved ChatGPT or Claude login uses that provider's hosted models, not an offline model. The Codex and Claude attempts share the request's CLI time budget (20 seconds for titles). If that budget runs out, Quarterdeck skips the remaining CLI attempt. A configured gateway gets its own request timeout (also 20 seconds for titles). A Claude call that fails for a non-retryable reason (for example, a signed-out CLI, or a flag an older installed Claude version rejects) backs off Claude for a bounded period so later calls do not keep paying for a failed launch; a Claude timeout gets its own, much shorter backoff. A failed Codex launch/auth failure is also backed off for a shorter bounded period, independently of Claude (a Codex timeout is not backed off, since large diffs can legitimately use the whole budget). The gateway is never backed off.

To stop Quarterdeck from using a locally signed-in Claude login for these background calls—for example, to avoid spending Claude usage on automatic titles—sign Claude out, remove `claude` from Quarterdeck's PATH, or set `QUARTERDECK_TITLE_PROVIDER=llm` (gateway only) or `QUARTERDECK_TITLE_PROVIDER=local` (no model calls for titles); setting `QUARTERDECK_TITLE_PROVIDER=codex` alone is not enough, since that mode still falls through to Claude once Codex fails. Branch-name/commit-message generation follow the same Codex → Claude → gateway chain and are not controlled by `QUARTERDECK_TITLE_PROVIDER`; signing Claude out or removing it from PATH is the way to keep those calls off a local Claude login.

Conversation-summary display controls and AI summary polishing have been removed. Task cards retain completed agent responses and live progress without a separate generated synopsis. When upgrading from runtime protocol 7 or 8, quit and restart the matching desktop app/runtime pair. Existing completed responses migrate automatically; retired summary settings are ignored.

New task titles name the feature, problem, or outcome that helps you recognize the card later, such as “Trace Stale Output After Pi Resume.” If providers fail, Quarterdeck tries a short phrase from the original request. Titles don't automatically change as work progresses. Use **Auto-generate title** when the thread changes direction. When conversation history is available, it uses recent messages to pick up changes in intent, not incidental steps like running tests. Otherwise it can use saved agent responses or the original request. If regeneration fails, the current title stays in place. `QUARTERDECK_TITLE_PROVIDER=local` skips model calls for titles; `QUARTERDECK_TITLE_PROVIDER=llm` skips Codex and Claude for titles; `QUARTERDECK_TITLE_PROVIDER=claude` skips Codex for titles. `QUARTERDECK_CODEX_TITLE_MODEL` overrides the Codex title model; `QUARTERDECK_CLAUDE_TITLE_MODEL` overrides the Claude title model. Branch-name and commit-message generation report failure if no provider succeeds; generating a message does not commit files.

### Optional LiteLLM or OpenAI-Compatible Helper

This gateway is optional. It provides fallback generation for titles, branch names, and commit messages when the saved Codex and Claude logins cannot produce a result. An explicit `QUARTERDECK_TITLE_PROVIDER=llm` override uses it directly for titles.

Choose one of these setups:

- **Saved Codex or Claude login (default):** sign in with ChatGPT through Codex, or with Claude Code. No gateway variables or additional service are required for AI text generation.
- **Existing team gateway:** point Quarterdeck at a LiteLLM proxy or another OpenAI-compatible endpoint and use the gateway's scoped key and configured model alias.
- **Self-hosted LiteLLM:** run the LiteLLM proxy separately, then point Quarterdeck at its loopback or network URL. Quarterdeck does not install, start, update, or store configuration for the proxy. See the [official LiteLLM proxy quick start](https://docs.litellm.ai/).

For an existing gateway:

```bash
export QUARTERDECK_LLM_BASE_URL=https://your-llm-gateway.example.com
export QUARTERDECK_LLM_API_KEY=your-virtual-key
export QUARTERDECK_LLM_MODEL=your-model-alias
```

For a local proxy using LiteLLM's default port:

```bash
export QUARTERDECK_LLM_BASE_URL=http://127.0.0.1:4000
export QUARTERDECK_LLM_API_KEY=your-litellm-key
export QUARTERDECK_LLM_MODEL=your-model-alias
```

In Windows PowerShell, set the same values for the process that launches Quarterdeck:

```powershell
$env:QUARTERDECK_LLM_BASE_URL = "http://127.0.0.1:4000"
$env:QUARTERDECK_LLM_API_KEY = "your-litellm-key"
$env:QUARTERDECK_LLM_MODEL = "your-model-alias"
```

The model must match a model name or alias exposed by the gateway. Quarterdeck requires a non-empty API-key value; an unauthenticated loopback-only development proxy can use a placeholder, but shared or network-accessible proxies should use authentication—preferably a scoped LiteLLM virtual key with an appropriate budget. Keep the key out of tracked files and supply it through the shell environment or your secret manager.

The endpoint must accept OpenAI-style `/v1/chat/completions`. Base URLs ending in `/v1` or `/v1/chat/completions` are accepted directly. Gateway base URLs ending in `/bedrock` are normalized to the gateway root before Quarterdeck appends `/v1/chat/completions`.

To keep the configuration across shell sessions, add the exports to the shell startup file or launcher environment that starts Quarterdeck. Open a new shell—or reload that environment—then restart Quarterdeck so the runtime receives the new values.

## Settings scope

Settings groups categories by where changes apply:

- **All projects** controls shared agent, notification, terminal, editor, branch-picker, code-navigation, and agent prompt-shortcut preferences.
- **Project: _name_** controls only the named project's task-creation defaults and command shortcuts. Command shortcuts launch saved shell commands; agent prompt shortcuts paste editable text into the task agent’s input without submitting it.
- **This desktop** contains appearance and native environment preferences.
- **Tools** contains diagnostics, AI setup guidance, and troubleshooting actions.

An open Settings dialog stays tied to its original project even if the selected project changes. If that project is removed or its folder becomes unavailable, the dialog blocks form saves—including all-project preferences—rather than transferring drafts to another project. Restore the folder's availability, or cancel and reopen Settings for an available project.

Moving between categories keeps your unsaved edits. **Save changes** applies the main form across categories. **Save integrations** and **Save profile** apply just those sections. If you have other edits on the Integrations page, **Save other settings** saves only the main form. **Cancel** discards unsaved drafts. Actions labelled **now** or described as saving immediately are separate and are not undone by Cancel. Configuration-file links are secondary actions, not the indication of which project you are editing.

If Settings reports a partial save, the listed changes are already active. Fix the reported file or permissions problem and retry the remaining changes. If a settings file cannot be read or parsed, Quarterdeck keeps already loaded values where available, otherwise uses defaults, and leaves the file untouched. Back up the damaged file, repair its JSON or restore a known-good copy, then restart Quarterdeck before saving that scope again. Global settings are in `~/.quarterdeck/config.json`; project settings are in `~/.quarterdeck/projects/<project-id>/config.json` by default.

Use **Settings → Prompt shortcuts → Manage prompt shortcuts** to edit reusable prompts. **Settings → Diagnostics & AI setup → Open Diagnostics** lets you inspect the runtime without leaving Settings.

Open **Settings → This desktop → Appearance** to choose a dark theme:

- **Quarterdeck** — the default palette, with dark code panes and dialog fields.
- **Mobile** — navy surfaces and mint accents from the original phone companion.
- **Slate** — grey-green surfaces with darker toolbars and a cool backdrop.
- **Blue Gray** — charcoal panels and soft blue accents.
- **Catppuccin Mocha** — deep blue-purple panels and soft lavender, adapted from [Catppuccin](https://catppuccin.com/palette/).
- **Gruvbox Dark** — warm charcoal, cream text, and amber, adapted from [Gruvbox](https://github.com/morhetz/gruvbox).

The choice applies immediately to the workspace and open Compare windows, and is remembered on this desktop. A paired phone follows the desktop palette automatically. Saved Quarterdeck Grey and Quarterdeck Deep preferences become Quarterdeck automatically. **Save changes** is not required, and **Cancel** does not undo it. Terminal colors and the standalone Markdown editor are unchanged.

Turn on **Classic style** next to the theme choices to bring back larger, bordered sidebar cards, project badges below the name and path, Board cards with actions along the top, and lighter dialogs. It starts off and keeps your theme and current workflows, including Activity. On macOS, quit and reopen Quarterdeck to switch between the standard title bar and the merged header. With the standard title bar, **Create task** sits above the sidebar content.

Classic defaults to showing agents, project paths, and recessed Board previews where no choice has been saved. Lines changed are off by default in every style; you can opt in or out independently of style and control card tints. **Show status icons** also controls Classic status chips and project counts. The eye options still control new or viewed results on task cards; Classic’s **R** project badge counts tasks ready for review, not just unseen results. Classic keeps titles on one line and project badges below the name. Your two-line and placement choices return when you switch back.

In the default style, **Appearance → Cards and lists → Show agent** and **Show project location** start off. Turn them on to show agent names on Board and Tasks cards or folder paths under project names. A hidden folder path is still available from the project row’s tooltip and to screen readers. Folder-unavailable warnings still show.

Under **Settings → This desktop → Appearance → Cards and lists → Board card style**, **Color Wash** is the default for Board cards, including Board Trash. **Standard** keeps the original card look, **Cast** gives cards a raised face, and **Dock** clips the top-right corner. Hover over a large Board card or focus it with the keyboard to replace its footer with an actions-only tray. Your existing Board choice is kept. Classic keeps its own card style.

Tasks and Activity have an independent non-Classic **Sidebar card style**: **Cut cap** is the default, with **Inset pair**, **Vertical shelf** and **Horizontal shelf** also available. All four keep the outlined cut corner and respect card tint choices. Tasks shows the branch and **Shared** for a shared checkout. Activity adds the project name and omits the branch when space is tight. `from main` means the task’s base is `main`, not that `main` is checked out.

The green eye marks a new result until you view the agent chat in a visible, focused window. A later result brings back the green eye. In **Appearance → Cards and lists**, choose separately where to show a grey eye after viewing:

- **Keep a grey eye on task cards** is off by default. Turn it on to keep the grey eye on the Board and in Tasks and Activity.
- **Keep a grey eye on project cards** is on by default. In the default style, project cards and collapsed groups always show the total number of tasks ready for review beside the eye. The eye turns green when any results are unread and grey when all are viewed; its tooltip names both the unread count and the total. If you previously turned off grey eyes, they stay off on project cards.

Both switches leave green eyes on for new results.

**Show status icons**, **Show new-result notifications**, and **Tint cards by task** are on by default. Turning off either icon setting hides the eyes without removing accessible task status text. The separate notification setting leaves the other status icons on. The tint applies on the Board and in the Tasks and Activity sidebars. **Recessed card text** changes the background behind Board card previews without changing their layout. On failed tasks, look for Restart among the other card actions. In Activity, restarting a task from another project opens that project and task first.

**Show lines changed** is off by default in every style. Turning it on adds file and line counts on the Board and in Tasks. With it off, cards still show the red uncommitted-changes icon; Git, the top bar, and Commit are unaffected. Activity does not show line counts. Non-Classic Tasks and Activity cards stay 76px tall and keep metadata transparent, including cards with PR/Jira links. When you hover over a card or focus it with the keyboard, a dark bottom tray replaces its metadata with available actions; action icons do not stay visible at rest. Titles use one line by default. **Two-line titles** lets long titles wrap when needed. Full task details remain available in tooltips. Display changes apply immediately on this desktop.

**Project activity placement** defaults to **Beside the name**. Choose **Below the name** to give long project names more space. Activity appears below the folder path, or directly below the name if the path is hidden. The same placement applies to collapsed groups. Projects and groups without activity do not gain an extra line.

Under **Appearance → Toolbar and file tabs**, turn off **Show navigation labels** for a slimmer left rail. The **Panels** and **Views** headings stay visible, and hovering an icon shows its name. Classic always uses its original icon-only rail.

**Appearance → Toolbar and file tabs** also controls the code font for open file tabs and the **Diagnostics** and **Usage** entries in **More toolbar actions (…)**. Usage is available when a task is selected. Use the back arrow or Escape to return to the toolbar menu. Codex account quota is checked only when you opt in for that visit. Both entries are on by default. **Help → Diagnostics…** opens the panel even if its menu entry is hidden. File trees and lists always use sans-serif text.

Enable **Settings → All projects → Git branches → Group branches by folder**, then **Save changes**, to display slash-separated branch names in expandable folders across branch pickers. It is off by default and applies to all projects. Search still matches full branch names and shows flat results. Pinned sections stay flat. Grouping changes only presentation, never branch names or Git actions.

## Everyday Workflow

Quarterdeck opens to the current project’s **Board** with **Activity** beside it. Selecting **Board** opens **Projects**, even when the Board is already visible. Activity shows agent sessions across projects. Both sections start expanded and remember your choices. **In progress** shows the newest tasks first. **Review** shows input requests first, then failures, then results. Each group shows the most recent activity first. Opening an unread result marks it as viewed without changing its position. Tasks in Trash stay on their project’s Board. The project name on each card tells you where it lives.

Use the project name at the top of an open side panel to search for and switch projects. Selecting a project there or in **Projects** opens its **Board**, even if it’s already the current project. **Activity** still lists tasks across projects.

**Create task** defaults to that workspace. To send a task elsewhere, choose **Project** in the New task dialog. Your prompt and attachments stay in place, and the branch, worktree and model options follow the destination. When you return to a recent destination, you can edit its last loaded options while Quarterdeck checks the project. Start becomes available after that check. If the check fails, select the same project again to retry without losing your edits.

**Start task** runs it there without switching your workspace. When starting in another project, you can open a new draft as soon as Quarterdeck confirms the task was created, without waiting for the agent to launch. With **Create more** on, the dialog stays on the chosen project and clears the prompt for the next task. **Start and open** takes you to the new terminal after launch unless **Create more** is on. If preparation takes a moment, Activity shows the accepted task as **Starting…** until its session is available or startup fails. This does not mean the agent is already working.

To rename a task on the Board or in either task sidebar, choose the text-cursor icon (**Rename task**). Press **Enter** to save or **Escape** to cancel. In **Activity**, Rename, Pin and Move to Trash act on the task’s own project without switching projects. Restore trashed tasks from that project’s Board. The pencil edits a saved prompt instead. Task cards follow their status automatically. Hover over a card or focus it with the keyboard to reveal **Pin task**. A filled pin protects the task from permanent deletion without changing its position. You can still move it to Trash. **Clear Trash** skips pinned tasks; unpin a task to delete it permanently.

Click an Activity card or press **Enter** to focus its agent terminal. Quarterdeck switches projects if needed and goes straight to the chat without opening the project’s Board. Activity stays open. To open the same terminal with the Tasks sidebar instead, hover over the card or focus it with the keyboard and choose **Show in Tasks**. Choose **Git** to inspect changes. Choose **Projects** to switch projects directly, or **Tasks** for the current project’s compact list beside an open task.

The Activity rail badge is orange for input requests or failures, blue when only visible unread-review attention remains, and hidden otherwise. With **Show new-result notifications** off, unread-only attention does not show a rail badge. Unread review task cards use the green eye, not an accent dot, when **Show status icons** and **Show new-result notifications** are on; the separate grey-eye preferences control only viewed results. Viewing a ready-for-review task's agent chat, from Activity, the Board, the Tasks panel, a notification or Next Waiting Agent, marks that turn seen without approving, completing, merging, or moving the card. A later agent turn can make it unread again.

Press **Cmd+Shift+J** on macOS or **Ctrl+Shift+J** on Windows to jump to the longest-waiting agent that needs input, even while a terminal has focus. You can also choose **View → Next Waiting Agent**. The shortcut skips the selected task and any unavailable projects. If no other task is available, Quarterdeck tells you without moving to another view.

1. Add projects.

   Quarterdeck can track Git repositories and ordinary folders. Each project has its own board, task cards, settings, shortcuts, and runtime state.

   For a parent folder that contains several repositories, choose **Use as folder project** from its project menu. Its board and tasks stay in place, while each child can be added as an independent project. You can also choose **Add without Git** when adding a folder. Adding a child never silently opens its parent repository; initialize Git in the child if it needs its own repository.

   Folder projects keep task agents and the file browser, but disable Git controls and new isolated worktrees. New tasks run directly in the folder. Conversion preserves existing files, Git history, and task workspaces; it does not delete `.git` or restrict Git commands an agent runs itself. Choose **Enable Git** from the same menu to switch back.

2. Write a task prompt.

   Open **Create task**, enter a prompt, and choose an agent. Nothing is added to the Board until you choose **Start task** or **Start and open**. Click an attachment to preview it. Escape closes the preview; the × next to its filename removes it. Closing the editor with **Cancel** or Escape discards the draft.

   In **Settings → Project: _name_ → Task creation**, choose **Default task workspace**: **Shared project checkout** or **Isolated worktree**, then **Save changes**. Git projects start with isolated worktrees selected. This seeds new tasks only; override **Use isolated worktree** on an individual task without changing the project default. Existing tasks are unchanged, and folder projects always run directly in their folder. Without isolation, concurrent tasks share the main checkout and may cause file conflicts.

3. Start agents.

   Starting launches the configured agent. If startup fails after the task was created, open it in **Review** to retry. Use **Edit prompt** to update the existing task’s prompt and attachments, or **Save & Start** to launch with the edit. New Git-project tasks use isolated worktrees by default: Quarterdeck copies ignored files selected by `.worktreeinclude`, runs the project’s optional setup script, and injects worktree context. Configure **Worktree setup script** in project Settings to install task-local dependencies automatically. Tasks using the project folder directly skip that preparation. See [worktree setup](./worktree-setup.md) for include patterns, script behavior, and failure recovery.

4. Monitor progress.

   Cards show task state, latest agent activity, review readiness, permission/input needs, and Git change indicators. Opening a card shows the saved prompt or its agent terminal. **Resume chat** continues an existing session without sending the original prompt again.

   On the **Board** or in **Tasks**, hover over a card or focus it with the keyboard to reveal its actions. Use the retry arrow for a failed launch or **Restart session** for an existing chat. **Force restart session** interrupts the current run before reopening the chat.

   With Pi Dankhole’s stall warnings enabled, a running Pi card shows **No model output since** and the local time when output stopped. The warning names the worker when available. The model may still be thinking; Quarterdeck doesn’t stop or retry it. When output resumes or monitoring ends, the warning clears and any remaining background work is shown.

   **Compaction is taking longer than expected** is a separate warning for a long context-compaction wait. It clears when compaction finishes, fails, or is cancelled. If Pi compacts without an existing running task turn, the warning appears only in Pi’s terminal. Both warnings use Pi Dankhole’s `stallWarningSeconds` setting (120 seconds by default; `0` disables them). To use the compaction warning on cards, update both Pi Dankhole and Quarterdeck, then restart existing managed Pi tasks.

   The Board saves up to 800 characters of each new completed reply for previews, with a total budget of 2,000 characters per task. Narrow cards show fewer lines. Older previews stay as saved. Restart existing Pi sessions after upgrading to use the longer previews.

   With the terminal focused, **Ctrl+A** on Windows or **Command+A** on macOS selects the terminal buffer, not just the agent’s draft. **Ctrl+Shift+A** on Windows sends the terminal’s original Ctrl+A input, which moves the cursor to the start of the line in Pi.

   For a connected Claude, Codex, or Pi task, use **Copy full conversation** in the top toolbar to copy saved prompts and replies as Markdown, including messages outside the terminal viewport. For Codex it reads all history pages through Codex’s API and also includes progress messages and plans; attachments appear as labels. For Claude it reads the task’s exact saved session transcript under the launch profile (`CLAUDE_CONFIG_DIR` or `~/.claude`), follows the active branch after rewinds, and marks each compaction with `[Context compacted]` while keeping the earlier history; attachments are omitted. For Pi it reads only the exact saved session file reported by the current launch, including custom session-storage locations, and follows the saved active branch while preserving pre-compaction prompts and replies. It marks compactions with `[Context compacted]` and branch changes with `[Branch changed]`; in-memory tree navigation without a saved append does not change the copied branch. Pi tools, reasoning, attachments, and extension/system context are excluded; tool logs are excluded for all providers. The copy fails explicitly if the full result exceeds 8 MB, a Claude or Pi transcript exceeds 128 MB, or the history cannot be read completely or belongs to another session. Messages still being generated may not have been saved yet. Restart Pi processes launched before session-source reporting was installed to enable full-conversation copy.

   Claude `/rename` titles follow the task card while its title is still automatic. Codex native thread names and Claude’s automatic summaries are not adopted. A manual title edit stops this synchronization for that task.

5. Review changes.

   The task detail view includes terminal output, git diffs, a file browser, branch comparison, and line comments that can be sent back to the agent. The git view can also compare branches and inspect uncommitted work in either the project checkout or the selected task worktree.

   Use **Uncommitted** to compare your working copy with the local branch's latest commit (`HEAD`), including staged, unstaged, and untracked changes. Use **Compare** to review against another branch. Both offer **View → Split**, **Unified**, and **Resulting file**, including in the separate review window. A pane narrower than 720 pixels starts in Unified; wider panes start in Split. Resizing doesn’t change the layout, and your choice stays in effect while that Git view or review window is open. Resulting file shows the new code with green addition markers, blue modification markers, and red deletion markers. Click a marker to reveal its old/new block; click again to hide it. Deleted blocks remain discoverable even when no new lines replace them. Changing the layout preserves your comparison and comment drafts.

   In **History**, use **Hide changed files** to give the diff more room. **Show changed files** restores the list at its previous width. **Task links** expands the linked pull request and Jira issue below the Git toolbar.

   In **Compare**, the arrow points from the comparison base to the revision or working copy you’re reviewing. Use **Refresh review** to check for new changes without switching branches. If one file fails to load, **Retry diff** reloads just that file.

   Click a diff line to write a comment, then choose **Add comment** (⌘/Ctrl+Enter) to keep it inline as an **Unsent** draft. Use **Edit** or **Delete** while reviewing other lines and files. **Send to agent** (⌘/Ctrl+Shift+Enter) submits the latest non-empty comments together to the task's review-ready agent; nothing is sent when adding or editing an individual comment. Drafts clear only after confirmed delivery. If delivery cannot be confirmed, check the agent before resending.

   Drafts survive navigation between Files, Git, Terminal, tasks, and comparisons in the same window. They belong to their original project/task/comparison and are not shared between windows or retained after a window reload or close. If a line changes or disappears, its draft remains available separately with its original code context rather than moving silently to another line.

6. Land the work.

   Open **Commit** and click a filename to review its diff. Use the checkbox to change which files to commit. In the default style, opening Commit hides the duplicate Git file tree. **Show tree** restores it for that visit; closing Commit returns to your previous tree setting.

   Use the Git view to commit or cherry-pick reviewed work. The task toolbar has two built-in saved prompts: **Squash Merge** asks the agent to update the task from `main` or `master` and squash the work onto that branch; **Implement** asks it to plan, implement, and review work with parallel subagents. Selecting a prompt from the dropdown changes the toolbar shortcut. With the task agent’s terminal open and ready for input, click the toolbar shortcut to paste its text. Review or edit it, then press Enter when you’re ready to send. The former built-in **Commit** prompt is no longer included; customized Commit prompts are kept.

7. Clean up or resume.

   Moving a card to Trash stops its agent, shells, and saved-command runs while preserving the task worktree, files, and provider resume identity. For an isolated worktree on a branch, Trash detaches it at the current commit so another checkout can use that branch. Staged and unstaged changes stay in place.

   Restore returns the card to Review and reopens its saved chat without resending the original prompt. If Quarterdeck cannot reopen the exact chat, it leaves the task in Review and shows a warning. A task that never had a chat stays stopped until you choose **Start**.

   Quarterdeck tries to reattach the original branch if it still points to the saved commit and is available. If the branch moved, was deleted, or is checked out elsewhere, the restored checkout stays detached and Quarterdeck shows a warning. Its files and commit remain intact. Tasks that were already detached stay detached. Permanent deletion removes the task workspace; Trash itself does not reclaim that disk space.

   If an unfinished Git operation or a worktree verification failure prevents safe detachment, Trash preserves the checkout and reports a warning. Its branch can remain occupied until the issue is resolved or the task is permanently deleted. Existing Trash worktrees are not automatically detached during an upgrade.

The option to create a task without starting it is gone. Tasks previously created that way stay in Review and can still be started, edited, or trashed. No migration is needed. To roll back to an older version, restore a backup from before the upgrade rather than reuse upgraded task state.

## Task terminals, commands, and previews

When you open a task, its coding agent fills the **Terminal** view. To use a shell or run a saved command, choose **Open terminal** in the top bar. The bottom panel holds the **Shell** tab, any named shells you add (for example, **Dev server** and **Tests**), and **Run** and **Test** command tabs. Opening the panel starts the legacy **Shell** if that tab is selected and its shell is not running. Selecting a tab alone does not start it. Use **Start** for a named shell, or choose a command from **Run** or **Test**. Task terminals use the task’s checkout; the project home shell is separate.

When the agent and a task terminal are visible together, the keyboard indicator in the tab bar points up to **Agent chat** or down to the focused terminal’s name. **No input** means neither terminal has keyboard focus. Selecting a tab is not the same as focusing its terminal.

Use **Hide shell** to close the panel without stopping its processes. Switching tabs, tasks, or projects also leaves them running. Use the stop control to end a process, or select an exited tab to inspect its retained output. Quarterdeck remembers named tabs but does not keep processes running after a full quit.

In **Git**, **Open terminal** shows the task terminal panel alongside the current diff and its comment drafts. Use **Terminal** (labelled **Pin terminal in Git**) to pin or unpin the pane itself.

### Save commands for a project

In project **Settings → Command shortcuts**, give each Run or Test command a unique label. Aim for 12–20 characters; new and renamed labels can use up to 30. The same label with different case or surrounding spaces counts as a duplicate. The limit applies to the button label, not the command. Existing labels are preserved.

If the label would be cut off or the default is ambiguous, **Run** opens a picker with command previews. **Set default command** selects a shortcut without running it. If you used an older version, choose a default for each project rather than relying on the old shared label. Prompt shortcuts show a clipboard icon and the prompt name. They paste text into the agent’s input without sending it.

Launch a saved command from a task to run it in its own terminal. If that command is already running for the task, Quarterdeck shows its existing tab instead of sending the command to another shell. The last exit time and status describe that run, not whether the current changes pass. Saved commands run only on request; they are not worktree setup scripts. Use the syntax of your platform’s shell. On macOS, saved commands run non-interactively, so use an executable or script rather than an alias defined only in your interactive shell.

### Open the right task’s local preview

Enable a preview on a saved server command and choose a fixed port or a task-specific port. Have the server listen on IPv4 loopback (`127.0.0.1`) at `QUARTERDECK_PREVIEW_PORT`. On that same listener, handle `GET /.well-known/quarterdeck-preview?nonce=…` for a 64-character lowercase hexadecimal nonce. Return HTTP `200` with the lowercase hexadecimal HMAC-SHA256 of the nonce, using `QUARTERDECK_PREVIEW_TOKEN` as the key. For example, in Node the response body is `createHmac("sha256", token).update(nonce).digest("hex")`. Use no redirects or extra text. Do not send or print the key itself. Add this only to the local dev server, not production.

**Open preview** displays the actual URL and rechecks the current run immediately before sending that URL to your normal browser. Quarterdeck reports an occupied fixed port rather than offering a link. Port checks are preflights, not reservations. Configure your server to fail rather than silently switching ports; if another process takes the port after selection, inspect the terminal and retry. Worktrees isolate checkout files, not ports, databases, or other services.

## File browser discovery

Files loads immediate children of the project root, then loads folders as you expand them. Wide folders offer **Load more**; there is no whole-project entry cap. Each request returns at most 500 visible entries and examines at most 4,096 entries. A filtered page can be empty while more entries remain. The tree filter searches loaded entries only. If nothing matches, choose **Find in project** to search unopened folders with the same text in the current workspace or revision.

VCS metadata directories and `node_modules` remain hidden. Git projects also prune ignored directories while preserving tracked content and individually ignored files such as `.env.local`. Folder projects do not consult Git. Generated agent worktrees under `.claude/worktrees` are hidden at any depth; **Show generated worktrees** reveals them without hiding other `.claude` files or changing Git rules and mutation permissions. Symlinked directories are leaves, not browsable subtrees.

While Files is active, only the root and expanded visible folders are polled. First pages are reused for 30 seconds; external changes appear on a later poll after expiry. Quarterdeck file-entry mutations, `.gitignore` saves, and worktree-changing Git actions invalidate affected listings. Paths accessed through different symlink aliases may still wait for expiry. Ordinary content saves do not rescan directories. Pagination cursors are temporary: expiry, eviction, or invalidation restarts that directory's enumeration rather than failing the whole project. Refreshes restore the number of pages you already loaded before replacing the displayed entries. Enumeration is not a frozen filesystem snapshot, so listing absence never closes an open file or discards a draft.

The search dialog shows whether you’re finding files by name or searching their contents, along with the project, task workspace, or revision being searched. File search is independent of tree expansion. Folder-project searches use bounded filesystem scans and report partial results when their work/time budget is reached; generated agent worktrees are excluded. Git and ref search retain their separate indexes. Ref browsing is read-only; unusually wide ref directories remain subject to Git subprocess output-size and retained-data limits.

## State backups and restore

Quit Quarterdeck before running `quarterdeck backup create` or `quarterdeck backup restore`. Use `quarterdeck backup list` to find a snapshot, then `quarterdeck backup restore <directory-name>` to restore it. Without a name, restore resumes an interrupted installation first, otherwise it selects the newest snapshot. Restore replaces the project index; projects added later can disappear from the list, but their state directories are not deleted.

Backups cover global and project settings, the project index, boards, task images, saved sessions, pinned branches and coordination records. They do **not** back up repositories, worktrees, provider histories, integrations or Work data. Save those separately. Only restore trusted snapshots. The new `manifest-v2.json` records which files were absent as well as the contents of present files. Use this version of Quarterdeck or newer to read it. Missing legacy files are not instructions to delete current data. If legacy state cannot be combined safely, restore into an empty state home instead.

Quarterdeck checks each new snapshot before it removes older backups. If the snapshot contains unfinished operations or fails validation, creation fails without removing earlier backups. Automatic backups try again on a later cycle.

Restore checks the snapshot before installation. A pending task operation, execution handoff or project move can make restoration unsafe: resolve live operations first or choose a snapshot without pending work. If installation is interrupted, leave the state home intact, keep Quarterdeck stopped and run `quarterdeck backup restore` again. Startup and new backups are blocked until installation finishes. If the staged data is damaged, preserve it for diagnosis rather than deleting the restore record.

## Troubleshooting

If `quarterdeck` is not found after `npm install --global quarterdeck`, make sure your npm global bin directory is on `PATH`. Contributors using a source checkout can run `npm run link` instead.

Click the top-bar warning to open **Settings → Runtime environment**. If a check failed or timed out, use **Check agents again** without restarting. If a working CLI wasn’t found, add the folder containing its executable and choose **Refresh environment now**. On macOS, a failed shell import still checks common installation folders but cannot supply variables exported only by the shell. See [login-shell troubleshooting](./desktop-environment.md#if-import-times-out).

New tasks remember your last agent choice separately from the setup selection. The picker explains when it’s temporarily using a different agent. If no agents are available, your remembered choice stays visible.

If you haven’t installed an agent, choose Claude Code, OpenAI Codex, or Pi and confirm the matching binary (`claude`, `codex`, or `pi`) is available on `PATH`. Quarterdeck requires Claude Code 2.1.198+, Codex 0.157.0+, or an allowlisted Pi release (1.12.0, 1.11.0, 1.10.0, 1.9.0, 1.8.0, 1.7.0, or 1.6.0) for supported task-agent launches.

If terminal symbols look wrong, install [JetBrainsMono Nerd Font](https://www.nerdfonts.com/), which Quarterdeck prefers when available, then reopen the app.

If startup reports an unconfirmed prior shutdown, choose **Recover sessions…** in the desktop app, or run `quarterdeck recover`. After checking and stopping any remaining agents or background commands, confirm in the app or run `quarterdeck recover --confirm-stopped`, then reopen Quarterdeck. Recovery preserves saved projects, task work, and session history. It refuses live saved processes or unreadable evidence and does not kill processes. Older runs cannot account for detached commands; reboot remains an option when you cannot verify those commands have stopped.

If an incident is difficult to explain, run `quarterdeck diagnostics doctor --request-browser` or `quarterdeck diagnostics capture --request-browser`. Quarterdeck automatically retains a small recent metadata-only history; you do not need to enable logging before the incident. Diagnostic bundles stay local under the Quarterdeck state directory, use owner-only filesystem access including protected Windows ACLs, and exclude prompts, terminal transcripts, files, diffs, environment values, and secrets by default. See [DEVELOPMENT.md](../DEVELOPMENT.md#unified-diagnostics) for filters, temporary deep recording, privacy limits, and isolated visual testing.
