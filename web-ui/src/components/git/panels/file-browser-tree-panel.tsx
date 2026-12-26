import * as ContextMenu from "@radix-ui/react-context-menu";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { useVirtualizer } from "@tanstack/react-virtual";
import {
	ChevronDown,
	ChevronRight,
	ChevronsDownUp,
	ChevronsUpDown,
	ClipboardCopy,
	Ellipsis,
	FilePlus,
	FileText,
	Folder,
	FolderOpen,
	FolderPlus,
	Pencil,
	Trash2,
	X,
} from "lucide-react";
import {
	type CSSProperties,
	type ReactNode,
	type SetStateAction,
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { showAppToast } from "@/components/app-toaster";
import { FileRowName } from "@/components/git/file-row-name";
import {
	CONTEXT_MENU_ITEM_CLASS,
	copyToClipboard,
	FileContextMenuItems,
} from "@/components/git/panels/context-menu-utils";
import {
	REPOSITORY_MENU_CLASS,
	REPOSITORY_MENU_ITEM_CLASS,
	REPOSITORY_SMALL_ICON_BUTTON_CLASS,
	REPOSITORY_TREE_ROW_CLASS,
} from "@/components/git/repository-toolbar-styles";
import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";
import { ConfirmationDialog } from "@/components/ui/confirmation-dialog";
import { AlertDialogDescription, Dialog, DialogBody, DialogFooter, DialogHeader } from "@/components/ui/dialog";
import { Tooltip } from "@/components/ui/tooltip";
import type { FileTreeDirectoryPages } from "@/hooks/git/file-tree-pages";
import type {
	RuntimeFileContentResponse,
	RuntimeListFilesResponse,
	RuntimeWorkdirEntryKind,
	RuntimeWorkdirEntryMutationResponse,
} from "@/runtime/types";
import { buildFileTree, type FileTreeNode } from "@/utils/file-tree";
import { useDebouncedEffect } from "@/utils/react-use";

type FlatTreeItem =
	| { kind: "entry"; node: FileTreeNode; depth: number }
	| { kind: "status"; directory: string; depth: number };

function needsDirectoryControl(directory: string, pages: FileTreeDirectoryPages): boolean {
	const page = pages[directory];
	return (
		!page ||
		(page.loading && (!page.data || page.loadingVisible)) ||
		Boolean(page.error || page.data?.nextCursor || page.data?.hiddenCount)
	);
}

type EntryFormDialogState =
	| {
			mode: "create";
			kind: RuntimeWorkdirEntryKind;
			value: string;
	  }
	| {
			mode: "rename";
			kind: RuntimeWorkdirEntryKind;
			path: string;
			value: string;
	  };

interface DeleteEntryPrompt {
	path: string;
	kind: RuntimeWorkdirEntryKind;
}

/** Single-pass traversal that produces both the visible item list and the file-only path list. */
function flattenVisible(
	nodes: FileTreeNode[],
	expandedDirs: Set<string>,
	depth: number,
	items: FlatTreeItem[],
	pages: FileTreeDirectoryPages,
): void {
	for (const node of nodes) {
		items.push({ kind: "entry", node, depth });
		if (node.type === "directory" && expandedDirs.has(node.path)) {
			flattenVisible(node.children, expandedDirs, depth + 1, items, pages);
			if (pages[node.path] && needsDirectoryControl(node.path, pages))
				items.push({ kind: "status", directory: node.path, depth: depth + 1 });
		}
	}
}

function collectDirectoryPaths(nodes: FileTreeNode[], maxDepth = Number.POSITIVE_INFINITY, depth = 0): string[] {
	if (depth >= maxDepth) {
		return [];
	}
	const paths: string[] = [];
	for (const node of nodes) {
		if (node.type === "directory") {
			paths.push(node.path);
			paths.push(...collectDirectoryPaths(node.children, maxDepth, depth + 1));
		}
	}
	return paths;
}

const ROW_HEIGHT = 26;

/** Module-level cache of scroll positions per scope key. */
const scrollPositionByScope = new Map<string, number>();

function parentPathOf(path: string): string | null {
	const index = path.lastIndexOf("/");
	return index < 0 ? null : path.slice(0, index);
}

function entryKindLabel(kind: RuntimeWorkdirEntryKind): string {
	return kind === "directory" ? "folder" : "file";
}

export function FileBrowserTreePanel({
	treeToggle,
	files,
	directories,
	selectedPath,
	onSelectPath,
	onFindInProject,
	panelFlex,
	expandedDirs,
	onExpandedDirsChange,
	directoryPages,
	onLoadDirectory,
	rootPath,
	getFileContent,
	onCreateEntry,
	onRenameEntry,
	onDeleteEntry,
	scopeKey,
}: {
	treeToggle?: ReactNode;
	files: string[] | null;
	directories?: string[] | null;
	selectedPath: string | null;
	onSelectPath: (path: string | null) => void;
	onFindInProject?: (query: string, opener: HTMLButtonElement) => void;
	panelFlex?: string;
	expandedDirs: Set<string>;
	onExpandedDirsChange: (value: SetStateAction<Set<string>>) => void;
	directoryPages: FileTreeDirectoryPages;
	onLoadDirectory: (directory: string, append?: boolean) => Promise<RuntimeListFilesResponse | null>;
	/** Absolute path to the worktree/project root, used for "Copy path" context menu action. */
	rootPath?: string | null;
	/** Fetch file content for a given path (used by "Copy file contents" context menu action). */
	getFileContent?: (path: string) => Promise<RuntimeFileContentResponse | null>;
	onCreateEntry?: (path: string, kind: RuntimeWorkdirEntryKind) => Promise<RuntimeWorkdirEntryMutationResponse>;
	onRenameEntry?: (
		path: string,
		nextPath: string,
		kind: RuntimeWorkdirEntryKind,
	) => Promise<RuntimeWorkdirEntryMutationResponse>;
	onDeleteEntry?: (path: string, kind: RuntimeWorkdirEntryKind) => Promise<RuntimeWorkdirEntryMutationResponse>;
	/** Scope key for persisting scroll position across unmount/remount cycles. */
	scopeKey?: string;
}): React.ReactElement {
	const [searchQuery, setSearchQuery] = useState("");
	const [debouncedQuery, setDebouncedQuery] = useState("");
	const [focusedIndex, setFocusedIndex] = useState(-1);
	// TODO(editor-lite): Extract entry mutation dialogs/handlers when file operations add more flows.
	const [entryFormDialog, setEntryFormDialog] = useState<EntryFormDialogState | null>(null);
	const [deletePrompt, setDeletePrompt] = useState<DeleteEntryPrompt | null>(null);
	const [isMutatingEntry, setIsMutatingEntry] = useState(false);
	const inputRef = useRef<HTMLInputElement>(null);
	const scrollContainerRef = useRef<HTMLDivElement>(null);

	// Save scroll position on unmount so it can be restored when this scope remounts.
	useEffect(() => {
		const ref = scrollContainerRef;
		const key = scopeKey;
		return () => {
			if (key && ref.current) {
				scrollPositionByScope.set(key, ref.current.scrollTop);
			}
		};
	}, [scopeKey]);

	const copyFileContents = useCallback(
		async (path: string) => {
			if (!getFileContent) return;
			try {
				const result = await getFileContent(path);
				if (!result) {
					showAppToast({ intent: "danger", message: "Failed to copy file contents" });
					return;
				}
				if (result.binary) {
					showAppToast({ intent: "danger", message: "Cannot copy binary file contents" });
					return;
				}
				copyToClipboard(result.content, "File contents");
			} catch {
				showAppToast({ intent: "danger", message: "Failed to copy file contents" });
			}
		},
		[getFileContent],
	);

	useDebouncedEffect(
		() => {
			setDebouncedQuery(searchQuery);
		},
		150,
		[searchQuery],
	);

	const filteredFiles = useMemo(() => {
		const allFiles = files ?? [];
		if (!debouncedQuery.trim()) {
			return allFiles;
		}
		const query = debouncedQuery.toLowerCase();
		return allFiles.filter((path) => path.toLowerCase().includes(query));
	}, [files, debouncedQuery]);

	const filteredDirectories = useMemo(() => {
		const allDirectories = directories ?? [];
		if (!debouncedQuery.trim()) {
			return allDirectories;
		}
		const query = debouncedQuery.toLowerCase();
		return allDirectories.filter((path) => path.toLowerCase().includes(query));
	}, [directories, debouncedQuery]);

	const tree = useMemo(() => buildFileTree(filteredFiles, filteredDirectories), [filteredFiles, filteredDirectories]);

	// Filtering only projects already loaded entries; it never requests more directories.
	const displayExpandedDirs = useMemo(
		() => (debouncedQuery.trim() ? new Set(collectDirectoryPaths(tree)) : expandedDirs),
		[debouncedQuery, tree, expandedDirs],
	);

	const visibleItems = useMemo(() => {
		const items: FlatTreeItem[] = [];
		flattenVisible(tree, displayExpandedDirs, 0, items, directoryPages);
		if (needsDirectoryControl("", directoryPages)) items.push({ kind: "status", directory: "", depth: 0 });
		return items;
	}, [tree, displayExpandedDirs, directoryPages]);

	const focusedItem =
		focusedIndex >= 0 && focusedIndex < visibleItems.length ? (visibleItems[focusedIndex] ?? null) : null;
	const focusedPath = focusedItem?.kind === "entry" ? focusedItem.node.path : null;

	const allDirectoryPaths = useMemo(() => collectDirectoryPaths(tree), [tree]);
	const hasDirectories = allDirectoryPaths.length > 0;

	const handleExpandAll = useCallback(() => {
		onExpandedDirsChange(new Set(allDirectoryPaths));
	}, [allDirectoryPaths, onExpandedDirsChange]);

	const handleCollapseAll = useCallback(() => {
		onExpandedDirsChange(new Set());
	}, [onExpandedDirsChange]);

	const toggleDirectory = useCallback(
		(dirPath: string) => {
			onExpandedDirsChange((prev) => {
				const next = new Set(prev);
				if (next.has(dirPath)) {
					next.delete(dirPath);
				} else {
					next.add(dirPath);
				}
				return next;
			});
		},
		[onExpandedDirsChange],
	);

	const handleKeyDown = useCallback(
		(event: React.KeyboardEvent) => {
			if (event.key === "Escape") {
				if (searchQuery) {
					event.preventDefault();
					event.stopPropagation();
					setSearchQuery("");
					setFocusedIndex(-1);
				} else {
					inputRef.current?.blur();
				}
				return;
			}
			if (visibleItems.length === 0) {
				return;
			}
			if (event.key === "ArrowDown") {
				event.preventDefault();
				setFocusedIndex((prev) => (prev + 1 < visibleItems.length ? prev + 1 : 0));
			} else if (event.key === "ArrowUp") {
				event.preventDefault();
				setFocusedIndex((prev) => (prev > 0 ? prev - 1 : visibleItems.length - 1));
			} else if (event.key === "Enter" && focusedItem?.kind === "entry") {
				event.preventDefault();
				if (focusedItem.node.type === "directory") {
					toggleDirectory(focusedItem.node.path);
				} else {
					onSelectPath(focusedItem.node.path);
				}
			}
		},
		[visibleItems, focusedItem, onSelectPath, searchQuery, toggleDirectory],
	);

	const handleSearchChange = useCallback((event: React.ChangeEvent<HTMLInputElement>) => {
		setSearchQuery(event.target.value);
		setFocusedIndex(-1);
	}, []);

	const handleClearSearch = useCallback(() => {
		setSearchQuery("");
		setFocusedIndex(-1);
		inputRef.current?.focus();
	}, []);

	const openCreateEntryDialog = useCallback((kind: RuntimeWorkdirEntryKind, parentPath: string | null = null) => {
		setEntryFormDialog({ mode: "create", kind, value: parentPath ? `${parentPath}/` : "" });
	}, []);

	const openRenameEntryDialog = useCallback((path: string, kind: RuntimeWorkdirEntryKind) => {
		setEntryFormDialog({ mode: "rename", kind, path, value: path });
	}, []);

	const handleEntryFormSubmit = useCallback(
		async (event: React.FormEvent<HTMLFormElement>) => {
			event.preventDefault();
			if (!entryFormDialog) return;
			const nextPath = entryFormDialog.value;
			if (!nextPath.trim()) {
				showAppToast({ intent: "danger", message: "Path is required." });
				return;
			}
			setIsMutatingEntry(true);
			try {
				if (entryFormDialog.mode === "create") {
					if (!onCreateEntry) return;
					await onCreateEntry(nextPath, entryFormDialog.kind);
					showAppToast({ intent: "success", message: `${entryKindLabel(entryFormDialog.kind)} created.` });
				} else {
					if (!onRenameEntry) return;
					await onRenameEntry(entryFormDialog.path, nextPath, entryFormDialog.kind);
					showAppToast({ intent: "success", message: `${entryKindLabel(entryFormDialog.kind)} renamed.` });
				}
				setEntryFormDialog(null);
			} catch (error) {
				showAppToast({ intent: "danger", message: error instanceof Error ? error.message : String(error) });
			} finally {
				setIsMutatingEntry(false);
			}
		},
		[entryFormDialog, onCreateEntry, onRenameEntry],
	);

	const handleConfirmDeleteEntry = useCallback(async () => {
		if (!deletePrompt || !onDeleteEntry) return;
		setIsMutatingEntry(true);
		try {
			await onDeleteEntry(deletePrompt.path, deletePrompt.kind);
			showAppToast({ intent: "success", message: `${entryKindLabel(deletePrompt.kind)} deleted.` });
			setDeletePrompt(null);
		} catch (error) {
			showAppToast({ intent: "danger", message: error instanceof Error ? error.message : String(error) });
		} finally {
			setIsMutatingEntry(false);
		}
	}, [deletePrompt, onDeleteEntry]);

	// FilesView wires entry mutation callbacks as an all-or-none capability for mutable worktree scopes.
	const canMutateEntries = Boolean(onCreateEntry || onRenameEntry || onDeleteEntry);
	const isFilterSettled = searchQuery === debouncedQuery;
	const hasFilter = searchQuery.trim().length > 0;
	const showNoMatches = files !== null && isFilterSettled && hasFilter && tree.length === 0;

	const virtualizer = useVirtualizer({
		count: visibleItems.length,
		getScrollElement: () => scrollContainerRef.current,
		estimateSize: () => ROW_HEIGHT,
		overscan: 20,
		initialOffset: scopeKey ? (scrollPositionByScope.get(scopeKey) ?? 0) : 0,
	});

	return (
		<div
			className="@container/file-tree flex min-h-0 min-w-0 flex-col bg-tree"
			style={{ flex: panelFlex ?? "0.6 1 0" }}
		>
			<Dialog open={entryFormDialog !== null} onOpenChange={(open) => !open && setEntryFormDialog(null)}>
				<DialogHeader
					title={
						entryFormDialog
							? `${entryFormDialog.mode === "create" ? "Create" : "Rename"} ${entryKindLabel(entryFormDialog.kind)}`
							: "File operation"
					}
				/>
				<form onSubmit={(event) => void handleEntryFormSubmit(event)}>
					<DialogBody className="flex flex-col gap-2">
						<label className="flex flex-col gap-1 text-xs text-text-secondary">
							Path
							<input
								name="workdir-entry-path"
								value={entryFormDialog?.value ?? ""}
								onChange={(event) =>
									setEntryFormDialog((current) =>
										current ? { ...current, value: event.target.value } : current,
									)
								}
								disabled={isMutatingEntry}
								autoFocus
								className="rounded-md border border-border bg-surface-2 px-2 py-1.5 font-mono text-sm text-text-primary outline-none focus:border-border-focus"
							/>
						</label>
					</DialogBody>
					<DialogFooter>
						<Button
							type="button"
							variant="default"
							onClick={() => setEntryFormDialog(null)}
							disabled={isMutatingEntry}
						>
							Cancel
						</Button>
						<Button type="submit" variant="primary" disabled={isMutatingEntry}>
							{entryFormDialog?.mode === "create" ? "Create" : "Rename"}
						</Button>
					</DialogFooter>
				</form>
			</Dialog>
			<ConfirmationDialog
				open={deletePrompt !== null}
				title={`Delete ${deletePrompt ? entryKindLabel(deletePrompt.kind) : "entry"}?`}
				confirmLabel="Delete"
				onCancel={() => setDeletePrompt(null)}
				onConfirm={() => void handleConfirmDeleteEntry()}
				isLoading={isMutatingEntry}
			>
				<AlertDialogDescription>
					{deletePrompt ? (
						<>
							Delete <span className="font-mono text-text-primary">{deletePrompt.path}</span>
							{deletePrompt.kind === "directory" ? " and everything inside it" : ""}?
						</>
					) : (
						"Delete this entry?"
					)}
				</AlertDialogDescription>
			</ConfirmationDialog>
			<div className="flex min-h-10 shrink-0 flex-wrap items-center gap-0.5 border-b border-border bg-chrome px-1.5 py-1">
				{treeToggle}
				<div className="relative min-w-0 flex-1 @max-[192px]/file-tree:order-last @max-[192px]/file-tree:basis-full">
					<input
						ref={inputRef}
						name={scopeKey ? `file-filter-${scopeKey}` : "file-filter"}
						type="text"
						value={searchQuery}
						onChange={handleSearchChange}
						onKeyDown={handleKeyDown}
						placeholder="Filter loaded files..."
						aria-label="Filter loaded files"
						className={cn(
							"h-[26px] w-full rounded-md bg-transparent pl-2 text-[12.5px] text-text-primary placeholder:text-text-secondary focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-border-focus",
							searchQuery ? "pr-7" : "pr-1",
						)}
					/>
					{searchQuery ? (
						<Tooltip content="Clear file filter">
							<button
								type="button"
								aria-label="Clear file filter"
								onClick={handleClearSearch}
								className={cn(REPOSITORY_SMALL_ICON_BUTTON_CLASS, "absolute right-px top-px")}
							>
								<X size={14} aria-hidden />
							</button>
						</Tooltip>
					) : null}
				</div>
				{onCreateEntry ? (
					<>
						<Tooltip content="New file">
							<button
								type="button"
								aria-label="New file"
								onClick={() => openCreateEntryDialog("file")}
								className={REPOSITORY_SMALL_ICON_BUTTON_CLASS}
							>
								<FilePlus size={14} aria-hidden />
							</button>
						</Tooltip>
						<Tooltip content="New folder">
							<button
								type="button"
								aria-label="New folder"
								onClick={() => openCreateEntryDialog("directory")}
								className={REPOSITORY_SMALL_ICON_BUTTON_CLASS}
							>
								<FolderPlus size={14} aria-hidden />
							</button>
						</Tooltip>
					</>
				) : null}
				{hasDirectories ? (
					<DropdownMenu.Root>
						<Tooltip content="File tree actions">
							<DropdownMenu.Trigger asChild>
								<button
									type="button"
									aria-label="File tree actions"
									className={REPOSITORY_SMALL_ICON_BUTTON_CLASS}
								>
									<Ellipsis size={16} aria-hidden />
								</button>
							</DropdownMenu.Trigger>
						</Tooltip>
						<DropdownMenu.Portal>
							<DropdownMenu.Content align="end" sideOffset={4} className={REPOSITORY_MENU_CLASS}>
								<DropdownMenu.Item onSelect={handleExpandAll} className={REPOSITORY_MENU_ITEM_CLASS}>
									<ChevronsUpDown size={14} aria-hidden /> Expand loaded folders
								</DropdownMenu.Item>
								<DropdownMenu.Item onSelect={handleCollapseAll} className={REPOSITORY_MENU_ITEM_CLASS}>
									<ChevronsDownUp size={14} aria-hidden /> Collapse all folders
								</DropdownMenu.Item>
							</DropdownMenu.Content>
						</DropdownMenu.Portal>
					</DropdownMenu.Root>
				) : null}
			</div>
			<div ref={scrollContainerRef} className="flex-1 min-h-0 overflow-y-auto overscroll-contain px-1.5 pt-1.5 pb-2">
				{showNoMatches ? (
					<div className="flex flex-col items-start gap-2 px-2 py-3">
						<p role="status" className="text-sm text-text-secondary">
							No matching loaded files
						</p>
						{onFindInProject ? (
							<Button
								size="sm"
								aria-haspopup="dialog"
								onClick={(event) => onFindInProject(searchQuery, event.currentTarget)}
							>
								Find in project
							</Button>
						) : null}
					</div>
				) : null}
				{visibleItems.length === 0 && isFilterSettled && !hasFilter ? (
					<div className="kb-empty-state-center">
						<div className="flex flex-col items-center justify-center gap-3 py-12 text-text-secondary">
							<FolderOpen size={40} aria-hidden />
							<span className="text-sm">No files</span>
						</div>
					</div>
				) : null}
				{visibleItems.length > 0 ? (
					<div className="relative w-full" style={{ height: virtualizer.getTotalSize() }}>
						{virtualizer.getVirtualItems().map((virtualItem) => {
							const item = visibleItems[virtualItem.index]!;
							if (item.kind === "status") {
								const page = directoryPages[item.directory];
								const name = item.directory || "root";
								const isLoadingVisible = Boolean(page?.loading && page.loadingVisible);
								return (
									<div
										key={`status:${item.directory}`}
										className="absolute top-0 left-0 w-full flex items-center gap-2 text-xs text-text-secondary"
										style={{
											height: ROW_HEIGHT,
											transform: `translateY(${virtualItem.start}px)`,
											paddingLeft: item.depth * 12 + 8,
										}}
									>
										{page?.error ? (
											<>
												<span className="truncate text-readable-status-red" title={page.error.message}>
													Unable to load {name}: {page.error.message}
												</span>
												<button
													type="button"
													className="shrink-0 text-accent"
													onClick={() =>
														void onLoadDirectory(item.directory, Boolean(page.data?.nextCursor))
													}
													disabled={page.loading}
													aria-label={`Retry ${name}`}
												>
													{page.loading ? "Retrying…" : "Retry"}
												</button>
											</>
										) : page?.data?.nextCursor ? (
											<button
												type="button"
												className="text-accent aria-disabled:text-text-secondary"
												onClick={() => {
													if (!isLoadingVisible) void onLoadDirectory(item.directory, true);
												}}
												aria-label={`Load more ${name}`}
												aria-disabled={isLoadingVisible}
												aria-busy={isLoadingVisible}
											>
												{isLoadingVisible ? "Loading…" : "Load more"}
											</button>
										) : !page || (page.loading && (!page.data || isLoadingVisible)) ? (
											<span role="status">Loading {name}…</span>
										) : (
											<span className="truncate">
												Hidden entries ({page.data?.hiddenCount} in loaded pages)
											</span>
										)}
									</div>
								);
							}
							const { node, depth } = item;
							const isDirectory = node.type === "directory";
							const isExpanded = displayExpandedDirs.has(node.path);
							const isSelected = !isDirectory && node.path === selectedPath;
							const isFocused = node.path === focusedPath;

							return (
								<ContextMenu.Root key={node.path}>
									<ContextMenu.Trigger asChild>
										<button
											type="button"
											aria-current={isDirectory ? undefined : isSelected}
											aria-expanded={isDirectory ? isExpanded : undefined}
											className={cn(
												REPOSITORY_TREE_ROW_CLASS,
												"absolute top-0 left-0 [&>svg]:shrink-0 [&>svg]:text-file-row-icon",
												isSelected && "kb-file-tree-row-selected kb-selection-marker",
												isFocused && "outline-2 -outline-offset-2 outline-border-focus",
											)}
											style={
												{
													height: ROW_HEIGHT,
													transform: `translateY(${virtualItem.start}px)`,
													"--nav-row-indent": `${depth * 14}px`,
													paddingInlineStart: "calc(var(--nav-row-indent) + 8px)",
												} as CSSProperties
											}
											onClick={() => {
												if (isDirectory) {
													toggleDirectory(node.path);
												} else {
													onSelectPath(node.path);
												}
											}}
										>
											{isDirectory ? (
												isExpanded ? (
													<ChevronDown size={14} aria-hidden />
												) : (
													<ChevronRight size={14} aria-hidden />
												)
											) : (
												<span className="w-3.5 shrink-0" aria-hidden />
											)}
											{isDirectory ? (
												isExpanded ? (
													<FolderOpen size={14} aria-hidden />
												) : (
													<Folder size={14} aria-hidden />
												)
											) : (
												<FileText size={14} aria-hidden />
											)}
											<span className="min-w-0 flex-1 truncate" title={node.path}>
												{isDirectory ? node.name : <FileRowName name={node.name} path={node.path} />}
											</span>
										</button>
									</ContextMenu.Trigger>
									<ContextMenu.Portal>
										<FileContextMenuItems
											fileName={node.name}
											filePath={rootPath ? `${rootPath}/${node.path}` : node.path}
										>
											{canMutateEntries ? (
												<>
													<ContextMenu.Separator className="h-px bg-border my-1" />
													{isDirectory && onCreateEntry ? (
														<>
															<ContextMenu.Item
																className={CONTEXT_MENU_ITEM_CLASS}
																onSelect={() => openCreateEntryDialog("file", node.path)}
															>
																<FilePlus size={14} className="text-text-secondary" />
																New file
															</ContextMenu.Item>
															<ContextMenu.Item
																className={CONTEXT_MENU_ITEM_CLASS}
																onSelect={() => openCreateEntryDialog("directory", node.path)}
															>
																<FolderPlus size={14} className="text-text-secondary" />
																New folder
															</ContextMenu.Item>
														</>
													) : null}
													{!isDirectory && onCreateEntry ? (
														<ContextMenu.Item
															className={CONTEXT_MENU_ITEM_CLASS}
															onSelect={() => openCreateEntryDialog("file", parentPathOf(node.path))}
														>
															<FilePlus size={14} className="text-text-secondary" />
															New file
														</ContextMenu.Item>
													) : null}
													{onRenameEntry ? (
														<ContextMenu.Item
															className={CONTEXT_MENU_ITEM_CLASS}
															onSelect={() =>
																openRenameEntryDialog(node.path, isDirectory ? "directory" : "file")
															}
														>
															<Pencil size={14} className="text-text-secondary" />
															Rename / move
														</ContextMenu.Item>
													) : null}
													{onDeleteEntry ? (
														<ContextMenu.Item
															className={CONTEXT_MENU_ITEM_CLASS}
															onSelect={() =>
																setDeletePrompt({
																	path: node.path,
																	kind: isDirectory ? "directory" : "file",
																})
															}
														>
															<Trash2 size={14} className="text-status-red" />
															Delete
														</ContextMenu.Item>
													) : null}
												</>
											) : null}
											{!isDirectory && getFileContent ? (
												<ContextMenu.Item
													className={CONTEXT_MENU_ITEM_CLASS}
													onSelect={() => void copyFileContents(node.path)}
												>
													<ClipboardCopy size={14} className="text-text-secondary" />
													Copy file contents
												</ContextMenu.Item>
											) : null}
										</FileContextMenuItems>
									</ContextMenu.Portal>
								</ContextMenu.Root>
							);
						})}
					</div>
				) : null}
			</div>
		</div>
	);
}
