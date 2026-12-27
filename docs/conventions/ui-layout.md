# UI Layout Conventions

As-built reference for the desktop workspace: region names, main-view/sidebar state, render ownership, and the checklist for adding a new view or panel.

Read this before changing main views, sidebar panels, toolbar tabs, or task-detail layout routing.

## Desktop width priorities

Design the main window for sustained desktop use. Measure the renderer’s available width in CSS pixels (`window.innerWidth`), not a monitor’s advertised resolution, a Retina screenshot’s pixel count, or the space left after opening a sidebar. For example, a 1920-pixel display at 150% scaling may provide only 1280 logical pixels across.

| Main-window width | Design priority | What to preserve |
| --- | --- | --- |
| **1920px and above** | Ideal experience | Start here. Give code, diffs, task titles and previews the available space. |
| **1440px** | Fully supported, no compromises | Keep the same workflows, readable controls and visual hierarchy. Do not treat this as a compact fallback. |
| **1280px** | Minimum design target | Keep core actions reachable and content usable with normal panels open. Reflow or move secondary actions to overflow before shrinking text or targets. |
| **Below 1280px** | Best effort | Keep resizing and useful fallbacks. Do not squeeze the desktop layout, add a setting or build a separate layout just to fit a half-width window. |

These are review widths, not required CSS breakpoints. Adapt to the space a component actually gets. For example, a diff pane can need Unified mode even in a large window when other panels are open. Preserve keyboard access, zoom, scrolling, safe dismissal and the ability to resize back. Do not turn 1280px into a hard window minimum or widen a saved window on restore.

## Region Names

Use these names consistently in specs, code comments, and conversation:

- **Top Bar**: horizontal bar with the task title, separate branch, base and sync controls, shortcuts, terminal toggle and Settings. The open side panel owns the project switcher, so the Top Bar does not repeat its name. **More toolbar actions** includes Copy folder path, Diagnostics and task Usage when available.
- **Sidebar Toolbar**: vertical navigation rail rendered by `DetailToolbar`. **Panels** controls the sidebar and **Views** controls the main area. A divider separates the groups; their names are accessible but not displayed. The default 52px rail shows names under the icons, with one accent line spanning the selected icon and label in each group. Hiding the names narrows the rail to 44px. Classic retains its 40px icon-only rail. Use the actual rail width for sidebar resizing and the macOS header inset.
- **Side Panel**: resizable panel next to the toolbar. It can show Activity, Projects, Tasks, or Commit.
- **Main View**: large content area to the right of the side panel.
- **Home Terminal**: optional shell terminal at the bottom of the home layout.
- **Agent Terminal**: task-scoped agent chat that fills the Terminal main view, above the optional task terminal panel. It is not a tab.
- **Task terminal panel**: resizable bottom panel for the legacy Shell, named shells, and Run/Test command tabs. It can also be shown in a pinned Terminal pane in Git.
- **Tasks**: compact board-column side panel rendered by `ColumnContextPanel`.

### Toolbar and tab bar alignment

Use the available width before adding rows. Put compact, related context and controls side by side when they fit at normal text size. Keep content that needs width (long titles, paths, editable text or important warnings) readable; wrap or stack when the actual pane gets narrow rather than shrinking touch targets or burying actions.

Anchor tabs, context and navigation on the left. Keep related actions together on the right. Leave **one flexible gap** between the groups, not one on each side of a third group. On wrapped rows, keep actions right-aligned. Center controls vertically within each row.

For example, Compare keeps the revision range on the left. The source selector (when comparing the working copy), options, layout picker and Refresh share the right group. Let the parent position that group; a second auto margin on the layout picker would leave the options floating in the middle.

When the current branch exactly matches the task base, the top bar shows the branch once. Open the branch dropdown and choose **Base branch** to inspect tracking, pin the base, or change it. A distinct or unresolved base keeps its own control.

### Project switcher

Every open side panel starts with the same searchable project switcher. It shows the current display name and delegates selection to project navigation by ID. Selecting a project in the switcher or Projects list opens its Board with Projects alongside, even when reselecting the active project. This does not filter Activity or change task-specific navigation. Activity, Projects and Tasks place the full-width 44px **Create task** button below it, outside the scroll area. Commit has the switcher but no create button.

### Shared project identity

