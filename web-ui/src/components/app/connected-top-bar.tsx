import { isRuntimeTaskBaseRefResolved, sessionSummaryMatchesTask } from "@runtime-contract";
import { ArrowDown, ArrowUp, CircleArrowDown } from "lucide-react";
import { type ReactElement, useCallback } from "react";
import { BaseRefLabel } from "@/components/app/base-ref-label";
import { TopBar } from "@/components/app/top-bar";
import { topBarControlFillClass, topBarSyncClass } from "@/components/app/top-bar-control-styles";
import { BranchPillTrigger, BranchSelectorPopover } from "@/components/git/panels/branch-selector-popover";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { Tooltip } from "@/components/ui/tooltip";
import { applyTaskBaseRefSelectionToBoard } from "@/hooks/board/task-base-ref-sync";
import {
	isTopbarGitSyncDisabled,
	resolveTopbarGitSyncTaskScope,
	shouldShowHomeBranchTracking,
} from "@/hooks/git/git-actions";
import { useOpenProject } from "@/hooks/project";
import type { ProjectShortcutSelection, ProjectShortcutTarget } from "@/hooks/settings/shortcut-actions";
import { useTaskTerminalControl } from "@/hooks/terminal/task-terminal-control";
import { canCopyFullConversation, useCopyConversation } from "@/hooks/terminal/use-copy-conversation";
import { useBoardContext } from "@/providers/board-provider";
import { useDialogContext } from "@/providers/dialog-provider";
import { useGitContext } from "@/providers/git-provider";
import { useProjectNavigationContext } from "@/providers/project-provider";
import { useProjectRuntimeContext } from "@/providers/project-runtime-provider";
import { useSurfaceNavigationContext } from "@/providers/surface-navigation-provider";
import { useTerminalContext } from "@/providers/terminal-provider";
import type {
	PromptShortcut,
	RuntimeGitSyncAction,
	RuntimeGitSyncSummary,
	RuntimeProjectShortcut,
} from "@/runtime/types";
import type { ReviewTaskWorktreeSnapshot } from "@/types";

interface ConnectedTopBarProps {
	onBack: (() => void) | undefined;
	shortcutSelection: ProjectShortcutSelection;
	runningShortcutLabel: string | null;
	handleSelectShortcut: (id: string) => void;
	handleRunShortcut: (target: ProjectShortcutTarget) => Promise<void>;
	handleCreateShortcut: (shortcut: RuntimeProjectShortcut) => Promise<{ ok: boolean; message?: string }>;
	activePromptShortcut: PromptShortcut | null;
	isPromptShortcutRunning: boolean;
	runPromptShortcut: (taskId: string, shortcutLabel: string) => Promise<void>;
	selectPromptShortcutLabel: (label: string) => void;
	navbarProjectPath: string | undefined;
	openProjectPath: string | undefined;
	navbarProjectHint: string | undefined;
	navbarRuntimeHint: string | undefined;
	shouldHideProjectDependentTopBarActions: boolean;
	shouldShowProjectLoadingState: boolean;
	homeGitSummary: RuntimeGitSyncSummary | null;
	selectedTaskWorktreeSnapshot: ReviewTaskWorktreeSnapshot | null;
}

