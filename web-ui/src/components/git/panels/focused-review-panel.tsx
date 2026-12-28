import { useCallback, useEffect, useLayoutEffect, useMemo, useRef } from "react";
import { ReviewDocumentDiff, type ReviewInteractions } from "@/components/editor/review-document-diff";
import { createDiffAnchorLookup, flattenFilePathsForDisplay } from "@/components/git/panels/diff-viewer-utils";
import { type DiffScrollLine, DiffScrollTargetContext } from "@/components/shared/diff-scroll-target";
import { buildReviewHunks, focusedReviewScopeKey } from "@/hooks/git/focused-review";
import { createReviewDocument, type ReviewContent } from "@/hooks/git/review-document";
import { useFocusedReview } from "@/hooks/git/use-focused-review";
import { useInitialDiffLayout } from "@/hooks/git/use-initial-diff-layout";
import { createWorkdirSearchScope } from "@/hooks/search/search-scope";
import { isBinaryFilePath } from "@/utils/is-binary-file-path";
import type { DiffViewerPanelProps } from "./diff-viewer-panel";
import { FileDiffLoadError } from "./file-diff-load-error";
import { FocusedReviewToolbar } from "./focused-review-toolbar";

const READ_ONLY_INTERACTIONS: ReviewInteractions = {
	readOnlyReview: true,
	comments: new Map(),
	onAddComment: () => {},
	onUpdateComment: () => {},
	onDeleteComment: () => {},
};

