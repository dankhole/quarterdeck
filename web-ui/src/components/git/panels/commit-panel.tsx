import * as Checkbox from "@radix-ui/react-checkbox";
import * as ContextMenu from "@radix-ui/react-context-menu";
import {
	Check,
	ChevronDown,
	ChevronRight,
	ClipboardCopy,
	FileSearch,
	FolderGit2,
	GitCompare,
	GripHorizontal,
	MessageSquare,
	Minus,
	Sparkles,
	Undo2,
	X,
} from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
import { FileRowName } from "@/components/git/file-row-name";
import { CONTEXT_MENU_ITEM_CLASS, copyToClipboard } from "@/components/git/panels/context-menu-utils";
import { FILE_CHANGE_MARKERS } from "@/components/git/panels/file-change-marker";
import {
	REPOSITORY_FILE_LETTER_CLASS,
	REPOSITORY_FILE_ROW_CLASS,
	REPOSITORY_ICON_BUTTON_CLASS,
} from "@/components/git/repository-toolbar-styles";
import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";
import {
	AlertDialog,
	AlertDialogAction,
	AlertDialogBody,
	AlertDialogCancel,
	AlertDialogDescription,
	AlertDialogFooter,
	AlertDialogHeader,
	AlertDialogTitle,
} from "@/components/ui/dialog";
import { Spinner } from "@/components/ui/spinner";
import { Tooltip } from "@/components/ui/tooltip";
import { isNestedRepository } from "@/hooks/git/commit-panel";
import { COMMIT_CHANGES_LIST_MIN_HEIGHT } from "@/hooks/git/commit-panel-layout";
import { useCommitPanel } from "@/hooks/git/use-commit-panel";
import { useCommitPanelLayout } from "@/hooks/git/use-commit-panel-layout";
import type { FileNavigation } from "@/hooks/git/use-git-navigation";
import { ResizeHandle } from "@/resize/resize-handle";
import type { RuntimeWorkdirFileChange } from "@/runtime/types";
import { useHomeStashCount } from "@/stores/project-metadata-store";
import { StashListSection } from "./stash-list-section";

export interface CommitPanelProps {
	projectId: string;
	taskId: string | null;
	baseRef: string | null;
	navigateToFile?: (nav: FileNavigation) => void;
}

