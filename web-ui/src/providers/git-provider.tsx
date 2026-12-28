import type { ReactNode } from "react";
import { createContext, useContext, useEffect, useMemo } from "react";

import type { UseGitHistoryDataResult } from "@/components/git/history/use-git-history-data";
import { type UseBranchActionsResult, useBranchActions } from "@/hooks/git/use-branch-actions";
import { type UseFileBrowserDataResult, useFileBrowserData } from "@/hooks/git/use-file-browser-data";
import { useGitActions } from "@/hooks/git/use-git-actions";
import { type ResolvedScope, type ScopeMode, useScopeContext } from "@/hooks/git/use-scope-context";
import { useBoardContext } from "@/providers/board-provider";
import { useProjectNavigationContext, useProjectSyncContext } from "@/providers/project-provider";
import { useProjectRuntimeContext } from "@/providers/project-runtime-provider";
import { useSurfaceNavigationContext } from "@/providers/surface-navigation-provider";
import type { RuntimeGitSyncAction } from "@/runtime/types";
import {
	useHomeGitSummaryValue,
	useTaskRepositoryInfoValue,
	useTaskWorktreeSnapshotValue,
} from "@/stores/project-metadata-store";
import { resolveDetachedTaskWorktreeDisplay } from "@/utils/task-base-ref-display";
import { resolveTaskGitState } from "@/utils/task-git-state";

// ---------------------------------------------------------------------------
// Context value — git actions, git history data, scope context, branch
// actions, and file browser data.
//
// The value is constructed by <GitProvider> and provided via
// <GitContext.Provider>. Child components read git state via useGitContext().
// ---------------------------------------------------------------------------

interface TaskGitActionLoadingState {
	commitSource: "card" | "agent" | null;
	prSource: "card" | "agent" | null;
}

export interface GitContextValue {
	// --- useGitActions ---
	runningGitAction: RuntimeGitSyncAction | null;
	gitActionError: {
		action: RuntimeGitSyncAction;
		message: string;
		output: string;
		dirtyTree?: boolean;
	} | null;
	gitActionErrorTitle: string;
	clearGitActionError: () => void;
	gitHistory: UseGitHistoryDataResult;
	gitHistoryTaskScope: { taskId: string; baseRef: string } | null;
	runGitAction: (
		action: RuntimeGitSyncAction,
		taskScope?: { taskId: string; baseRef: string } | null,
		branch?: string | null,
		options?: { updateHomeSummary?: boolean },
	) => Promise<void>;
	resetGitActionState: () => void;
	taskGitActionLoadingByTaskId: Record<string, TaskGitActionLoadingState>;
	onStashAndRetry: (() => void) | undefined;
	isStashAndRetryingPull: boolean;

	// --- Home file browser scope context ---
	fileBrowserScopeMode: ScopeMode;
	fileBrowserResolvedScope: ResolvedScope | null;
	fileBrowserSwitchToHome: () => void;
	fileBrowserReturnToContextual: () => void;
	fileBrowserSelectBranchView: (ref: string) => void;

	// --- Derived ---
	gitSyncTaskScope: { taskId: string; baseRef: string } | undefined;

	// --- useBranchActions (two instances) ---
	fileBrowserBranchActions: UseBranchActionsResult;
	topbarBranchActions: UseBranchActionsResult;
	topbarBranchLabel: string | null;
	topbarDetachedWorktree: { baseRef: string; headCommit: string | null } | null;

	// --- useFileBrowserData ---
	homeFileBrowserData: UseFileBrowserDataResult;
}

export const GitContext = createContext<GitContextValue | null>(null);

export function useGitContext(): GitContextValue {
	const ctx = useContext(GitContext);
	if (!ctx) {
		throw new Error("useGitContext must be used within a GitContext.Provider");
	}
	return ctx;
}

// ---------------------------------------------------------------------------
// GitProvider — calls all git-related hooks and provides the context value.
// ---------------------------------------------------------------------------

