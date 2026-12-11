import type { MouseEvent as ReactMouseEvent } from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { showAppToast } from "@/components/app-toaster";
import type { DiffLineComment } from "@/components/git/panels/diff-viewer-panel";
import { arePathListsEqual } from "@/hooks/git/git-diff-data";
import {
	type GitViewTab,
	getLastSelectedPath,
	gitViewPreferenceScopeKey,
	isTaskBaseRefResolved,
	setLastSelectedPath,
} from "@/hooks/git/git-view";
import { type UseConflictResolutionResult, useConflictResolution } from "@/hooks/git/use-conflict-resolution";
import { useGitDiffData } from "@/hooks/git/use-git-diff-data";
import {
	type GitViewCompareNavigation,
	type UseGitViewCompareResult,
	useGitViewCompare,
} from "@/hooks/git/use-git-view-compare";
import { useGitViewPreferences } from "@/hooks/git/use-git-view-preferences";
import { useReviewDraft } from "@/hooks/git/use-review-draft";
import { usePreferenceStorageEffect } from "@/hooks/settings/use-preference-storage-effect";
import { clampBetween } from "@/resize/resize-persistence";
import {
	loadResizePreference,
	persistResizePreference,
	type ResizeNumberPreference,
} from "@/resize/resize-preferences";
import { useResizeDrag } from "@/resize/use-resize-drag";
import { getRuntimeTrpcClient } from "@/runtime/trpc-client";
import type { RuntimeGitSyncSummary, RuntimeWorkdirFileChange } from "@/runtime/types";
import type { FileLoadingState } from "@/runtime/use-all-file-diff-content";
import { createReviewDraftKey } from "@/state/review-drafts";
import { LocalStorageKey } from "@/storage/local-storage-store";
import { useTaskRepositoryInfoValue } from "@/stores/project-metadata-store";
import type { BoardData, CardSelection } from "@/types";
import type { FileBrowserScopeOptions } from "./file-browser-scope";

const GIT_VIEW_FILE_TREE_RATIO_PREFERENCE: ResizeNumberPreference = {
	key: LocalStorageKey.GitViewFileTreeRatio,
	defaultValue: 0.22,
	normalize: (value) => clampBetween(value, 0.12, 0.5),
};

export interface UseGitViewOptions {
	reviewVisible?: boolean;
	currentProjectId: string | null;
	selectedCard: CardSelection | null;
	projectPath?: string | null;
	homeGitSummary?: RuntimeGitSyncSummary | null;
	board?: BoardData;
	pendingCompareNavigation?: GitViewCompareNavigation | null;
	onCompareNavigationConsumed?: () => void;
	/** Explicitly open the Uncommitted tab instead of restoring the previous tab. */
	pendingUncommittedNavigation?: boolean;
	onUncommittedNavigationConsumed?: () => void;
	pendingFileNavigation?: { targetView: "git" | "files"; filePath: string } | null;
	onFileNavigationConsumed?: () => void;
}