function CommitFileRow({
	file,
	checked,
	onToggle,
	onRollback,
	onNavigateToFile,
}: {
	file: RuntimeWorkdirFileChange;
	checked: boolean;
	onToggle: () => void;
	onRollback: () => void;
	onNavigateToFile?: (nav: FileNavigation) => void;
}): React.ReactElement {
	if (isNestedRepository(file)) {
		return (
			<div className="flex items-start gap-1.5 px-2 py-1 min-w-0">
				<Checkbox.Root
					checked={false}
					disabled
					aria-label={`Exclude nested repository ${file.path}`}
					className="w-4 h-4 shrink-0 rounded-sm border border-border bg-surface-2 opacity-50"
				/>
				<FolderGit2 size={14} className="shrink-0 text-text-tertiary" />
				<div className="min-w-0 text-readable-gray">
					<div className="truncate text-[13px]" title={file.path}>
						{file.path}
					</div>
					<p className="text-[11px]">Nested repository. Manage its changes separately; excluded from selection.</p>
				</div>
			</div>
		);
	}

	const badge = FILE_CHANGE_MARKERS[file.status];
	const folderEnd = file.path.lastIndexOf("/");
	const fileName = file.path.slice(folderEnd + 1);
	const canRollback = file.status !== "renamed" && file.status !== "copied";
	const FileLabel = onNavigateToFile ? "button" : "span";
	const openDiff = () => onNavigateToFile?.({ targetView: "git", filePath: file.path });

	return (
		<ContextMenu.Root>
			<ContextMenu.Trigger asChild>
				<div
					className={cn(
						REPOSITORY_FILE_ROW_CLASS,
						"grid min-h-[26px] cursor-default grid-cols-[auto_auto_minmax(0,1fr)_auto] hover:bg-surface-3 @max-[240px]/commit-panel:gap-x-1 @max-[240px]/commit-panel:px-1 @max-[160px]/commit-panel:grid-cols-[auto_auto_minmax(0,1fr)]",
					)}
				>
					<Checkbox.Root
						checked={checked}
						onCheckedChange={onToggle}
						aria-label={file.path}
						className="relative grid size-6 shrink-0 cursor-pointer place-items-center rounded-sm before:pointer-events-none before:absolute before:inset-[5px] before:rounded-[3px] before:border before:border-border-bright before:bg-surface-2 data-[state=checked]:before:border-accent data-[state=checked]:before:bg-accent focus-visible:outline-2 focus-visible:outline-border-focus"
					>
						<Checkbox.Indicator>
							<Check size={12} className="relative text-accent-foreground" />
						</Checkbox.Indicator>
					</Checkbox.Root>
					<span className={cn(REPOSITORY_FILE_LETTER_CLASS, badge.className)}>{badge.letter}</span>
					<FileLabel
						className={cn(
							"@container/commit-file-name flex min-w-0 items-baseline text-left",
							onNavigateToFile &&
								"min-h-6 cursor-pointer items-center rounded-sm hover:text-text-primary focus-visible:outline-2 focus-visible:outline-border-focus [&:is(:hover,:focus-visible)>span:first-child]:underline",
						)}
						title={file.path}
						type={onNavigateToFile ? "button" : undefined}
						aria-label={onNavigateToFile ? `Review changes to ${file.path}` : undefined}
						onClick={onNavigateToFile ? openDiff : undefined}
					>
						<span className="flex min-w-0 max-w-full shrink-0">
							<FileRowName name={fileName} path={file.path} />
						</span>
						{folderEnd > 0 ? (
							<span
								className="@container/commit-file-folder kb-meta-text min-w-0 w-[38%] shrink @max-[7rem]/commit-file-name:hidden"
								aria-hidden="true"
							>
								{/* Hide fragments too narrow to show a useful prefix before the ellipsis. */}
								<span className="block truncate pl-1 @max-[2.5rem]/commit-file-folder:hidden">
									{file.path.slice(0, folderEnd)}
								</span>
							</span>
						) : null}
					</FileLabel>
					{file.additions > 0 || file.deletions > 0 ? (
						<span className="flex shrink-0 gap-1 font-mono text-[11px] @max-[240px]/commit-panel:text-xs @max-[160px]/commit-panel:col-start-3">
							{file.additions > 0 ? <span className="text-readable-status-green">+{file.additions}</span> : null}
							{file.deletions > 0 ? <span className="kb-git-removal-text">−{file.deletions}</span> : null}
						</span>
					) : null}
				</div>
			</ContextMenu.Trigger>
			<ContextMenu.Portal>
				<ContextMenu.Content className="z-50 min-w-[160px] rounded-md border border-border-bright bg-surface-1 p-1 shadow-lg">
					<ContextMenu.Item
						className={cn(CONTEXT_MENU_ITEM_CLASS, canRollback ? "text-readable-status-red" : "opacity-50")}
						disabled={!canRollback}
						onSelect={canRollback ? onRollback : undefined}
					>
						<Undo2 size={14} className={canRollback ? "text-status-red" : "text-text-tertiary"} />
						{canRollback ? "Rollback" : "Cannot rollback renamed/copied"}
					</ContextMenu.Item>
					{onNavigateToFile ? (
						<>
							<ContextMenu.Item className={CONTEXT_MENU_ITEM_CLASS} onSelect={openDiff}>
								<GitCompare size={14} className="text-text-secondary" />
								Open in Diff Viewer
							</ContextMenu.Item>
							<ContextMenu.Item
								className={CONTEXT_MENU_ITEM_CLASS}
								onSelect={() => onNavigateToFile({ targetView: "files", filePath: file.path })}
							>
								<FileSearch size={14} className="text-text-secondary" />
								Open in File Browser
							</ContextMenu.Item>
						</>
					) : null}
					<ContextMenu.Separator className="h-px bg-border my-1" />
					<ContextMenu.Item className={CONTEXT_MENU_ITEM_CLASS} onSelect={() => copyToClipboard(fileName, "Name")}>
						<ClipboardCopy size={14} className="text-text-secondary" />
						Copy name
					</ContextMenu.Item>
					<ContextMenu.Item
						className={CONTEXT_MENU_ITEM_CLASS}
						onSelect={() => copyToClipboard(file.path, "Path")}
					>
						<ClipboardCopy size={14} className="text-text-secondary" />
						Copy path
					</ContextMenu.Item>
				</ContextMenu.Content>
			</ContextMenu.Portal>
		</ContextMenu.Root>
	);
}

