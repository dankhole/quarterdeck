import { PanelLeft } from "lucide-react";
import type { MouseEvent as ReactMouseEvent, ReactNode, SetStateAction } from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { CodeNavigationResults } from "@/components/git/panels/code-navigation-results";
import { FileBrowserTreePanel } from "@/components/git/panels/file-browser-tree-panel";
import { FileEditorPanel } from "@/components/git/panels/file-editor-panel";
import { REPOSITORY_SMALL_ICON_BUTTON_CLASS } from "@/components/git/repository-toolbar-styles";
import { Tooltip } from "@/components/ui/tooltip";
import { useFileEditorWorkspace } from "@/hooks/git";
import type { CodeNavigationConfig } from "@/hooks/git/code-navigation";
import { getFileEditorScopeGeneration } from "@/hooks/git/file-editor-cache";
import type { FileEditorAutosaveMode } from "@/hooks/git/file-editor-workspace";
import { useAgentEditorActions } from "@/hooks/git/use-agent-editor-actions";
import { useCodeNavigation } from "@/hooks/git/use-code-navigation";
import type { UseFileBrowserDataResult } from "@/hooks/git/use-file-browser-data";
import type { FileNavigation } from "@/hooks/git/use-git-navigation";
import type { OpenFileFinderFromTree } from "@/hooks/search/use-search-overlay";
import { usePreferenceStorageEffect } from "@/hooks/settings/use-preference-storage-effect";
import { ResizeHandle } from "@/resize/resize-handle";
import { clampBetween } from "@/resize/resize-persistence";
import {
	loadResizePreference,
	persistResizePreference,
	type ResizeNumberPreference,
} from "@/resize/resize-preferences";
import { useResizeDrag } from "@/resize/use-resize-drag";
import type {
	CodeNavigationLocation,
	RuntimeWorkdirEntryKind,
	RuntimeWorkdirEntryMutationResponse,
} from "@/runtime/types";
import { LocalStorageKey } from "@/storage/local-storage-store";

// --- Constants ---

const FILES_VIEW_FILE_TREE_RATIO_PREFERENCE: ResizeNumberPreference = {
	key: LocalStorageKey.DetailFileBrowserTreePanelRatio,
	defaultValue: 0.22,
	normalize: (value) => clampBetween(value, 0.12, 0.5),
};

// --- Component ---

/** Module-level cache of expanded directory sets per scope key. */
const expandedDirsByScope = new Map<string, Set<string>>();

export interface FilesViewProps {
	projectId?: string | null;
	codeNavigationConfig?: CodeNavigationConfig | null;
	/** Pre-built ScopeBar element — parents construct this with their own scope/branch context. */
	scopeBar: ReactNode;
	showScopeBar?: boolean;
	/** File browser data from useFileBrowserData — file list, selection, content. */
	fileBrowserData: UseFileBrowserDataResult;
	fileEditorAutosaveMode: FileEditorAutosaveMode;
	openFileFinderFromTree?: OpenFileFinderFromTree;
	/** Absolute path to the worktree/project root, used for "Copy path" context menu action. */
	rootPath?: string | null;
	/** External file navigation from commit panel — selects a file when arriving from another view. */
	pendingFileNavigation?: FileNavigation | null;
	/** Called after consuming pendingFileNavigation. */
	onFileNavigationConsumed?: () => void;
	/** Scope key for persisting expanded dirs and scroll position across unmount/remount cycles. */
	scopeKey?: string;
}