/** Owns one-file presentation and reveals deferred rows before a deliberate hunk jump. */
export function FocusedReviewPanel({
	projectFiles,
	reviewScope,
	selectedPath,
	onSelectedPathChange,
	onVisiblePathsChange,
	viewMode,
	fileLoadingState,
	onRetryFile,
	codeNavigationConfig,
	navigateToFile,
	focusedLayout,
}: DiffViewerPanelProps): React.ReactElement {
	const containerRef = useRef<HTMLDivElement>(null);
	const { paneRef: diffPaneRef, viewMode: layout, setViewMode } = useInitialDiffLayout(viewMode);
	const scrollTarget = useRef<DiffScrollLine | null>(null);
	const files = useMemo(() => new Map((projectFiles ?? []).map((file) => [file.path, file])), [projectFiles]);
	const paths = useMemo(() => flattenFilePathsForDisplay([...files.keys()]), [files]);
	const scopeKey = focusedReviewScopeKey(reviewScope);
	const getContent = useCallback(
		(path: string): ReviewContent => {
			const file = files.get(path);
			if (!file) return { kind: "unavailable" };
			if (isBinaryFilePath(path)) return { kind: "binary" };
			if (file.oldText != null || file.newText != null)
				return { kind: "text", oldText: file.oldText, newText: file.newText ?? "" };
			if (fileLoadingState?.errors?.has(path) || fileLoadingState?.loaded.has(path))
				return { kind: "unavailable", message: "Diff content is unavailable." };
			return { kind: "loading" };
		},
		[files, fileLoadingState],
	);
	const getHunks = useCallback(
		(path: string) => {
			const content = getContent(path);
			return content.kind === "loading" || content.kind === "unavailable"
				? null
				: content.kind === "text"
					? buildReviewHunks(createDiffAnchorLookup(content.oldText, content.newText).rows)
					: [];
		},
		[getContent],
	);
	const review = useFocusedReview({
		paths,
		selectedPath,
		onSelectedPathChange,
		scopeKey,
		getHunks,
	});
	const { path, hunk, hunkIndex } = review;
	const file = path === null ? null : files.get(path);
	const content = path === null ? null : getContent(path);
	const loadError = path === null ? undefined : fileLoadingState?.errors?.get(path);
	const currentHunkRows = useMemo(() => new Set(hunk?.rows.map((row) => row.key) ?? []), [hunk]);
	const anchorSide = hunk?.anchor.side;
	const anchorLine = hunk?.anchor.lineNumber;
	// DeferredDiffRows consumes the exact old/new-side target during commit.
	scrollTarget.current =
		path && anchorSide && anchorLine !== undefined ? { path, side: anchorSide, lineNumber: anchorLine } : null;

	useEffect(() => {
		onVisiblePathsChange?.(path === null ? [] : [path]);
	}, [path, onVisiblePathsChange]);

	useLayoutEffect(() => {
		const container = containerRef.current;
		if (!container) return;
		if (anchorSide === undefined || anchorLine === undefined) {
			container.scrollTop = 0;
			return;
		}
		const reveal = () => {
			const row = container.querySelector<HTMLElement>(
				`[data-diff-side="${anchorSide}"][data-diff-line="${anchorLine}"]`,
			);
			if (!row) return false;
			container.scrollTop = Math.max(
				0,
				container.scrollTop +
					row.getBoundingClientRect().top -
					container.getBoundingClientRect().top -
					container.clientTop -
					16,
			);
			return true;
		};
		if (reveal()) return;
		const observer = new MutationObserver(() => {
			if (reveal()) observer.disconnect();
		});
		observer.observe(container, { childList: true, subtree: true });
		return () => observer.disconnect();
	}, [scopeKey, path, hunkIndex, anchorSide, anchorLine, layout]);

	return (
		<div
			className="flex min-h-0 min-w-0 flex-1 flex-col bg-surface-0"
			data-focused-review
			onKeyDown={(event) => {
				if (
					event.defaultPrevented ||
					event.nativeEvent.isComposing ||
					!event.altKey ||
					event.ctrlKey ||
					event.metaKey ||
					event.shiftKey
				)
					return;
				if (
					event.target instanceof Element &&
					event.target.closest("input, textarea, select, [contenteditable=true], [role=dialog], [role=menu]")
				)
					return;
				const action =
					event.key === "ArrowLeft"
						? () => review.stepFile(-1)
						: event.key === "ArrowRight"
							? () => review.stepFile(1)
							: event.key === "ArrowUp"
								? () => review.stepHunk(-1)
								: event.key === "ArrowDown"
									? () => review.stepHunk(1)
									: null;
				if (action) {
					event.preventDefault();
					event.stopPropagation();
					action();
				}
			}}
		>
			{focusedLayout?.renderHeader?.(layout, setViewMode)}
			<FocusedReviewToolbar
				leadingControls={focusedLayout?.toolbarStart}
				path={path}
				fileIndex={review.fileIndex}
				fileCount={paths.length}
				hunkIndex={hunkIndex}
				hunkCount={review.hunks?.length ?? null}
				hunkStatus={content?.kind === "unavailable" ? "Differences unavailable" : undefined}
				viewMode={layout}
				onViewModeChange={focusedLayout?.renderHeader ? undefined : setViewMode}
				onStepFile={review.stepFile}
				onStepHunk={review.stepHunk}
			/>
			<div className="flex min-h-0 flex-1">
				{focusedLayout?.sidebar}
				<div ref={diffPaneRef} data-diff-layout-pane className="flex min-h-0 min-w-0 flex-1 flex-col">
					{focusedLayout?.notice}
					<DiffScrollTargetContext.Provider value={scrollTarget}>
						<div
							ref={containerRef}
							role="region"
							aria-label="File diff"
							hidden={projectFiles === null && !!focusedLayout?.notice}
							tabIndex={0}
							data-diff-scroll-container
							className="min-h-0 flex-1 overflow-auto overscroll-contain px-3.5 pt-3 pb-4 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-border-focus"
						>
							{file && content ? (
								<section
									data-diff-path={path}
									aria-label={path ?? undefined}
									className="overflow-hidden rounded-lg border border-border bg-focused-review-editor"
								>
									<div className="kb-focused-file-header flex h-9 items-center gap-2 border-b border-border bg-diff-header px-2.5 font-mono text-[12.5px]">
										<span className="min-w-0 flex-1 truncate" title={file.path}>
											{file.path}
										</span>
										<span className="flex shrink-0 gap-1 text-[11.5px]">
											{file.additions > 0 && (
												<span className="kb-diff-addition-text">+{file.additions}</span>
											)}
											{file.deletions > 0 && <span className="kb-git-removal-text">−{file.deletions}</span>}
										</span>
									</div>
									{loadError ? (
										<FileDiffLoadError
											error={loadError}
											hasContent={content.kind === "text"}
											isRetrying={fileLoadingState?.loading.has(file.path)}
											onRetry={onRetryFile && (() => onRetryFile(file.path))}
										/>
									) : null}
									{content.kind === "text" && review.hunks?.length === 0 ? (
										<p className="kb-meta-text mb-2 text-xs">No textual differences in this file.</p>
									) : null}
									<ReviewDocumentDiff
										document={createReviewDocument(reviewScope, file, content)}
										viewMode={layout}
										interactions={{ ...READ_ONLY_INTERACTIONS, currentHunkRows, fullContext: true }}
										codeNavigation={{
											options: {
												projectId: reviewScope.repository.projectId,
												scope: createWorkdirSearchScope({
													...reviewScope.repository,
													ref: reviewScope.repository.ref ?? undefined,
												}),
												config: codeNavigationConfig ?? null,
											},
											onNavigate: (location) =>
												navigateToFile?.({
													targetView: "files",
													filePath: location.path,
													codeLocation: location,
													codeTaskId: reviewScope.repository.taskId,
												}),
										}}
									/>
								</section>
							) : !focusedLayout?.notice ? (
								<p role="status" className="py-8 text-center text-xs text-readable-gray">
									{projectFiles === null ? "Loading changes…" : "No changes to display."}
								</p>
							) : null}
						</div>
					</DiffScrollTargetContext.Provider>
				</div>
			</div>
		</div>
	);
}
