import { FileText } from "lucide-react";
import { type FocusEvent, type ReactElement, type ReactNode, useCallback, useRef } from "react";

import {
	SourceEditor,
	type SourceEditorAction,
	type SourceEditorHandle,
	type SourceEditorRange,
} from "@/components/editor/source-editor";
import { FileEditorToolbar } from "@/components/git/panels/file-editor-toolbar";
import { MarkdownPreview } from "@/components/shared/markdown-preview";
import { ConfirmationDialog } from "@/components/ui/confirmation-dialog";
import { AlertDialogDescription } from "@/components/ui/dialog";
import { Spinner } from "@/components/ui/spinner";
import type { FileEditorDiscardPrompt } from "@/hooks/git";
import type { FileEditorAutosaveMode, FileEditorTab } from "@/hooks/git/file-editor-workspace";
import { LocalStorageKey } from "@/storage/local-storage-store";
import { useBooleanLocalStorageValue } from "@/utils/react-use";

function isMarkdownFile(filePath: string): boolean {
	return /\.(md|markdown|mdx)$/i.test(filePath);
}

function FileLocation({ path, readOnly, unsaved }: { path: string; readOnly: boolean; unsaved: boolean }) {
	const parts = path.split("/");
	const fileName = parts.pop();
	return (
		<div className="flex min-h-[26px] shrink-0 items-center gap-2 px-3.5 py-1.5 text-xs text-readable-gray">
			<span className="min-w-0 flex-1 truncate font-mono" title={path}>
				{parts.length > 0 ? `${parts.join(" / ")} / ` : null}
				<span>{fileName}</span>
			</span>
			{readOnly && <span className="shrink-0">Read-only</span>}
			{unsaved && <span className="shrink-0 text-status-orange">Unsaved</span>}
		</div>
	);
}

function FileEditorEmpty({ message }: { message: string }) {
	return (
		<div className="flex flex-1 flex-col items-center justify-center gap-3 bg-editor text-text-secondary">
			<FileText size={40} aria-hidden />
			<span className="text-sm text-readable-gray">{message}</span>
		</div>
	);
}

interface FileEditorPanelProps {
	embedded?: boolean;
	/** Keep the source visible in editors where rendered Markdown could hide control markers. */
	allowMarkdownPreview?: boolean;
	treeToggle?: ReactNode;
	tabs: readonly FileEditorTab[];
	activeTab: FileEditorTab | null;
	activePath: string | null;
	isLoading: boolean;
	isError: boolean;
	isReadOnly: boolean;
	canEditActiveTab: boolean;
	isActiveTabDirty: boolean;
	hasDirtyTabs: boolean;
	discardPrompt: FileEditorDiscardPrompt | null;
	autosaveMode: FileEditorAutosaveMode;
	scrollToLine?: number | null;
	scrollToRange?: SourceEditorRange | null;
	onScrollToRangeConsumed?: () => void;
	editorActions?: readonly SourceEditorAction[];
	onScrollToLineConsumed?: () => void;
	onSelectTab: (path: string) => void;
	onCloseTab: (path: string) => void;
	onChangeActiveContent: (value: string) => void;
	onSaveActiveTab: () => Promise<void>;
	onSaveAllTabs: () => Promise<void>;
	onCloseAllTabs: () => void;
	onAutosaveFocusChange: () => void;
	onReloadActiveTab: () => Promise<void>;
	onCancelDiscardPrompt: () => void;
	onConfirmDiscardPrompt: () => Promise<void>;
}