export function CommitPanel({ projectId, taskId, baseRef, navigateToFile }: CommitPanelProps): React.ReactElement {
	const {
		files,
		selectableFileCount,
		selectedPaths,
		isAllSelected,
		isIndeterminate,
		toggleFile,
		toggleAll,
		message,
		setMessage,
		canCommit,
		commitBlockedReason,
		canPush,
		isLoading,
		isCommitting,
		isPushing,
		isDiscarding,
		isStashing,
		isGeneratingMessage,
		generateMessage,
		stashMessage,
		setStashMessage,
		stashChanges,
		lastError,
		clearError,
		discardAll,
		commitFiles,
		commitAndPush,
		rollbackFile,
	} = useCommitPanel(taskId, projectId, baseRef);

	const stashCount = useHomeStashCount();
	const { changesListRef, commitControlsRef, commitControlsHeight, handleCommitControlsResizeMouseDown } =
		useCommitPanelLayout();
	const [discardDialogOpen, setDiscardDialogOpen] = useState(false);
	const [errorExpanded, setErrorExpanded] = useState(true);
	const [stashMessageVisible, setStashMessageVisible] = useState(false);
	const addStashMessageRef = useRef<HTMLButtonElement>(null);
	const stashMessageRef = useRef<HTMLInputElement>(null);
	const restoreStashFocus = useRef(false);
	useLayoutEffect(() => {
		if (stashMessageVisible) {
			stashMessageRef.current?.focus();
		} else if (restoreStashFocus.current) {
			restoreStashFocus.current = false;
			addStashMessageRef.current?.focus();
		}
	}, [stashMessageVisible]);

	const fileCount = files?.length ?? 0;
	const hasFiles = fileCount > 0;

	return (
		<div className="@container/commit-panel flex h-full min-h-0 min-w-0 flex-col overflow-y-auto bg-tree">
			{/* Header */}
			<div className="flex h-10 shrink-0 items-center gap-2 border-b border-border bg-chrome px-3">
				<span className="text-[13px] font-ui text-text-primary">Changes</span>
				{hasFiles && <span className="font-mono text-[11.5px] text-readable-gray">{fileCount}</span>}
			</div>

			{/* Select all row */}
			{hasFiles ? (
				<div className="flex min-h-7 shrink-0 items-center gap-2 px-3 py-1 @max-[160px]/commit-panel:px-2">
					<Checkbox.Root
						checked={isAllSelected ? true : isIndeterminate ? "indeterminate" : false}
						onCheckedChange={toggleAll}
						disabled={selectableFileCount === 0}
						aria-label="Select all files"
						className="flex size-3.5 shrink-0 cursor-pointer items-center justify-center rounded-[3px] border border-border-bright bg-surface-2 data-[state=checked]:border-accent data-[state=checked]:bg-accent data-[state=indeterminate]:border-accent data-[state=indeterminate]:bg-accent focus-visible:outline-2 focus-visible:outline-border-focus"
					>
						<Checkbox.Indicator>
							{isIndeterminate ? (
								<Minus size={12} className="text-accent-foreground" />
							) : (
								<Check size={12} className="text-accent-foreground" />
							)}
						</Checkbox.Indicator>
					</Checkbox.Root>
					<span className="text-[12.5px] text-muted-label">
						Select all ({selectableFileCount} {selectableFileCount === 1 ? "file" : "files"})
					</span>
				</div>
			) : null}

			{/* File list */}
			<div
				ref={changesListRef}
				className="flex-1 overflow-y-auto"
				style={{ minHeight: COMMIT_CHANGES_LIST_MIN_HEIGHT }}
			>
				{isLoading && !files ? (
					<div className="flex items-center justify-center h-full">
						<Spinner size={20} />
					</div>
				) : !hasFiles ? (
					<div className="flex items-center justify-center h-full text-readable-gray text-[13px]">
						No uncommitted changes
					</div>
				) : (
					<div className="px-1.5 py-1 @max-[240px]/commit-panel:px-0.5">
						{files?.map((file) => (
							<CommitFileRow
								key={file.path}
								file={file}
								checked={selectedPaths.includes(file.path)}
								onToggle={() => toggleFile(file.path)}
								onRollback={() => void rollbackFile(file.path, file.status)}
								onNavigateToFile={navigateToFile}
							/>
						))}
					</div>
				)}
			</div>

			{/* Let the preferred controls height shrink before scrolling the whole panel. */}
			<ResizeHandle
				orientation="horizontal"
				ariaLabel="Resize commit controls"
				hitArea={6}
				onMouseDown={handleCommitControlsResizeMouseDown}
				className="z-20 overflow-visible"
			>
				<div className="pointer-events-none absolute left-1/2 top-1/2 flex h-4 w-7 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-sm border border-border bg-surface-1 text-text-tertiary opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100">
					<GripHorizontal size={14} />
				</div>
			</ResizeHandle>
			<div
				ref={commitControlsRef}
				className="flex min-h-[172px] flex-col gap-2 bg-chrome px-2 pt-0.5 pb-2 @max-[224px]/commit-panel:min-h-[200px] @max-[160px]/commit-panel:min-h-56 @max-[160px]/commit-panel:px-1"
				style={{ height: commitControlsHeight }}
			>
				{/* Keep focus outlines inside the scrollport. */}
				<div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto px-0.5 pt-2 pb-0.5">
					{lastError ? (
						<div className="shrink-0 rounded-md border border-status-red/40 bg-status-red/10 text-[12px]">
							<div className="flex items-center gap-1 px-2 py-1.5">
								<button
									type="button"
									className="flex min-w-0 flex-1 cursor-pointer items-center gap-1 rounded-sm text-left kb-git-removal-text focus-visible:outline-2 focus-visible:outline-border-focus"
									aria-expanded={errorExpanded}
									onClick={() => setErrorExpanded((v) => !v)}
								>
									{errorExpanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
									<span className="font-ui">Commit failed</span>
								</button>
								<Tooltip content="Dismiss commit error">
									<button
										type="button"
										aria-label="Dismiss commit error"
										className={REPOSITORY_ICON_BUTTON_CLASS}
										onClick={clearError}
									>
										<X size={14} aria-hidden />
									</button>
								</Tooltip>
							</div>
							{errorExpanded ? (
								<pre className="px-2 pb-2 text-readable-gray whitespace-pre-wrap break-words max-h-[200px] overflow-y-auto font-mono text-[11px] leading-relaxed">
									{lastError}
								</pre>
							) : null}
						</div>
					) : null}
					{/* Stash & discard row — above commit to separate "save work" from "commit" */}
					{hasFiles ? (
						<>
							<div className="flex shrink-0 flex-wrap items-center justify-between gap-0.5">
								<div className="flex items-center gap-0.5">
									<Button
										variant="ghost"
										size="sm"
										aria-label="Stash"
										className="font-medium!"
										disabled={selectedPaths.length === 0 || isStashing}
										onClick={() => void stashChanges()}
									>
										{isStashing ? <Spinner size={14} /> : "Stash"}
									</Button>
									{!stashMessageVisible && (
										<Tooltip content="Add stash message">
											<button
												type="button"
												className={REPOSITORY_ICON_BUTTON_CLASS}
												ref={addStashMessageRef}
												aria-label="Add stash message"
												onClick={() => setStashMessageVisible(true)}
											>
												<MessageSquare size={14} aria-hidden />
											</button>
										</Tooltip>
									)}
								</div>
								<button
									type="button"
									aria-label="Discard all"
									className="flex h-[26px] shrink-0 items-center rounded-md bg-transparent px-2 text-[12.5px] kb-git-removal-text hover:bg-surface-3 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-border-focus disabled:opacity-40 @max-[160px]/commit-panel:px-1"
									disabled={isDiscarding}
									onClick={() => setDiscardDialogOpen(true)}
								>
									{isDiscarding ? <Spinner size={14} /> : "Discard all"}
								</button>
							</div>
							{/* Stash message — collapsible input */}
							{stashMessageVisible ? (
								<div className="flex shrink-0 items-center gap-1.5">
									<input
										aria-label="Stash message (optional)"
										placeholder="Stash message (optional)"
										name="stash-message"
										ref={stashMessageRef}
										type="text"
										value={stashMessage}
										onChange={(e) => setStashMessage(e.target.value)}
										className="h-[30px] min-w-0 flex-1 kb-draft-input px-2 py-1"
									/>
									<Tooltip content="Remove stash message">
										<button
											type="button"
											aria-label="Remove stash message"
											className={REPOSITORY_ICON_BUTTON_CLASS}
											onClick={() => {
												restoreStashFocus.current = true;
												setStashMessageVisible(false);
												setStashMessage("");
											}}
										>
											<X size={14} aria-hidden />
										</button>
									</Tooltip>
								</div>
							) : null}
						</>
					) : null}
					{commitBlockedReason && (
						<p role="status" className="shrink-0 text-[12px] text-readable-status-orange">
							{commitBlockedReason}
						</p>
					)}
					{/* Allow two full lines when the optional stash field shares the default height. */}
					<div className="relative min-h-14 flex-1">
						<textarea
							aria-label="Commit message"
							placeholder="Commit message"
							name="commit-message"
							value={message}
							onChange={(e) => setMessage(e.target.value)}
							rows={3}
							className="block h-full min-h-0 w-full resize-none kb-draft-input py-2 pl-[9px] pr-8 leading-[19px]"
						/>
						<Tooltip content="Generate commit message from diff">
							<button
								type="button"
								aria-label="Generate commit message from diff"
								className={cn(REPOSITORY_ICON_BUTTON_CLASS, "absolute right-1 top-1 size-6!")}
								disabled={isGeneratingMessage || selectedPaths.length === 0}
								onClick={() => void generateMessage()}
							>
								{isGeneratingMessage ? <Spinner size={14} /> : <Sparkles size={14} aria-hidden />}
							</button>
						</Tooltip>
					</div>
				</div>
				{/* Keep the primary actions visible even when errors or additional fields scroll. */}
				<div className="flex shrink-0 flex-wrap items-center gap-2 px-0.5">
					<Button
						variant="primary"
						size="sm"
						aria-label="Commit"
						className="shrink-0 whitespace-nowrap bg-readable-action! hover:bg-readable-action-hover!"
						disabled={!canCommit}
						onClick={() => void commitFiles()}
					>
						{isCommitting && !isPushing ? <Spinner size={14} /> : "Commit"}
					</Button>
					<Tooltip
						content={
							canCommit && !canPush ? "Push unavailable on detached HEAD" : "Commit selected files and push"
						}
					>
						<span className="inline-flex shrink-0">
							<Button
								variant="default"
								size="sm"
								className="whitespace-nowrap"
								aria-label="Commit & Push"
								disabled={!canPush}
								onClick={() => void commitAndPush()}
							>
								{isPushing ? <Spinner size={14} /> : "Commit & Push"}
							</Button>
						</span>
					</Tooltip>
				</div>
			</div>

			{/* Stash list */}
			<StashListSection taskId={taskId ?? undefined} projectId={projectId} stashCount={stashCount} />

			{/* Discard All confirmation */}
			<AlertDialog open={discardDialogOpen} onOpenChange={(open) => !open && setDiscardDialogOpen(false)}>
				<AlertDialogHeader>
					<AlertDialogTitle>Discard all changes?</AlertDialogTitle>
				</AlertDialogHeader>
				<AlertDialogBody>
					<AlertDialogDescription>
						This will revert all {fileCount} {fileCount === 1 ? "file" : "files"} to HEAD and remove untracked
						files.
					</AlertDialogDescription>
					<p className="text-text-primary">This action cannot be undone.</p>
				</AlertDialogBody>
				<AlertDialogFooter>
					<AlertDialogCancel asChild>
						<Button variant="default" onClick={() => setDiscardDialogOpen(false)}>
							Cancel
						</Button>
					</AlertDialogCancel>
					<AlertDialogAction asChild>
						<Button
							variant="danger"
							onClick={() => {
								setDiscardDialogOpen(false);
								void discardAll();
							}}
						>
							Discard All
						</Button>
					</AlertDialogAction>
				</AlertDialogFooter>
			</AlertDialog>
		</div>
	);
}
