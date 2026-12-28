import { useCallback, useEffect, useState } from "react";
import type { GitViewCompareNavigation } from "@/hooks/git/use-git-view-compare";
import type { MainViewId } from "@/resize/use-card-detail-layout";
import type { CodeNavigationLocation } from "@/runtime/types";

interface UseGitNavigationInput {
	/** Project and task creation identity, independent of the currently visible view. */
	scopeKey: string;
	isGitHistoryOpen: boolean;
	setMainView: (view: MainViewId, callbacks?: { setSelectedTaskId?: (id: string | null) => void }) => void;
	setSelectedTaskId: (id: string | null) => void;
}

export interface FileNavigation {
	targetView: "git" | "files";
	filePath: string;
	lineNumber?: number;
	/** Select and focus a file in the already-active Files view without changing the sidebar. */
	openInPlace?: boolean;
	/** LSP result in the live worktree, including files excluded from the tree. */
	codeLocation?: CodeNavigationLocation;
	codeTaskId?: string | null;
}

interface UseGitNavigationResult {
	pendingCompareNavigation: GitViewCompareNavigation | null;
	pendingFileNavigation: FileNavigation | null;
	openGitCompare: (navigation: GitViewCompareNavigation) => void;
	clearPendingCompareNavigation: () => void;
	navigateToFile: (nav: FileNavigation) => void;
	clearPendingFileNavigation: () => void;
	/** Stable callback that navigates to the git main view. Use for conflict handlers. */
	navigateToGitView: () => void;
}

function usePendingNavigation<T>(scopeKey: string) {
	const [request, setRequest] = useState<{ scopeKey: string; value: T } | null>(null);
	const enqueue = useCallback((value: T) => setRequest({ scopeKey, value }), [scopeKey]);
	const clear = useCallback((matches?: (value: T) => boolean) => {
		// Include requests queued earlier in the same render batch.
		setRequest((pending) => (pending && (!matches || matches(pending.value)) ? null : pending));
	}, []);

	// A deferred view can mount on the first render of another task. Discard stale requests
	// before its effects run, and don't replay them if the user later returns to the source.
	const current = request?.scopeKey === scopeKey ? request : null;
	if (current !== request) setRequest(null);
	return [current?.value ?? null, enqueue, clear] as const;
}

/**
 * Manages git view navigation: compare navigation, file navigation, and the
 * auto-switch effect that opens the git main view when git history is toggled on.
 */
export function useGitNavigation({
	scopeKey,
	isGitHistoryOpen,
	setMainView,
	setSelectedTaskId,
}: UseGitNavigationInput): UseGitNavigationResult {
	const [pendingCompareNavigation, enqueueCompare, clearPendingCompareNavigation] =
		usePendingNavigation<GitViewCompareNavigation>(scopeKey);
	const [pendingFileNavigation, enqueueFile, clearPendingFileNavigation] =
		usePendingNavigation<FileNavigation>(scopeKey);

	const navigateToGitView = useCallback(() => {
		setMainView("git", { setSelectedTaskId });
	}, [setMainView, setSelectedTaskId]);

	/** Navigate to the git view's Compare tab with pre-set branch parameters. */
	const openGitCompare = useCallback(
		(navigation: GitViewCompareNavigation) => {
			clearPendingFileNavigation((file) => file.targetView === "git");
			enqueueCompare(navigation);
			setMainView("git", { setSelectedTaskId });
		},
		[clearPendingFileNavigation, enqueueCompare, setMainView, setSelectedTaskId],
	);

	/** Select a file in the Git diff viewer or file browser, switching views unless it is already in place. */
	const navigateToFile = useCallback(
		(nav: FileNavigation) => {
			if (nav.targetView === "git") clearPendingCompareNavigation();
			enqueueFile(nav);
			if (nav.targetView !== "files" || !nav.openInPlace) setMainView(nav.targetView, { setSelectedTaskId });
		},
		[clearPendingCompareNavigation, enqueueFile, setMainView, setSelectedTaskId],
	);

	// Auto-switch to git main view when git history is toggled on from the branch status control.
	useEffect(() => {
		if (isGitHistoryOpen) {
			setMainView("git", { setSelectedTaskId });
		}
	}, [isGitHistoryOpen, setMainView, setSelectedTaskId]);

	return {
		pendingCompareNavigation,
		pendingFileNavigation,
		openGitCompare,
		clearPendingCompareNavigation,
		navigateToFile,
		clearPendingFileNavigation,
		navigateToGitView,
	};
}
