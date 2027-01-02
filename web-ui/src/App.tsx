import { DesktopEnvironmentProvider } from "@/providers/desktop-environment-provider";
import { UiPreferencesBoundary } from "@/providers/ui-preferences-boundary";
// Main React composition root for the desktop renderer.
// Keep this file focused on wiring top-level hooks and surfaces together, and
// push runtime-specific orchestration down into hooks and service modules.

import { CONFIG_DEFAULTS } from "@runtime-config-defaults";
import type { WorkNotificationTarget } from "@runtime-contract";
import type { ReactElement, SetStateAction } from "react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { AllTasksPanel } from "@/components/all-tasks/all-tasks-panel";
import { AppDialogs, ConnectedTopBar, HomeView, ProjectNavigationPanel } from "@/components/app";
import { AppRuntimeBoundary } from "@/components/app/app-runtime-boundary";
import { deferSurface } from "@/components/app/deferred-surface";
import { SidebarProjectSwitcher } from "@/components/app/sidebar-project-switcher";
import { GitHistoryView } from "@/components/git/deferred-repository-views";
import { FileEditorDraftsDialog } from "@/components/git/file-editor-drafts-dialog";
import { CommitPanel } from "@/components/git/panels/commit-panel";
import { FileFinderOverlay } from "@/components/search/file-finder-overlay";
import { TextSearchOverlay } from "@/components/search/text-search-overlay";
import { CardDetailView, TaskInlineEditCard } from "@/components/task";
import { DetailToolbar } from "@/components/terminal";
import { Spinner } from "@/components/ui/spinner";
import { createInitialBoardData } from "@/data/board-data";
import { updateBrowserSnapshotContext } from "@/diagnostics";
import { useAppActionModels, useAppSideEffects, useHomeSidePanelResize, useNavbarState } from "@/hooks/app";
import { isTaskDestinationLoading } from "@/hooks/app/task-navigation";
import { createTaskNavigationStore, type TaskNavigationStore } from "@/hooks/app/task-navigation-store";
import { useAppTaskNavigation } from "@/hooks/app/use-app-task-navigation";
import { usePromptShortcuts } from "@/hooks/board";
import { useFileEditorDirtyUnloadGuard } from "@/hooks/git/use-file-editor-dirty-unload-guard";
import { useProjectUiState } from "@/hooks/project";
import type { ProjectBoardSessionsState } from "@/hooks/project/project-sync";
import { searchWorkspaceLabel } from "@/hooks/search/search-scope";
import { useSearchOverlay } from "@/hooks/search/use-search-overlay";
import { useShortcutActions } from "@/hooks/settings";
import { useTerminalConfigSync } from "@/hooks/terminal";
import { useWorkState, useWorkTaskLinks } from "@/hooks/work/work-queries";
import { describeLinkedWorkTask } from "@/hooks/work/work-task-label";
import { AllTasksProvider, useAllTasksContext } from "@/providers/all-tasks-provider";
import { BoardProvider, useBoardContext } from "@/providers/board-provider";
import { DialogProvider, useDialogContext } from "@/providers/dialog-provider";
import { GitProvider, useGitContext } from "@/providers/git-provider";
import { InteractionsProvider, useInteractionsContext } from "@/providers/interactions-provider";
import {
	ProjectProvider,
	useProjectNavigationContext,
	useProjectNotificationContext,
	useProjectRuntimeStreamContext,
	useProjectSyncContext,
} from "@/providers/project-provider";
import { useProjectRuntimeContext } from "@/providers/project-runtime-provider";
import { SurfaceNavigationProvider, useSurfaceNavigationContext } from "@/providers/surface-navigation-provider";
import { TaskEditorProvider, useTaskEditorContext } from "@/providers/task-editor-provider";
import { TerminalProvider, useTerminalContext } from "@/providers/terminal-provider";
import { LayoutCustomizationsProvider, useLayoutResetEffect } from "@/resize/layout-customizations";
import { ResizeHandle } from "@/resize/resize-handle";
import { sidePanelFlexBasis } from "@/resize/side-panel-width";
import type { RuntimeTaskSessionSummary } from "@/runtime/types";
import { CardActionsProvider } from "@/state/card-actions-context";
import {
	useHomeGitSummaryValue,
	useTaskRepositoryInfoValue,
	useTaskWorktreeSnapshotValue,
} from "@/stores/project-metadata-store";

