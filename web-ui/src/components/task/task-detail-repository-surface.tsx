import { sessionSummaryMatchesTask } from "@runtime-contract";
import { Info, Pin } from "lucide-react";
import { type ReactNode, useLayoutEffect } from "react";
import { GitBranchStatusControl, GitChangeCount } from "@/components/app/git-branch-status-control";
import { FilesView, GitView } from "@/components/git/deferred-repository-views";
import { BranchPillTrigger, BranchSelectorPopover } from "@/components/git/panels/branch-selector-popover";
import { ScopeBar } from "@/components/git/panels/scope-bar";
import { TaskIntegrationPanel } from "@/components/integrations/task-integration-panel";
import type { TaskDetailRepositoryProps } from "@/components/task/task-detail-screen";
import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";
import { Tooltip } from "@/components/ui/tooltip";
import type { CardDetailViewLayoutState, CardDetailViewRepositoryState } from "@/hooks/board/use-card-detail-view";
import { type GitTerminalPin, registerGitTerminalPin } from "@/hooks/terminal/task-terminal-control";
import { taskWorkspaceScopeKey } from "@/hooks/terminal/task-workspace-tabs";
import { useBoardContext } from "@/providers/board-provider";
import { useProjectRuntimeContext } from "@/providers/project-runtime-provider";
import { TaskAgentContextProvider } from "@/providers/task-agent-context-provider";
import type { MainViewId } from "@/resize/use-card-detail-layout";
import type { RuntimeTaskSessionSummary } from "@/runtime/types";
import { getProjectPath } from "@/stores/project-metadata-store";
import { useClassicStyle } from "@/theme/classic-style";
import type { CardSelection } from "@/types";
import { type DetachedWorktreeDisplayState, resolveDetachedTaskWorktreeDisplay } from "@/utils/task-base-ref-display";
import { resolveTaskGitState } from "@/utils/task-git-state";

function TaskBranchStatus({
	branchLabel,
	changedFiles,
	additions,
	deletions,
	isGitHistoryOpen,
	onToggleGitHistory,
	detachedWorktree,
	showChangeSummary = true,
}: {
	branchLabel: string;
	changedFiles: number;
	additions: number;
	deletions: number;
	isGitHistoryOpen: boolean;
	onToggleGitHistory?: () => void;
	detachedWorktree: DetachedWorktreeDisplayState | null;
	showChangeSummary?: boolean;
}): React.ReactElement {
	return (
		<div className="flex min-w-0 items-center gap-1">
			<GitBranchStatusControl
				branchLabel={branchLabel}
				changedFiles={changedFiles}
				additions={additions}
				deletions={deletions}
				onToggleGitHistory={onToggleGitHistory}
				isGitHistoryOpen={isGitHistoryOpen}
				showChangeSummary={showChangeSummary}
			/>
			{detachedWorktree ? (
				<Tooltip content={detachedWorktree.tooltip} side="bottom">
					<span className="inline-flex items-center gap-1 text-xs text-readable-gray whitespace-nowrap ml-1">
						<Info size={11} className="text-text-tertiary" />
						<span>{detachedWorktree.label}</span>
					</span>
				</Tooltip>
			) : null}
		</div>
	);
}

interface TaskDetailRepositorySurfaceProps {
	detailLayout: CardDetailViewLayoutState;
	repositoryState: CardDetailViewRepositoryState;
	repositoryProps: TaskDetailRepositoryProps;
	selection: CardSelection;
	currentProjectId: string | null;
	sessionSummary: RuntimeTaskSessionSummary | null;
	mainView: Extract<MainViewId, "files" | "git">;
	terminalPin?: GitTerminalPin;
	commitPanelOpen?: boolean;
}