export function FilesView({
	projectId = null,
	codeNavigationConfig = null,
	scopeBar,
	showScopeBar = true,
	fileBrowserData,
	fileEditorAutosaveMode,
	openFileFinderFromTree,
	rootPath,
	pendingFileNavigation,
	onFileNavigationConsumed,
	scopeKey,
}: FilesViewProps): React.ReactElement {
	const [fileTreeVisible, setFileTreeVisible] = useState(true);
	const restoreTreeToggleFocus = useRef(false);
	const setTreeToggleRef = useCallback((button: HTMLButtonElement | null) => {
		if (button && restoreTreeToggleFocus.current) {
			restoreTreeToggleFocus.current = false;
			button.focus({ preventScroll: true });
		}
	}, []);
	const [fileTreeRatio, setFileTreeRatioState] = useState(() =>
		loadResizePreference(FILES_VIEW_FILE_TREE_RATIO_PREFERENCE),
	);
	usePreferenceStorageEffect(FILES_VIEW_FILE_TREE_RATIO_PREFERENCE.key, () =>
		setFileTreeRatioState(loadResizePreference(FILES_VIEW_FILE_TREE_RATIO_PREFERENCE)),
	);
	const [expansion, setExpansion] = useState<{ key: string | undefined; directories: Set<string> }>(() => ({
		key: scopeKey,
		directories: (scopeKey ? expandedDirsByScope.get(scopeKey) : undefined) ?? new Set(),
	}));
	const restoredExpansion = useMemo(
		() => (scopeKey ? expandedDirsByScope.get(scopeKey) : undefined) ?? new Set<string>(),
		[scopeKey],
	);
	const expandedDirs = expansion.key === scopeKey ? expansion.directories : restoredExpansion;
	const setExpandedDirs = useCallback(
		(value: SetStateAction<Set<string>>) => {
			setExpansion((current) => ({
				key: scopeKey,
				directories:
					typeof value === "function"
						? value(current.key === scopeKey ? current.directories : restoredExpansion)
						: value,
			}));
		},
		[scopeKey, restoredExpansion],
	);

	const [pendingCodeLocation, setPendingCodeLocation] = useState<{
		scopeKey: string;
		location: CodeNavigationLocation;
	} | null>(null);
	const [pendingScrollLine, setPendingScrollLine] = useState<number | null>(null);
	const [pendingEditorFocus, setPendingEditorFocus] = useState<{ scopeKey: string; path: string } | null>(null);
	const contentRowRef = useRef<HTMLDivElement | null>(null);
	const editorSurfaceRef = useRef<HTMLDivElement | null>(null);
	const navigationFocusTransferredRef = useRef(false);
	const contentScopeKeyRef = useRef(fileBrowserData.contentScopeKey);
	contentScopeKeyRef.current = fileBrowserData.contentScopeKey;
	const { startDrag: startFileTreeResize } = useResizeDrag();
	const editorWorkspace = useFileEditorWorkspace({
		scopeKey: fileBrowserData.contentScopeKey,
		scope: fileBrowserData.editorScope,
		selectedPath: fileBrowserData.selectedPath,
		fileContent: fileBrowserData.fileContent,
		isContentLoading: fileBrowserData.isContentLoading,
		isContentError: fileBrowserData.isContentError,
		isReadOnly: fileBrowserData.isReadOnly,
		autosaveMode: fileEditorAutosaveMode,
		onSelectPath: fileBrowserData.onSelectPath,
		onCloseFile: fileBrowserData.onCloseFile,
		reloadFileContent: fileBrowserData.reloadFileContent,
		saveFileContent: fileBrowserData.saveFileContent,
	});

	const handleCodeNavigate = useCallback(
		(location: CodeNavigationLocation) => {
			navigationFocusTransferredRef.current = true;
			setPendingScrollLine(null);
			setPendingCodeLocation({ scopeKey: fileBrowserData.contentScopeKey, location });
			if (location.path !== fileBrowserData.selectedPath) editorWorkspace.handleAutosaveFocusChange();
			fileBrowserData.onSelectNavigationTarget(location.path);
		},
		[
			fileBrowserData.contentScopeKey,
			fileBrowserData.selectedPath,
			fileBrowserData.onSelectNavigationTarget,
			editorWorkspace.handleAutosaveFocusChange,
		],
	);
	const codeNavigation = useCodeNavigation({
		projectId,
		scopeKey: fileBrowserData.contentScopeKey,
		scope: fileBrowserData.searchScope,
		config: codeNavigationConfig,
		onNavigate: handleCodeNavigate,
		source: editorWorkspace.activeTab
			? {
					path: editorWorkspace.activeTab.path,
					content: editorWorkspace.activeTab.value,
					eligibility: fileBrowserData.isReadOnly
						? "read-only"
						: editorWorkspace.activeTab.binary ||
								editorWorkspace.activeTab.truncated ||
								!editorWorkspace.activeTab.editable
							? "incomplete"
							: "eligible",
				}
			: null,
	});
	useEffect(() => {
		if (codeNavigation.result) navigationFocusTransferredRef.current = false;
	}, [codeNavigation.result]);
	const agentEditorActions = useAgentEditorActions();
	const editorActions = useMemo(
		() => [...codeNavigation.actions, ...agentEditorActions],
		[codeNavigation.actions, agentEditorActions],
	);
	const pendingCodeRange =
		pendingCodeLocation?.scopeKey === fileBrowserData.contentScopeKey &&
		pendingCodeLocation.location.path === editorWorkspace.activeTab?.path
			? pendingCodeLocation.location.range
			: null;

	useEffect(() => {
		setPendingCodeLocation(null);
		setPendingScrollLine(null);
	}, [fileBrowserData.contentScopeKey]);

	// Persist expanded dirs to module-level cache whenever they change.
	useEffect(() => {
		if (scopeKey) {
			expandedDirsByScope.set(scopeKey, expandedDirs);
		}
	}, [scopeKey, expandedDirs]);

	useEffect(() => {
		fileBrowserData.setExpandedDirectories(fileTreeVisible ? expandedDirs : new Set());
		return () => fileBrowserData.setExpandedDirectories(new Set());
	}, [expandedDirs, fileTreeVisible, fileBrowserData.setExpandedDirectories]);

	const activeEditorPath = editorWorkspace.activeTab?.path;
	const editorScopeGeneration = getFileEditorScopeGeneration(fileBrowserData.contentScopeKey);
	// Navigate only after workspace registration has provided this render's admission generation.
	useEffect(() => {
		if (pendingFileNavigation?.targetView === "files") {
			if (pendingFileNavigation.codeLocation) {
				if (
					editorScopeGeneration === undefined ||
					fileBrowserData.isReadOnly ||
					(fileBrowserData.searchScope.taskId ?? null) !== (pendingFileNavigation.codeTaskId ?? null)
				)
					return;
				handleCodeNavigate(pendingFileNavigation.codeLocation);
			} else {
				const path = pendingFileNavigation.filePath;
				fileBrowserData.onSelectPath(path);
				setPendingCodeLocation(null);
				setPendingScrollLine(pendingFileNavigation.lineNumber ?? null);
				if (pendingFileNavigation.openInPlace) {
					editorSurfaceRef.current?.focus({ preventScroll: true });
					setPendingEditorFocus({ scopeKey: fileBrowserData.contentScopeKey, path });
				}
			}
			onFileNavigationConsumed?.();
		}
	}, [pendingFileNavigation, onFileNavigationConsumed, fileBrowserData, handleCodeNavigate, editorScopeGeneration]);

	useEffect(() => {
		if (!pendingEditorFocus) return;
		const surface = editorSurfaceRef.current;
		// Stay in the editor pane while the file loads. Don't pull focus back if the user moved on.
		if (
			pendingEditorFocus.scopeKey !== fileBrowserData.contentScopeKey ||
			pendingEditorFocus.path !== fileBrowserData.selectedPath ||
			document.activeElement !== surface ||
			fileBrowserData.isContentError
		) {
			setPendingEditorFocus(null);
		} else if (activeEditorPath === pendingEditorFocus.path) {
			surface?.querySelector<HTMLElement>(".cm-content")?.focus({ preventScroll: true });
			setPendingEditorFocus(null);
		}
	}, [
		activeEditorPath,
		fileBrowserData.contentScopeKey,
		fileBrowserData.isContentError,
		fileBrowserData.selectedPath,
		pendingEditorFocus,
	]);

	// --- Resize ---

	const setFileTreeRatio = useCallback((ratio: number) => {
		setFileTreeRatioState(persistResizePreference(FILES_VIEW_FILE_TREE_RATIO_PREFERENCE, ratio));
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

	const expandDirectoryPath = useCallback(
		(path: string) => {
			if (!path) return;
			setExpandedDirs((current) => {
				const next = new Set(current);
				for (let index = path.indexOf("/"); index >= 0; index = path.indexOf("/", index + 1))
					next.add(path.slice(0, index));
				next.add(path);
				return next;
			});
		},
		[setExpandedDirs],
	);

	const handleCreateEntry = useCallback(
		async (path: string, kind: RuntimeWorkdirEntryKind): Promise<RuntimeWorkdirEntryMutationResponse> => {
			const requestScopeKey = fileBrowserData.contentScopeKey;
			const result = await fileBrowserData.createEntry(path, kind);
			if (requestScopeKey !== contentScopeKeyRef.current) {
				return result;
			}
			const parentPath = result.path.includes("/") ? result.path.slice(0, result.path.lastIndexOf("/")) : "";
			expandDirectoryPath(parentPath);
			if (kind === "directory") {
				expandDirectoryPath(result.path);
			}
			return result;
		},
		[expandDirectoryPath, fileBrowserData],
	);

	const handleRenameEntry = useCallback(
		async (
			path: string,
			nextPath: string,
			kind: RuntimeWorkdirEntryKind,
		): Promise<RuntimeWorkdirEntryMutationResponse> => {
			if (editorWorkspace.hasDirtyPath(path, kind)) {
				throw new Error("Save or close unsaved files before renaming.");
			}
			const requestScopeKey = fileBrowserData.contentScopeKey;
			const result = await fileBrowserData.renameEntry(path, nextPath, kind);
			if (requestScopeKey !== contentScopeKeyRef.current) {
				return result;
			}
			editorWorkspace.handleRenameEntryPath(path, result.path, kind);
			if (kind === "directory") {
				setExpandedDirs((current) => {
					const next = new Set<string>();
					for (const expandedPath of current) {
						if (expandedPath === path) {
							next.add(result.path);
						} else if (expandedPath.startsWith(`${path}/`)) {
							next.add(`${result.path}/${expandedPath.slice(path.length + 1)}`);
						} else {
							next.add(expandedPath);
						}
					}
					return next;
				});
			}
			const parentPath = result.path.includes("/") ? result.path.slice(0, result.path.lastIndexOf("/")) : "";
			expandDirectoryPath(parentPath);
			return result;
		},
		[editorWorkspace, expandDirectoryPath, fileBrowserData],
	);

	const handleDeleteEntry = useCallback(
		async (path: string, kind: RuntimeWorkdirEntryKind): Promise<RuntimeWorkdirEntryMutationResponse> => {
			if (editorWorkspace.hasDirtyPath(path, kind)) {
				throw new Error("Save or close unsaved files before deleting.");
			}
			const requestScopeKey = fileBrowserData.contentScopeKey;
			const result = await fileBrowserData.deleteEntry(path, kind);
			if (requestScopeKey !== contentScopeKeyRef.current) {
				return result;
			}
			editorWorkspace.handleDeleteEntryPath(path, kind);
			if (kind === "directory") {
				setExpandedDirs((current) => {
					const next = new Set(current);
					for (const expandedPath of current) {
						if (expandedPath === path || expandedPath.startsWith(`${path}/`)) {
							next.delete(expandedPath);
						}
					}
					return next;
				});
			}
			return result;
		},
		[editorWorkspace, fileBrowserData],
	);

	// --- Render ---

	const canMutateEntries = fileBrowserData.canMutateEntries;
	const fileListError = fileBrowserData.fileListError;
	const treeToggleLabel = fileTreeVisible ? "Hide file tree" : "Show file tree";
	const treeToggle = (
		<Tooltip content={treeToggleLabel}>
			<button
				ref={setTreeToggleRef}
				type="button"
				aria-label={treeToggleLabel}
				aria-expanded={fileTreeVisible}
				className={REPOSITORY_SMALL_ICON_BUTTON_CLASS}
				onClick={() => {
					restoreTreeToggleFocus.current = true;
					setFileTreeVisible((visible) => !visible);
				}}
			>
				<PanelLeft size={14} aria-hidden />
			</button>
		</Tooltip>
	);

	return (
		<div className="flex flex-col flex-1 min-h-0 min-w-0">
			{/* Scope bar slot */}
			{showScopeBar ? scopeBar : null}

			{fileListError ? (
				<div role="alert" className="px-3 py-2 border-b border-border text-sm text-readable-status-red break-words">
					Unable to load files: {fileListError.message}
				</div>
			) : null}

			{/* Content area: file tree + file viewer */}
			<div ref={contentRowRef} className="flex flex-1 min-h-0">
				<>
					{fileTreeVisible && (
						<>
							<div className="flex min-h-0 min-w-[min(50%,13rem)]" style={{ flex: `0 0 ${fileTreePercent}` }}>
								<FileBrowserTreePanel
									treeToggle={treeToggle}
									directoryPages={fileBrowserData.directoryPages}
									onLoadDirectory={fileBrowserData.loadDirectory}
									files={fileBrowserData.files}
									directories={fileBrowserData.directories}
									selectedPath={fileBrowserData.selectedPath}
									onSelectPath={fileBrowserData.onSelectPath}
									onFindInProject={
										projectId && openFileFinderFromTree
											? (query, opener) =>
													openFileFinderFromTree({
														projectId,
														searchScope: fileBrowserData.searchScope,
														query,
														opener,
													})
											: undefined
									}
									panelFlex="1 1 0"
									expandedDirs={expandedDirs}
									onExpandedDirsChange={setExpandedDirs}
									rootPath={rootPath}
									getFileContent={fileBrowserData.getFileContent}
									onCreateEntry={canMutateEntries ? handleCreateEntry : undefined}
									onRenameEntry={canMutateEntries ? handleRenameEntry : undefined}
									onDeleteEntry={canMutateEntries ? handleDeleteEntry : undefined}
									scopeKey={scopeKey}
								/>
							</div>
							<ResizeHandle
								orientation="vertical"
								ariaLabel="Resize file browser tree"
								onMouseDown={handleFileTreeSeparatorMouseDown}
								className="z-10"
							/>
						</>
					)}
					<div
						ref={editorSurfaceRef}
						role="region"
						aria-label="File code navigation"
						tabIndex={-1}
						className="flex min-h-0 min-w-0 flex-1 flex-col"
					>
						<FileEditorPanel
							treeToggle={fileTreeVisible ? undefined : treeToggle}
							tabs={editorWorkspace.tabs}
							activeTab={editorWorkspace.activeTab}
							activePath={editorWorkspace.activePath}
							isLoading={fileBrowserData.isContentLoading}
							isError={fileBrowserData.isContentError}
							isReadOnly={fileBrowserData.isReadOnly}
							canEditActiveTab={editorWorkspace.canEditActiveTab}
							isActiveTabDirty={editorWorkspace.isActiveTabDirty}
							hasDirtyTabs={editorWorkspace.hasDirtyTabs}
							discardPrompt={editorWorkspace.discardPrompt}
							autosaveMode={fileEditorAutosaveMode}
							editorActions={editorActions}
							scrollToRange={pendingCodeRange}
							onScrollToRangeConsumed={() => setPendingCodeLocation(null)}
							scrollToLine={pendingScrollLine}
							onScrollToLineConsumed={() => setPendingScrollLine(null)}
							onSelectTab={editorWorkspace.handleSelectTab}
							onCloseTab={editorWorkspace.handleCloseTab}
							onChangeActiveContent={editorWorkspace.handleChangeActiveContent}
							onSaveActiveTab={editorWorkspace.handleSaveActiveTab}
							onSaveAllTabs={editorWorkspace.handleSaveAllTabs}
							onCloseAllTabs={editorWorkspace.handleCloseAllTabs}
							onAutosaveFocusChange={editorWorkspace.handleAutosaveFocusChange}
							onReloadActiveTab={editorWorkspace.handleReloadActiveTab}
							onCancelDiscardPrompt={editorWorkspace.handleCancelDiscardPrompt}
							onConfirmDiscardPrompt={editorWorkspace.handleConfirmDiscardPrompt}
						/>
						{codeNavigation.result ? (
							<CodeNavigationResults
								result={codeNavigation.result}
								referencesOptions={codeNavigation.referencesOptions}
								onDismiss={codeNavigation.dismiss}
								onNavigate={handleCodeNavigate}
								readFile={fileBrowserData.getFileContent}
								onRestoreFocus={() => {
									if (navigationFocusTransferredRef.current) return;
									const surface = editorSurfaceRef.current;
									(surface?.querySelector<HTMLElement>(".cm-content") ?? surface)?.focus({
										preventScroll: true,
									});
								}}
							/>
						) : null}
					</div>
				</>
			</div>
		</div>
	);
}