A renderer that shows the same static project identity on more than one surface owns one reusable project-identity element. Pass that element the represented project ID; do not derive its tint or label from the active project or task, duplicate its markup, or add caller-specific styling. Task-card metadata stays transparent and inline. When project identity shares a confirmation heading, render it as a visible backed badge flush right, separated from the heading by the row's one flexible gap and aligned with the content edge; keep the confirmation action and title visible, and expose the full project name accessibly. Preserve Classic and native platform selectors when sharing these styles.

### macOS workspace header

By default in the macOS desktop workspace, the first 46px form a single header. The section above the rail and open side panel matches the panel background and keeps its divider from the work area’s Top Bar. The project switcher sits beside the native window controls. The rail and sidebar body start just below it. With only the rail visible, the shared Top Bar (also used by task detail, Files, and Git) reserves the remaining space for the window controls. Native full screen removes their inset.

**Classic style** uses the standard macOS title bar the next time the app starts. The sidebar header then needs no traffic-light inset or draggable regions. Keep empty merged-header space draggable and controls, scope titles, and portalled menus interactive. The main window's macOS preload marker describes how the current window was created, so it continues to control layout until restart even when the Classic colours have already changed.

### Windows workspace header

The main window uses Electron's Window Controls Overlay to share the 46px Top Bar with the Windows caption buttons. Reserve their space using the overlay's reported geometry rather than a fixed button width. Only empty Top Bar space is draggable. Classic style restores the separate title bar on restart; detached windows do not use the overlay.

### Shell terminal lifetime

In task detail, **Open terminal** reveals the task terminal panel, pinning it alongside the diff when Git is open. If the legacy **Shell** tab is selected, opening the panel starts it only if it is not already running. Selecting a tab alone does not start it. Named shells use **Start**, and Run/Test commands run only on request. The separate Home Terminal starts its project shell lazily when opened.

Hiding or collapsing the panel, changing tasks or projects, and switching between home and task detail release the shell viewer without stopping the backing process. Reopening attaches to the existing shell and restores bounded output. Reloading or disconnecting also preserves the process while the runtime remains alive. **Terminate shell** stops the manual shell, and **Restart terminal** waits for successful exit before starting a fresh shell.

`useTerminalPanels` owns panel presentation and scoped user actions, not process lifetime. Expanding overlays the agent viewer instead of collapsing or detaching it. Resizing adjusts the split when the panel is docked. Task cleanup and runtime shutdown still stop shells. The Agent Terminal retains its separate session and viewer lifecycle described in [Session and Terminal Lifecycle](./session-lifecycle.md).

## Mental Model

The toolbar exposes two independent selections:

```text
Activity  \
Projects   \
Tasks       > SidebarId: controls the side panel
Commit     /
----------
Board     \
Terminal   > MainViewId: controls the large content area
Files     /
Git      /
```

Main-view selection and side-panel selection are independent state values. They auto-couple only for a few UX defaults, described below.

Current IDs:

```ts
type MainViewId = "board" | "terminal" | "files" | "git";
type SidebarId = "all_tasks" | "projects" | "task_column" | "commit";
```

`GitView` also has internal tabs:

```ts
type GitViewTab = "uncommitted" | "compare";
```

## State Owners

`SurfaceNavigationProvider` owns UI surface navigation. It wraps:

- `useCardDetailLayout(...)` for `mainView`, `sidebar`, and side-panel width.
- `useGitNavigation(...)` for cross-surface file navigation and Git compare navigation.
- Git history open/closed state.

`App.tsx` consumes `useSurfaceNavigationContext()` and renders the toolbar and app-level side panel alongside the home view or task detail view. It should stay a composition surface, not the owner of new layout policy.

`AllTasksProvider` projects the cross-project list and attention badge from notification summaries, using the current project’s board when authoritatively loaded. The panel itself owns its expanded groups and stays mounted while a card opens.

`useTaskNavigation` advances one window-local task destination at a time. The action carries the target project and task, the requested sidebar, and the source. Loading the target project for that action is distinct from selecting a workspace: it does not open Board. The main area shows a pending surface until the owning project’s fresh runtime state confirms the exact task. Preloaded and restored boards cannot resolve a task destination. On success, selection, chat, and sidebar are committed together. Explicit surface, project, or task navigation, a newer request, and runtime disconnect or freeze cancel the pending action.

