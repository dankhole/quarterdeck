# UI Layout Conventions

As-built reference for the browser UI shell: region names, main-view/sidebar state, render ownership, and the checklist for adding a new view or panel.

Read this before changing main views, sidebar panels, toolbar tabs, or task-detail layout routing.

## Region Names

Use these names consistently in specs, code comments, and conversation:

- **Top Bar**: horizontal bar across the top with project path, git state, shortcuts, terminal toggle, settings, and debug entry points.
- **Sidebar Toolbar**: 40px vertical icon strip rendered by `DetailToolbar`; main views are above the divider, side panels below it.
- **Side Panel**: resizable panel next to the toolbar. It can show Projects, Tasks, or Commit.
- **Main View**: large content area to the right of the side panel.
- **Home Terminal**: optional shell terminal at the bottom of the home layout.
- **Agent Terminal**: task-scoped agent terminal in the task detail layout.
- **Detail Terminal**: optional shell terminal at the bottom of the task detail layout.
- **Tasks**: compact board-column side panel rendered by `ColumnContextPanel`.

### Shell terminal lifetime

Home and Detail Terminals are runtime-owned manual shells, started lazily. Hiding or collapsing their panel, changing tasks/projects, and switching between the no-task layout and task detail release the browser viewer without stopping the backing PTY. Reopening attaches to the existing shell and restores bounded output. Browser reload/disconnect also preserves the process while the runtime remains alive.

The Top Bar toggle and panel’s X are **Hide shell** while the panel is open; **Terminate shell** stops the process, and **Restart terminal** waits for successful exit before starting a fresh shell. `useTerminalPanels` owns panel presentation and scoped user actions, not process lifetime. Expanding or resizing an open panel does not close it. Task cleanup and runtime shutdown still stop shells. Task-agent terminals retain their separate session and viewer lifecycle described in [Session and Terminal Lifecycle](./session-lifecycle.md).

## Mental Model

The toolbar exposes two independent selections:

```text
Inbox    \
Board     \
Terminal   > MainViewId: controls the large content area
Files     /
Git      /
---------
Projects \
Tasks     > SidebarId: controls the side panel
Commit   /
```

Main-view selection and side-panel selection are independent state values. They auto-couple only for a few UX defaults, described below.

Current IDs:

```ts
type MainViewId = "inbox" | "board" | "terminal" | "files" | "git";
type SidebarId = "projects" | "task_column" | "commit";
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

`App.tsx` consumes `useSurfaceNavigationContext()` and renders the toolbar, home side panel, home view, or task detail view. It should stay a composition surface, not the owner of new layout policy.

`InboxProvider` projects attention across projects for the rail and both Inbox surfaces. A window-local store holds one outstanding request, which `useTaskNavigation` advances from an Inbox row, Next Waiting Agent, or a desktop notification. It waits for fresh runtime state to be applied to the owning project's board; preloads and restored caches may display but cannot resolve a target. It checks that the task still exists and that its creation time matches when provided. A review request then waits up to three seconds for the selected task's worktree status. Explicit surface, project, or task navigation, a newer request, and runtime disconnect or freeze cancel the pending request.

Important files:

| File | Role |
| --- | --- |
| `web-ui/src/providers/surface-navigation-provider.tsx` | Public context for main view, sidebar, Git history, and file/compare navigation |
| `web-ui/src/resize/use-card-detail-layout.ts` | Main-view/sidebar state, auto-coupling, persistence |
| `web-ui/src/components/terminal/detail-toolbar.tsx` | Sidebar toolbar buttons and badges |
| `web-ui/src/App.tsx` | Top-level shell wiring and home side-panel rendering |
| `web-ui/src/components/app/home-view.tsx` | No-task main area: Inbox, Board, Files, Git, and home shell |
| `web-ui/src/components/task/card-detail-view.tsx` | Task-detail layout root |
| `web-ui/src/components/task/task-detail-side-panel.tsx` | Task side panel: Tasks or Commit |
| `web-ui/src/components/task/task-detail-main-content.tsx` | Task main-content router: Inbox, repository surface, or terminal surface |
| `web-ui/src/components/task/task-detail-repository-surface.tsx` | Task Files/Git surface |

## Render Ownership

```text
App.tsx
├─ DetailToolbar
├─ home side panel, only when no task is selected
│  ├─ CommitPanel when sidebar === "commit"
│  └─ ProjectNavigationPanel for other non-null home sidebars
├─ CardDetailView when a task is selected
│  ├─ TaskDetailSidePanelSurface
│  │  ├─ CommitPanel when sidebar === "commit"
│  │  └─ ColumnContextPanel when sidebar === "task_column"
│  └─ TaskDetailMainContent
│     ├─ InboxView when mainView === "inbox"
│     ├─ TaskDetailRepositorySurface when mainView is "files" or "git"
│     └─ TaskDetailTerminalSurface otherwise
└─ HomeView when no task is selected
   ├─ InboxView when mainView === "inbox", even without an available project
   ├─ GitView when mainView === "git"
   ├─ FilesView when mainView === "files"
   └─ QuarterdeckBoard otherwise
