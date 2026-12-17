import { PanelLeft, RefreshCw } from "lucide-react";
import { useRef, useState } from "react";
import { CompareBar } from "@/components/git/git-view-compare-bar";
import { DiffLayoutSelector } from "@/components/git/panels/diff-layout-selector";
import { type DiffLineComment, DiffViewerPanel } from "@/components/git/panels/diff-viewer-panel";
import { FileTreePanel } from "@/components/git/panels/file-tree-panel";
import { REPOSITORY_ICON_BUTTON_CLASS } from "@/components/git/repository-toolbar-styles";
import { cn } from "@/components/ui/cn";
import { Tooltip } from "@/components/ui/tooltip";
import type { CompareWindowContext } from "@/hooks/git/compare-window-state";
import { useCompareWindowCompare } from "@/hooks/git/use-compare-window-compare";
import { useCompareWindowState } from "@/hooks/git/use-compare-window-state";
import { type UseGitDiffDataResult, useGitDiffData } from "@/hooks/git/use-git-diff-data";
import type { FileNavigation } from "@/hooks/git/use-git-navigation";
import type { UseGitViewCompareResult } from "@/hooks/git/use-git-view-compare";
import { UiPreferencesBoundary } from "@/providers/ui-preferences-boundary";
import { useRuntimeProjectConfig } from "@/runtime/use-runtime-project-config";
import type { CompareWindowTarget } from "../../../../src/shared/compare-window-contract";
import { CompareFilePreview } from "./compare-file-preview";

const emptyComments = new Map<string, DiffLineComment>();
const ignoreComments = (): void => {};

export function CompareWindowError({ message }: { message: string }): React.ReactElement {
	return (
		<main className="flex h-[100svh] items-center justify-center bg-surface-0 p-8 text-text-primary">
			<div role="alert" className="max-w-xl">
				<h1 className="mb-2 text-lg font-semibold">Compare unavailable</h1>
				<p className="text-sm text-text-secondary">{message}</p>
			</div>
		</main>
	);
}

function repositoryIdentity(target: CompareWindowTarget, rootPath: string): string {
	return JSON.stringify([target.projectId, target.taskId, target.taskCreatedAt, rootPath]);
}

