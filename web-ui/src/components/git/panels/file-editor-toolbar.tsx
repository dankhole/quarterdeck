import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { Clipboard, Copy, Ellipsis, PanelTopClose, RotateCcw, Save, SaveAll, Search, WrapText, X } from "lucide-react";
import type { ReactNode, RefObject } from "react";
import type { SourceEditorAction, SourceEditorHandle } from "@/components/editor/source-editor";
import { copyToClipboard } from "@/components/git/panels/context-menu-utils";
import {
	REPOSITORY_FILE_TAB_CLASS,
	REPOSITORY_MENU_CLASS,
	REPOSITORY_MENU_ITEM_CLASS,
	REPOSITORY_SMALL_ICON_BUTTON_CLASS,
} from "@/components/git/repository-toolbar-styles";
import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";
import { Spinner } from "@/components/ui/spinner";
import { Tooltip } from "@/components/ui/tooltip";
import { type FileEditorTab, isFileEditorTabDirty } from "@/hooks/git/file-editor-workspace";
import { useCardListDisplay } from "@/theme/card-list-display";

interface FileEditorToolbarProps {
	embedded: boolean;
	tabs: readonly FileEditorTab[];
	activePath: string | null;
	activeTab: FileEditorTab | null;
	canEditActiveTab: boolean;
	isActiveTabDirty: boolean;
	hasDirtyTabs: boolean;
	isMarkdown: boolean;
	showRendered: boolean;
	wordWrap: boolean;
	treeToggle?: ReactNode;
	editorActions?: readonly SourceEditorAction[];
	sourceEditorRef: RefObject<SourceEditorHandle | null>;
	menuRef: RefObject<HTMLDivElement | null>;
	onSelectTab: (path: string) => void;
	onCloseTab: (path: string) => void;
	onSaveActiveTab: () => Promise<void>;
	onSaveAllTabs: () => Promise<void>;
	onCloseAllTabs: () => void;
	onReloadActiveTab: () => Promise<void>;
	onToggleMarkdownPreview: () => void;
	onToggleWordWrap: () => void;
}

