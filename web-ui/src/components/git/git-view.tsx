import { ExternalLink, PanelLeft } from "lucide-react";
import { useState } from "react";
import { showAppToast } from "@/components/app-toaster";
import { openCompareWindow } from "@/components/compare-window/open-compare-window";

import { CompareBar } from "@/components/git/git-view-compare-bar";
import { GitViewEmptyPanel, GitViewLoadingPanel } from "@/components/git/git-view-empty";
import { ConflictResolutionPanel } from "@/components/git/panels/conflict-resolution-panel";
import { DiffLayoutSelector } from "@/components/git/panels/diff-layout-selector";
import { DiffViewerPanel } from "@/components/git/panels/diff-viewer-panel";
import type { DiffViewMode } from "@/components/git/panels/diff-viewer-utils";
import { FileTreePanel } from "@/components/git/panels/file-tree-panel";
import { cn } from "@/components/ui/cn";
import { Tooltip } from "@/components/ui/tooltip";
import type { CodeNavigationConfig } from "@/hooks/git/code-navigation";
import { deriveEmptyTitle } from "@/hooks/git/git-view";
import type { FileNavigation } from "@/hooks/git/use-git-navigation";
import { type UseGitViewOptions, useGitView } from "@/hooks/git/use-git-view";
import { ResizeHandle } from "@/resize/resize-handle";

// --- Tab button ---

function TabButton({
	active,
	disabled,
	onClick,
	children,
}: {
	active: boolean;
	disabled?: boolean;
	onClick: () => void;
	children: React.ReactNode;
}): React.ReactElement {
	return (
		<button
			type="button"
			onClick={onClick}
			disabled={disabled}
			className={cn(
				"px-2.5 py-1 rounded-md text-xs font-medium border-0 cursor-pointer",
				disabled
					? "opacity-35 cursor-not-allowed text-text-tertiary"
					: active
						? "bg-surface-3 text-text-primary"
						: "bg-transparent text-text-secondary hover:text-text-primary hover:bg-surface-2",
			)}
		>
			{children}
		</button>
	);
}

// --- Main component ---

export interface GitViewProps extends UseGitViewOptions {
	/** Navigate to a file in a different main view (e.g. file browser). */
	navigateToFile?: (nav: FileNavigation) => void;
	codeNavigationConfig?: CodeNavigationConfig | null;
	/** Slot for the branch pill + git status controls rendered in the tab bar. */
	branchStatusSlot?: React.ReactNode;
	/** Task-only workspace control, not part of the Git review's state. */
	workspaceAction?: React.ReactNode;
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
	workspaceAction,
	gitHistoryPanel,
	pinnedBranches,
	groupBranchesByFolder = false,
	onTogglePinBranch,
	onSendToTerminal,
	...hookOptions
}: GitViewProps): React.ReactElement {
	const [isOpeningCompare, setIsOpeningCompare] = useState(false);
	const [viewMode, setViewMode] = useState<DiffViewMode>("split");
	const {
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
		return workspaceAction ? (
			<div className="flex min-h-0 min-w-0 flex-1 flex-col">
				<div className="flex shrink-0 justify-end border-b border-border bg-surface-1 px-3 py-1">
					{workspaceAction}
				</div>
				{resolver}
			</div>
		) : (
			resolver
		);
	}

	const emptyTitle = deriveEmptyTitle(
		activeTab,
		hasCompareRefs,
		compare.includeUncommitted,
		compare.sourceRef,
		compare.targetRef,
	);

	return (
		<div className="flex flex-col flex-1 min-h-0 min-w-0">
			{/* Tab bar */}
			<div className="flex min-h-9 shrink-0 flex-wrap items-center gap-1 border-b border-border bg-surface-1 px-3 py-1">
				<TabButton active={activeTab === "uncommitted"} onClick={() => setActiveTab("uncommitted")}>
					Uncommitted
				</TabButton>
				<TabButton active={activeTab === "compare"} onClick={() => setActiveTab("compare")}>
					Compare
				</TabButton>

				<div className="flex-1" />

				{!gitHistoryPanel ? <DiffLayoutSelector viewMode={viewMode} onViewModeChange={setViewMode} /> : null}

				{branchStatusSlot}
				{workspaceAction}

				{!gitHistoryPanel ? (
					<Tooltip content={activeTab === "compare" ? "Pop out Compare" : "Pop out Uncommitted review"}>
						<button
							type="button"
							aria-label={activeTab === "compare" ? "Pop out Compare" : "Pop out Uncommitted review"}
							onClick={handlePopOutCompare}
							disabled={
								(activeTab === "compare" && !hasCompareRefs) ||
								!hookOptions.currentProjectId ||
								isOpeningCompare
							}
							className="flex items-center justify-center w-6 h-6 rounded-md border-0 cursor-pointer bg-transparent text-text-tertiary hover:text-text-secondary hover:bg-surface-2 disabled:opacity-35 disabled:cursor-not-allowed"
						>
							<ExternalLink size={14} />
						</button>
					</Tooltip>
				) : null}

				<Tooltip content={fileTreeVisible ? "Hide file tree" : "Show file tree"}>
					<button
						type="button"
						onClick={() => setFileTreeVisible((v) => !v)}
						className={cn(
							"flex items-center justify-center w-6 h-6 rounded-md border-0 cursor-pointer",
							fileTreeVisible
								? "bg-surface-3 text-text-primary"
								: "bg-transparent text-text-tertiary hover:text-text-secondary hover:bg-surface-2",
						)}
					>
						<PanelLeft size={14} />
					</button>
				</Tooltip>
			</div>

			{/* Compare bar — only shown when Compare tab is active and git history is not open */}
			{activeTab === "compare" && !gitHistoryPanel && (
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

			{/* Content area: git history panel OR file tree + diff */}
			{gitHistoryPanel ? (
				<div className="flex flex-1 min-h-0 min-w-0 overflow-hidden">{gitHistoryPanel}</div>
			) : (
				<div ref={contentRowRef} className="flex flex-1 min-h-0">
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
											minWidth: 0,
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
								style={{
									display: "flex",
									flex: fileTreeVisible ? `0 0 ${contentPercent}` : "1 1 0",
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
			)}
		</div>
	);
}
