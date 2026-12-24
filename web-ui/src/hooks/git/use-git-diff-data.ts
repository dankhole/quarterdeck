import { useMemo } from "react";

import { useDocumentVisibility } from "@/hooks/notifications/use-document-visibility";
import type { RuntimeDiffMode, RuntimeWorkdirChangesResponse, RuntimeWorkdirFileChange } from "@/runtime/types";
import { type FileLoadingState, useAllFileDiffContent } from "@/runtime/use-all-file-diff-content";
import { useRuntimeProjectChanges } from "@/runtime/use-runtime-project-changes";
import { useTaskWorktreeStateVersionValue } from "@/stores/project-metadata-store";
import {
	createCompareDiffViewKey,
	deriveDiffPriorityPaths,
	getActiveFilesRevision,
	isGitDiffChangesPending,
	resolveGitDiffRuntimeAvailable,
} from "./git-diff-data";
import { deriveActiveFiles, type GitViewTab, resolveGitChangesQueryProjectId } from "./git-view";
import type { UseGitViewCompareResult } from "./use-git-view-compare";

const POLL_INTERVAL_MS = 1_000;

export interface UseGitDiffDataOptions {
	readonly activeTab: GitViewTab;
	readonly currentProjectId: string | null;
	readonly taskId: string | null;
	readonly baseRef: string | null;
	readonly selectedPath: string | null;
	readonly visibleDiffPaths: readonly string[];
	readonly compare: UseGitViewCompareResult;
}

export interface UseGitDiffDataResult {
	readonly hasCompareRefs: boolean;
	readonly activeFiles: RuntimeWorkdirFileChange[] | null;
	readonly enrichedFiles: RuntimeWorkdirFileChange[] | null;
	readonly fileLoadingState: FileLoadingState;
	readonly isRuntimeAvailable: boolean;
	readonly isChangesPending: boolean;
	readonly hasNoChanges: boolean;
	readonly isRefreshing: boolean;
	readonly changesError: string | null;
	readonly refresh: () => Promise<void>;
	readonly retryFile: (path: string) => void;
	readonly uncommittedChanges: RuntimeWorkdirChangesResponse | null;
}

export function useGitDiffData(options: UseGitDiffDataOptions): UseGitDiffDataResult {
	const { activeTab, currentProjectId, taskId, baseRef, selectedPath, visibleDiffPaths, compare } = options;
	const isDocumentVisible = useDocumentVisibility();
	const taskWorktreeStateVersion = useTaskWorktreeStateVersionValue(taskId);
	const baseDerivedProjectId = resolveGitChangesQueryProjectId({
		currentProjectId,
		taskId,
		baseRef,
		refMode: "base_derived",
	});

	const isUncommittedActive = activeTab === "uncommitted";
	const uncommittedQuery = useRuntimeProjectChanges(
		isUncommittedActive ? (taskId ?? null) : null,
		isUncommittedActive ? baseDerivedProjectId : null,
		isUncommittedActive ? baseRef : null,
		"working_copy",
		taskWorktreeStateVersion,
		isUncommittedActive && isDocumentVisible ? POLL_INTERVAL_MS : null,
	);

	const isCompareActive = activeTab === "compare";
	const hasCompareRefs = !!compare.sourceRef && !!compare.targetRef;
	const compareProjectId = hasCompareRefs
		? resolveGitChangesQueryProjectId({
				currentProjectId,
				taskId,
				baseRef,
				refMode: "explicit_refs",
			})
		: null;
	const compareIncludeUncommitted = compare.includeUncommitted;
	const compareDiffMode: RuntimeDiffMode = compare.threeDotDiff ? "three_dot" : "two_dot";
	const comparePollInterval =
		isCompareActive && compareIncludeUncommitted && isDocumentVisible ? POLL_INTERVAL_MS : null;
	const compareViewKey = useMemo(
		() =>
			createCompareDiffViewKey({
				isCompareActive,
				sourceRef: compare.sourceRef,
				targetRef: compare.targetRef,
				includeUncommitted: compareIncludeUncommitted,
				diffMode: compareDiffMode,
			}),
		[compare.sourceRef, compare.targetRef, compareDiffMode, compareIncludeUncommitted, isCompareActive],
	);
	const compareQuery = useRuntimeProjectChanges(
		isCompareActive && hasCompareRefs ? (taskId ?? null) : null,
		isCompareActive && hasCompareRefs ? compareProjectId : null,
		isCompareActive ? baseRef : null,
		"working_copy",
		taskWorktreeStateVersion,
		comparePollInterval,
		compareViewKey,
		true,
		compare.targetRef,
		compareIncludeUncommitted ? undefined : compare.sourceRef,
		compareDiffMode,
	);

	const { changes: uncommittedChanges, isRuntimeAvailable: uncommittedAvailable } = uncommittedQuery;
	const { changes: compareChanges, isRuntimeAvailable: compareAvailable } = compareQuery;
	const activeQuery = isUncommittedActive ? uncommittedQuery : compareQuery;
	const uncommittedFiles = uncommittedChanges?.files ?? null;
	const compareFiles = compareChanges?.files ?? null;
	const activeFiles: RuntimeWorkdirFileChange[] | null = useMemo(
		() => deriveActiveFiles(activeTab, uncommittedFiles, compareFiles),
		[activeTab, uncommittedFiles, compareFiles],
	);
	const activeFilesRevision = getActiveFilesRevision(activeTab, uncommittedChanges, compareChanges);
	const diffPriorityPaths = useMemo(
		() => deriveDiffPriorityPaths(selectedPath, visibleDiffPaths),
		[selectedPath, visibleDiffPaths],
	);

	const { enrichedFiles, fileLoadingState, retryFile } = useAllFileDiffContent({
		projectId: activeTab === "compare" ? compareProjectId : baseDerivedProjectId,
		taskId,
		baseRef,
		mode: "working_copy",
		fromRef: activeTab === "compare" ? compare.targetRef : undefined,
		toRef: activeTab === "compare" && !compareIncludeUncommitted ? compare.sourceRef : undefined,
		diffMode: activeTab === "compare" ? compareDiffMode : undefined,
		files: activeFiles,
		filesRevision: activeFilesRevision,
		priorityPaths: diffPriorityPaths,
	});

	const isRuntimeAvailable = resolveGitDiffRuntimeAvailable({
		activeTab,
		uncommittedAvailable,
		compareAvailable,
	});
	const isChangesPending = isGitDiffChangesPending({
		activeTab,
		hasCompareRefs,
		isRuntimeAvailable,
		activeFiles,
	});
	// A background poll does not invalidate the last successful empty snapshot.
	const hasNoChanges = isRuntimeAvailable && activeFiles !== null && activeFiles.length === 0;

	return {
		hasCompareRefs,
		activeFiles,
		enrichedFiles,
		fileLoadingState,
		isRuntimeAvailable,
		isChangesPending,
		hasNoChanges,
		isRefreshing: activeQuery.isLoading && activeFiles !== null,
		changesError: activeQuery.error?.message ?? null,
		refresh: activeQuery.refresh,
		retryFile,
		uncommittedChanges,
	};
}
