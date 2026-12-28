import { CONFIG_DEFAULTS } from "@runtime-config-defaults";
import type { WorkTaskLinksResponse } from "@runtime-contract";
import { FolderOpen, FolderSearch, RefreshCw } from "lucide-react";
import { type ReactElement, type ReactNode, useEffect } from "react";
import { GitBranchStatusControl, GitChangeCount } from "@/components/app/git-branch-status-control";
import { QuarterdeckBoard } from "@/components/board/quarterdeck-board";
import { ConflictBanner } from "@/components/git/conflict-banner";
import { FilesView, GitHistoryView, GitView } from "@/components/git/deferred-repository-views";
import { BranchPillTrigger, BranchSelectorPopover } from "@/components/git/panels/branch-selector-popover";
import { ScopeBar } from "@/components/git/panels/scope-bar";
import { ShellTerminalPanel } from "@/components/terminal/shell-terminal-panel";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { WorkTaskLinksContext } from "@/components/work/work-task-indicator";
import { useGitViewPreload } from "@/hooks/git/use-git-view-preload";
import type { OpenFileFinderFromTree } from "@/hooks/search/use-search-overlay";
import { useBoardContext } from "@/providers/board-provider";
import { useGitContext } from "@/providers/git-provider";
import { useInteractionsContext } from "@/providers/interactions-provider";
import { useProjectManagementContext } from "@/providers/project-management-context";
import { useProjectNavigationContext, useProjectSyncContext } from "@/providers/project-provider";
import { useProjectRuntimeContext } from "@/providers/project-runtime-provider";
import { useSurfaceNavigationContext } from "@/providers/surface-navigation-provider";
import { useTerminalContext } from "@/providers/terminal-provider";
import { ResizableBottomPane } from "@/resize/resizable-bottom-pane";
import type { RuntimeGitSyncSummary } from "@/runtime/types";
import { TERMINAL_THEME_COLORS } from "@/terminal/theme-colors";
import type { BoardCard } from "@/types";

interface HomeViewProps {
	topBar: ReactNode;
	openFileFinderFromTree?: OpenFileFinderFromTree;
	onSelectTask: (taskId: string) => void;
	shouldShowProjectLoadingState: boolean;
	editingTaskId: string | null;
	inlineTaskEditor: ReactNode | undefined;
	handleOpenEditTask: (task: BoardCard, options?: { preserveDetailSelection?: boolean }) => void;
	homeGitSummary: RuntimeGitSyncSummary | null;
	activityBoard: ReactNode;
	workSurface?: ReactNode;
	workTaskLinks?: WorkTaskLinksResponse["links"] | null;
}