export function ConnectedTopBar({
	onBack,
	shortcutSelection,
	runningShortcutLabel,
	handleSelectShortcut,
	handleRunShortcut,
	handleCreateShortcut,
	activePromptShortcut,
	isPromptShortcutRunning,
	runPromptShortcut,
	selectPromptShortcutLabel,
	navbarProjectPath,
	openProjectPath,
	navbarProjectHint,
	navbarRuntimeHint,
	shouldHideProjectDependentTopBarActions,
	shouldShowProjectLoadingState,
	homeGitSummary,
	selectedTaskWorktreeSnapshot,
}: ConnectedTopBarProps): ReactElement {
	const projectNavigation = useProjectNavigationContext();
	const isProjectUnavailable = projectNavigation.currentProjectAvailability?.status === "unavailable";
	const projectRuntime = useProjectRuntimeContext();
	const { selectedCard, setBoard, sessions } = useBoardContext();
	const task = selectedCard?.card;
	const selectedSession = task ? sessions[task.id] : null;
	const baseRefTracking = {
		behindBaseCount: selectedTaskWorktreeSnapshot?.behindBaseCount,
		behindRemoteBaseCount: selectedTaskWorktreeSnapshot?.behindRemoteBaseCount,
	};
	const usageSession =
		task && selectedSession && sessionSummaryMatchesTask(task, selectedSession) ? selectedSession : null;
	const copyConversation = useCopyConversation(
		projectNavigation.currentProjectId,
		selectedCard?.card.id ?? null,
		selectedSession?.sessionInstanceId ?? null,
	);
	const git = useGitContext();
	const navigation = useSurfaceNavigationContext();
	const terminal = useTerminalContext();
	const taskTerminal = useTaskTerminalControl({
		mainView: navigation.mainView,
		projectId: projectNavigation.currentProjectId,
		task: task ?? null,
		panelOpen: terminal.isDetailTerminalOpen,
		openTerminalView: () => navigation.setMainView("terminal"),
		togglePanel: terminal.handleToggleDetailTerminal,
	});
	const dialog = useDialogContext();
	const selectedTaskHasBaseRef = selectedCard ? isRuntimeTaskBaseRefResolved(selectedCard.card) : false;
	const selectedTaskUsesSharedCheckout = selectedCard?.card.useWorktree === false;
	const showHomeBranchTracking = shouldShowHomeBranchTracking({
		selectedTaskId: selectedCard?.card.id ?? null,
		selectedTaskUsesSharedCheckout,
	});
	const isGitSyncDisabled = isTopbarGitSyncDisabled({
		runningGitAction: git.runningGitAction,
		selectedTaskId: selectedCard?.card.id ?? null,
		selectedTaskHasBaseRef,
		selectedTaskUsesSharedCheckout,
	});
	const topbarGitSyncTaskScope = resolveTopbarGitSyncTaskScope({
		selectedTaskId: selectedCard?.card.id ?? null,
		selectedTaskBaseRef: selectedCard?.card.baseRef ?? null,
		selectedTaskHasBaseRef,
	});
	const openProject = useOpenProject({
		currentProjectId: isProjectUnavailable ? null : projectNavigation.currentProjectId,
		projectPath: isProjectUnavailable ? undefined : openProjectPath,
		runtimePlatform: projectRuntime.runtimeProjectConfig?.runtimePlatform,
		hostIntegrationMode:
			projectRuntime.runtimeProjectConfig?.runtimeCapabilities.hostIntegrationMode ?? "unavailable",
	});

	const handleUpdateBaseRef = useCallback(
		(taskId: string, baseRef: string, pinned: boolean) => {
			setBoard((current) => {
				return applyTaskBaseRefSelectionToBoard(current, { taskId, baseRef, pinned });
			});
		},
		[setBoard],
	);

	const runTopbarGitSyncAction = useCallback(
		(action: RuntimeGitSyncAction, branch?: string | null) => {
			if (isGitSyncDisabled) {
				return;
			}
			void git.runGitAction(action, topbarGitSyncTaskScope, branch, {
				updateHomeSummary: selectedTaskUsesSharedCheckout,
			});
		},
		[git.runGitAction, isGitSyncDisabled, selectedTaskUsesSharedCheckout, topbarGitSyncTaskScope],
	);

	const sameBranch =
		selectedTaskHasBaseRef &&
		git.topbarBranchActions.currentBranch !== null &&
		git.topbarBranchActions.currentBranch === task?.baseRef;
	const baseSelector = task ? (
		<BaseRefLabel
			groupBranchesByFolder={projectRuntime.runtimeProjectConfig?.groupBranchesByFolder ?? false}
			card={task}
			{...baseRefTracking}
			branches={git.topbarBranchActions.branches}
			isLoadingBranches={git.topbarBranchActions.isLoadingBranches}
			requestBranches={git.topbarBranchActions.requestBranches}
			onBranchMenuSelect={sameBranch ? () => git.topbarBranchActions.setBranchPopoverOpen(false) : undefined}
			onUpdateBaseRef={handleUpdateBaseRef}
			pinnedBranches={projectRuntime.pinnedBranches}
		/>
	) : undefined;

	return (
		<TopBar
			onBack={onBack}
			projectPath={navbarProjectPath}
			isProjectPathLoading={shouldShowProjectLoadingState}
			projectHint={navbarProjectHint}
			runtimeHint={navbarRuntimeHint}
			selectedTaskId={selectedCard?.card.id ?? null}
			scopeType={selectedCard ? "task" : (git.fileBrowserResolvedScope?.type ?? "home")}
			taskTitle={selectedCard?.card.title ?? null}
			onToggleTerminal={
				projectNavigation.hasNoProjects || isProjectUnavailable || selectedCard?.column.id === "trash"
					? undefined
					: selectedCard
						? taskTerminal.toggle
						: terminal.handleToggleHomeTerminal
			}
			isTerminalOpen={selectedCard ? taskTerminal.visible : terminal.showHomeBottomTerminal}
			isTerminalLoading={!selectedCard && terminal.isHomeTerminalStarting}
			onOpenSettings={dialog.handleOpenSettings}
			onCopyConversation={
				canCopyFullConversation(selectedSession) && !shouldHideProjectDependentTopBarActions
					? () => {
							void copyConversation.copyConversation();
						}
					: undefined
			}
			isCopyingConversation={copyConversation.isCopying}
			taskUsage={
				task && projectNavigation.currentProjectId && !isProjectUnavailable
					? {
							projectId: projectNavigation.currentProjectId,
							taskId: task.id,
							taskCreatedAt: task.createdAt,
							sessionInstanceId:
								usageSession && usageSession.pid !== null ? (usageSession.sessionInstanceId ?? null) : null,
							agent: usageSession ? usageSession.agentId : (task.agentId ?? null),
							mainView: navigation.mainView,
						}
					: undefined
			}
			onOpenDiagnostics={dialog.diagnostics.openPanel}
			showDebugButton={dialog.debugModeEnabled}
			onOpenDebugDialog={dialog.debugModeEnabled ? dialog.handleOpenDebugDialog : undefined}
			shortcutProjectId={projectNavigation.currentProjectId}
			shortcutTaskCreatedAt={task?.createdAt}
			shortcuts={projectRuntime.shortcuts}
			shortcutSelection={shortcutSelection}
			onSelectShortcut={handleSelectShortcut}
			runningShortcutLabel={runningShortcutLabel}
			onRunShortcut={projectRuntime.runtimeProjectConfig ? handleRunShortcut : undefined}
			onCreateFirstShortcut={
				projectRuntime.runtimeProjectConfig?.projectConfigPath ? handleCreateShortcut : undefined
			}
			promptShortcuts={projectRuntime.runtimeProjectConfig?.promptShortcuts ?? []}
			activePromptShortcut={activePromptShortcut}
			onSelectPromptShortcutLabel={selectPromptShortcutLabel}
			isPromptShortcutRunning={isPromptShortcutRunning}
			onRunPromptShortcut={runPromptShortcut}
			onManagePromptShortcuts={() => dialog.setPromptShortcutEditorOpen(true)}
			openTargetOptions={openProject.openTargetOptions}
			selectedOpenTargetId={openProject.selectedOpenTargetId}
			onSelectOpenTarget={openProject.onSelectOpenTarget}
			onOpenProject={openProject.onOpenProject}
			canOpenProject={
				openProject.canOpenProject && !navbarProjectHint && Boolean(projectRuntime.runtimeProjectConfig)
			}
			isOpeningProject={openProject.isOpeningProject}
			hideProjectDependentActions={shouldHideProjectDependentTopBarActions}
			repositoryActions={
				git.topbarBranchLabel
					? {
							branch: (
								<BranchSelectorPopover
									groupBranchesByFolder={projectRuntime.runtimeProjectConfig?.groupBranchesByFolder ?? false}
									isOpen={git.topbarBranchActions.isBranchPopoverOpen}
									footer={sameBranch ? baseSelector : undefined}
									onOpenChange={git.topbarBranchActions.setBranchPopoverOpen}
									branches={git.topbarBranchActions.branches}
									currentBranch={git.topbarBranchActions.currentBranch}
									worktreeBranches={git.topbarBranchActions.worktreeBranches}
									onSelectBranchView={git.topbarBranchActions.handleSelectBranchView}
									onCheckoutBranch={git.topbarBranchActions.handleCheckoutBranch}
									onCompareWithBranch={(branch) => navigation.openGitCompare({ targetRef: branch })}
									onMergeBranch={git.topbarBranchActions.handleMergeBranch}
									onCreateBranch={git.topbarBranchActions.handleCreateBranchFrom}
									onDeleteBranch={git.topbarBranchActions.handleDeleteBranch}
									onRebaseBranch={git.topbarBranchActions.handleRebaseBranch}
									onRenameBranch={git.topbarBranchActions.handleRenameBranch}
									onResetToRef={git.topbarBranchActions.handleResetToRef}
									onPull={(branch) => {
										runTopbarGitSyncAction("pull", branch);
									}}
									onPush={(branch) => {
										runTopbarGitSyncAction("push", branch);
									}}
									pinnedBranches={projectRuntime.pinnedBranches}
									onTogglePinBranch={projectRuntime.handleTogglePinBranch}
									detachedWorktreeBaseRef={git.topbarDetachedWorktree?.baseRef}
									detachedWorktreeHeadCommit={git.topbarDetachedWorktree?.headCommit}
									trigger={
										// Reserve the compact branch width before sizing the title, then use spare space up to the full name.
										<BranchPillTrigger
											label={git.topbarBranchLabel}
											className={`${topBarControlFillClass} h-6 min-w-16 max-w-max grow shrink-0 basis-40 gap-[5px] rounded-md border-border! px-2 font-medium text-text-primary focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-border-focus [&>svg]:size-[13px] [&>svg]:text-top-bar-icon @max-[1000px]/top-bar:basis-26 @max-[1000px]/top-bar:gap-1 @max-[1000px]/top-bar:px-[3px] @max-[1000px]/top-bar:[&>svg:last-child]:hidden`}
											aheadCount={showHomeBranchTracking ? homeGitSummary?.aheadCount : undefined}
											behindCount={showHomeBranchTracking ? homeGitSummary?.behindCount : undefined}
											detachedWorktreeBaseRef={git.topbarDetachedWorktree?.baseRef}
											detachedWorktreeHeadCommit={git.topbarDetachedWorktree?.headCommit}
										/>
									}
								/>
							),
							baseRef: sameBranch ? undefined : baseSelector,
							sync: (
								<div className="flex shrink-0 items-center gap-0.5">
									<Tooltip side="bottom" content="Fetch latest refs from upstream">
										<Button
											variant="ghost"
											size="sm"
											className={topBarSyncClass}
											icon={
												git.runningGitAction === "fetch" ? (
													<Spinner size={12} />
												) : (
													<CircleArrowDown size={14} />
												)
											}
											onClick={() => {
												runTopbarGitSyncAction("fetch");
											}}
											disabled={isGitSyncDisabled}
											aria-label="Fetch from upstream"
										/>
									</Tooltip>
									<Tooltip side="bottom" content="Pull from upstream">
										<Button
											variant="ghost"
											size="sm"
											className={topBarSyncClass}
											icon={
												git.runningGitAction === "pull" ? <Spinner size={12} /> : <ArrowDown size={14} />
											}
											onClick={() => {
												runTopbarGitSyncAction("pull");
											}}
											disabled={isGitSyncDisabled}
											aria-label="Pull from upstream"
										/>
									</Tooltip>
									<Tooltip side="bottom" content="Push to upstream">
										<Button
											variant="ghost"
											size="sm"
											className={topBarSyncClass}
											icon={git.runningGitAction === "push" ? <Spinner size={12} /> : <ArrowUp size={14} />}
											onClick={() => {
												runTopbarGitSyncAction("push");
											}}
											disabled={isGitSyncDisabled}
											aria-label="Push to upstream"
										/>
									</Tooltip>
								</div>
							),
						}
					: undefined
			}
		/>
	);
}