Important files:

| File | Role |
| --- | --- |
| `web-ui/src/providers/surface-navigation-provider.tsx` | Public context for main view, sidebar, Git history, and file/compare navigation |
| `web-ui/src/resize/use-card-detail-layout.ts` | Main-view/sidebar state, auto-coupling, persistence |
| `web-ui/src/components/terminal/detail-toolbar.tsx` | Sidebar toolbar buttons and badges |
| `web-ui/src/App.tsx` | Top-level shell wiring and home side-panel rendering |
| `web-ui/src/components/app/home-view.tsx` | No-task main area: Board, Files, Git, and home shell |
| `web-ui/src/components/all-tasks/all-tasks-panel.tsx` | Cross-project task cards in both side-panel contexts |
| `web-ui/src/components/task/card-detail-view.tsx` | Task-detail layout root |
| `web-ui/src/components/task/task-detail-side-panel.tsx` | Task-scoped side panel: Tasks or Commit |
| `web-ui/src/components/task/task-detail-main-content.tsx` | Task main-content router: repository surface or terminal surface |
| `web-ui/src/components/task/task-detail-repository-surface.tsx` | Task Files/Git surface |

## Render Ownership

```text
App.tsx
├─ DetailToolbar
├─ App-level side panel
│  ├─ AllTasksPanel when sidebar === "all_tasks", with or without a task
│  ├─ ProjectNavigationPanel when sidebar === "projects", with or without a task
│  └─ CommitPanel when sidebar === "commit" and no task is selected
├─ CardDetailView when a task is selected
│  ├─ TaskDetailSidePanelSurface
│  │  ├─ CommitPanel when sidebar === "commit"
│  │  └─ ColumnContextPanel when sidebar === "task_column"
│  └─ TaskDetailMainContent
│     ├─ TaskDetailRepositorySurface when mainView is "files" or "git"
│     └─ TaskDetailTerminalSurface otherwise
└─ HomeView when no task is selected
   ├─ GitView when mainView === "git"
   ├─ FilesView when mainView === "files"
   ├─ AllTasksPanel in board presentation when Board and Activity are selected
   └─ QuarterdeckBoard otherwise
```

Key split:

- `App.tsx` mounts Activity and Projects independently of task selection. Keeping Activity mounted preserves its scroll and disclosures while keyboard focus moves to the agent terminal.
- No task selected: `App.tsx` also owns the repository Commit panel; `HomeView` owns main content.
- Task selected: `CardDetailView` owns the task-scoped Tasks and Commit panels and main content.

Do not route task-scoped panels through the home side-panel path; task panels usually need task identity, repository scope, session summary, or branch actions that are already assembled inside the task-detail path.

## Main Views

### Board

- No-task layout: Board shows a cross-project Activity board when the Activity side panel is open. Otherwise, `QuarterdeckBoard` shows the current project.
- Selecting Board opens Projects and deselects the current task, even if Board is already visible. Startup pairs Board with Activity; switching side panels while on Board switches between the Activity and project boards.

The project Board stacks In Progress and Review sections with responsive card grids. Trash is a visible, collapsed row that mounts its compact cards only when expanded. The Board has no separate header row. All Review cards share one list and open task detail; editing a saved prompt and starting an agent are explicit actions.

Rich cards show safe, compact Markdown previews from the existing session projection, bounded to 800 source characters. In the default style, spare columns give cards up to 448px each on sparse boards. Previews show up to 8–11 lines at normal widths, six below 340px and four below 300px. Classic keeps its five-line preview. Cards show a single preview without an expandable previous response; links are non-navigable text, images reduce to alt text without loading, embedded HTML is omitted, and previews add no interactive controls. Running progress takes precedence over the current final response, then the latest retained response, then the saved prompt. Preview rendering does not mount terminals or fetch transcripts. Open the task to reply, answer a prompt, approve a request, or start a saved prompt. Keep those controls out of the Board footer.

The four **Board card style** choices apply only to Board cards, including Board Trash; existing saved choices remain valid. Classic keeps its own card style. The default Color Wash finish uses a subtle border and hover tint. Both rich Boards lead with the task title (15px, weight 350 outside Classic). In Activity, start the footer with the project name. Give it priority over the branch when space is tight. Align the branch, the same bordered Shared badge used in Tasks and the status icons along the bottom, leaving space between the badge and the first status icon. Hover or keyboard focus replaces that row with a full-width actions-only tray. Board, Tasks and Activity trays blend into the card tint without a divider and fade in over 155ms unless reduced motion is enabled. Keep the card size stable and keep integration links accessible.

