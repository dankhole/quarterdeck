import { ExternalLink, History, Info, PanelLeft, PanelLeftClose, PanelLeftOpen, RefreshCw, X } from "lucide-react";
import { type ReactNode, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { deferSurface } from "@/components/app/deferred-surface";
import { showAppToast } from "@/components/app-toaster";
import { openCompareWindow } from "@/components/compare-window/open-compare-window";

import { CompareBar } from "@/components/git/git-view-compare-bar";
import { GitViewEmptyPanel, GitViewLoadingPanel } from "@/components/git/git-view-empty";
import { DiffLayoutSelector } from "@/components/git/panels/diff-layout-selector";
import { FileTreePanel } from "@/components/git/panels/file-tree-panel";
import {
	REPOSITORY_ICON_BUTTON_CLASS,
	REPOSITORY_PANEL_HEADER_CLASS,
	REPOSITORY_SMALL_ICON_BUTTON_CLASS,
	REPOSITORY_TAB_CLASS,
} from "@/components/git/repository-toolbar-styles";
import type { TaskLinksLayout } from "@/components/integrations/task-integration-panel";
import { cn } from "@/components/ui/cn";
import { Tooltip } from "@/components/ui/tooltip";
import type { CodeNavigationConfig } from "@/hooks/git/code-navigation";
import { deriveEmptyTitle } from "@/hooks/git/git-view";
import type { FileNavigation } from "@/hooks/git/use-git-navigation";
import { type UseGitViewOptions, useGitView } from "@/hooks/git/use-git-view";
import { useInitialDiffLayout } from "@/hooks/git/use-initial-diff-layout";
import { ResizeHandle } from "@/resize/resize-handle";
import { useClassicStyle } from "@/theme/classic-style";

const ConflictResolutionPanel = deferSurface("conflict resolution", () =>
	import("@/components/git/panels/conflict-resolution-panel").then((m) => m.ConflictResolutionPanel),
);
const DiffViewerPanel = deferSurface("Git diff", () =>
	import("@/components/git/panels/diff-viewer-panel").then((m) => m.DiffViewerPanel),
);

const GIT_TABS = [
	{ id: "uncommitted", label: "Uncommitted" },
	{ id: "compare", label: "Compare" },
] as const;

// --- Main component ---

export interface GitViewProps extends UseGitViewOptions {
	/** Navigate to a file in a different main view (e.g. file browser). */
	navigateToFile?: (nav: FileNavigation) => void;
	codeNavigationConfig?: CodeNavigationConfig | null;
	/** Keep the former branch/status control in the Classic toolbar. */
	branchStatusSlot?: React.ReactNode;
	commitPanelOpen?: boolean;
	onOpenHistory?: () => void;
	detachedCheckout?: { label: string; tooltip?: string } | null;
	/** Working-copy change counts, displayed only when the Uncommitted tab is active. */
	changeSummarySlot?: React.ReactNode;
	onCloseHistory?: () => void;
	/** Task-only workspace control, not part of the Git review's state. */
	workspaceAction?: React.ReactNode;
	/** Without a layout, render the existing standalone disclosure (Classic, History, or conflicts). */
	taskLinks?: (renderLayout?: TaskLinksLayout) => ReactNode;
	/** When provided, renders the git history panel instead of the normal diff content. */
	gitHistoryPanel?: React.ReactNode;
	pinnedBranches?: string[];
	groupBranchesByFolder?: boolean;
	onTogglePinBranch?: (branchName: string) => void;
	/** Submit all review comments; only an acknowledged success may clear the sent snapshot. */
	onSendToTerminal?: (text: string) => Promise<{ ok: boolean; message?: string }>;
}

export function GitView({
	navigateToFile,
	codeNavigationConfig,
	branchStatusSlot,
	commitPanelOpen = false,
	onOpenHistory,
	detachedCheckout,
	changeSummarySlot,
	onCloseHistory,
	workspaceAction,
	taskLinks,
	gitHistoryPanel,
	pinnedBranches,
	groupBranchesByFolder = false,
	onTogglePinBranch,
	onSendToTerminal,
	...hookOptions
}: GitViewProps): React.ReactElement {
	const tabsId = useId();
	const panelId = `${tabsId}-panel`;
	const [isOpeningCompare, setIsOpeningCompare] = useState(false);
	const classic = useClassicStyle();
	const useCommitTreeOverride = !classic && commitPanelOpen;
	const [commitTree, setCommitTree] = useState({ active: useCommitTreeOverride, visible: false });
	if (commitTree.active !== useCommitTreeOverride) {
		// Each Commit visit starts with one file list; don't overwrite the normal Git tree preference.
		setCommitTree({ active: useCommitTreeOverride, visible: false });
	}
	const reviewVisible = !gitHistoryPanel;
	const openHistoryButtonRef = useRef<HTMLButtonElement>(null);
	const closeHistoryButtonRef = useRef<HTMLButtonElement>(null);
	const historyOpenedFromToolbar = useRef(false);
	const { paneRef: diffPaneRef, viewMode, setViewMode } = useInitialDiffLayout();
	const {
		repositoryScope,
		activeTab,
		setActiveTab,
		collapsedDirectories,
		setCollapsedDirectories,
		fileTreeVisible: normalTreeVisible,
		setFileTreeVisible: setNormalTreeVisible,
		fileTreePercent,
		contentRowRef,
		handleFileTreeSeparatorMouseDown,
		selectedPath,
		setSelectedPath,
		handleVisibleDiffPathsChange,
		diffComments,
		reviewDraftKey,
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
		isRefreshing,
		changesError,
		refresh,
		retryFile,
		handleRollbackFile,
	} = useGitView({ ...hookOptions, reviewVisible });
	const compareTotals = useMemo(() => {
		if (activeTab !== "compare" || !hasCompareRefs || isChangesPending || activeFiles === null) return null;
		let additions = 0;
		let deletions = 0;
		for (const file of activeFiles) {
			additions += file.additions;
			deletions += file.deletions;
		}
		return { files: activeFiles.length, additions, deletions };
	}, [activeTab, hasCompareRefs, isChangesPending, activeFiles]);

	const navigateToUncommitted = hookOptions.pendingFileNavigation?.targetView === "git";
	useLayoutEffect(() => {
		if (navigateToUncommitted) {
			historyOpenedFromToolbar.current = false;
			if (!reviewVisible && !conflictResolution.isActive) onCloseHistory?.();
			return;
		}
		if (!historyOpenedFromToolbar.current) return;
		if (!reviewVisible) closeHistoryButtonRef.current?.focus();
		else {
			openHistoryButtonRef.current?.focus();
			historyOpenedFromToolbar.current = false;
		}
	}, [reviewVisible, navigateToUncommitted, conflictResolution.isActive, onCloseHistory]);

	const handlePopOutCompare = () => {
		const sourceRef = activeTab === "uncommitted" ? "HEAD" : compare.sourceRef;
		const targetRef = activeTab === "uncommitted" ? "HEAD" : compare.targetRef;
		if (!hookOptions.currentProjectId || !sourceRef || !targetRef || isOpeningCompare) return;
		setIsOpeningCompare(true);
		void openCompareWindow({
			projectId: hookOptions.currentProjectId,
			taskId: hookOptions.selectedCard?.card.id ?? null,
			...(hookOptions.selectedCard ? { taskCreatedAt: hookOptions.selectedCard.card.createdAt } : {}),
			...(activeTab === "uncommitted" ? { reviewMode: "uncommitted" as const } : {}),
			sourceRef,
			targetRef,
			includeUncommitted: activeTab === "uncommitted" || compare.includeUncommitted,
			threeDotDiff: activeTab === "compare" && compare.threeDotDiff,
			...(selectedPath ? { selectedPath } : {}),
		})
			.catch((error: unknown) => {
				showAppToast({
					intent: "danger",
					message: error instanceof Error ? error.message : "Could not open the Compare window.",
				});
			})
			.finally(() => setIsOpeningCompare(false));
	};

	// --- Conflict resolution early return ---

	if (conflictResolution.isActive && conflictResolution.conflictState) {
		const resolver = (
			<ConflictResolutionPanel
				key={JSON.stringify([
					repositoryScope,
					conflictResolution.conflictState.operation,
					conflictResolution.conflictState.sourceBranch,
					conflictResolution.conflictState.currentStep,
				])}
				repository={repositoryScope}
				conflictState={conflictResolution.conflictState}
				conflictFiles={conflictResolution.conflictFiles}
				resolvedFiles={conflictResolution.resolvedFiles}
				autoMergedFiles={conflictResolution.autoMergedFiles}
				reviewedAutoMergedFiles={conflictResolution.reviewedAutoMergedFiles}
				acceptAutoMergedFile={conflictResolution.acceptAutoMergedFile}
				selectedPath={conflictResolution.selectedPath}
				setSelectedPath={conflictResolution.setSelectedPath}
				resolveFile={conflictResolution.resolveFile}
				continueResolution={conflictResolution.continueResolution}
				abortResolution={conflictResolution.abortResolution}
				isLoading={conflictResolution.isLoading}
				isMutating={conflictResolution.isMutating}
				actionError={conflictResolution.actionError}
			/>
		);
		return workspaceAction || taskLinks ? (
			<div className="flex min-h-0 min-w-0 flex-1 flex-col">
				{workspaceAction && (
					<div className="flex shrink-0 justify-end border-b border-border bg-chrome px-3 py-1">
						{workspaceAction}
					</div>
				)}
				{taskLinks?.()}
				{resolver}
			</div>
		) : (
			resolver
		);
	}

	if (gitHistoryPanel) {
		return (
			<div className="flex min-h-0 min-w-0 flex-1 flex-col bg-surface-0">
				<div className={REPOSITORY_PANEL_HEADER_CLASS}>
					<h2 className="shrink-0 text-[13px] font-ui">Git history</h2>
					<Tooltip content="Double-click a branch to switch to it. Press Escape to close history.">
						<button type="button" className={REPOSITORY_SMALL_ICON_BUTTON_CLASS} aria-label="Git history help">
							<Info size={13} aria-hidden />
						</button>
					</Tooltip>
					<div className="flex-1" />
					{workspaceAction}
					{onCloseHistory ? (
						<Tooltip content="Close history">
							<button
								type="button"
								className={REPOSITORY_ICON_BUTTON_CLASS}
								aria-label="Close history"
								ref={closeHistoryButtonRef}
								onClick={onCloseHistory}
							>
								<X size={14} aria-hidden />
							</button>
						</Tooltip>
					) : (
						branchStatusSlot
					)}
				</div>
				{taskLinks?.()}
				<div className="flex min-h-0 min-w-0 flex-1 overflow-hidden" role="region" aria-label="Git history">
					{gitHistoryPanel}
				</div>
			</div>
		);
	}

	const emptyTitle = deriveEmptyTitle(
		activeTab,
		hasCompareRefs,
		compare.includeUncommitted,
		compare.sourceRef,
		compare.targetRef,
	);

	const compareError = activeTab === "compare" ? changesError : null;
	const showFiles = isRuntimeAvailable || (compareError !== null && activeFiles !== null);
	const refreshBusy = isRefreshing || isChangesPending;
	const hasDrafts = diffComments.size > 0;
	const fileTreeVisible = useCommitTreeOverride ? commitTree.active && commitTree.visible : normalTreeVisible;
	const treeToggleLabel = fileTreeVisible ? "Hide file tree" : "Show file tree";
	const TreeToggleIcon = classic ? PanelLeft : fileTreeVisible ? PanelLeftClose : PanelLeftOpen;
	const handleToggleTree = () => {
		if (useCommitTreeOverride) setCommitTree({ active: true, visible: !fileTreeVisible });
		else setNormalTreeVisible((visible) => !visible);
	};

	const diffLayout = (
		<DiffLayoutSelector
			viewMode={viewMode}
			onViewModeChange={setViewMode}
			labelClassName={classic ? "@max-[956px]/git-view:hidden" : "hidden"}
		/>
	);
	const renderToolbar = (linksTrigger?: ReactNode) => (
		<div
			className={cn(
				REPOSITORY_PANEL_HEADER_CLASS,
				classic
					? "flex-wrap @max-[956px]/git-view:gap-1.5 @max-[956px]/git-view:pl-2"
					: "flex-wrap gap-x-1 gap-y-0.5 px-2 py-1",
			)}
		>
			<Tooltip content={treeToggleLabel}>
				<button
					type="button"
					aria-label={treeToggleLabel}
					aria-expanded={fileTreeVisible}
					onClick={handleToggleTree}
					className={cn(
						REPOSITORY_ICON_BUTTON_CLASS,
						classic
							? "@max-[956px]/git-view:w-auto @max-[956px]/git-view:gap-1 @max-[956px]/git-view:px-1.5"
							: useCommitTreeOverride &&
									"@min-[1120px]/git-view:w-auto @min-[1120px]/git-view:gap-1 @min-[1120px]/git-view:px-1.5",
					)}
				>
					<TreeToggleIcon size={14} aria-hidden />
					<span
						aria-hidden="true"
						className={cn(
							"kb-meta-text hidden text-xs",
							classic
								? "@max-[956px]/git-view:inline"
								: useCommitTreeOverride && "@min-[1120px]/git-view:inline",
						)}
					>
						{fileTreeVisible ? "Hide tree" : "Show tree"}
					</span>
				</button>
			</Tooltip>
			<div role="tablist" aria-label="Git review" className="flex shrink-0 items-center gap-0.5">
				{GIT_TABS.map(({ id, label }, index) => (
					<button
						key={id}
						id={`${tabsId}-${id}`}
						type="button"
						role="tab"
						aria-selected={activeTab === id}
						aria-controls={panelId}
						tabIndex={activeTab === id ? 0 : -1}
						className={REPOSITORY_TAB_CLASS}
						onClick={() => setActiveTab(id)}
						onKeyDown={(event) => {
							const next =
								event.key === "Home"
									? 0
									: event.key === "End"
										? 1
										: event.key === "ArrowLeft" || event.key === "ArrowRight"
											? 1 - index
											: null;
							if (next === null) return;
							event.preventDefault();
							const target = GIT_TABS[next]!;
							setActiveTab(target.id);
							document.getElementById(`${tabsId}-${target.id}`)?.focus();
						}}
					>
						{label}
					</button>
				))}
			</div>
			{compareTotals ? (
				<div
					role="group"
					aria-label="Comparison totals"
					className="kb-meta-text ml-1 shrink-0 whitespace-nowrap font-mono text-xs tabular-nums"
				>
					{compareTotals.files} {compareTotals.files === 1 ? "file" : "files"}
					{compareTotals.additions > 0 && (
						<span className="text-readable-status-green"> +{compareTotals.additions}</span>
					)}
					{compareTotals.deletions > 0 && (
						<span className="text-readable-status-red"> −{compareTotals.deletions}</span>
					)}
				</div>
			) : activeTab === "uncommitted" && changeSummarySlot ? (
				<div
					className={cn(
						"ml-1 min-w-0",
						classic ? "@max-[956px]/git-view:hidden" : "@max-[1120px]/git-view:hidden",
					)}
				>
					{changeSummarySlot}
				</div>
			) : null}
			{linksTrigger && (
				<div className="ml-1 flex shrink-0 items-center border-l border-border-bright pl-1 @max-[650px]/git-view:ml-0 @max-[650px]/git-view:border-0 @max-[650px]/git-view:pl-0">
					{linksTrigger}
				</div>
			)}
			<div className="flex-1" />
			{classic && diffLayout}
			{classic ? (
				branchStatusSlot
			) : (
				<>
					{detachedCheckout ? (
						<Tooltip content={detachedCheckout.tooltip ?? detachedCheckout.label}>
							<span className="kb-meta-text flex min-w-0 max-w-32 items-center gap-1 text-xs @min-[1000px]/git-view:max-w-40">
								<Info size={12} className="shrink-0" aria-hidden />
								<span className="truncate @max-[800px]/git-view:sr-only">{detachedCheckout.label}</span>
							</span>
						</Tooltip>
					) : null}
					{onOpenHistory && (
						<Tooltip content="Git history">
							<button
								type="button"
								aria-label="Open Git history"
								className={cn(
									REPOSITORY_ICON_BUTTON_CLASS,
									"@min-[600px]/git-view:w-auto @min-[600px]/git-view:gap-1 @min-[600px]/git-view:px-2",
								)}
								ref={openHistoryButtonRef}
								onClick={() => {
									historyOpenedFromToolbar.current = true;
									onOpenHistory();
								}}
							>
								<History size={14} aria-hidden />
								<span className="kb-meta-text hidden text-xs @min-[600px]/git-view:inline">History</span>
							</button>
						</Tooltip>
					)}
				</>
			)}
			{!classic && diffLayout}
			{workspaceAction}

			<Tooltip content={activeTab === "compare" ? "Pop out Compare" : "Pop out Uncommitted review"}>
				<button
					type="button"
					aria-label={activeTab === "compare" ? "Pop out Compare" : "Pop out Uncommitted review"}
					onClick={handlePopOutCompare}
					disabled={
						(activeTab === "compare" && !hasCompareRefs) || !hookOptions.currentProjectId || isOpeningCompare
					}
					className={REPOSITORY_ICON_BUTTON_CLASS}
				>
					<ExternalLink size={14} aria-hidden />
				</button>
			</Tooltip>
		</div>
	);

	return (
		<div className="@container/git-view flex min-h-0 min-w-0 flex-1 flex-col bg-surface-0">
			{!classic && taskLinks ? (
				taskLinks((trigger, details) => (
					<>
						{renderToolbar(trigger)}
						{details}
					</>
				))
			) : (
				<>
					{renderToolbar()}
					{taskLinks?.()}
				</>
			)}

			{activeTab === "compare" && (
				<div className={cn("shrink-0 border-b border-border bg-chrome px-3", classic && "py-1")}>
					<CompareBar
						sourceRef={compare.sourceRef}
						targetRef={compare.targetRef}
						isBrowsing={compare.isBrowsing}
						hasOverride={compare.hasOverride}
						branches={compare.branches}
						worktreeBranches={compare.worktreeBranches}
						includeUncommitted={compare.includeUncommitted}
						threeDotDiff={compare.threeDotDiff}
						onSourceRefChange={compare.setSourceRef}
						onTargetRefChange={compare.setTargetRef}
						onResetToDefaults={compare.resetToDefaults}
						onIncludeUncommittedChange={compare.setIncludeUncommitted}
						onThreeDotDiffChange={compare.setThreeDotDiff}
						pinnedBranches={pinnedBranches}
						groupBranchesByFolder={groupBranchesByFolder}
						onTogglePinBranch={onTogglePinBranch}
						trailingControls={
							<Tooltip content="Refresh review">
								<button
									type="button"
									className={REPOSITORY_ICON_BUTTON_CLASS}
									aria-label="Refresh review"
									aria-busy={refreshBusy}
									disabled={!hasCompareRefs || !hookOptions.currentProjectId || refreshBusy}
									onClick={() => void refresh()}
								>
									<RefreshCw size={14} aria-hidden />
								</button>
							</Tooltip>
						}
					/>
				</div>
			)}
			{compareError && (
				<p role="alert" className="border-b border-border px-3 py-2 text-xs text-readable-status-red">
					{activeFiles === null
						? "Could not load comparison."
						: "Could not refresh comparison. Showing the last loaded review."}{" "}
					{compareError}
				</p>
			)}

			<div
				id={panelId}
				role="tabpanel"
				aria-labelledby={`${tabsId}-${activeTab}`}
				tabIndex={0}
				ref={contentRowRef}
				className="flex min-h-0 flex-1 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-border-focus"
			>
				{activeTab === "compare" && !hasCompareRefs && !hasDrafts ? (
					<GitViewEmptyPanel title="Select a branch to compare against." />
				) : isChangesPending && !hasDrafts ? (
					<GitViewLoadingPanel />
				) : compareError && !activeFiles?.length && !hasDrafts ? null : !showFiles && !hasDrafts ? (
					<GitViewEmptyPanel title="Git review unavailable." />
				) : hasNoChanges && !hasDrafts ? (
					<GitViewEmptyPanel title={emptyTitle} />
				) : (
					<>
						{fileTreeVisible && (
							<>
								<div
									style={{
										display: "flex",
										flex: `0 0 ${fileTreePercent}`,
										// Keep file names readable when a side panel narrows the view (same floor as Files).
										minWidth: "min(50%, 13rem)",
										minHeight: 0,
									}}
								>
									<FileTreePanel
										collapsedDirectories={collapsedDirectories}
										onCollapsedDirectoriesChange={setCollapsedDirectories}
										projectFiles={showFiles ? activeFiles : null}
										selectedPath={selectedPath}
										onSelectPath={setSelectedPath}
										panelFlex="1 1 0"
										navigateToFile={navigateToFile}
									/>
								</div>
								<ResizeHandle
									orientation="vertical"
									ariaLabel="Resize git view file tree"
									onMouseDown={handleFileTreeSeparatorMouseDown}
									className="z-10"
								/>
							</>
						)}
						<div
							ref={diffPaneRef}
							data-diff-layout-pane
							data-file-tree-hidden={!fileTreeVisible || undefined}
							style={{
								display: "flex",
								// Take the remaining width, so the tree's minimum never pushes the diff off screen.
								flex: "1 1 0",
								minWidth: 0,
								minHeight: 0,
							}}
						>
							<DiffViewerPanel
								codeNavigationConfig={codeNavigationConfig}
								reviewScope={{
									repository: repositoryScope,
									revisions: {
										kind: activeTab === "uncommitted" ? "working-copy" : "compare",
										base: activeTab === "uncommitted" ? "HEAD" : (compare.targetRef ?? ""),
										head:
											activeTab === "uncommitted" || compare.includeUncommitted
												? "WORKTREE"
												: (compare.sourceRef ?? ""),
										headSource:
											activeTab === "uncommitted" || compare.includeUncommitted
												? "live-worktree"
												: "revision",
										mode: activeTab === "compare" && compare.threeDotDiff ? "three_dot" : "two_dot",
									},
								}}
								agentContextSource={
									activeTab === "uncommitted"
										? "Uncommitted: HEAD → working copy"
										: `Compare: ${compare.targetRef} → ${compare.includeUncommitted ? "working copy" : compare.sourceRef}${compare.threeDotDiff ? " (merge-base comparison)" : ""}`
								}
								projectFiles={
									showFiles && !isChangesPending && (activeTab !== "compare" || hasCompareRefs)
										? enrichedFiles
										: null
								}
								selectedPath={selectedPath}
								onSelectedPathChange={setSelectedPath}
								onVisiblePathsChange={handleVisibleDiffPathsChange}
								onRollbackFile={activeTab === "uncommitted" ? handleRollbackFile : undefined}
								viewMode={viewMode}
								comments={diffComments}
								reviewDraftKey={reviewDraftKey}
								onCommentsChange={setDiffComments}
								onSendToTerminal={onSendToTerminal}
								navigateToFile={navigateToFile}
								fileLoadingState={fileLoadingState}
								onRetryFile={activeTab === "compare" ? retryFile : undefined}
							/>
						</div>
					</>
				)}
			</div>
		</div>
	);
}
