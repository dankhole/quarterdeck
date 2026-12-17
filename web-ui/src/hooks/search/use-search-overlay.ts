import { useCallback, useEffect, useState } from "react";
import type { FileNavigation } from "@/hooks/git/use-git-navigation";
import type { WorkdirSearchScope } from "./search-scope";

export type OpenFileFinderFromTree = (request: {
	projectId: string;
	searchScope: WorkdirSearchScope;
	query: string;
	opener: HTMLButtonElement;
}) => void;

type SearchOverlay =
	| { kind: "text" }
	| { kind: "file" }
	| { kind: "file"; scopeKey: string; query: string; opener: HTMLButtonElement };

interface UseSearchOverlayResult {
	overlay: SearchOverlay | null;
	toggleFileFinder: () => void;
	toggleTextSearch: () => void;
	openFileFinderFromTree: OpenFileFinderFromTree;
	dismissSearch: () => void;
	selectSearchResult: (filePath: string, lineNumber?: number) => void;
}

function scopeKey(projectId: string | null, taskKey: string, scope: WorkdirSearchScope): string {
	return JSON.stringify([projectId, taskKey, scope.taskId, scope.baseRef, scope.ref]);
}

export function useSearchOverlay({
	projectId,
	selectedTaskId,
	taskCreatedAt,
	searchScope,
	isProjectUnavailable,
	isFilesViewActive,
	navigateToFile,
}: {
	projectId: string | null;
	selectedTaskId: string | null;
	taskCreatedAt: number | undefined;
	searchScope: WorkdirSearchScope;
	isProjectUnavailable: boolean;
	isFilesViewActive: boolean;
	navigateToFile: (navigation: FileNavigation) => void;
}): UseSearchOverlayResult {
	const [overlay, setOverlay] = useState<SearchOverlay | null>(null);
	const taskKey = JSON.stringify([selectedTaskId, taskCreatedAt]);
	const activeScopeKey = scopeKey(projectId, taskKey, searchScope);
	// A query handed off by Files belongs to that exact workspace. Never replay it in another one.
	const isOutsideScope = overlay !== null && "scopeKey" in overlay && overlay.scopeKey !== activeScopeKey;
	const dismissSearch = useCallback(() => setOverlay(null), []);

	useEffect(() => {
		if (isProjectUnavailable || isOutsideScope) dismissSearch();
	}, [dismissSearch, isProjectUnavailable, isOutsideScope]);

	const toggleFileFinder = useCallback(() => {
		if (!isProjectUnavailable) setOverlay((current) => (current?.kind === "file" ? null : { kind: "file" }));
	}, [isProjectUnavailable]);
	const toggleTextSearch = useCallback(() => {
		if (!isProjectUnavailable) setOverlay((current) => (current?.kind === "text" ? null : { kind: "text" }));
	}, [isProjectUnavailable]);
	const openFileFinderFromTree = useCallback<OpenFileFinderFromTree>(
		({ projectId, searchScope, query, opener }) => {
			if (isProjectUnavailable || !query.trim()) return;
			const requestedScopeKey = scopeKey(projectId, taskKey, searchScope);
			if (requestedScopeKey !== activeScopeKey) return;
			setOverlay({ kind: "file", scopeKey: requestedScopeKey, query, opener });
		},
		[activeScopeKey, isProjectUnavailable, taskKey],
	);

	const selectSearchResult = useCallback(
		(filePath: string, lineNumber?: number) => {
			if (isProjectUnavailable || isOutsideScope) return;
			dismissSearch();
			const openInPlace = isFilesViewActive && overlay !== null && "scopeKey" in overlay;
			navigateToFile({ targetView: "files", filePath, lineNumber, ...(openInPlace ? { openInPlace: true } : {}) });
		},
		[dismissSearch, isFilesViewActive, isOutsideScope, isProjectUnavailable, navigateToFile, overlay],
	);

	return {
		overlay: isProjectUnavailable || isOutsideScope ? null : overlay,
		toggleFileFinder,
		toggleTextSearch,
		openFileFinderFromTree,
		dismissSearch,
		selectSearchResult,
	};
}