Tasks and Activity use an independent non-Classic **Sidebar card style**: **Cut cap** is the default, with **Inset pair**, **Vertical shelf** and **Horizontal shelf** available. All four have the same clipped top-right corner. Center each 10.5px icon in its carrier with 5px outer padding and a 3.5px gap between glyphs. Outline the diagonal cut and reserve only the width required to clear the icons. Non-Classic compact cards and phone cards share sans-serif text: 15px titles at weight 350 and 12px metadata at weight 400, including project, branch, and Shared. Activity shows the branch instead of the agent when space permits; keep project and Shared visible first. Their compact cards have a 6px gap and 12px horizontal padding and a fixed 78px outer height, including focused and linked cards. Keep metadata transparent. Titles normally use one line. In two-line mode, only long titles wrap. Center the title and present metadata together, not in separate vertical slots. A PR/Jira link row fits inside the same 78px and scrolls horizontally when needed. Compact cards use the same assigned colors as the Board, with a 112° wash that starts slightly less saturated than project rows and fades to the neutral card surface; **Tint sidebar cards** in Appearance turns off only the sidebar tints. On hover or keyboard focus, when actions are available, Tasks and Activity overlay an actions-only dark bottom tray without moving or rewrapping the title; it hides the card metadata without removing that space from layout. The full focus status appears above the card. Tasks and Activity show **Shared** for tasks using the project folder, including other projects in Activity. Activity does not show file-change counts. Its current-project dirty indicator uses existing worktree metadata; rendering inactive rows does not trigger Git reads.

Classic uses the same cards and callbacks with a different layout: the Board puts actions in the header above metadata and the preview, with status chips and links below. On the Classic Activity Board, the project name precedes the footer chips. Tasks and Activity use bordered cards in rounded column groups. Activity keeps its project label and only uses links or live Git details when its existing current-project snapshot supplies them; both styles support the same task actions.

Task cards are not draggable. Pinning and task state determine their placement. Use the explicit Trash and Restore actions for lifecycle changes. On the Board, Trash titles wrap above the controls so the full title stays readable. The Board, Tasks, and Activity share the inline title editor. Activity targets the entry’s project, not the open project.

### Terminal

- Task-detail layout: the Agent Terminal fills the main view. If there’s no agent chat, this area shows the saved prompt and **Start task** instead. An established stopped session offers **Resume chat**.
- The split terminal tab bar identifies the focused xterm input, not just the selected tab. Keep this cue presentation-only: it must not move focus, send input, infer lifecycle state or add a row. Omit it when the shell is expanded or pinned in Git.
- The optional task terminal panel opens below it. In Git, **Pin terminal in Git** keeps a Terminal pane beside the diff; if the task terminals are hidden there, choose **Show task terminals**.
- Disabled in the toolbar when no task is selected.
- Deselecting a task while on Terminal returns to Board.

### Files

- Renders `FilesView` in home or task context.
- Includes its own scope bar, branch pill, file tree, and content viewer.
- Can browse home workspace, task worktree, or a read-only branch view depending on `useScopeContext()`.

### Git