const WorkView = deferSurface("Work", () => import("@/components/work/work-view").then((m) => m.WorkView));

/**
 * Bridge component that connects `useCardDetailLayout`'s reset callback to the
 * `LayoutCustomizationsProvider`. Must be rendered *inside* the provider tree so
 * `useLayoutResetEffect` can observe the `layoutResetNonce`.
 */
function LayoutResetBridge({ resetToDefaults }: { resetToDefaults: () => void }): null {
	useLayoutResetEffect(resetToDefaults);
	return null;
}

// ---------------------------------------------------------------------------
// AppContentProps — values AppContent needs that aren't in any context.
// ---------------------------------------------------------------------------

interface AppContentProps {
	searchOverlayResetRef: React.MutableRefObject<() => void>;
	taskNavigation: TaskNavigationStore;
}

// ---------------------------------------------------------------------------
// App — top-level shell: owns state atoms, renders the provider tree.
// ---------------------------------------------------------------------------

export default function App(): ReactElement {
	return (
		<UiPreferencesBoundary>
			<DesktopEnvironmentProvider>
				<AppInner />
			</DesktopEnvironmentProvider>
		</UiPreferencesBoundary>
	);
}

function AppInner(): ReactElement {
	useFileEditorDirtyUnloadGuard();

	const [projectBoardSessions, setProjectBoardSessionsState] = useState<ProjectBoardSessionsState>(() => ({
		board: createInitialBoardData(),
		sessions: {},
	}));
	const projectBoardSessionsRef = useRef(projectBoardSessions);
	const { board, sessions } = projectBoardSessions;

	const setProjectBoardSessions = useCallback((nextState: SetStateAction<ProjectBoardSessionsState>) => {
		const resolved = typeof nextState === "function" ? nextState(projectBoardSessionsRef.current) : nextState;
		// Keep the shared board+sessions ref in lockstep with queued React
		// state so authoritative project apply reads the latest local state
		// instead of stale render-time snapshots.
		projectBoardSessionsRef.current = resolved;
		setProjectBoardSessionsState(resolved);
	}, []);

	const setSessions = useCallback(
		(nextSessions: SetStateAction<Record<string, RuntimeTaskSessionSummary>>) => {
			setProjectBoardSessions((current) => ({
				...current,
				sessions: typeof nextSessions === "function" ? nextSessions(current.sessions) : nextSessions,
			}));
		},
		[setProjectBoardSessions],
	);

	const searchOverlayResetRef = useRef<() => void>(() => {});
	const [taskNavigation] = useState(createTaskNavigationStore);
	const handleProjectSwitchStart = useCallback(() => searchOverlayResetRef.current(), []);

	return (
		<ProjectProvider
			onProjectSwitchStart={handleProjectSwitchStart}
			cancelTaskNavigation={taskNavigation.cancel}
			projectBoardSessionsRef={projectBoardSessionsRef}
			setProjectBoardSessions={setProjectBoardSessions}
		>
			<FileEditorDraftsDialog />
			<AppRuntimeBoundary>
				<BoardProvider board={board} sessions={sessions} setSessions={setSessions} taskNavigation={taskNavigation}>
					<TaskEditorProvider>
						<SurfaceNavigationProvider taskNavigation={taskNavigation}>
							<GitProvider>
								<TerminalProvider>
									<InteractionsProvider>
										<DialogProvider>
											<AllTasksProvider>
												<AppContent
													searchOverlayResetRef={searchOverlayResetRef}
													taskNavigation={taskNavigation}
												/>
											</AllTasksProvider>
										</DialogProvider>
									</InteractionsProvider>
								</TerminalProvider>
							</GitProvider>
						</SurfaceNavigationProvider>
					</TaskEditorProvider>
				</BoardProvider>
			</AppRuntimeBoundary>
		</ProjectProvider>
	);
}

// ---------------------------------------------------------------------------
// AppContent — inner component: rendered inside the provider tree.
// Reads from the provider contexts, runs side-effect hooks, renders all JSX.
// ---------------------------------------------------------------------------