/** Noop for useBranchActions selectBranchView — the topbar pill uses checkout as its primary action. */
const topbarBranchViewNoop = (_ref: string) => {};

interface GitProviderProps {
	children: ReactNode;
}

export function GitProvider({ children }: GitProviderProps): ReactNode {
	const { currentProjectId, currentProjectAvailability } = useProjectNavigationContext();
	const isProjectUnavailable = currentProjectAvailability?.status === "unavailable";
	const availableProjectId = isProjectUnavailable ? null : currentProjectId;
	const { projectPath, refreshProjectState, projectGit } = useProjectSyncContext();
	const { runtimeProjectConfig } = useProjectRuntimeContext();

	const { board, selectedCard, sendTaskSessionInput, fetchTaskWorktreeInfo } = useBoardContext();
	const { isGitHistoryOpen, isTaskDestinationPending, mainView, navigateToGitView } = useSurfaceNavigationContext();

	// Store subscriptions — duplicate calls are cheap (useSyncExternalStore).
	const selectedTaskRepositoryInfo = useTaskRepositoryInfoValue(selectedCard?.card.id, selectedCard?.card.baseRef);
	const selectedTaskWorktreeSnapshot = useTaskWorktreeSnapshotValue(selectedCard?.card.id, selectedCard?.card.baseRef);
	const homeGitSummary = useHomeGitSummaryValue();
	const selectedTaskGitState = useMemo(
		() =>
			selectedCard
				? resolveTaskGitState({
						projectRootPath: projectPath,
						card: selectedCard.card,
						repositoryInfo: selectedTaskRepositoryInfo,
						worktreeSnapshot: selectedTaskWorktreeSnapshot,
						homeGitSummary,
					})
				: null,
		[selectedCard, projectPath, selectedTaskRepositoryInfo, selectedTaskWorktreeSnapshot, homeGitSummary],
	);

	// --- useScopeContext ---
	const {
		scopeMode: fileBrowserScopeMode,
		resolvedScope: fileBrowserResolvedScope,
		switchToHome: fileBrowserSwitchToHome,
		returnToContextual: fileBrowserReturnToContextual,
		selectBranchView: fileBrowserSelectBranchView,
	} = useScopeContext({
		selectedTaskId: null,
		selectedCard: null,
		currentProjectId,
	});

	useEffect(() => {
		if (projectGit?.folderOnly) fileBrowserReturnToContextual();
	}, [projectGit?.folderOnly, fileBrowserReturnToContextual]);

	// Don't retarget a previously requested refs query during task navigation.
	const branchActionsProjectId = isTaskDestinationPending || projectGit?.folderOnly ? null : availableProjectId;
	// --- useBranchActions (file browser) ---
	const fileBrowserBranchActions = useBranchActions({
		projectId: branchActionsProjectId,
		board,
		selectBranchView: fileBrowserSelectBranchView,
		homeGitSummary,
		onCheckoutSuccess: fileBrowserReturnToContextual,
		onConflictDetected: navigateToGitView,
	});

	// --- useBranchActions (topbar) ---
	const topbarBranchActions = useBranchActions({
		projectId: branchActionsProjectId,
		board,
		selectBranchView: topbarBranchViewNoop,
		homeGitSummary,
		taskBranch: selectedCard ? selectedTaskGitState?.branch : undefined,
		taskChangedFiles: selectedCard ? selectedTaskGitState?.changedFiles : undefined,
		taskId: selectedCard?.card.id ?? null,
		baseRef: selectedCard?.card.baseRef ?? null,
		onConflictDetected: navigateToGitView,
	});

	// --- topbarBranchLabel ---
	const topbarBranchLabel = useMemo(() => {
		if (projectGit?.folderOnly) return null;
		if (selectedCard) {
			return selectedTaskGitState?.branchLabel ?? null;
		}
		return homeGitSummary?.currentBranch ?? null;
	}, [selectedCard, selectedTaskGitState, homeGitSummary, projectGit?.folderOnly]);
	const topbarDetachedWorktree = useMemo(() => {
		if (!selectedCard || !selectedTaskGitState) {
			return null;
		}
		return resolveDetachedTaskWorktreeDisplay({
			isDetached: selectedTaskGitState.isDetached,
			isAssignedShared: selectedTaskGitState.identity.isAssignedShared,
			baseRef: selectedCard.card.baseRef,
			headCommit: selectedTaskGitState.identity.assignedHeadCommit,
		});
	}, [selectedCard, selectedTaskGitState]);

	// --- useFileBrowserData ---
	const homeFileBrowserData = useFileBrowserData({
		showGeneratedWorktrees: runtimeProjectConfig?.showGeneratedWorktrees,
		rootPath: isProjectUnavailable ? null : projectPath,
		projectId: availableProjectId,
		taskId: fileBrowserResolvedScope?.type === "task" ? fileBrowserResolvedScope.taskId : null,
		baseRef: fileBrowserResolvedScope?.type === "task" ? fileBrowserResolvedScope.baseRef : undefined,
		ref: fileBrowserResolvedScope?.type === "branch_view" ? fileBrowserResolvedScope.ref : undefined,
		enabled: !isTaskDestinationPending && !isProjectUnavailable && selectedCard === null && mainView === "files",
	});

	// --- useGitActions ---
	const {
		runningGitAction,
		gitActionError,
		gitActionErrorTitle,
		clearGitActionError,
		gitHistory,
		gitHistoryTaskScope,
		runGitAction,
		resetGitActionState,
		taskGitActionLoadingByTaskId,
		onStashAndRetry,
		isStashAndRetryingPull,
	} = useGitActions({
		currentProjectId: availableProjectId,
		board,
		selectedCard,
		runtimeProjectConfig,
		sendTaskSessionInput,
		fetchTaskWorktreeInfo,
		isGitHistoryOpen: !isProjectUnavailable && isGitHistoryOpen,
		refreshProjectState,
	});

	// --- gitSyncTaskScope ---
	const gitSyncTaskScope = useMemo(
		() => (selectedCard ? { taskId: selectedCard.card.id, baseRef: selectedCard.card.baseRef } : undefined),
		[selectedCard?.card.id, selectedCard?.card.baseRef],
	);

	// --- Context value ---
	const value = useMemo<GitContextValue>(
		() => ({
			runningGitAction,
			gitActionError,
			gitActionErrorTitle,
			clearGitActionError,
			gitHistory,
			gitHistoryTaskScope,
			runGitAction,
			resetGitActionState,
			taskGitActionLoadingByTaskId,
			onStashAndRetry,
			isStashAndRetryingPull,
			fileBrowserScopeMode,
			fileBrowserResolvedScope,
			fileBrowserSwitchToHome,
			fileBrowserReturnToContextual,
			fileBrowserSelectBranchView,
			gitSyncTaskScope,
			fileBrowserBranchActions,
			topbarBranchActions,
			topbarBranchLabel,
			topbarDetachedWorktree,
			homeFileBrowserData,
		}),
		[
			runningGitAction,
			gitActionError,
			gitActionErrorTitle,
			clearGitActionError,
			gitHistory,
			gitHistoryTaskScope,
			runGitAction,
			resetGitActionState,
			taskGitActionLoadingByTaskId,
			onStashAndRetry,
			isStashAndRetryingPull,
			fileBrowserScopeMode,
			fileBrowserResolvedScope,
			fileBrowserSwitchToHome,
			fileBrowserReturnToContextual,
			fileBrowserSelectBranchView,
			gitSyncTaskScope,
			fileBrowserBranchActions,
			topbarBranchActions,
			topbarBranchLabel,
			topbarDetachedWorktree,
			homeFileBrowserData,
		],
	);

	return <GitContext.Provider value={value}>{children}</GitContext.Provider>;
}
