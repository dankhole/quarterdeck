import { ExternalLink, Info, PanelLeft, X } from "lucide-react";
import { useId, useState } from "react";
import { showAppToast } from "@/components/app-toaster";
import { openCompareWindow } from "@/components/compare-window/open-compare-window";

import { CompareBar } from "@/components/git/git-view-compare-bar";
import { GitViewEmptyPanel, GitViewLoadingPanel } from "@/components/git/git-view-empty";
import { ConflictResolutionPanel } from "@/components/git/panels/conflict-resolution-panel";
import { DiffLayoutSelector } from "@/components/git/panels/diff-layout-selector";
import { DiffViewerPanel } from "@/components/git/panels/diff-viewer-panel";
import { FileTreePanel } from "@/components/git/panels/file-tree-panel";
import {
	REPOSITORY_ICON_BUTTON_CLASS,
	REPOSITORY_PANEL_HEADER_CLASS,
	REPOSITORY_SMALL_ICON_BUTTON_CLASS,
	REPOSITORY_TAB_CLASS,
} from "@/components/git/repository-toolbar-styles";
import { cn } from "@/components/ui/cn";
import { Tooltip } from "@/components/ui/tooltip";
import type { CodeNavigationConfig } from "@/hooks/git/code-navigation";
import { deriveEmptyTitle } from "@/hooks/git/git-view";
import type { FileNavigation } from "@/hooks/git/use-git-navigation";
import { type UseGitViewOptions, useGitView } from "@/hooks/git/use-git-view";
import { useInitialDiffLayout } from "@/hooks/git/use-initial-diff-layout";
import { ResizeHandle } from "@/resize/resize-handle";

const GIT_TABS = [
	{ id: "uncommitted", label: "Uncommitted" },
	{ id: "compare", label: "Compare" },
] as const;

// --- Main component ---

export interface GitViewProps extends UseGitViewOptions {
	/** Navigate to a file in a different main view (e.g. file browser). */
	navigateToFile?: (nav: FileNavigation) => void;
	codeNavigationConfig?: CodeNavigationConfig | null;
	/** Branch pill and repository status controls rendered in the tab bar. */
	branchStatusSlot?: React.ReactNode;
	/** Change counts associated with the branch, displayed beside the review tabs. */
	changeSummarySlot?: React.ReactNode;
	onCloseHistory?: () => void;
	/** Task-only workspace control, not part of the Git review's state. */
	workspaceAction?: React.ReactNode;
	/** Task links disclosure, below the review toolbar and above the diff. */
	taskLinks?: React.ReactNode;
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
	const { paneRef: diffPaneRef, viewMode, setViewMode } = useInitialDiffLayout();
	const {
		repositoryScope,
		activeTab,
		setActiveTab,
		collapsedDirectories,
		setCollapsedDirectories,
		fileTreeVisible,
		setFileTreeVisible,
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
		handleRollbackFile,
	} = useGitView({ ...hookOptions, reviewVisible: !gitHistoryPanel });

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
				{taskLinks}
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
					<h2 className="shrink-0 text-[13px] font-semibold">Git history</h2>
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
								onClick={onCloseHistory}
							>
								<X size={14} aria-hidden />
							</button>
						</Tooltip>
					) : (
						branchStatusSlot
					)}
				</div>
				{taskLinks}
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

	const treeToggleLabel = fileTreeVisible ? "Hide file tree" : "Show file tree";

	return (
		<div className="@container/git-view flex min-h-0 min-w-0 flex-1 flex-col bg-surface-0">
			<div
				className={cn(
					REPOSITORY_PANEL_HEADER_CLASS,
					"flex-wrap @max-[956px]/git-view:gap-1.5 @max-[956px]/git-view:pl-2",
				)}
			>
				<Tooltip content={treeToggleLabel}>
					<button
						type="button"
						aria-label={treeToggleLabel}
						aria-expanded={fileTreeVisible}
						onClick={() => setFileTreeVisible((v) => !v)}
						className={cn(
							REPOSITORY_ICON_BUTTON_CLASS,
							"@max-[956px]/git-view:w-auto @max-[956px]/git-view:gap-1 @max-[956px]/git-view:px-1.5",
						)}
					>
						<PanelLeft size={14} aria-hidden />
						<span aria-hidden="true" className="kb-meta-text hidden text-xs @max-[956px]/git-view:inline">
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
				{changeSummarySlot && <div className="ml-1 min-w-0 @max-[956px]/git-view:hidden">{changeSummarySlot}</div>}
				<div className="flex-1" />

				<DiffLayoutSelector
					viewMode={viewMode}
					onViewModeChange={setViewMode}
					labelClassName="@max-[956px]/git-view:hidden"
				/>

				{branchStatusSlot}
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
			{taskLinks}

			{activeTab === "compare" && (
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
				/>
			)}

			<div
				id={panelId}
				role="tabpanel"
				aria-labelledby={`${tabsId}-${activeTab}`}
				tabIndex={0}
				ref={contentRowRef}
				className="flex min-h-0 flex-1 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-border-focus"
			>
				{activeTab === "compare" && !hasCompareRefs && diffComments.size === 0 ? (
					<GitViewEmptyPanel title="Select a branch to compare against." />
				) : isChangesPending && diffComments.size === 0 ? (
					<GitViewLoadingPanel />
				) : hasNoChanges && diffComments.size === 0 ? (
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
										projectFiles={isRuntimeAvailable ? activeFiles : null}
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
									isRuntimeAvailable && !isChangesPending && (activeTab !== "compare" || hasCompareRefs)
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
							/>
						</div>
					</>
				)}
			</div>
		</div>
	);
}