export function useGitView({
	reviewVisible = true,
	currentProjectId,
	selectedCard,
	projectPath,
	homeGitSummary = null,
	board = { columns: [] },
	pendingCompareNavigation,
	onCompareNavigationConsumed,
	pendingUncommittedNavigation,
	onUncommittedNavigationConsumed,
	pendingFileNavigation,
	onFileNavigationConsumed,
}: UseGitViewOptions): UseGitViewResult {
	const taskId = selectedCard?.card.id ?? null;
	const viewScope = gitViewPreferenceScopeKey(currentProjectId, taskId, selectedCard?.card.createdAt);
	const { activeTab, setActiveTab, collapsedDirectories, setCollapsedDirectories } = useGitViewPreferences(viewScope);
	const [fileTreeVisible, setFileTreeVisible] = useState(true);
	const [fileTreeRatio, setFileTreeRatioState] = useState(() =>
		loadResizePreference(GIT_VIEW_FILE_TREE_RATIO_PREFERENCE),
	);
	usePreferenceStorageEffect(GIT_VIEW_FILE_TREE_RATIO_PREFERENCE.key, () =>
		setFileTreeRatioState(loadResizePreference(GIT_VIEW_FILE_TREE_RATIO_PREFERENCE)),
	);
	const [fileSelection, setFileSelection] = useState(() => ({
		viewScope,
		tab: activeTab,
		path: getLastSelectedPath(taskId, activeTab) ?? null,
	}));
	const [visibleDiffPaths, setVisibleDiffPaths] = useState<readonly string[]>([]);
	// Reopening a hidden review reconnects its effects. Reset the selection only
	// on a real scope or tab change, not when those effects reconnect.
	if (fileSelection.viewScope !== viewScope || fileSelection.tab !== activeTab) {
		setFileSelection({ viewScope, tab: activeTab, path: getLastSelectedPath(taskId, activeTab) ?? null });
		setVisibleDiffPaths([]);
	}
	const selectedPath = fileSelection.path;
	const setSelectedPathRaw = useCallback(
		(path: string | null) => {
			setFileSelection((previous) =>
				previous.viewScope === viewScope && previous.tab === activeTab && previous.path !== path
					? { ...previous, path }
					: previous,
			);
		},
		[viewScope, activeTab],
	);

	const contentRowRef = useRef<HTMLDivElement | null>(null);
	const { startDrag: startFileTreeResize } = useResizeDrag();

	const repositoryInfo = useTaskRepositoryInfoValue(taskId, selectedCard?.card.baseRef);
	const repositoryScope = useMemo(
		() => ({
			projectId: currentProjectId,
			taskId,
			taskCreatedAt: selectedCard?.card.createdAt,
			rootPath: taskId ? repositoryInfo?.path : projectPath,
			baseRef: selectedCard?.card.baseRef,
		}),
		[
			currentProjectId,
			taskId,
			selectedCard?.card.createdAt,
			selectedCard?.card.baseRef,
			repositoryInfo?.path,
			projectPath,
		],
	);

	// --- Selected path with persistence ---

	const setSelectedPath = useCallback(
		(path: string | null) => {
			setSelectedPathRaw(path);
			if (path) {
				setLastSelectedPath(taskId, activeTab, path);
			}
		},
		[taskId, activeTab, setSelectedPathRaw],
	);

	// --- Conflict resolution ---

	const conflictResolution = useConflictResolution(repositoryScope);

	// --- Resize ---

	const setFileTreeRatio = useCallback((ratio: number) => {
		setFileTreeRatioState(persistResizePreference(GIT_VIEW_FILE_TREE_RATIO_PREFERENCE, ratio));
	}, []);

	const handleFileTreeSeparatorMouseDown = useMemo(() => {
		return (event: ReactMouseEvent<HTMLDivElement>) => {
			const container = contentRowRef.current;
			if (!container) return;
			const containerWidth = Math.max(container.offsetWidth, 1);
			const startX = event.clientX;
			const currentRatio = fileTreeRatio;
			startFileTreeResize(event, {
				axis: "x",
				cursor: "ew-resize",
				onMove: (pointerX) => setFileTreeRatio(currentRatio + (pointerX - startX) / containerWidth),
				onEnd: (pointerX) => setFileTreeRatio(currentRatio + (pointerX - startX) / containerWidth),
			});
		};
	}, [fileTreeRatio, setFileTreeRatio, startFileTreeResize]);

	const fileTreePercent = `${(fileTreeRatio * 100).toFixed(1)}%`;
	const contentPercent = `${((1 - fileTreeRatio) * 100).toFixed(1)}%`;

	// --- Data fetching ---

	const baseRef = selectedCard?.card.baseRef ?? null;

	// Switch to compare tab when external navigation arrives
	useEffect(() => {
		if (pendingCompareNavigation) {
			setActiveTab("compare");
		}
	}, [pendingCompareNavigation, setActiveTab]);

	useEffect(() => {
		if (!pendingUncommittedNavigation) return;
		setActiveTab("uncommitted");
		onUncommittedNavigationConsumed?.();
	}, [pendingUncommittedNavigation, onUncommittedNavigationConsumed, setActiveTab]);

	// Navigate to a specific file when external file navigation arrives (from commit panel)
	useEffect(() => {
		if (pendingFileNavigation?.targetView === "git") {
			setActiveTab("uncommitted");
			setFileSelection({ viewScope, tab: "uncommitted", path: pendingFileNavigation.filePath });
			setVisibleDiffPaths([]);
			onFileNavigationConsumed?.();
		}
	}, [pendingFileNavigation, onFileNavigationConsumed, setActiveTab, viewScope]);

	// Compare tab state
	const isCompareActive = activeTab === "compare";
	const compare = useGitViewCompare({
		selectedCard,
		currentProjectId,
		projectPath,
		homeGitSummary,
		board,
		isActive: isCompareActive,
		pendingNavigation: pendingCompareNavigation,
		onNavigationConsumed: onCompareNavigationConsumed,
	});

	const handleVisibleDiffPathsChange = useCallback((paths: string[]) => {
		setVisibleDiffPaths((previous) => (arePathListsEqual(previous, paths) ? previous : paths));
	}, []);

	const {
		hasCompareRefs,
		activeFiles,
		enrichedFiles,
		fileLoadingState,
		isRuntimeAvailable,
		isChangesPending,
		hasNoChanges,
		uncommittedChanges,
	} = useGitDiffData({
		activeTab,
		currentProjectId: reviewVisible && !conflictResolution.isActive ? currentProjectId : null,
		taskId,
		baseRef,
		selectedPath,
		visibleDiffPaths,
		compare,
	});

	const reviewDraftKey = createReviewDraftKey({
		...repositoryScope,
		tab: activeTab,
		sourceRef: compare.sourceRef,
		targetRef: compare.targetRef,
		includeUncommitted: compare.includeUncommitted,
		threeDotDiff: compare.threeDotDiff,
	});
	const { comments: diffComments, setComments: setDiffComments } = useReviewDraft(reviewDraftKey);

	// Auto-select file when file list changes
	const availablePaths = useMemo(() => activeFiles?.map((file) => file.path) ?? null, [activeFiles]);

	useEffect(() => {
		if (!availablePaths || (selectedPath && availablePaths.includes(selectedPath))) return;
		const remembered = getLastSelectedPath(taskId, activeTab);
		if (remembered && availablePaths.includes(remembered)) {
			setSelectedPathRaw(remembered);
			return;
		}
		setSelectedPathRaw(availablePaths[0] ?? null);
	}, [availablePaths, selectedPath, taskId, activeTab, setSelectedPathRaw]);

	// --- File rollback (uncommitted tab only) ---

	const taskScope = useMemo(() => (taskId ? { taskId, baseRef: baseRef ?? "" } : null), [taskId, baseRef]);
	const isRollingBackRef = useRef(false);

	const handleRollbackFile = useCallback(
		async (path: string) => {
			if (!currentProjectId || isRollingBackRef.current || !isTaskBaseRefResolved(taskId, baseRef)) return;
			const file = uncommittedChanges?.files?.find((f) => f.path === path);
			if (!file) return;
			isRollingBackRef.current = true;
			try {
				const trpcClient = getRuntimeTrpcClient(currentProjectId);
				const result = await trpcClient.project.discardFile.mutate({
					taskScope,
					path,
					fileStatus: file.status,
				});
				if (result.ok) {
					showAppToast({
						intent: "success",
						message: `Discarded changes to ${path.split("/").pop()}`,
						timeout: 4000,
					});
				} else {
					showAppToast({ intent: "danger", message: result.error ?? "Rollback failed.", timeout: 7000 });
				}
			} catch (error) {
				showAppToast({
					intent: "danger",
					message: error instanceof Error ? error.message : "Rollback failed.",
					timeout: 7000,
				});
			} finally {
				isRollingBackRef.current = false;
			}
		},
		[currentProjectId, taskId, baseRef, taskScope, uncommittedChanges?.files],
	);

	return {
		repositoryScope,
		activeTab,
		setActiveTab,
		collapsedDirectories,
		setCollapsedDirectories,
		fileTreeVisible,
		setFileTreeVisible,
		fileTreePercent,
		contentPercent,
		contentRowRef,
		handleFileTreeSeparatorMouseDown,
		selectedPath,
		setSelectedPath,
		handleVisibleDiffPathsChange,
		reviewDraftKey,
		diffComments,
		setDiffComments,
		conflictResolution,
		compare,
		hasCompareRefs,
		activeFiles,
		enrichedFiles,
		fileLoadingState,
		isRuntimeAvailable,
		isChangesPending,
		hasNoChanges,
		handleRollbackFile,
	};
}