- Renders `GitView` in home or task context.
- Includes its own changed-file tree and internal tabs: Uncommitted, Compare. In the default style, History replaces the duplicate checkout button. Task links share this row and expand below it.
- Remembers the last tab and changed-file folder expansion per project/task creation identity (with a separate home scope), including across Git-view remounts and reloads. Both tabs share that task’s folder choices. New scopes default to Uncommitted with expanded folders; explicit file/compare navigation still selects its target tab.
- Git history is a nested panel controlled by `SurfaceNavigationProvider`, not a separate main view.
- **Pop out Compare** and **Pop out Uncommitted review** open a separate focused-review window pinned to the current project/task creation identity and selected file. Compare retains its refs and options; Uncommitted always means HEAD versus the live working copy, including untracked files. The main window can show another task or the agent terminal without retargeting the review.
- Main and focused review offer Split, Unified, and Resulting file layouts for Compare and Uncommitted. Layout selection is local to the mounted view and does not change the comparison or its drafts. Resulting file shows new-side source with clickable addition, modification, and deletion markers; old code appears only when expanded.
- Focused review displays one file at a time with full surrounding context, a collapsible file tree, and separate previous/next file and difference controls. **Alt+Left/Right** steps files; **Alt+Up/Down** steps differences while the review surface has focus. Neither sequence wraps. Difference counts describe contiguous changed runs in the selected file, not all unloaded files; adjacent removal/addition blocks form one replacement.
- **Refresh review** re-reads the selected comparison and retries failed file reads without closing the window. Live working-copy comparisons also refresh while visible; committed-ref comparisons can use this control after branches move. Failed refreshes retain previously loaded content with an explicit warning rather than reporting no differences.
- Code-navigation results and selected live-file previews float over the review instead of changing its layout. Closing a lookup returns to the underlying review; successful navigation must not have destination focus stolen by dialog cleanup. Keep scope identity separate from content revisions so refreshes can reconcile positions rather than recreate the review.
- The detached viewer is read-only: it does not mount the full application, terminal/session providers, editable Files workspaces, draft recovery, or agent-send/comment controls. Existing comment drafts stay in the main window and are not transferred. This is a UI capability boundary, not a restricted runtime credential. Closing the viewer leaves the main window and agents running.

Inline diff comments are window-local review drafts, not terminal input or durable board state. Their owner outlives Git-view mounts and isolates project, task creation identity, and comparison selections. Adding/updating a draft never delivers input; the review footer sends the latest non-empty drafts together and clears only after acknowledgement. Drafts and pending delivery state survive navigation, but not a window reload/close. Changed or missing line anchors retain original context in a separate draft presentation instead of silently reattaching to a different line. Final delivery uses the existing exact-session reply admission; an unavailable, busy, or approval-waiting agent cannot consume review drafts.

## Side Panels

### Activity

The UI calls this panel **Activity**. Its internal sidebar ID remains `all_tasks`, and the native menu still dispatches `inbox`. When Board is the main view, it shows the same Activity sections, entries, disclosures, and actions in a responsive grid. Use the project Board’s rich card and response preview with the project name visible; only the sidebar uses compact cards. Rendering the list does not fetch other projects’ boards or transcripts. Board, Tasks and Activity share `useTaskInteraction` for sustained hover and keyboard focus. Task hints prepare local terminal renderers only. Unlike the Projects list’s bounded workspace previews, task hints must not request another project’s full state or attach a PTY: those operations can trigger session reconciliation or recovery. The Trash section and Restore remain on the owning project’s Board.

- Available with or without a selected task, including when the current project is unavailable. Create task defaults to the current project when it is available. The New task project picker selects a destination for the draft, not the workspace. Only Start and open navigates to a newly created task, and not while Create more is enabled.
- Shows non-Trash cards with matching session summaries across projects, grouped by the work column from the current session, falling back to the card’s board column. In the window that submitted a start, an exact runtime-accepted task can appear in In progress as **Starting…** before a matching session arrives. This is a presentation-only row, not a lifecycle state, and does not count toward attention. Both sections start expanded and remember their disclosure states independently in shared UI preferences. In progress shows newest tasks first. Review orders input requests, failures, then results, newest event first within each status. Neither pinning nor marking a result seen changes its position. Next Waiting Agent still chooses the oldest eligible request.
- Rename, Pin/Unpin, and Move to Trash act on the card’s project without opening the task. Pins are shared with the Board and Tasks. For another project, Trash checks the task and any isolated worktree changes on demand, then names the project in the confirmation. Restore remains on that project’s Board.
- Clicking a card or pressing Enter focuses its agent terminal, switches project if needed, and keeps Activity open. While waiting for the destination task to open, the main area shows a loading indicator instead of the destination Board. The **Show in Tasks** button on hover or keyboard focus opens the same terminal with the Tasks sidebar. Cards from unavailable projects cannot be opened.
- The badge is orange for input requests or failures, blue when only unread reviews need attention, and hidden otherwise. Opening a review clears the unread mark for that turn, not the task or its column. Seen marks remain in the shared `inboxSeenReviews` preference; a new turn can make the task unread again.

### Projects