function CompareReview({
	target,
	context,
	compare,
}: {
	target: CompareWindowTarget;
	context: Extract<CompareWindowContext, { status: "ready" }>;
	compare: UseGitViewCompareResult;
}): React.ReactElement {
	const [selectedPath, setSelectedPath] = useState<string | null>(target.selectedPath ?? null);
	const [visibleDiffPaths, setVisibleDiffPaths] = useState<string[]>([]);
	const [fileTreeVisible, setFileTreeVisible] = useState(true);
	const [preview, setPreview] = useState<FileNavigation | null>(null);
	const reviewRef = useRef<HTMLDivElement>(null);
	const returnFocusRef = useRef<HTMLElement | null>(null);
	const uncommitted = target.reviewMode === "uncommitted";
	const { config } = useRuntimeProjectConfig(target.projectId);
	const data = useGitDiffData({
		activeTab: uncommitted ? "uncommitted" : "compare",
		currentProjectId: target.projectId,
		taskId: target.taskId,
		baseRef: context.baseRef,
		selectedPath,
		visibleDiffPaths,
		compare,
	});
	const revisionKey = JSON.stringify([
		repositoryIdentity(target, context.rootPath),
		context.baseRef,
		uncommitted,
		uncommitted ? "HEAD" : compare.targetRef,
		uncommitted || compare.includeUncommitted ? "live-worktree" : "revision",
		uncommitted ? "HEAD" : compare.sourceRef,
		!uncommitted && compare.threeDotDiff,
	]);
	const [retainedFiles, setRetainedFiles] = useState<{
		key: string;
		files: UseGitDiffDataResult["enrichedFiles"];
	} | null>(null);
	if (
		data.enrichedFiles !== null &&
		data.isRuntimeAvailable &&
		!data.isChangesPending &&
		(retainedFiles?.key !== revisionKey || retainedFiles.files !== data.enrichedFiles)
	) {
		setRetainedFiles({ key: revisionKey, files: data.enrichedFiles });
	}
	const reviewFiles =
		data.isRuntimeAvailable && !data.isChangesPending
			? data.enrichedFiles
			: retainedFiles?.key === revisionKey
				? retainedFiles.files
				: null;
	const repository = {
		projectId: target.projectId,
		taskId: target.taskId,
		taskCreatedAt: target.taskCreatedAt,
		rootPath: context.rootPath,
		...(context.baseRef ? { baseRef: context.baseRef } : {}),
	};
	const openPreview = (navigation: FileNavigation): void => {
		// A result may only read the repository incarnation that owns this document.
		if (navigation.codeTaskId !== undefined && navigation.codeTaskId !== target.taskId) return;
		const activeElement = document.activeElement;
		returnFocusRef.current =
			activeElement instanceof HTMLElement && reviewRef.current?.contains(activeElement) ? activeElement : null;
		setPreview(navigation);
	};
	const restoreReviewFocus = (): void => {
		const target = returnFocusRef.current;
		// Symbol shortcuts belong to the descendant navigation region, not its scroll container.
		const navigationSurface = reviewRef.current?.querySelector<HTMLElement>(
			'[role="region"][aria-label="Diff code navigation"]',
		);
		const diffSurface = reviewRef.current?.querySelector<HTMLElement>("[data-diff-scroll-container]");
		(target?.isConnected ? target : (navigationSurface ?? diffSurface ?? reviewRef.current))?.focus({
			preventScroll: true,
		});
	};
	const reviewNotice =
		data.changesError || !data.isRuntimeAvailable ? (
			<p role="alert" className="p-4 text-readable-status-red">
				{data.changesError ? `Could not refresh review: ${data.changesError}. ` : null}
				{reviewFiles !== null
					? "Comparison refresh unavailable. Retaining the last loaded review; check the runtime, refs and workspace."
					: "The captured repository comparison is unavailable. Check the runtime, refs and workspace."}
			</p>
		) : data.isChangesPending ? (
			<p role="status" className="p-4 text-text-secondary">
				Loading comparison…
			</p>
		) : data.hasNoChanges ? (
			<p className="p-4 text-text-secondary">No changes in this comparison.</p>
		) : null;

	const projectLabel = context.project.displayName ?? context.project.name;
	const taskLabel = context.task ? (context.task.title ?? context.task.id) : null;
	const contextTitle = taskLabel ? `${projectLabel} · ${taskLabel}` : projectLabel;
	const heading = (
		<h1 className="flex min-w-0 items-center gap-2 text-[13px]" title={contextTitle}>
			<span className="shrink-0 font-medium text-accent-hover">{uncommitted ? "Uncommitted" : "Compare"}</span>
			<span className="min-w-0 truncate text-text-secondary">· {projectLabel}</span>
			{taskLabel && (
				<span className="min-w-0 max-w-60 truncate text-text-secondary @max-[1000px]/compare-window:sr-only">
					· {taskLabel}
				</span>
			)}
		</h1>
	);

	return (
		<>
			<div ref={reviewRef} tabIndex={-1} className="flex min-h-0 min-w-0 flex-1 outline-none">
				<DiffViewerPanel
					presentation="focused"
					focusedLayout={{
						renderHeader: (viewMode, onViewModeChange) => {
							const controls = (
								<div className={cn("flex shrink-0 items-center gap-2", uncommitted && "ml-auto")}>
									<DiffLayoutSelector
										viewMode={viewMode}
										onViewModeChange={onViewModeChange}
										labelClassName="hidden"
									/>
									<Tooltip content="Refresh review">
										<button
											type="button"
											className={REPOSITORY_ICON_BUTTON_CLASS}
											aria-label="Refresh review"
											aria-busy={data.isRefreshing}
											disabled={data.isRefreshing || data.isChangesPending}
											onClick={() => void data.refresh()}
										>
											<RefreshCw size={14} aria-hidden />
										</button>
									</Tooltip>
								</div>
							);
							return (
								<header className="shrink-0 border-b border-border bg-chrome px-3.5 @max-[1000px]/compare-window:px-2.5">
									{uncommitted ? (
										<div className="flex min-h-[42px] flex-wrap items-center gap-2 py-1">
											{heading}
											<span className="text-xs text-text-secondary">
												HEAD → live working copy, including untracked files
											</span>
											{controls}
										</div>
									) : (
										<CompareBar
											{...compare}
											groupBranchesByFolder={config?.groupBranchesByFolder ?? false}
											onSourceRefChange={compare.setSourceRef}
											onTargetRefChange={compare.setTargetRef}
											onResetToDefaults={compare.resetToDefaults}
											onIncludeUncommittedChange={compare.setIncludeUncommitted}
											onThreeDotDiffChange={compare.setThreeDotDiff}
											leadingControls={heading}
											trailingControls={controls}
										/>
									)}
									<p className="m-0 pb-1.5 text-xs text-text-secondary">
										Read-only review · comment drafts stay in the main window
									</p>
								</header>
							);
						},
						toolbarStart: (
							<Tooltip content={fileTreeVisible ? "Hide file tree" : "Show file tree"}>
								<button
									type="button"
									className={cn(REPOSITORY_ICON_BUTTON_CLASS, fileTreeVisible && "text-accent-hover")}
									aria-label={fileTreeVisible ? "Hide file tree" : "Show file tree"}
									aria-expanded={fileTreeVisible}
									aria-controls="review-file-tree"
									onClick={() => setFileTreeVisible((visible) => !visible)}
								>
									<PanelLeft size={14} aria-hidden />
								</button>
							</Tooltip>
						),
						sidebar: (
							<aside
								id="review-file-tree"
								hidden={!fileTreeVisible}
								className={
									fileTreeVisible
										? "flex w-[260px] shrink-0 border-r border-border @max-[1000px]/compare-window:w-[min(36%,210px)]"
										: "hidden"
								}
							>
								<FileTreePanel
									projectFiles={data.isRuntimeAvailable ? data.activeFiles : reviewFiles}
									selectedPath={selectedPath}
									onSelectPath={setSelectedPath}
									panelFlex="1 1 0"
								/>
							</aside>
						),
						notice: reviewNotice,
					}}
					reviewScope={{
						repository,
						revisions: {
							kind: uncommitted ? "working-copy" : "compare",
							base: uncommitted ? "HEAD" : (compare.targetRef ?? ""),
							head: uncommitted || compare.includeUncommitted ? "WORKTREE" : (compare.sourceRef ?? ""),
							headSource: uncommitted || compare.includeUncommitted ? "live-worktree" : "revision",
							mode: !uncommitted && compare.threeDotDiff ? "three_dot" : "two_dot",
						},
					}}
					projectFiles={reviewFiles}
					selectedPath={selectedPath}
					onSelectedPathChange={setSelectedPath}
					onVisiblePathsChange={setVisibleDiffPaths}
					fileLoadingState={data.fileLoadingState}
					onRetryFile={data.retryFile}
					comments={emptyComments}
					onCommentsChange={ignoreComments}
					readOnlyReview
					codeNavigationConfig={config}
					navigateToFile={openPreview}
				/>
			</div>
			{preview ? (
				<CompareFilePreview
					projectId={target.projectId}
					taskId={target.taskId}
					baseRef={context.baseRef}
					navigation={preview}
					onClose={() => setPreview(null)}
					onReturnFocus={restoreReviewFocus}
				/>
			) : null}
		</>
	);
}