export function HomeView({
	topBar,
	openFileFinderFromTree,
	onSelectTask,
	shouldShowProjectLoadingState,
	editingTaskId,
	inlineTaskEditor,
	handleOpenEditTask,
	homeGitSummary,
	activityBoard,
	workSurface,
	workTaskLinks = null,
}: HomeViewProps): ReactElement {
	const projectNavigation = useProjectNavigationContext();
	const projectManagement = useProjectManagementContext();
	const isProjectUnavailable = projectNavigation.currentProjectAvailability?.status === "unavailable";
	const isCheckingAvailability = projectManagement.pendingProjectId === projectNavigation.currentProjectId;
	const areRecoveryActionsDisabled = isCheckingAvailability || projectNavigation.isRuntimeDisconnected;
	const { boardProjectId, authoritativeBoardProjectId, isDocumentVisible, projectPath, projectGit } =
		useProjectSyncContext();
	const hasRetainedBoard = boardProjectId === projectNavigation.currentProjectId;
	const projectRuntime = useProjectRuntimeContext();
	const { board, sessions, upsertSession, selectedTaskId } = useBoardContext();
	const git = useGitContext();
	const navigation = useSurfaceNavigationContext();
	const terminal = useTerminalContext();
	const interactions = useInteractionsContext();

	useEffect(() => {
		if (navigation.pendingFileNavigation?.codeLocation) git.fileBrowserReturnToContextual();
	}, [navigation.pendingFileNavigation, git.fileBrowserReturnToContextual]);

	useEffect(() => {
		navigation.setActiveFileSearchScope(git.homeFileBrowserData.searchScope);
	}, [git.homeFileBrowserData.searchScope, navigation.setActiveFileSearchScope]);

	const isWorkView = !!workSurface && navigation.mainView === "work";
	const isActivityBoard = navigation.mainView === "board" && navigation.sidebar === "all_tasks";
	// Both Board presentations can be usable. A retained preview alone is not live hydration.
	const readyForGit =
		navigation.mainView === "board" &&
		!navigation.isTaskDestinationPending &&
		selectedTaskId === null &&
		!shouldShowProjectLoadingState &&
		!projectNavigation.isProjectSwitching &&
		!projectNavigation.isRuntimeDisconnected &&
		!isProjectUnavailable &&
		isDocumentVisible &&
		authoritativeBoardProjectId === projectNavigation.currentProjectId &&
		projectGit &&
		!projectGit.folderOnly;
	useGitViewPreload(readyForGit ? projectNavigation.currentProjectId : null);

	return (
		<div className="flex flex-col flex-1 min-w-0 overflow-hidden">
			{topBar}
			{!isWorkView && !isProjectUnavailable && navigation.mainView !== "git" && (
				<ConflictBanner taskId={selectedTaskId} onNavigateToResolver={navigation.navigateToGitView} />
			)}
			<div className="flex flex-1 flex-col min-h-0 min-w-0 overflow-hidden">
				{isWorkView ? (
					workSurface
				) : shouldShowProjectLoadingState && !isProjectUnavailable && !isActivityBoard ? (
					<div className="flex flex-1 min-h-0 items-center justify-center bg-surface-0">
						<Spinner size={30} />
					</div>
				) : projectNavigation.hasNoProjects ? (
					<div className="flex flex-1 min-h-0 items-center justify-center bg-surface-0 p-6">
						<div className="flex flex-col items-center justify-center gap-3 text-text-tertiary">
							<FolderOpen size={48} strokeWidth={1} />
							<h3 className="text-sm font-ui text-text-primary">No projects yet</h3>
							<p className="text-[13px] text-readable-gray">Add a git repository to start using Quarterdeck.</p>
							<Button
								variant="primary"
								onClick={() => {
									void projectNavigation.handleAddProject();
								}}
							>
								Add Project
							</Button>
						</div>
					</div>
				) : (
					<div className="flex flex-1 flex-col min-h-0 min-w-0">
						{isProjectUnavailable ? (
							<section
								aria-label="Folder unavailable"
								className="flex flex-wrap items-center justify-between gap-3 border-b border-status-orange/30 bg-status-orange/10 px-5 py-4"
							>
								<div className="min-w-0">
									<h2 className="text-sm font-ui text-text-primary">Folder unavailable</h2>
									<p className="mt-1 text-sm text-readable-gray">
										Your saved tasks and session history are preserved. Locate the folder to continue working.
									</p>
									{projectPath ? (
										<p className="mt-1 break-all font-mono text-xs text-readable-gray">{projectPath}</p>
									) : null}
								</div>
								<div className="flex shrink-0 items-center gap-2">
									<Button
										icon={<FolderSearch size={14} />}
										disabled={areRecoveryActionsDisabled}
										onClick={() => {
											if (projectNavigation.currentProjectId)
												projectManagement.requestLocate(projectNavigation.currentProjectId);
										}}
									>
										Locate folder…
									</Button>
									<Button
										variant="ghost"
										icon={isCheckingAvailability ? <Spinner size={14} /> : <RefreshCw size={14} />}
										disabled={areRecoveryActionsDisabled}
										onClick={() => {
											if (projectNavigation.currentProjectId)
												void projectManagement.checkAvailability(projectNavigation.currentProjectId);
										}}
									>
										Check again
									</Button>
								</div>
							</section>
						) : null}
						<div className="flex flex-1 min-h-0 min-w-0">
							{isActivityBoard ? (
								activityBoard
							) : !isProjectUnavailable && navigation.mainView === "git" ? (
								<GitView
									groupBranchesByFolder={projectRuntime.runtimeProjectConfig?.groupBranchesByFolder ?? false}
									codeNavigationConfig={projectRuntime.runtimeProjectConfig}
									currentProjectId={projectNavigation.currentProjectId}
									selectedCard={null}
									projectPath={projectPath}
									homeGitSummary={homeGitSummary}
									board={board}
									pendingCompareNavigation={navigation.pendingCompareNavigation}
									onCompareNavigationConsumed={navigation.clearPendingCompareNavigation}
									pendingFileNavigation={navigation.pendingFileNavigation}
									onFileNavigationConsumed={navigation.clearPendingFileNavigation}
									navigateToFile={navigation.navigateToFile}
									pinnedBranches={projectRuntime.pinnedBranches}
									onTogglePinBranch={projectRuntime.handleTogglePinBranch}
									commitPanelOpen={navigation.sidebar === "commit"}
									onOpenHistory={navigation.openGitHistory}
									detachedCheckout={homeGitSummary?.currentBranch === null ? { label: "Detached HEAD" } : null}
									branchStatusSlot={
										homeGitSummary ? (
											<GitBranchStatusControl
												branchLabel={homeGitSummary.currentBranch ?? "detached HEAD"}
												changedFiles={homeGitSummary.changedFiles ?? 0}
												additions={homeGitSummary.additions ?? 0}
												deletions={homeGitSummary.deletions ?? 0}
												onToggleGitHistory={navigation.handleToggleGitHistory}
												isGitHistoryOpen={navigation.isGitHistoryOpen}
												showChangeSummary={false}
											/>
										) : undefined
									}
									changeSummarySlot={
										homeGitSummary ? (
											<GitChangeCount
												changedFiles={homeGitSummary.changedFiles ?? 0}
												additions={homeGitSummary.additions ?? 0}
												deletions={homeGitSummary.deletions ?? 0}
											/>
										) : undefined
									}
									onCloseHistory={navigation.isGitHistoryOpen ? navigation.closeGitHistory : undefined}
									gitHistoryPanel={
										navigation.isGitHistoryOpen ? (
											<GitHistoryView
												groupBranchesByFolder={
													projectRuntime.runtimeProjectConfig?.groupBranchesByFolder ?? false
												}
												projectId={projectNavigation.currentProjectId}
												gitHistory={git.gitHistory}
												onCheckoutBranch={git.fileBrowserBranchActions.handleCheckoutBranch}
												onCreateBranch={git.fileBrowserBranchActions.handleCreateBranchFrom}
												onPullLatest={() => {
													void git.runGitAction("pull");
												}}
												onRebaseBranch={git.fileBrowserBranchActions.handleRebaseBranch}
												onRenameBranch={git.fileBrowserBranchActions.handleRenameBranch}
												onResetToRef={git.fileBrowserBranchActions.handleResetToRef}
												taskScope={git.gitHistoryTaskScope}
											/>
										) : undefined
									}
								/>
							) : !isProjectUnavailable && navigation.mainView === "files" ? (
								<FilesView
									openFileFinderFromTree={openFileFinderFromTree}
									projectId={projectNavigation.currentProjectId}
									codeNavigationConfig={projectRuntime.runtimeProjectConfig}
									key={projectNavigation.currentProjectId ?? "no-project"}
									showScopeBar={!projectGit?.folderOnly && git.fileBrowserScopeMode !== "contextual"}
									scopeBar={
										<ScopeBar
											resolvedScope={git.fileBrowserResolvedScope}
											scopeMode={git.fileBrowserScopeMode}
											homeGitSummary={homeGitSummary}
											taskTitle={null}
											taskBranch={null}
											taskBaseRef={null}
											behindBaseCount={null}
											behindRemoteBaseCount={null}
											isDetachedHead={homeGitSummary?.currentBranch === null && homeGitSummary !== null}
											onSwitchToHome={git.fileBrowserSwitchToHome}
											onReturnToContextual={git.fileBrowserReturnToContextual}
											branchPillSlot={
												projectGit?.folderOnly ? undefined : (
													<BranchSelectorPopover
														groupBranchesByFolder={
															projectRuntime.runtimeProjectConfig?.groupBranchesByFolder ?? false
														}
														isOpen={git.fileBrowserBranchActions.isBranchPopoverOpen}
														onOpenChange={git.fileBrowserBranchActions.setBranchPopoverOpen}
														branches={git.fileBrowserBranchActions.branches}
														currentBranch={git.fileBrowserBranchActions.currentBranch}
														worktreeBranches={git.fileBrowserBranchActions.worktreeBranches}
														onSelectBranchView={git.fileBrowserBranchActions.handleSelectBranchView}
														onCheckoutBranch={git.fileBrowserBranchActions.handleCheckoutBranch}
														onCompareWithBranch={(branch) =>
															navigation.openGitCompare({ targetRef: branch })
														}
														onMergeBranch={git.fileBrowserBranchActions.handleMergeBranch}
														onCreateBranch={git.fileBrowserBranchActions.handleCreateBranchFrom}
														onDeleteBranch={git.fileBrowserBranchActions.handleDeleteBranch}
														onRebaseBranch={git.fileBrowserBranchActions.handleRebaseBranch}
														onRenameBranch={git.fileBrowserBranchActions.handleRenameBranch}
														onResetToRef={git.fileBrowserBranchActions.handleResetToRef}
														onPull={
															git.fileBrowserResolvedScope?.type !== "branch_view"
																? (branch) => {
																		void git.runGitAction("pull", null, branch);
																	}
																: undefined
														}
														onPush={
															git.fileBrowserResolvedScope?.type !== "branch_view"
																? (branch) => {
																		void git.runGitAction("push", null, branch);
																	}
																: undefined
														}
														pinnedBranches={projectRuntime.pinnedBranches}
														onTogglePinBranch={projectRuntime.handleTogglePinBranch}
														disableContextMenu
														trigger={
															<BranchPillTrigger
																label={
																	git.fileBrowserResolvedScope?.type === "branch_view"
																		? git.fileBrowserResolvedScope.ref
																		: (homeGitSummary?.currentBranch ?? "unknown")
																}
																aheadCount={
																	git.fileBrowserResolvedScope?.type === "branch_view"
																		? undefined
																		: homeGitSummary?.aheadCount
																}
																behindCount={
																	git.fileBrowserResolvedScope?.type === "branch_view"
																		? undefined
																		: homeGitSummary?.behindCount
																}
															/>
														}
													/>
												)
											}
											onCheckoutBrowsingBranch={
												git.fileBrowserResolvedScope?.type === "branch_view"
													? () =>
															git.fileBrowserBranchActions.handleCheckoutBranch(
																git.fileBrowserResolvedScope?.type === "branch_view"
																	? git.fileBrowserResolvedScope.ref
																	: "",
															)
													: undefined
											}
										/>
									}
									fileBrowserData={git.homeFileBrowserData}
									fileEditorAutosaveMode={
										projectRuntime.runtimeProjectConfig?.fileEditorAutosaveMode ??
										CONFIG_DEFAULTS.fileEditorAutosaveMode
									}
									rootPath={projectPath}
									pendingFileNavigation={navigation.pendingFileNavigation}
									onFileNavigationConsumed={navigation.clearPendingFileNavigation}
									scopeKey={`home-${projectNavigation.currentProjectId ?? "no-project"}`}
								/>
							) : isProjectUnavailable && !hasRetainedBoard ? (
								// Never render another project's board while this unavailable project's saved board loads.
								<div className="flex flex-1 min-h-0 items-center justify-center bg-surface-0">
									<Spinner size={30} />
								</div>
							) : (
								<WorkTaskLinksContext.Provider value={workTaskLinks}>
									<QuarterdeckBoard
										key={projectNavigation.currentProjectId}
										readOnly={isProjectUnavailable}
										data={board}
										taskSessions={sessions}
										onCardSelect={onSelectTask}
										onClearTrash={interactions.handleOpenClearTrash}
										editingTaskId={editingTaskId}
										inlineTaskEditor={inlineTaskEditor}
										onEditTask={handleOpenEditTask}
									/>
								</WorkTaskLinksContext.Provider>
							)}
						</div>
					</div>
				)}
				{!isProjectUnavailable &&
				!projectNavigation.hasNoProjects &&
				!shouldShowProjectLoadingState &&
				terminal.showHomeBottomTerminal ? (
					<ResizableBottomPane
						minHeight={200}
						initialHeight={terminal.homeTerminalPaneHeight}
						onHeightChange={terminal.setHomeTerminalPaneHeight}
						onCollapse={terminal.collapseHomeTerminal}
					>
						<div
							style={{
								display: "flex",
								flex: "1 1 0",
								minWidth: 0,
								paddingLeft: 12,
								paddingRight: 12,
							}}
						>
							<ShellTerminalPanel
								key={`home-shell-${terminal.homeTerminalTaskId}`}
								taskId={terminal.homeTerminalTaskId}
								projectId={projectNavigation.currentProjectId}
								summary={terminal.homeTerminalSummary}
								onSummary={upsertSession}
								autoFocus
								onClose={terminal.closeHomeTerminal}
								onTerminate={terminal.terminateHomeTerminal}
								headerTitle="Shell"
								headerSubtitle={terminal.homeTerminalSubtitle}
								panelBackgroundColor="var(--color-surface-1)"
								terminalBackgroundColor={TERMINAL_THEME_COLORS.surfaceRaised}
								cursorColor={TERMINAL_THEME_COLORS.textPrimary}
								launchCommand={projectRuntime.agentCommand}
								onLaunchCommand={terminal.handleSendAgentCommandToHomeTerminal}
								isExpanded={terminal.isHomeTerminalExpanded}
								onToggleExpand={terminal.handleToggleExpandHomeTerminal}
								onRestart={terminal.handleRestartHomeTerminal}
								onExit={terminal.handleShellExit}
							/>
						</div>
					</ResizableBottomPane>
				) : null}
			</div>
		</div>
	);
}