- No-task layout: renders `ProjectNavigationPanel`.
- Task-detail layout: does not render a task side panel.
- Project rows are rounded tiles with 3px gaps. The default style uses gently raised, project-ID-tinted faces with a bright edge; the current project adds a distinct accent selection edge, while keyboard focus remains separately outlined. Classic retains its filled highlight, alternating row fills, and taller rows with project location and count badges below the name. Default-style rows leave only 8px after beside-name counts at rest, revealing the existing grip and menu and reserving their width on hover, keyboard focus, drag, or an open menu. Collapsed group headers reclaim that trailing space as well without gaining a project tint. Keep count wrapping stable across reveal states, including four-count rows in narrow panels, so controls never overlap or change the row height. Rows grow only when they show activity below the name or a project location.

Named project groups are one level deep. Each project belongs to at most one group; Ungrouped appears last only when needed (and as a drop target during dragging). With no groups, the original flat list remains. The Projects plus menu offers Add project and New group; group menus offer add, rename, reorder, and removal. Removing a group moves its projects to Ungrouped without touching tasks or repositories.

`useProjectGroupNavigation` owns interaction state, reveal behavior, and drag coordination. `useProjectGroups` submits typed intent to `projects.organize`, with one pending mutation and a reversible optimistic projection. `project-groups.ts` owns pure grouping/drop projections. Group membership/order is runtime-owned global project-index metadata, independent of board state. Revision-checked writes use the index lock, and every project registration/removal preserves metadata and advances its revision. A coherent project list plus organization snapshot travels through the existing state stream; stale organization messages cannot roll back membership or resurrect removed project rows.

Collapse state is a shared preference scoped to the stable organization ID. Each open tab keeps its own view; the runtime-owned preference seeds later visits in desktop windows. Collapsing never changes selection or stops tasks. Collapsed headers show aggregate activity and indicate when they contain the current project. An explicit project switch reveals its row; background activity does not expand groups. Project and group menus provide keyboard alternatives to drag handles. Dropping on a collapsed header appends without expanding it.

### Tasks (`task_column`)

- Task-detail layout: renders `ColumnContextPanel`.
- Disabled in the toolbar when no task is selected.
- Opens when a task is selected from Board or opened through Next Waiting Agent or a desktop notification.

### Commit

- No-task layout: renders `CommitPanel` for the repository.
- Task-detail layout: renders `CommitPanel` for the task worktree.
- Exempt from Files/Git auto-collapse so users can stage or commit while inspecting repository views.
- Commit filenames navigate to Uncommitted without changing the checkboxes. In the default style, the Git tree starts hidden for each Commit visit; its temporary toggle must not overwrite the normal tree preference.

## Auto-Coupling Rules

These are defaults, not locks. The user can override them unless the target surface cannot function.

| Trigger | Main view result | Sidebar result |
| --- | --- | --- |
| Explicit Board selection (`showProjects: true`) | Board; deselects task | Projects |
| `setMainView("work")` | Work; deselects task | Starts collapsed below 740px without saving a layout preference; otherwise keeps Activity if open or opens Projects |
| `setMainView("files")` or `"git"` | Files/Git; folder-only projects show Board instead of Git | Collapses sidebar unless it is Commit |
| `setMainView("terminal")` | Terminal | Restores sidebar that Files/Git auto-collapsed, when still applicable |
| Task opened from Activity | Terminal; switches projects if needed | Keeps Activity open unless **Show in Tasks** was chosen; focus moves to the agent |
| Task selected from Board | Terminal | Tasks |
| Task selected from Tasks | Unchanged; double-click opens Terminal | Tasks |
| Next Waiting Agent or a desktop notification opens a task | Terminal | Tasks |
| Task deselected while on Terminal | Board | Keeps Activity if open; otherwise Projects |
| Task deselected with Tasks open | Unchanged, except Terminal returns to Board | Projects |
| An explicit workspace switch starts | Board; Git history closes | Projects |
| Current project becomes unavailable | Board; deselects task | Keeps Activity if open; otherwise Projects |

Toolbar highlights are literal:

- `visualMainView = mainView`
- `visualSidebar = sidebar`

There is no hidden override layer. If the sidebar auto-collapses, the sidebar highlight becomes empty.

## Persistence

