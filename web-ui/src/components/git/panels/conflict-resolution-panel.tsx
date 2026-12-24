import { AlertTriangle, Check, CheckCircle, FileCheck, GitMerge, GitPullRequest, XCircle } from "lucide-react";
import { useMemo } from "react";
import { ReviewDocumentDiff } from "@/components/editor/review-document-diff";
import { REPOSITORY_TREE_ROW_CLASS } from "@/components/git/repository-toolbar-styles";
import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";
import { Spinner } from "@/components/ui/spinner";
import type { FileBrowserScopeOptions } from "@/hooks/git/file-browser-scope";
import { createReviewDocument } from "@/hooks/git/review-document";
import type { RuntimeAutoMergedFile, RuntimeConflictFile, RuntimeConflictState } from "@/runtime/types";
import { ConflictResultEditor } from "./conflict-result-editor";

export interface ConflictResolutionPanelProps {
	repository: FileBrowserScopeOptions;
	conflictState: RuntimeConflictState;
	conflictFiles: RuntimeConflictFile[];
	resolvedFiles: ReadonlySet<string>;
	autoMergedFiles: RuntimeAutoMergedFile[];
	reviewedAutoMergedFiles: ReadonlySet<string>;
	acceptAutoMergedFile: (path: string) => void;
	selectedPath: string | null;
	setSelectedPath: (path: string | null) => void;
	resolveFile: (
		path: string,
		resolution: "ours" | "theirs" | "manual",
		expectedContentHash?: string,
	) => Promise<{ ok: boolean; error?: string }>;
	continueResolution: () => Promise<unknown>;
	abortResolution: () => Promise<unknown>;
	isLoading: boolean;
	isMutating: boolean;
	actionError: string | null;
}

function getBasename(filePath: string): string {
	const lastSlash = filePath.lastIndexOf("/");
	return lastSlash === -1 ? filePath : filePath.slice(lastSlash + 1);
}

function ConflictDetailPane({
	repository,
	isMutating,
	selectedPath,
	conflictFiles,
	resolvedFiles,
	autoMergedFiles,
	reviewedAutoMergedFiles,
	acceptAutoMergedFile,
	resolveFile,
	isLoading,
}: {
	repository: FileBrowserScopeOptions;
	isMutating: boolean;
	selectedPath: string | null;
	conflictFiles: RuntimeConflictFile[];
	resolvedFiles: ReadonlySet<string>;
	autoMergedFiles: RuntimeAutoMergedFile[];
	reviewedAutoMergedFiles: ReadonlySet<string>;
	acceptAutoMergedFile: (path: string) => void;
	resolveFile: (
		path: string,
		resolution: "ours" | "theirs" | "manual",
		expectedContentHash?: string,
	) => Promise<{ ok: boolean; error?: string }>;
	isLoading: boolean;
}): React.ReactElement {
	// No file selected — show placeholder.
	if (selectedPath === null) {
		return (
			<div className="flex flex-col flex-1 min-w-0 items-center justify-center">
				<span className="text-[13px] text-text-secondary">Select a file to view conflict details</span>
			</div>
		);
	}

	// File is resolved (conflict resolved).
	if (resolvedFiles.has(selectedPath)) {
		return (
			<div className="flex flex-col flex-1 min-w-0 items-center justify-center gap-2">
				<CheckCircle size={28} className="text-status-green" />
				<span className="text-[13px] text-text-primary font-medium">File resolved</span>
				<span className="text-[12px] text-text-secondary">{getBasename(selectedPath)}</span>
			</div>
		);
	}

	// Check if this is an auto-merged file.
	const autoMergedFile = autoMergedFiles.find((f) => f.path === selectedPath);
	if (autoMergedFile) {
		const isReviewed = reviewedAutoMergedFiles.has(selectedPath);

		return (
			<div className="flex flex-col flex-1 min-w-0 min-h-0">
				{/* Header */}
				<div className="flex items-center gap-2 px-3 py-1.5 border-b border-border bg-chrome shrink-0">
					<span className="text-[12px] text-text-secondary font-medium">Auto-merged changes</span>
					<span className="text-[11px] text-text-secondary">{selectedPath}</span>
				</div>
				{/* Diff */}
				<div className="flex-1 min-h-0 overflow-auto">
					<ReviewDocumentDiff
						document={createReviewDocument(
							{ repository, revisions: { kind: "auto-merge", base: "HEAD", head: ":0" } },
							autoMergedFile,
							{ kind: "text", oldText: autoMergedFile.oldContent, newText: autoMergedFile.newContent },
						)}
					/>
				</div>
				{/* Accept button */}
				<div className="flex items-center gap-2 px-3 py-2 border-t border-border bg-chrome shrink-0">
					{isReviewed ? (
						<span className="flex items-center gap-1.5 text-[12px] text-status-green">
							<CheckCircle size={14} /> Accepted
						</span>
					) : (
						<Button
							variant="primary"
							size="sm"
							icon={<Check size={14} />}
							onClick={() => acceptAutoMergedFile(selectedPath)}
						>
							Accept Auto-merge
						</Button>
					)}
				</div>
			</div>
		);
	}

	// File is unresolved conflict — look it up in loaded conflict files.
	const selectedFile = conflictFiles.find((f) => f.path === selectedPath);

	// Still loading / not yet fetched.
	if (!selectedFile) {
		return (
			<div className="flex flex-col flex-1 min-w-0 items-center justify-center gap-2">
				{isLoading ? (
					<>
						<Spinner size={20} />
						<span className="text-[13px] text-text-secondary">Loading conflict data...</span>
					</>
				) : (
					<span className="text-[13px] text-text-secondary">Conflict data unavailable for this file</span>
				)}
			</div>
		);
	}

	return (
		<ConflictResultEditor
			file={selectedFile}
			repository={repository}
			isMutating={isMutating}
			resolveFile={resolveFile}
		/>
	);
}