function AppContent({ searchOverlayResetRef, taskNavigation }: AppContentProps): ReactElement {
	const projectNavigation = useProjectNavigationContext();
	const isProjectUnavailable = projectNavigation.currentProjectAvailability?.status === "unavailable";
	const projectStream = useProjectRuntimeStreamContext();
	const projectSync = useProjectSyncContext();
	const projectNotifications = useProjectNotificationContext();
	const projectRuntime = useProjectRuntimeContext();
	const boardContext = useBoardContext();
	const taskEditorContext = useTaskEditorContext();
	const { selectedTaskId, selectedCard, pendingTaskDestination, sendTaskSessionInput, isAwaitingProjectSnapshot } =
		boardContext;
	const { taskEditor, createTaskBranchOptions, canStartEditedTask, canChangeEditedTaskBaseRef } = taskEditorContext;
	const git = useGitContext();
	const navigation = useSurfaceNavigationContext();
	const isLoadingTaskDestination =
		projectNavigation.isReturningToTaskSource ||
		isTaskDestinationLoading(pendingTaskDestination, {
			mainView: navigation.mainView,
			currentProjectId: projectNavigation.currentProjectId,
			authoritativeBoardProjectId: projectSync.authoritativeBoardProjectId,
			isProjectSwitching: projectNavigation.isProjectSwitching,
			selectedTask: selectedCard?.card ?? null,
		});
	const terminal = useTerminalContext();
	const interactions = useInteractionsContext();
	const dialog = useDialogContext();
	const { attentionCount, unreadReviewCount, hasUrgent, unreadReviewsByProject } = useAllTasksContext();
	// Work is global; a project switch may briefly clear the scoped config snapshot.
	const knownWorkEnabled = useRef(false);
	if (projectRuntime.runtimeProjectConfig) {
		knownWorkEnabled.current = projectRuntime.runtimeProjectConfig.workEnabled === true;
	}
	const work = useWorkState(knownWorkEnabled.current);
	const [workNotification, setWorkNotification] = useState<{
		sequence: number;
		target: WorkNotificationTarget;
	} | null>(null);
	const workTaskLinks = useWorkTaskLinks(
		projectNavigation.currentProjectId,
		work.state !== null &&
			!navigation.isTaskDestinationPending &&
			navigation.mainView === "board" &&
			navigation.sidebar !== "all_tasks" &&
			selectedCard === null &&
			projectSync.isDocumentVisible &&
			!projectNavigation.isProjectSwitching &&
			projectSync.boardProjectId === projectNavigation.currentProjectId &&
			boardContext.board.columns.some((column) => column.id !== "trash" && column.cards.length > 0),
	);
	useEffect(() => {
		if (
			navigation.mainView === "work" &&
			!navigation.isTaskDestinationPending &&
			!work.state &&
			projectRuntime.runtimeProjectConfig
		) {
			navigation.setMainView("board");
		}
		if (navigation.mainView !== "work") setWorkNotification(null);
	}, [
		navigation.mainView,
		navigation.isTaskDestinationPending,
		navigation.setMainView,
		work.state,
		projectRuntime.runtimeProjectConfig,
	]);

	useEffect(() => {
		updateBrowserSnapshotContext({ activeTaskId: selectedTaskId });
	}, [selectedTaskId]);

	// --- Store subscriptions + derived UI state ---

	const selectedTaskRepositoryInfo = useTaskRepositoryInfoValue(selectedCard?.card.id, selectedCard?.card.baseRef);
	const selectedTaskWorktreeSnapshot = useTaskWorktreeSnapshotValue(selectedCard?.card.id, selectedCard?.card.baseRef);
	const homeGitSummary = useHomeGitSummaryValue();

	const {
		displayedProjects,
		navigationProjectPath,
		shouldShowProjectLoadingState: shouldShowProjectUiLoadingState,
		isProjectListLoading,
		shouldUseNavigationPath,
	} = useProjectUiState({
		projects: projectNavigation.projects,
		navigationCurrentProjectId: projectNavigation.navigationCurrentProjectId,
		selectedTaskId,
		streamError: projectStream.streamError,
		isProjectSwitching: projectNavigation.isProjectSwitching,
		isInitialRuntimeLoad:
			!projectStream.hasReceivedSnapshot &&
			projectNavigation.currentProjectId === null &&
			projectNavigation.projects.length === 0 &&
			!projectStream.streamError,
		isAwaitingProjectSnapshot,
		isProjectMetadataPending: projectSync.isProjectMetadataPending,
		isServedFromBoardCache: projectSync.isServedFromBoardCache,
		hasReceivedSnapshot: projectStream.hasReceivedSnapshot,
	});

	const shouldShowProjectLoadingState =
		shouldShowProjectUiLoadingState ||
		(projectNavigation.isProjectSwitching && projectSync.boardProjectId !== projectNavigation.currentProjectId);

	// --- Search overlay state ---

	const {
		overlay: searchOverlay,
		toggleFileFinder,
		toggleTextSearch,
		openFileFinderFromTree,
		dismissSearch,
		selectSearchResult: handleSearchFileSelect,
	} = useSearchOverlay({
		projectId: projectNavigation.currentProjectId,
		selectedTaskId,
		taskCreatedAt: selectedCard?.card.createdAt,
		searchScope: navigation.activeFileSearchScope,
		isProjectUnavailable,
		isFilesViewActive: !navigation.isTaskDestinationPending && navigation.mainView === "files",
		navigateToFile: navigation.navigateToFile,
	});
	const handleToggleFileFinder = useCallback(() => {
		if (!navigation.isTaskDestinationPending && !taskNavigation.getPending()) toggleFileFinder();
	}, [navigation.isTaskDestinationPending, taskNavigation, toggleFileFinder]);
	const handleToggleTextSearch = useCallback(() => {
		if (!navigation.isTaskDestinationPending && !taskNavigation.getPending()) toggleTextSearch();
	}, [navigation.isTaskDestinationPending, taskNavigation, toggleTextSearch]);
	useLayoutEffect(() => {
		if (navigation.isTaskDestinationPending) dismissSearch();
	}, [dismissSearch, navigation.isTaskDestinationPending]);
	const searchProject = searchOverlay
		? projectNavigation.projects.find((project) => project.id === projectNavigation.currentProjectId)
		: undefined;
	const treeSearch = searchOverlay && "query" in searchOverlay ? searchOverlay : null;
	const searchProps = {
		projectId: projectNavigation.currentProjectId,
		searchScope: navigation.activeFileSearchScope,
		workspaceLabel: searchWorkspaceLabel(
			navigation.activeFileSearchScope,
			searchProject?.displayName ?? searchProject?.name,
			selectedCard?.card,
		),
	};

	useEffect(() => {
		searchOverlayResetRef.current = dismissSearch;
	}, [dismissSearch, searchOverlayResetRef]);

	// --- Side-effect hooks ---

	useTerminalConfigSync({
		terminalFontWeight: projectRuntime.terminalFontWeight,
	});
	useAppSideEffects({
		projectNavigation,
		projectStream,
		projectSync,
		board: boardContext,
		taskEditor: taskEditorContext,
		git,
		terminal,
		dialog,
	});

	const { shortcutSelection, runningShortcutLabel, handleSelectShortcut, handleRunShortcut, handleCreateShortcut } =
		useShortcutActions({
			currentProjectId: isProjectUnavailable ? null : projectNavigation.currentProjectId,
			selectedTaskId,
			selectedTaskCreatedAt: selectedCard?.card.createdAt ?? null,
			setMainView: navigation.setMainView,
			legacyShortcutLabel: projectRuntime.runtimeProjectConfig?.selectedShortcutLabel,
			shortcuts: projectRuntime.shortcuts,
			refreshRuntimeProjectConfig: projectRuntime.refreshRuntimeProjectConfig,
			prepareTerminalForShortcut: terminal.prepareTerminalForShortcut,
			runTaskShortcut: terminal.taskWorkspace.runShortcut,
		});

	const {
		activeShortcut: activePromptShortcut,
		isRunning: isPromptShortcutRunning,
		runPromptShortcut,
		selectShortcutLabel: selectPromptShortcutLabel,
		savePromptShortcuts,
	} = usePromptShortcuts({
		currentProjectId: isProjectUnavailable ? null : projectNavigation.currentProjectId,
		promptShortcuts: projectRuntime.runtimeProjectConfig?.promptShortcuts ?? [],
		refreshRuntimeConfig: projectRuntime.refreshRuntimeProjectConfig,
		sendTaskSessionInput,
	});

	const {
		stableCardActions,
		reactiveCardState,
		handleMainViewChange,
		handleCardSelectWithFocus,
		handleCardDoubleClick,
		handleBack,
		projectsBadgeColor,
		tasksBadgeColor,
		detailSession,
	} = useAppActionModels({
		taskNavigation,
		projectNavigation,
		projectNotifications,
		projectRuntime,
		board: boardContext,
		navigation,
		interactions,
	});

	const {
		isDesktopTransitionFrozen,
		handleOpenAllTasksEntry,
		handleRestartAllTasksEntry,
		handleOpenCreatedTask,
		handleOpenWorkTask,
	} = useAppTaskNavigation({
		taskNavigation,
		handleMainViewChange,
		handleToggleFileFinder,
		handleToggleTextSearch,
		onOpenWorkItem: (target) => {
			if (!work.state) return;
			setWorkNotification((previous) => ({ sequence: (previous?.sequence ?? 0) + 1, target }));
			navigation.setMainView("work");
		},
	});

	const { sidebarAreaRef, homeSidePanelPercent, handleHomeSidePanelSeparatorMouseDown } = useHomeSidePanelResize({
		sidePanelRatio: navigation.sidePanelRatio,
		setSidePanelRatio: navigation.setSidePanelRatio,
	});

	const {
		openProjectPath,
		navbarProjectPath,
		navbarProjectHint,
		navbarRuntimeHint,
		shouldHideProjectDependentTopBarActions,
	} = useNavbarState({
		selectedCard,
		selectedTaskRepositoryInfo,
		selectedTaskWorktreeSnapshot: selectedTaskWorktreeSnapshot,
		projectPath: projectSync.projectPath,
		shouldUseNavigationPath: shouldUseNavigationPath,
		navigationProjectPath: navigationProjectPath,
		runtimeProjectConfig: projectRuntime.runtimeProjectConfig,
		hasNoProjects: projectNavigation.hasNoProjects,
		isProjectSwitching: projectNavigation.isProjectSwitching,
		isAwaitingProjectSnapshot: isAwaitingProjectSnapshot,
		isProjectMetadataPending: projectSync.isProjectMetadataPending,
	});

	// Destructure taskEditor for JSX usage
	const {
		editingTaskId,
		editTaskPrompt,
		setEditTaskPrompt,
		editTaskImages,
		setEditTaskImages,
		editTaskBaseRef,
		setEditTaskBaseRef,
		handleOpenCreateTask: openCreateTask,
		handleCancelEditTask,
		handleSaveEditedTask,
		handleSaveAndStartEditedTask,
		handleOpenEditTask,
	} = taskEditor;

	const handleOpenCreateTask = useCallback(() => {
		taskNavigation.cancel();
		openCreateTask();
	}, [openCreateTask, taskNavigation]);

	const canCreateTaskFromAllTasks =
		projectStream.hasReceivedSnapshot &&
		projectNavigation.currentProjectId !== null &&
		!isProjectUnavailable &&
		!projectNavigation.isProjectSwitching &&
		!projectNavigation.isRuntimeDisconnected;

	const inlineTaskEditor =
		editingTaskId && !isProjectUnavailable ? (
			<TaskInlineEditCard
				prompt={editTaskPrompt}
				onPromptChange={setEditTaskPrompt}
				images={editTaskImages}
				onImagesChange={setEditTaskImages}
				onSave={handleSaveEditedTask}
				onSaveAndStart={canStartEditedTask ? handleSaveAndStartEditedTask : undefined}
				onCancel={handleCancelEditTask}
				projectId={projectNavigation.currentProjectId}
				branchRef={editTaskBaseRef}
				branchOptions={createTaskBranchOptions}
				onBranchRefChange={canChangeEditedTaskBaseRef ? setEditTaskBaseRef : undefined}
				groupBranchesByFolder={projectRuntime.runtimeProjectConfig?.groupBranchesByFolder ?? false}
				defaultBaseRef={projectRuntime.configDefaultBaseRef}
				idPrefix={`inline-edit-task-${editingTaskId}`}
			/>
		) : undefined;

	// Selecting a workspace is also a request for its Board, even without a project switch.
	const handleOpenProjectBoard = useCallback(
		(projectId: string) => {
			projectNavigation.handleSelectProject(projectId);
			navigation.closeGitHistory();
			handleMainViewChange("board");
		},
		[projectNavigation.handleSelectProject, navigation.closeGitHistory, handleMainViewChange],
	);

	const sidebarHeader = (
		<SidebarProjectSwitcher
			projects={displayedProjects}
			currentProjectId={projectNavigation.navigationCurrentProjectId}
			onSelectProject={handleOpenProjectBoard}
			loading={isProjectListLoading || projectNavigation.isProjectSwitching}
		/>
	);

	const topBar = (
		<ConnectedTopBar
			onBack={!isProjectUnavailable && selectedCard ? handleBack : undefined}
			shortcutSelection={shortcutSelection}
			runningShortcutLabel={runningShortcutLabel}
			handleSelectShortcut={handleSelectShortcut}
			handleRunShortcut={handleRunShortcut}
			handleCreateShortcut={handleCreateShortcut}
			activePromptShortcut={activePromptShortcut}
			isPromptShortcutRunning={isPromptShortcutRunning}
			runPromptShortcut={runPromptShortcut}
			selectPromptShortcutLabel={selectPromptShortcutLabel}
			navbarProjectPath={navbarProjectPath}
			openProjectPath={openProjectPath}
			navbarProjectHint={navbarProjectHint}
			navbarRuntimeHint={navbarRuntimeHint}
			shouldHideProjectDependentTopBarActions={
				shouldHideProjectDependentTopBarActions || isProjectUnavailable || isLoadingTaskDestination
			}
			shouldShowProjectLoadingState={shouldShowProjectLoadingState || isLoadingTaskDestination}
			homeGitSummary={homeGitSummary}
			selectedTaskWorktreeSnapshot={selectedTaskWorktreeSnapshot}
		/>
	);

	return (
		<CardActionsProvider stable={stableCardActions} reactive={reactiveCardState}>
			<LayoutCustomizationsProvider
				onResetBottomTerminalLayoutCustomizations={terminal.resetBottomTerminalLayoutCustomizations}
			>
				<LayoutResetBridge resetToDefaults={navigation.resetSurfaceNavigationToDefaults} />
				<div
					ref={sidebarAreaRef}
					aria-busy={isDesktopTransitionFrozen}
					className="kb-workspace flex h-[100svh] min-w-0 overflow-hidden"
				>
					{isDesktopTransitionFrozen ? (
						<div
							role="status"
							data-window-no-drag
							aria-live="polite"
							className="fixed inset-0 z-[1000] flex items-center justify-center bg-surface-0/70 text-text-primary"
						>
							Finishing the requested desktop action…
						</div>
					) : null}
					{/* Sidebar toolbar + side panel */}
					<>
						<DetailToolbar
							folderOnly={projectSync.projectGit?.folderOnly}
							projectUnavailable={isProjectUnavailable}
							activeMainView={navigation.visualMainView}
							activeSidebar={navigation.visualSidebar}
							onMainViewChange={(view) => {
								if (view === "work") {
									if (work.state) navigation.setMainView("work");
								} else handleMainViewChange(view);
							}}
							onSidebarChange={navigation.toggleSidebar}
							hasSelectedTask={selectedCard !== null}
							gitBadgeColor={
								selectedCard
									? (selectedTaskWorktreeSnapshot?.changedFiles ?? 0) > 0
										? "red"
										: (selectedTaskWorktreeSnapshot?.hasUnmergedChanges ?? false)
											? "blue"
											: undefined
									: (homeGitSummary?.changedFiles ?? 0) > 0
										? "red"
										: undefined
							}
							isBehindBase={
								selectedCard
									? (selectedTaskWorktreeSnapshot?.behindBaseCount ?? 0) > 0 ||
										(selectedTaskWorktreeSnapshot?.behindRemoteBaseCount ?? 0) > 0
									: false
							}
							projectsBadgeColor={projectsBadgeColor}
							tasksBadgeColor={selectedCard ? tasksBadgeColor : undefined}
							allTasksAttentionCount={attentionCount}
							allTasksUnreadReviewCount={unreadReviewCount}
							allTasksHasUrgent={hasUrgent}
							workNeedsYouCount={
								work.state
									? ((
											work.state.profiles.find(({ id }) => id === work.state?.activeProfileId) ??
											work.state.profiles[0]
										)?.needsYouCount ?? 0)
									: undefined
							}
						/>

						{navigation.sidebar === "all_tasks" ||
						navigation.sidebar === "projects" ||
						(!isLoadingTaskDestination && navigation.sidebar !== null && !selectedCard) ? (
							<>
								<div
									className="flex min-h-0 min-w-0 flex-col overflow-hidden bg-panel"
									style={{ flex: sidePanelFlexBasis(homeSidePanelPercent) }}
								>
									{sidebarHeader}
									{navigation.sidebar === "all_tasks" ? (
										<AllTasksPanel
											onCreateTask={canCreateTaskFromAllTasks ? handleOpenCreateTask : undefined}
											onOpenEntry={handleOpenAllTasksEntry}
											onRestartEntry={handleRestartAllTasksEntry}
										/>
									) : navigation.sidebar === "commit" && !isProjectUnavailable ? (
										<CommitPanel
											projectId={projectNavigation.currentProjectId ?? ""}
											taskId={null}
											baseRef={null}
											navigateToFile={navigation.navigateToFile}
										/>
									) : (
										<ProjectNavigationPanel
											onCreateTask={handleOpenCreateTask}
											projects={displayedProjects}
											isLoadingProjects={isProjectListLoading}
											currentProjectId={projectNavigation.navigationCurrentProjectId}
											removingProjectId={projectNavigation.removingProjectId}
											onSelectProject={handleOpenProjectBoard}
											onPreloadProject={projectNavigation.handlePreloadProject}
											onRemoveProject={projectNavigation.handleRemoveProject}
											organization={projectNavigation.organization}
											onOrganization={projectNavigation.applyOrganization}
											organizationDisabled={projectNavigation.isRuntimeDisconnected}
											onAddProject={(groupId) => {
												void projectNavigation.handleAddProject(groupId);
											}}
											needsInputByProject={projectNotifications.needsInputByProject}
											errorByProject={projectNotifications.errorByProject}
											unreadReviewsByProject={unreadReviewsByProject}
										/>
									)}
								</div>
								<ResizeHandle
									orientation="vertical"
									ariaLabel="Resize home side panel"
									onMouseDown={handleHomeSidePanelSeparatorMouseDown}
									className="z-10 [&>div:first-child]:bg-divider"
								/>
							</>
						) : null}
					</>

					{/* Both project home and task detail are scoped; neither owns the pending route. */}
					{isLoadingTaskDestination ? (
						<div className="flex min-w-0 flex-1 flex-col overflow-hidden">
							{topBar}
							<div
								role="status"
								aria-label={pendingTaskDestination?.target.taskId ? "Opening task" : "Loading project"}
								className="flex min-h-0 flex-1 items-center justify-center bg-surface-0"
							>
								<Spinner size={30} />
							</div>
						</div>
					) : !isProjectUnavailable && selectedCard && detailSession ? (
						<CardDetailView
							selection={selectedCard}
							currentProjectId={projectNavigation.currentProjectId}
							projectPath={projectSync.projectPath}
							sessionSummary={detailSession}
							layoutProps={{
								mainView: navigation.mainView,
								sidebar: navigation.sidebar,
								topBar,
								sidePanelRatio: navigation.sidePanelRatio,
								setSidePanelRatio: navigation.setSidePanelRatio,
							}}
							sidePanelProps={{
								sidebarHeader,
								navigateToFile: navigation.navigateToFile,
								onCardSelect: handleCardSelectWithFocus,
								onCardDoubleClick: handleCardDoubleClick,
								onCreateTask: handleOpenCreateTask,
								onClearTrash: interactions.handleOpenClearTrash,
								editingTaskId,
								inlineTaskEditor,
								onEditTask: (task) => {
									handleOpenEditTask(task, { preserveDetailSelection: true });
								},
							}}
							repositoryProps={{
								openFileFinderFromTree,
								gitHistoryPanel: navigation.isGitHistoryOpen ? (
									<GitHistoryView
										groupBranchesByFolder={
											projectRuntime.runtimeProjectConfig?.groupBranchesByFolder ?? false
										}
										projectId={projectNavigation.currentProjectId}
										gitHistory={git.gitHistory}
										onCreateBranch={git.fileBrowserBranchActions.handleCreateBranchFrom}
										onPullLatest={() => {
											void git.runGitAction("pull", git.gitHistoryTaskScope);
										}}
										onRebaseBranch={git.fileBrowserBranchActions.handleRebaseBranch}
										onRenameBranch={git.fileBrowserBranchActions.handleRenameBranch}
										onResetToRef={git.fileBrowserBranchActions.handleResetToRef}
										taskScope={git.gitHistoryTaskScope}
									/>
								) : undefined,
								pinnedBranches: projectRuntime.pinnedBranches,
								onTogglePinBranch: projectRuntime.handleTogglePinBranch,
								fileEditorAutosaveMode:
									projectRuntime.runtimeProjectConfig?.fileEditorAutosaveMode ??
									CONFIG_DEFAULTS.fileEditorAutosaveMode,
								onDeselectTask: handleBack,
							}}
							terminalProps={{
								workspace: terminal.taskWorkspace,
								bottomTerminalOpen: terminal.isDetailTerminalOpen,
								bottomTerminalTaskId: terminal.detailTerminalTaskId,
								bottomTerminalSummary: terminal.detailTerminalSummary,
								bottomTerminalSubtitle: terminal.detailTerminalSubtitle,
								projectRootPath: projectSync.projectPath,
								onBottomTerminalClose: terminal.closeDetailTerminal,
								onBottomTerminalTerminate: terminal.terminateDetailTerminal,
								bottomTerminalAgentCommand: projectRuntime.agentCommand,
								onBottomTerminalSendAgentCommand: terminal.handleSendAgentCommandToDetailTerminal,
								onBottomTerminalRestart: terminal.handleRestartDetailTerminal,
							}}
						/>
					) : (
						<HomeView
							topBar={topBar}
							openFileFinderFromTree={openFileFinderFromTree}
							onSelectTask={handleCardSelectWithFocus}
							shouldShowProjectLoadingState={shouldShowProjectLoadingState}
							editingTaskId={editingTaskId}
							inlineTaskEditor={inlineTaskEditor}
							handleOpenEditTask={handleOpenEditTask}
							homeGitSummary={homeGitSummary}
							activityBoard={
								<AllTasksPanel
									presentation="board"
									onOpenEntry={handleOpenAllTasksEntry}
									onRestartEntry={handleRestartAllTasksEntry}
								/>
							}
							workTaskLinks={workTaskLinks.links}
							workSurface={
								work.state && navigation.mainView === "work" ? (
									<WorkView
										key={workNotification?.sequence}
										initialTarget={workNotification?.target}
										state={work.state}
										onState={work.setData}
										onOpenSettings={(profileId) => dialog.handleOpenSettings("work", profileId)}
										currentProjectId={projectNavigation.currentProjectId}
										projects={projectNavigation.projects}
										onSelectProject={projectNavigation.handleSelectProject}
										onOpenTask={handleOpenWorkTask}
										taskLabel={(target) =>
											describeLinkedWorkTask(projectNotifications.notificationProjects, target)
										}
										onChanged={() => {
											void work.refetch();
										}}
									/>
								) : null
							}
						/>
					)}
					<AppDialogs savePromptShortcuts={savePromptShortcuts} onOpenCreatedTask={handleOpenCreatedTask} />
					{!isLoadingTaskDestination && searchOverlay?.kind === "file" && (
						<FileFinderOverlay
							{...searchProps}
							initialQuery={treeSearch?.query}
							opener={treeSearch?.opener}
							onSelect={handleSearchFileSelect}
							onDismiss={dismissSearch}
						/>
					)}
					{!isLoadingTaskDestination && searchOverlay?.kind === "text" && (
						<TextSearchOverlay {...searchProps} onSelect={handleSearchFileSelect} onDismiss={dismissSearch} />
					)}
				</div>
			</LayoutCustomizationsProvider>
		</CardActionsProvider>
	);
}