```

Key split:

- No task selected: `App.tsx` owns the side panel and `HomeView` owns main content.
- Task selected: `CardDetailView` owns task-scoped side panel and main content.

Do not route task-scoped panels through the home side-panel path; task panels usually need task identity, repository scope, session summary, or branch actions that are already assembled inside the task-detail path.

## Main Views

### Inbox

- Opens by default with the Projects side panel. The shared task classifier drives the live groups across projects: **Needs input** for waiting interactions, **Failed** for classifier failures (`publicStatus: "error"`, matching the Projects pills), and **Ready for review** for review-ready work. A non-zero exit that is review-ready stays in Ready for review with the exit code as a warning reason.
- **Seen** only clears the unread marker for the current review turn. Opening an admitted review request or choosing Mark seen moves it under the collapsed Seen section, without approving or moving the task. A new review turn is unread again.
- Opening the Inbox itself does not change project, task, or sidebar selection. It stays available without an available project.
- The rail badge is orange for input requests or failures, blue when only unread reviews need attention, and hidden when nothing needs attention.

### Board

- No-task layout: renders `QuarterdeckBoard` for the current project.
- Selecting Board deselects the current task and opens Projects.

The Board stacks In Progress and Review sections with responsive card grids. Trash is a visible, collapsed row that mounts its compact cards only when expanded. Create task stays above the project list in the Projects side panel and above the scrollable sections in the task sidebar. The Board has no separate header row. All Review cards share one list and open task detail; editing a saved prompt and starting an agent are explicit actions.

Rich cards show safe, compact Markdown previews from the existing session projection, bounded to 500 source characters and six visual lines (108px). Cards show a single preview without an expandable previous response; links are non-navigable text, images reduce to alt text without loading, embedded HTML is omitted, and previews add no interactive controls. Running progress takes precedence over the current final response, then the latest retained response, then the saved prompt. Preview rendering does not mount terminals or fetch transcripts. Inline replies use the existing task-input API with an exact session-instance fence; only a live, review-ready native agent can receive them. Approvals and busy agents keep drafts without sending. `BoardReplyDrafts` owns window-local drafts keyed by project, task, and creation time, surviving navigation and column changes without writing board state.

The Board grid uses dnd-kit with dedicated pointer/keyboard handles; the compact task sidebar retains its list drag implementation. Grid drops resolve task IDs back to the existing board/lifecycle intent path. Dragging a Review card does not launch an agent.

### Terminal

- Task-detail layout: shows the saved prompt and Start if there is no agent chat to attach to; otherwise shows the agent terminal with Resume chat for an established stopped session. Detail Terminal remains a separate, optional manual shell.
- Disabled in the toolbar when no task is selected.
- Deselecting a task while on Terminal returns to Board.

### Files

- Renders `FilesView` in home or task context.
- Includes its own scope bar, branch pill, file tree, and content viewer.
- Can browse home workspace, task worktree, or a read-only branch view depending on `useScopeContext()`.

### Git

- Renders `GitView` in home or task context.
- Includes its own changed-file tree and internal tabs: Uncommitted, Compare.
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

### Projects

- No-task layout: renders `ProjectNavigationPanel`.
- Task-detail layout: does not render a task side panel.

Named project groups are one level deep. Each project belongs to at most one group; Ungrouped appears last only when needed (and as a drop target during dragging). With no groups, the original flat list remains. The Projects plus menu offers Add project and New group; group menus offer add, rename, reorder, and removal. Removing a group moves its projects to Ungrouped without touching tasks or repositories.

`useProjectGroupNavigation` owns interaction state, reveal behavior, and drag coordination. `useProjectGroups` submits typed intent to `projects.organize`, with one pending mutation and a reversible optimistic projection. `project-groups.ts` owns pure grouping/drop projections. Group membership/order is runtime-owned global project-index metadata, independent of board state. Revision-checked writes use the index lock, and every project registration/removal preserves metadata and advances its revision. A coherent project list plus organization snapshot travels through the existing state stream; stale organization messages cannot roll back membership or resurrect removed project rows.

Collapse state is a shared preference scoped to the stable organization ID. Each open tab keeps its own view; the runtime-owned preference seeds later visits in desktop windows. Collapsing never changes selection or stops tasks. Collapsed headers show aggregate activity and indicate when they contain the current project. An explicit project switch reveals its row; background activity does not expand groups. Project and group menus provide keyboard alternatives to drag handles. Dropping on a collapsed header appends without expanding it.

### Tasks (`task_column`)

- Task-detail layout: renders `ColumnContextPanel`.
- Disabled in the toolbar when no task is selected.
- Stored as the last task-tied sidebar so task selection can reopen it.

### Commit

- No-task layout: renders `CommitPanel` for the repository.
- Task-detail layout: renders `CommitPanel` for the task worktree.
- Exempt from Files/Git auto-collapse so users can stage or commit while inspecting repository views.

## Auto-Coupling Rules

These are defaults, not locks. The user can override them unless the target surface cannot function.

| Trigger | Main view result | Sidebar result |
| --- | --- | --- |
| `setMainView("inbox")` | Inbox; selection is preserved | Unchanged |
| `setMainView("board")` | Board; deselects task | Projects |
| `setMainView("files")` or `"git"` | Files/Git; folder-only projects show Board instead of Git | Collapses sidebar unless it is Commit |
| `setMainView("terminal")` | Terminal | Restores sidebar that Files/Git auto-collapsed, when still applicable |
| Task selected while on Inbox or Board | Terminal | Tasks |
| Task selected while on Terminal/Files/Git | Unchanged | Unchanged |
| Task deselected while on Terminal | Board | Projects |
| Task deselected with Tasks open | Unchanged, except Terminal returns to Board | Projects |
| An explicit project switch starts | Board | Projects; Git history closes |
| Selected task’s project becomes unavailable while on Inbox | Inbox; deselects task | Projects |

Toolbar highlights are literal:

- `visualMainView = mainView`
- `visualSidebar = sidebar`

There is no hidden override layer. If the sidebar auto-collapses, the sidebar highlight becomes empty.

## Persistence

Layout state starts fresh at Inbox + Projects on mount. Persistent panel sizes and other remembered preferences use the runtime-owned UI preference store shared by desktop windows. Current navigation remains local. Legacy localStorage values seed missing shared preferences once a client connects; they never replace existing shared values or explicit resets.

The storage adapter maps remembered preference keys to the shared store; the enum name does not imply browser-local ownership. Relevant `LocalStorageKey` values:

| Key | Meaning |
| --- | --- |
| `DetailMainView` | Last written main view |
| `DetailSidebar` | Last written sidebar; empty string means collapsed |
| `DetailLastSidebarTab` | Last task-tied sidebar |
| `DetailSidePanelRatio` | Home/task side-panel width |
| `GitViewFileTreeRatio` | Git changed-file tree width |
| `DetailFileBrowserTreePanelRatio` | FilesView tree width |

The shared UI-preference `gitViews` map owns task-scoped Git tab and collapsed-directory choices. The old global `GitViewActiveTab` value is not restored because it cannot identify the task it belonged to. An open view keeps its own choices; saved state seeds later visits rather than retargeting an active review from another window.

Main-view and sidebar keys are still written, but navigation is not restored on mount. Legacy `DetailActivePanel` and `DetailLastTaskTab` remain supported by sidebar migration helpers in `use-card-detail-layout.ts`. `loadLastSidebarTab()` seeds the remembered task sidebar, including the old `changes` → `task_column` mapping. Checkout and shell scopes still use `"home"`.

## Adding A Main View

1. Add the ID to `MainViewId` in `use-card-detail-layout.ts`.
2. Keep the main view transient; a new view normally should not change the initial Inbox selection.
3. Add a `MainViewButton` in `DetailToolbar`.
4. Extend `useCardDetailLayout()` auto-coupling only if the new view has special task-selection behavior.
5. Render the view in `HomeView` for no-task context, in `TaskDetailMainContent` or a task-detail sub-surface for task context, or intentionally support only one context.
6. Keep navigation transient. If a new remembered layout preference is needed, add it through the existing shared UI-preference mapping and storage adapter rather than introducing browser-only persistence.
7. If the view needs repository scope, reuse the existing Git/Files scope and navigation seams before adding another surface-level state owner.

## Adding A Side Panel

1. Add the ID to `SidebarId` in `use-card-detail-layout.ts`.
2. Add migration handling in `loadSidebar()` / `loadLastSidebarTab()` if needed.
3. Add a `SidebarButton` in `DetailToolbar`.
4. Decide whether it is home-scoped, task-scoped, or valid in both contexts.
5. Render home-scoped panels from the `App.tsx` side-panel area.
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
| Inbox main view | `InboxView` |
| Board main view | `QuarterdeckBoard` |
| Task card | `BoardCard` |
| Files main view | `FilesView` |
| Git main view | `GitView` |
| Git history panel | `GitHistoryView` |
| Agent terminal | `AgentTerminalPanel` |
| Shell terminal | `ShellTerminalPanel` |
| Create task dialog | `TaskCreateDialog` |
| Settings dialog | `RuntimeSettingsDialog` |

## Validation

Follow [`../testing.md`](../testing.md). Start with the affected layout hook and component tests. Use Playwright or deterministic Agent Lab when navigation, persisted selection, cross-surface coupling, responsive layout, or a real runtime projection is part of the claim. Capture pixel evidence only for spacing, clipping, stacking, paint, or responsive behavior.