export function FileEditorToolbar({
	embedded,
	tabs,
	activePath,
	activeTab,
	canEditActiveTab,
	isActiveTabDirty,
	hasDirtyTabs,
	isMarkdown,
	showRendered,
	wordWrap,
	treeToggle,
	editorActions,
	sourceEditorRef,
	menuRef,
	onSelectTab,
	onCloseTab,
	onSaveActiveTab,
	onSaveAllTabs,
	onCloseAllTabs,
	onReloadActiveTab,
	onToggleMarkdownPreview,
	onToggleWordWrap,
}: FileEditorToolbarProps): React.ReactElement {
	const { codeFontForNames } = useCardListDisplay();
	const hasSavingTabs = tabs.some((tab) => tab.isSaving);
	const findDisabled = !activeTab || activeTab.binary || showRendered;
	return (
		<div className="flex h-10 min-w-0 shrink-0 items-center gap-0.5 border-b border-border bg-chrome pr-1.5">
			{treeToggle}
			<div className="flex h-full min-w-0 flex-1 gap-0.5 overflow-x-auto" role="group" aria-label="Open files">
				{!embedded &&
					tabs.map((tab) => {
						const dirty = isFileEditorTabDirty(tab);
						const closeLabel = `Close ${tab.path}`;
						return (
							<div
								key={tab.path}
								className="flex max-w-56 shrink-0 items-center border-r border-border pr-1 has-[button[aria-current=true]]:bg-editor has-[button[aria-current=true]]:shadow-[inset_0_2px_0_var(--color-accent)]"
								onMouseDown={(event) => {
									if (event.button === 1) event.preventDefault();
								}}
								onAuxClick={(event) => {
									if (event.button !== 1) return;
									event.preventDefault();
									if (!tab.isSaving) onCloseTab(tab.path);
								}}
							>
								<button
									type="button"
									aria-current={tab.path === activePath}
									aria-label={dirty ? `${tab.path}, unsaved` : tab.path}
									title={dirty ? `${tab.path} (unsaved)` : tab.path}
									className={REPOSITORY_FILE_TAB_CLASS}
									onClick={() => onSelectTab(tab.path)}
								>
									<span className={cn("truncate", codeFontForNames && "font-mono")}>
										{tab.path.split("/").at(-1) ?? tab.path}
									</span>
									{dirty && (
										<span
											className="size-[7px] shrink-0 rounded-full bg-text-secondary"
											title="Unsaved"
											aria-hidden
										/>
									)}
								</button>
								<Tooltip content={closeLabel}>
									<button
										type="button"
										aria-label={closeLabel}
										onClick={() => onCloseTab(tab.path)}
										disabled={tab.isSaving}
										className="inline-flex size-6 shrink-0 items-center justify-center rounded-sm text-text-secondary hover:bg-surface-3 hover:text-text-primary focus-visible:outline-2 focus-visible:outline-border-focus disabled:opacity-40"
									>
										<X size={14} aria-hidden />
									</button>
								</Tooltip>
							</div>
						);
					})}
			</div>
			{(activeTab || tabs.length > 0) && (
				<>
					<Tooltip content="Save file">
						<Button
							size="sm"
							variant="ghost"
							className="kb-meta-text h-[26px]! shrink-0"
							aria-label="Save file"
							icon={activeTab?.isSaving ? <Spinner size={14} /> : <Save size={14} aria-hidden />}
							onClick={() => void onSaveActiveTab()}
							disabled={!activeTab || !canEditActiveTab || !isActiveTabDirty || activeTab.isSaving}
						>
							Save
						</Button>
					</Tooltip>
					<Tooltip content="Find and replace in file">
						<button
							type="button"
							aria-label="Find and replace in file"
							onClick={() => sourceEditorRef.current?.openSearchPanel()}
							disabled={findDisabled}
							className={REPOSITORY_SMALL_ICON_BUTTON_CLASS}
						>
							<Search size={14} aria-hidden />
						</button>
					</Tooltip>
					<DropdownMenu.Root>
						<Tooltip content="Editor actions">
							<DropdownMenu.Trigger asChild>
								<button
									type="button"
									aria-label="Editor actions"
									className={REPOSITORY_SMALL_ICON_BUTTON_CLASS}
								>
									<Ellipsis size={16} aria-hidden />
								</button>
							</DropdownMenu.Trigger>
						</Tooltip>
						<DropdownMenu.Portal>
							<DropdownMenu.Content ref={menuRef} align="end" sideOffset={4} className={REPOSITORY_MENU_CLASS}>
								{activeTab && (
									<>
										<DropdownMenu.Item
											className={REPOSITORY_MENU_ITEM_CLASS}
											disabled={activeTab.isSaving}
											onSelect={() => void onReloadActiveTab()}
										>
											<RotateCcw size={14} aria-hidden /> Reload file
										</DropdownMenu.Item>
										<DropdownMenu.Item
											className={REPOSITORY_MENU_ITEM_CLASS}
											disabled={activeTab.binary}
											onSelect={() => copyToClipboard(activeTab.value, "File contents")}
										>
											<Copy size={14} aria-hidden /> Copy file contents
										</DropdownMenu.Item>
										<DropdownMenu.Item
											className={REPOSITORY_MENU_ITEM_CLASS}
											onSelect={() => copyToClipboard(activeTab.path, "Path")}
										>
											<Clipboard size={14} aria-hidden /> Copy path
										</DropdownMenu.Item>
									</>
								)}
								{activeTab && !showRendered && (
									<DropdownMenu.Item className={REPOSITORY_MENU_ITEM_CLASS} onSelect={onToggleWordWrap}>
										<WrapText size={14} className={wordWrap ? "text-status-blue" : undefined} aria-hidden />{" "}
										{wordWrap ? "Disable word wrap" : "Enable word wrap"}
									</DropdownMenu.Item>
								)}
								{isMarkdown && (
									<DropdownMenu.Item
										className={cn(REPOSITORY_MENU_ITEM_CLASS, showRendered && "text-readable-status-blue")}
										onSelect={onToggleMarkdownPreview}
									>
										{showRendered ? "Show source" : "Preview markdown"}
									</DropdownMenu.Item>
								)}
								{!embedded && (
									<>
										{activeTab && <DropdownMenu.Separator className="my-1 h-px bg-border" />}
										<DropdownMenu.Item
											className={REPOSITORY_MENU_ITEM_CLASS}
											disabled={!hasDirtyTabs || hasSavingTabs}
											onSelect={() => void onSaveAllTabs()}
										>
											<SaveAll size={14} aria-hidden /> Save all files
										</DropdownMenu.Item>
										<DropdownMenu.Item
											className={REPOSITORY_MENU_ITEM_CLASS}
											disabled={tabs.length === 0 || hasSavingTabs}
											onSelect={onCloseAllTabs}
										>
											<PanelTopClose size={14} aria-hidden /> Close all files
										</DropdownMenu.Item>
									</>
								)}
								{!findDisabled && !!editorActions?.length && (
									<>
										<DropdownMenu.Separator className="my-1 h-px bg-border" />
										{editorActions.map((action) => (
											<DropdownMenu.Item
												key={action.id}
												disabled={action.disabled}
												className={REPOSITORY_MENU_ITEM_CLASS}
												onSelect={() => {
													const context = sourceEditorRef.current?.getActionContext();
													if (context) action.onSelect(context);
												}}
											>
												{action.label}
											</DropdownMenu.Item>
										))}
									</>
								)}
							</DropdownMenu.Content>
						</DropdownMenu.Portal>
					</DropdownMenu.Root>
				</>
			)}
		</div>
	);
}