function CompareWindow({ target: initialTarget }: { target: CompareWindowTarget }): React.ReactElement {
	// A prop update, main-window navigation, or a stream default must not retarget this document.
	const [target] = useState(initialTarget);
	const context = useCompareWindowState(target);
	const compare = useCompareWindowCompare(target, context);
	const [retainedContext, setRetainedContext] = useState<Extract<CompareWindowContext, { status: "ready" }> | null>(
		null,
	);
	if (
		context.status === "ready" &&
		(retainedContext?.project !== context.project ||
			retainedContext.task !== context.task ||
			retainedContext.rootPath !== context.rootPath ||
			retainedContext.baseRef !== context.baseRef ||
			retainedContext.branch !== context.branch)
	)
		setRetainedContext(context);
	else if (context.status === "error" && !context.recoverable && retainedContext !== null) setRetainedContext(null);
	const reviewContext = context.status === "ready" ? context : retainedContext;
	if (context.status === "error" && (!context.recoverable || !reviewContext))
		return <CompareWindowError message={context.message} />;
	if (!reviewContext)
		return (
			<main className="h-[100svh] bg-surface-0 p-6 text-text-secondary" role="status">
				Loading captured comparison…
			</main>
		);
	return (
		<main
			className="@container/compare-window flex h-[100svh] min-w-0 flex-col bg-surface-0 text-text-primary"
			aria-label="Standalone Compare"
		>
			{context.status !== "ready" ? (
				<p role="status" className="shrink-0 px-3 py-1 text-xs text-status-orange">
					{context.status === "error" ? context.message : "Reconnecting…"} Last loaded review retained.
				</p>
			) : null}
			<CompareReview
				key={repositoryIdentity(target, reviewContext.rootPath)}
				target={target}
				context={reviewContext}
				compare={compare}
			/>
		</main>
	);
}

/** No App, terminal, notification, or editor-recovery providers. */
export function CompareWindowRoot({ target }: { target: CompareWindowTarget }): React.ReactElement {
	return (
		<UiPreferencesBoundary readOnly>
			<CompareWindow target={target} />
		</UiPreferencesBoundary>
	);
}