export function ConflictResolutionPanel({
	repository,
	conflictState,
	conflictFiles,
	resolvedFiles,
	autoMergedFiles,
	reviewedAutoMergedFiles,
	acceptAutoMergedFile,
	selectedPath,
	setSelectedPath,
	resolveFile,
	continueResolution,
	abortResolution,
	isLoading,
	isMutating,
	actionError,
}: ConflictResolutionPanelProps): React.ReactElement {
	const isMerge = conflictState.operation === "merge";
	const operationLabel = isMerge ? "Merge" : conflictState.operation === "revert" ? "Revert" : "Rebase";
	const OperationIcon = isMerge ? GitMerge : GitPullRequest;

	const unresolvedCount = conflictState.conflictedFiles.length;
	const totalConflictFiles = unresolvedCount + resolvedFiles.size;
	const allConflictsResolved = unresolvedCount === 0;

	// After resolving a conflict, `git add` stages the file. On the next metadata poll,
	// computeAutoMergedFiles sees it in `git diff --cached` and — since it's no longer in
	// the conflicted set — re-classifies it as "auto-merged". Filter those out: files the
	// user already resolved as conflicts don't need a second review in the auto-merged section.
	const effectiveAutoMergedPaths = useMemo(
		() => conflictState.autoMergedFiles.filter((f) => !resolvedFiles.has(f)),
		[conflictState.autoMergedFiles, resolvedFiles],
	);
	const autoMergedCount = effectiveAutoMergedPaths.length;

	// Build combined file list: unresolved conflicts first, resolved conflicts, then auto-merged.
	const allFiles = useMemo(() => {
		const unresolved = conflictState.conflictedFiles.map((path) => ({
			path,
			resolved: false,
			section: "conflict" as const,
		}));
		const resolved = Array.from(resolvedFiles)
			.filter((path) => !conflictState.conflictedFiles.includes(path))
			.map((path) => ({
				path,
				resolved: true,
				section: "conflict" as const,
			}));
		const autoMerged = effectiveAutoMergedPaths.map((path) => ({
			path,
			resolved: reviewedAutoMergedFiles.has(path),
			section: "auto_merged" as const,
		}));
		return [...unresolved, ...resolved, ...autoMerged];
	}, [conflictState.conflictedFiles, effectiveAutoMergedPaths, resolvedFiles, reviewedAutoMergedFiles]);

	// Banner text
	const bannerText = useMemo(() => {
		const conflictSuffix = `${unresolvedCount} ${unresolvedCount === 1 ? "conflict" : "conflicts"} remaining`;
		if (conflictState.operation !== "rebase") {
			return `${operationLabel} in progress \u2014 ${conflictSuffix}`;
		}
		const { currentStep, totalSteps } = conflictState;
		if (currentStep != null && totalSteps != null) {
			return `Rebase in progress \u2014 commit ${currentStep} of ${totalSteps} \u2014 ${conflictSuffix}`;
		}
		return `Rebase in progress \u2014 ${conflictSuffix}`;
	}, [operationLabel, unresolvedCount, conflictState]);

	// Progress text
	const progressText = useMemo(() => {
		const conflictPart = `${resolvedFiles.size}/${totalConflictFiles} conflicts`;
		if (autoMergedCount === 0) return `${conflictPart} resolved`;
		const reviewedCount = effectiveAutoMergedPaths.filter((f) => reviewedAutoMergedFiles.has(f)).length;
		const autoMergedPart = `${reviewedCount}/${autoMergedCount} auto-merged`;
		return `${conflictPart} resolved, ${autoMergedPart} reviewed`;
	}, [resolvedFiles.size, totalConflictFiles, autoMergedCount, effectiveAutoMergedPaths, reviewedAutoMergedFiles]);

	// Track where the auto-merged section starts for rendering a header.
	const autoMergedStartIndex = allFiles.findIndex((f) => f.section === "auto_merged");

	return (
		<div className="flex flex-col flex-1 min-h-0 min-w-0 bg-editor">
			{/* Banner */}
			<div className="flex items-center gap-2 px-3 py-2 bg-status-orange/10 border-l-2 border-status-orange shrink-0">
				<OperationIcon size={16} className="text-status-orange shrink-0" />
				<span className="text-[13px] text-text-primary font-medium">{bannerText}</span>
			</div>

			{/* Content area */}
			<div className="flex flex-1 min-h-0">
				{/* Left pane — file list */}
				<div className="flex flex-col w-[min(40%,250px)] shrink-0 border-r border-border bg-tree overflow-y-auto overscroll-contain">
					{allFiles.map((file, index) => {
						const isSelected = file.path === selectedPath;
						const showAutoMergedHeader = index === autoMergedStartIndex && autoMergedStartIndex > 0;
						return (
							<div key={file.path}>
								{showAutoMergedHeader && (
									<div className="px-3 py-1 text-[10px] font-semibold uppercase tracking-wide text-text-secondary border-t border-border mt-1">
										Auto-merged
									</div>
								)}
								<button
									type="button"
									className={cn(
										REPOSITORY_TREE_ROW_CLASS,
										"relative cursor-pointer",
										isSelected && "kb-selection-marker",
									)}
									aria-current={isSelected || undefined}
									onClick={() => setSelectedPath(file.path)}
								>
									{file.section === "auto_merged" ? (
										file.resolved ? (
											<Check size={14} className="text-status-green shrink-0" />
										) : (
											<FileCheck size={14} className="text-status-blue shrink-0" />
										)
									) : file.resolved ? (
										<Check size={14} className="text-status-green shrink-0" />
									) : (
										<AlertTriangle size={14} className="text-status-orange shrink-0" />
									)}
									<span className="truncate" title={file.path}>
										{getBasename(file.path)}
									</span>
								</button>
							</div>
						);
					})}
				</div>

				{/* Right pane — detail view */}
				<ConflictDetailPane
					repository={repository}
					isMutating={isMutating}
					selectedPath={selectedPath}
					conflictFiles={conflictFiles}
					resolvedFiles={resolvedFiles}
					autoMergedFiles={autoMergedFiles}
					reviewedAutoMergedFiles={reviewedAutoMergedFiles}
					acceptAutoMergedFile={acceptAutoMergedFile}
					resolveFile={resolveFile}
					isLoading={isLoading}
				/>
			</div>

			{actionError && (
				<div
					role="alert"
					className="px-3 py-2 border-t border-status-red/40 bg-status-red/10 text-[12px] text-readable-status-red whitespace-pre-wrap break-words max-h-40 overflow-y-auto shrink-0"
				>
					{actionError}
				</div>
			)}
			{/* Action bar */}
			<div className="flex items-center justify-between px-3 py-2 border-t border-border bg-chrome shrink-0">
				<div className="text-[12px] text-text-secondary">
					<div>{progressText}</div>
					{autoMergedCount > 0 && <div>Reviewing auto-merged files is optional.</div>}
				</div>
				<div className="flex items-center gap-2">
					<Button
						variant="danger"
						size="sm"
						icon={<XCircle size={14} className="text-status-red" />}
						disabled={isMutating}
						onClick={() => void abortResolution()}
					>
						Abort {operationLabel}
					</Button>
					<Button
						variant="primary"
						size="sm"
						icon={<CheckCircle size={14} />}
						disabled={!allConflictsResolved || isMutating}
						onClick={() => void continueResolution()}
					>
						Complete {operationLabel}
					</Button>
				</div>
			</div>
		</div>
	);
}