export interface UseGitViewResult {
	repositoryScope: FileBrowserScopeOptions;
	activeTab: GitViewTab;
	setActiveTab: (tab: GitViewTab) => void;
	collapsedDirectories: ReadonlySet<string>;
	setCollapsedDirectories: (directories: ReadonlySet<string>) => void;
	fileTreeVisible: boolean;
	setFileTreeVisible: React.Dispatch<React.SetStateAction<boolean>>;
	fileTreePercent: string;
	contentPercent: string;
	contentRowRef: React.MutableRefObject<HTMLDivElement | null>;
	handleFileTreeSeparatorMouseDown: (event: ReactMouseEvent<HTMLDivElement>) => void;
	selectedPath: string | null;
	setSelectedPath: (path: string | null) => void;
	handleVisibleDiffPathsChange: (paths: string[]) => void;
	reviewDraftKey: string;
	diffComments: Map<string, DiffLineComment>;
	setDiffComments: React.Dispatch<React.SetStateAction<Map<string, DiffLineComment>>>;
	conflictResolution: UseConflictResolutionResult;
	compare: UseGitViewCompareResult;
	hasCompareRefs: boolean;
	activeFiles: RuntimeWorkdirFileChange[] | null;
	enrichedFiles: RuntimeWorkdirFileChange[] | null;
	fileLoadingState: FileLoadingState;
	isRuntimeAvailable: boolean;
	isChangesPending: boolean;
	hasNoChanges: boolean;
	handleRollbackFile: (path: string) => Promise<void>;
}