export function FileEditorPanel({
	embedded = false,
	allowMarkdownPreview = true,
	treeToggle,
	tabs,
	activeTab,
	activePath,
	isLoading,
	isError,
	isReadOnly,
	canEditActiveTab,
	isActiveTabDirty,
	hasDirtyTabs,
	discardPrompt,
	autosaveMode,
	scrollToLine,
	scrollToRange,
	onScrollToRangeConsumed,
	editorActions,
	onScrollToLineConsumed,
	onSelectTab,
	onCloseTab,
	onChangeActiveContent,
	onSaveActiveTab,
	onSaveAllTabs,
	onCloseAllTabs,
	onAutosaveFocusChange,
	onReloadActiveTab,
	onCancelDiscardPrompt,
	onConfirmDiscardPrompt,
}: FileEditorPanelProps): ReactElement {
	const rootRef = useRef<HTMLDivElement | null>(null);
	const menuRef = useRef<HTMLDivElement | null>(null);
	const sourceEditorRef = useRef<SourceEditorHandle | null>(null);
	const [wordWrap, setWordWrap] = useBooleanLocalStorageValue(LocalStorageKey.FileBrowserWordWrap, true);
	const [markdownPreview, setMarkdownPreview] = useBooleanLocalStorageValue(
		LocalStorageKey.FileBrowserMarkdownPreview,
		true,
	);
	const handleBlurCapture = useCallback(
		(event: FocusEvent<HTMLDivElement>) => {
			if (autosaveMode !== "focus" || discardPrompt !== null) return;
			const nextTarget = event.relatedTarget;
			// The portaled actions menu is still part of the editor's focus region.
			if (
				nextTarget instanceof Node &&
				(rootRef.current?.contains(nextTarget) || menuRef.current?.contains(nextTarget))
			)
				return;
			onAutosaveFocusChange();
		},
		[autosaveMode, discardPrompt, onAutosaveFocusChange],
	);

	const canPreviewMarkdown = allowMarkdownPreview && Boolean(activeTab && isMarkdownFile(activeTab.path));
	const showRendered = canPreviewMarkdown && markdownPreview;
	const discardTitle =
		discardPrompt?.action === "reload"
			? "Reload file?"
			: discardPrompt?.action === "close_all"
				? "Close all files?"
				: "Close file?";
	const path = activeTab?.path ?? activePath;

	return (
		<div ref={rootRef} onBlurCapture={handleBlurCapture} className="flex min-h-0 min-w-0 flex-1 flex-col bg-editor">
			<ConfirmationDialog
				open={discardPrompt !== null}
				title={discardTitle}
				confirmLabel={discardPrompt?.action === "reload" ? "Reload" : "Close"}
				onCancel={onCancelDiscardPrompt}
				onConfirm={() => void onConfirmDiscardPrompt()}
			>
				<AlertDialogDescription>
					{discardPrompt?.action === "close_all" ? (
						`${discardPrompt.dirtyCount} unsaved file${discardPrompt.dirtyCount === 1 ? "" : "s"} will be discarded.`
					) : discardPrompt?.path ? (
						<>
							Unsaved changes in <span className="font-mono text-text-primary">{discardPrompt.path}</span> will
							be discarded.
						</>
					) : (
						"Unsaved changes will be discarded."
					)}
				</AlertDialogDescription>
			</ConfirmationDialog>
			{(treeToggle || activePath || tabs.length > 0) && (
				<FileEditorToolbar
					embedded={embedded}
					tabs={tabs}
					activePath={activePath}
					activeTab={activeTab}
					canEditActiveTab={canEditActiveTab}
					isActiveTabDirty={isActiveTabDirty}
					hasDirtyTabs={hasDirtyTabs}
					isMarkdown={canPreviewMarkdown}
					showRendered={showRendered}
					wordWrap={wordWrap}
					treeToggle={treeToggle}
					editorActions={editorActions}
					sourceEditorRef={sourceEditorRef}
					menuRef={menuRef}
					onSelectTab={onSelectTab}
					onCloseTab={onCloseTab}
					onSaveActiveTab={onSaveActiveTab}
					onSaveAllTabs={onSaveAllTabs}
					onCloseAllTabs={onCloseAllTabs}
					onReloadActiveTab={onReloadActiveTab}
					onToggleMarkdownPreview={() => setMarkdownPreview((prev) => !prev)}
					onToggleWordWrap={() => setWordWrap((prev) => !prev)}
				/>
			)}
			{path && (
				<FileLocation
					path={path}
					readOnly={isReadOnly || !!activeTab?.editBlockedReason}
					unsaved={isActiveTabDirty}
				/>
			)}
			{!activeTab ? (
				isLoading ? (
					<div role="status" aria-label="Loading file" className="flex flex-1 items-center justify-center">
						<Spinner size={24} />
					</div>
				) : (
					<FileEditorEmpty message={isError ? "Failed to load file" : "Select a file to view"} />
				)
			) : (
				<>
					{activeTab.error ? (
						<div className="flex items-center gap-2 px-3 py-1 text-xs bg-status-red text-status-red-foreground">
							{activeTab.error}
						</div>
					) : null}
					{activeTab.truncated || activeTab.editBlockedReason ? (
						<div className="border-y border-status-orange/30 px-3 py-1 text-xs text-status-orange">
							{activeTab.truncated
								? "File truncated - reload the full file before editing"
								: activeTab.editBlockedReason}
						</div>
					) : null}
					{activeTab.binary ? (
						<FileEditorEmpty message="Binary file - cannot display" />
					) : showRendered ? (
						<div className="flex-1 min-h-0 overflow-auto overscroll-contain">
							<div className="kb-markdown-rendered px-6 py-4">
								<MarkdownPreview content={activeTab.value} scope="project" />
							</div>
						</div>
					) : (
						<SourceEditor
							key={activeTab.instanceId}
							ref={sourceEditorRef}
							path={activeTab.path}
							language=""
							value={activeTab.value}
							readOnly={!canEditActiveTab}
							wordWrap={wordWrap}
							scrollToLine={scrollToLine}
							scrollToRange={scrollToRange}
							onScrollToRangeConsumed={onScrollToRangeConsumed}
							actions={editorActions}
							onChange={onChangeActiveContent}
							onSave={onSaveActiveTab}
							onScrollToLineConsumed={onScrollToLineConsumed}
						/>
					)}
				</>
			)}
		</div>
	);
}