export function TaskDetailRepositorySurface({
	detailLayout,
	repositoryState,
	repositoryProps,
	selection,
	currentProjectId,
	sessionSummary,
	mainView,
	terminalPin,
	commitPanelOpen = false,
}: TaskDetailRepositorySurfaceProps): React.ReactElement {
	const classic = useClassicStyle();
	const { sendTaskSessionInput, setBoard } = useBoardContext();
	const { runtimeProjectConfig } = useProjectRuntimeContext();
	const browsingBranchRef =
		repositoryState.taskResolvedScope?.type === "branch_view" ? repositoryState.taskResolvedScope.ref : null;
	const checkoutBrowsingBranch = browsingBranchRef
		? () => repositoryState.taskBranchActions.handleCheckoutBranch(browsingBranchRef)
		: undefined;
	const projectPath = getProjectPath();
	const currentSummary =
		sessionSummary && sessionSummaryMatchesTask(selection.card, sessionSummary) ? sessionSummary : null;
	const taskGitState = resolveTaskGitState({
		projectRootPath: projectPath,
		card: selection.card,
		repositoryInfo: repositoryState.taskRepositoryInfo,
		worktreeSnapshot: repositoryState.taskWorktreeSnapshot,
		homeGitSummary: repositoryState.homeGitSummary,
		sessionSummary: currentSummary,
	});
	const taskIdentity = taskGitState.identity;
	const detachedWorktree = resolveDetachedTaskWorktreeDisplay({
		isDetached: taskGitState.isDetached,
		isAssignedShared: taskIdentity.isAssignedShared,
		baseRef: selection.card.baseRef,
		headCommit: taskIdentity.assignedHeadCommit,
	});
	const isDetachedTaskWorktree = detachedWorktree !== null;
	const showDetachedPillHint = detachedWorktree !== null && repositoryState.taskResolvedScope?.type !== "branch_view";

	const pinScope = currentProjectId
		? taskWorkspaceScopeKey(currentProjectId, selection.card.id, selection.card.createdAt)
		: null;
	useLayoutEffect(() => {
		if (mainView !== "git" || !terminalPin || !pinScope) return;
		return registerGitTerminalPin(pinScope, terminalPin);
	}, [mainView, pinScope, terminalPin]);
	const terminalPinControl: ReactNode = terminalPin ? (
		<Tooltip content={terminalPin.pinned ? "Hide pinned terminal" : "Pin the selected terminal in Git"}>
			<Button
				variant="ghost"
				size="sm"
				icon={<Pin size={14} aria-hidden />}
				className={cn(
					"shrink-0",
					!classic && "@max-[800px]/git-view:w-7 @max-[800px]/git-view:px-0",
					terminalPin.pinned && "bg-surface-3 text-text-primary",
				)}
				aria-label="Pin terminal in Git"
				aria-pressed={terminalPin.pinned}
				aria-controls={terminalPin.pinned ? terminalPin.paneId : undefined}
				onClick={terminalPin.onToggle}
			>
				{classic ? "Terminal" : <span className="@max-[800px]/git-view:hidden">Terminal</span>}
			</Button>
		</Tooltip>
	) : null;

	const content = (
		<div ref={detailLayout.mainRowRef} className="flex min-h-0 min-w-0 flex-1 overflow-hidden">
			{mainView === "git" ? (
				<div className="flex min-h-0 min-w-0 flex-1 flex-col">
					<GitView
						commitPanelOpen={commitPanelOpen}
						taskLinks={
							currentProjectId && selection.column.id !== "trash"
								? (renderLayout) => (
										<TaskIntegrationPanel
											key={JSON.stringify([currentProjectId, selection.card.id, selection.card.createdAt])}
											projectId={currentProjectId}
											card={selection.card}
											localWorktree={repositoryState.taskWorktreeSnapshot}
											setBoard={setBoard}
											renderLayout={renderLayout}
										/>
									)
								: undefined
						}
						groupBranchesByFolder={runtimeProjectConfig?.groupBranchesByFolder ?? false}
						codeNavigationConfig={runtimeProjectConfig}
						currentProjectId={currentProjectId}
						selectedCard={selection}
						projectPath={projectPath}
						homeGitSummary={repositoryState.homeGitSummary}
						board={repositoryState.board}
						pendingCompareNavigation={repositoryState.pendingCompareNavigation}
						onCompareNavigationConsumed={repositoryState.onCompareNavigationConsumed}
						pendingFileNavigation={repositoryState.pendingFileNavigation}
						onFileNavigationConsumed={repositoryState.onFileNavigationConsumed}
						navigateToFile={repositoryState.navigateToFile}
						onOpenHistory={repositoryState.onToggleGitHistory}
						detachedCheckout={detachedWorktree ?? (taskGitState.isDetached ? { label: "Detached HEAD" } : null)}
						branchStatusSlot={
							taskGitState.hasRepositoryMetadata ? (
								<TaskBranchStatus
									branchLabel={taskGitState.branchLabel ?? "initializing"}
									changedFiles={taskGitState.changedFiles}
									additions={taskGitState.additions}
									deletions={taskGitState.deletions}
									isGitHistoryOpen={repositoryState.isGitHistoryOpen}
									onToggleGitHistory={repositoryState.onToggleGitHistory}
									detachedWorktree={detachedWorktree}
									showChangeSummary={false}
								/>
							) : undefined
						}
						changeSummarySlot={
							taskGitState.hasRepositoryMetadata ? (
								<GitChangeCount
									changedFiles={taskGitState.changedFiles}
									additions={taskGitState.additions}
									deletions={taskGitState.deletions}
								/>
							) : undefined
						}
						onCloseHistory={repositoryState.isGitHistoryOpen ? repositoryState.onToggleGitHistory : undefined}
						gitHistoryPanel={repositoryProps.gitHistoryPanel}
						workspaceAction={terminalPinControl}
						pinnedBranches={repositoryProps.pinnedBranches}
						onTogglePinBranch={repositoryProps.onTogglePinBranch}
						onSendToTerminal={repositoryState.handleSendToTerminal}
					/>
				</div>
			) : (
				<FilesView
					projectId={currentProjectId}
					openFileFinderFromTree={repositoryProps.openFileFinderFromTree}
					codeNavigationConfig={runtimeProjectConfig}
					key={`${selection.card.id}-${repositoryState.taskScopeMode}`}
					showScopeBar={!repositoryState.folderOnly && repositoryState.taskScopeMode !== "contextual"}
					scopeBar={
						<ScopeBar
							resolvedScope={repositoryState.taskResolvedScope}
							scopeMode={repositoryState.taskScopeMode}
							homeGitSummary={repositoryState.homeGitSummary}
							taskTitle={selection.card.title}
							taskBranch={taskGitState.branch}
							taskBaseRef={selection.card.baseRef}
							behindBaseCount={taskGitState.behindBaseCount}
							behindRemoteBaseCount={taskGitState.behindRemoteBaseCount}
							isDetachedHead={
								repositoryState.homeGitSummary !== null && repositoryState.homeGitSummary.currentBranch === null
							}
							taskIsDetached={isDetachedTaskWorktree}
							onSwitchToHome={repositoryProps.onDeselectTask}
							onReturnToContextual={repositoryState.taskReturnToContextual}
							branchPillSlot={
								repositoryState.pillBranchLabel ? (
									<BranchSelectorPopover
										groupBranchesByFolder={runtimeProjectConfig?.groupBranchesByFolder ?? false}
										isOpen={repositoryState.taskBranchActions.isBranchPopoverOpen}
										onOpenChange={repositoryState.taskBranchActions.setBranchPopoverOpen}
										branches={repositoryState.taskBranchActions.branches}
										currentBranch={repositoryState.taskBranchActions.currentBranch}
										worktreeBranches={repositoryState.taskBranchActions.worktreeBranches}
										onSelectBranchView={repositoryState.taskBranchActions.handleSelectBranchView}
										onCheckoutBranch={repositoryState.taskBranchActions.handleCheckoutBranch}
										onCompareWithBranch={(branch) => repositoryState.onOpenGitCompare({ targetRef: branch })}
										onMergeBranch={repositoryState.taskBranchActions.handleMergeBranch}
										onCreateBranch={repositoryState.taskBranchActions.handleCreateBranchFrom}
										onDeleteBranch={repositoryState.taskBranchActions.handleDeleteBranch}
										onPull={(branch) => {
											void repositoryState.runGitAction(
												"pull",
												{ taskId: selection.card.id, baseRef: selection.card.baseRef },
												branch,
											);
										}}
										onPush={(branch) => {
											void repositoryState.runGitAction(
												"push",
												{ taskId: selection.card.id, baseRef: selection.card.baseRef },
												branch,
											);
										}}
										pinnedBranches={repositoryProps.pinnedBranches}
										onTogglePinBranch={repositoryProps.onTogglePinBranch}
										detachedWorktreeBaseRef={detachedWorktree?.baseRef}
										detachedWorktreeHeadCommit={detachedWorktree?.headCommit}
										trigger={
											<BranchPillTrigger
												label={repositoryState.pillBranchLabel}
												detachedWorktreeBaseRef={
													showDetachedPillHint ? detachedWorktree.baseRef : undefined
												}
												detachedWorktreeHeadCommit={
													showDetachedPillHint ? detachedWorktree.headCommit : undefined
												}
											/>
										}
									/>
								) : undefined
							}
							onCheckoutBrowsingBranch={checkoutBrowsingBranch}
						/>
					}
					fileBrowserData={repositoryState.fileBrowserData}
					fileEditorAutosaveMode={repositoryProps.fileEditorAutosaveMode}
					rootPath={taskIdentity.assignedPath ?? undefined}
					pendingFileNavigation={repositoryState.pendingFileNavigation}
					onFileNavigationConsumed={repositoryState.onFileNavigationConsumed}
					scopeKey={`${selection.card.id}-${repositoryState.taskScopeMode}`}
				/>
			)}
		</div>
	);
	const hasCheckout = taskIdentity.assignedPath !== null && repositoryState.taskRepositoryInfo?.exists !== false;
	if (!currentProjectId || selection.column.id === "trash" || !hasCheckout) return content;
	return (
		<TaskAgentContextProvider
			projectId={currentProjectId}
			taskId={selection.card.id}
			taskCreatedAt={selection.card.createdAt}
			taskTitle={selection.card.title}
			summary={currentSummary}
			source={
				browsingBranchRef
					? `Branch/ref ${browsingBranchRef}`
					: repositoryState.taskResolvedScope?.type === "home"
						? "Home worktree"
						: "Task worktree"
			}
			sendInput={sendTaskSessionInput}
		>
			{content}
		</TaskAgentContextProvider>
	);
}