Layout state starts fresh at Board + Activity on mount. An existing task selection restored from the startup URL opens Terminal, because the task detail renders its agent chat, but keeps the startup sidebar instead of switching to Tasks. `DetailMainView` is not read, so old `inbox` values need no migration. Persistent panel sizes and other remembered preferences use the runtime-owned UI preference store shared by desktop windows. Current navigation remains local. Legacy localStorage values seed missing shared preferences once a client connects; they never replace existing shared values or explicit resets.

The storage adapter maps remembered preference keys to the shared store; the enum name does not imply browser-local ownership. Relevant `LocalStorageKey` values:

| Key | Meaning |
| --- | --- |
| `DetailMainView` | Last written main view |
| `DetailSidebar` | Last written sidebar; empty string means collapsed |
| `DetailLastSidebarTab` | Last task-tied sidebar; never stores Activity |
| `DetailSidePanelRatio` | Home/task side-panel width (about 248px at a 1440px window and never narrower than 14rem; see `resize/side-panel-width.ts`) |
| `GitViewFileTreeRatio` | Git changed-file tree width |
| `DetailFileBrowserTreePanelRatio` | FilesView tree width |

The shared UI-preference `gitViews` map owns task-scoped Git tab and collapsed-directory choices. The old global `GitViewActiveTab` value is not restored because it cannot identify the task it belonged to. An open view keeps its own choices; saved state seeds later visits rather than retargeting an active review from another window.

Main-view and sidebar keys, including `DetailLastSidebarTab`, are still written for compatibility, but they do not restore navigation. Shared preference migration can still seed `DetailLastSidebarTab` from legacy `DetailLastTaskTab` values of `changes` or `task_column`; navigation no longer reads `DetailActivePanel`. Checkout and shell scopes still use `"home"`.

## Adding A Main View

1. Add the ID to `MainViewId` in `use-card-detail-layout.ts`.
2. Keep the main view transient; a new view normally should not change the initial Board selection.
3. Add a main-view `RailButton` in `DetailToolbar`.
4. Extend `useCardDetailLayout()` auto-coupling only if the new view has special task-selection behavior.
5. Render the view in `HomeView` for no-task context, in `TaskDetailMainContent` or a task-detail sub-surface for task context, or intentionally support only one context.
6. Keep navigation transient. If a new remembered layout preference is needed, add it through the existing shared UI-preference mapping and storage adapter rather than introducing browser-only persistence.
7. If the view needs repository scope, reuse the existing Git/Files scope and navigation seams before adding another surface-level state owner.

## Adding A Side Panel

1. Add the ID to `SidebarId` in `use-card-detail-layout.ts`.
2. Navigation is not restored on mount, so a new side panel needs no stored-value migration.
3. Add a side-panel `RailButton` in `DetailToolbar`.
4. Decide whether it is home-scoped, task-scoped, or global across both layouts.
5. Render global and home-scoped panels from the `App.tsx` side-panel area.
6. Render task-scoped panels from `TaskDetailSidePanelSurface`.
7. Update `isTaskSidePanelOpen` in `use-card-detail-view.ts` for task-scoped panels.
8. Update `lastSidebarTab` only for panels that should reopen automatically when a task is selected.

## Component Name Reference

| UI name | Primary component |
| --- | --- |
| Top Bar | `TopBar` / `ConnectedTopBar` |
| Sidebar Toolbar | `DetailToolbar` |
| Projects side panel | `ProjectNavigationPanel` |
| Tasks side panel | `ColumnContextPanel` |
| Commit side panel | `CommitPanel` |
| Activity side panel | `AllTasksPanel` |
| Board main view | `QuarterdeckBoard` |
| Task card | `BoardCard` |
| Files main view | `FilesView` |
| Git main view | `GitView` |
| Git history panel | `GitHistoryView` |
| Agent terminal | `AgentTerminalPanel` |
| Task terminal panel | `TaskTerminalDock` / `TaskDetailAuxiliaryTerminalSurface` |
| Shell terminal viewer | `ShellTerminalPanel` |
| Create task dialog | `TaskCreateDialog` |
| Settings dialog | `RuntimeSettingsDialog` |

## Validation

Follow [`../testing.md`](../testing.md). Start with the affected layout hook and component tests. Use the isolated packaged Agent Lab when navigation, persisted selection, cross-surface coupling, responsive layout, or a real runtime projection is part of the claim. Capture pixel evidence only for spacing, clipping, stacking, paint, or responsive behavior.
