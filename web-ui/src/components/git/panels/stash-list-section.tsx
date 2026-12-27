import * as Collapsible from "@radix-ui/react-collapsible";
import * as ContextMenu from "@radix-ui/react-context-menu";
import * as Popover from "@radix-ui/react-popover";
import { Archive, ChevronRight, Copy, Eye, GitBranch, Trash2, X } from "lucide-react";
import { useCallback, useRef, useState } from "react";

import { CONTEXT_MENU_ITEM_CLASS } from "@/components/git/panels/context-menu-utils";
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
import { useStashList } from "@/hooks/git/use-stash-list";
import type { RuntimeStashEntry } from "@/runtime/types";
import { formatRelativeTime } from "@/utils/relative-time";

/* ------------------------------------------------------------------ */
/* Diff Preview Popover                                                */
/* ------------------------------------------------------------------ */

function StashDiffPopover({
	open,
	onOpenChange,
	diff,
	isLoading,
	children,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	diff: string;
	isLoading: boolean;
	children: React.ReactNode;
}): React.ReactElement {
	return (
		<Popover.Root open={open} onOpenChange={onOpenChange}>
			<Popover.Anchor asChild>{children}</Popover.Anchor>
			<Popover.Portal>
				<Popover.Content
					side="left"
					align="start"
					sideOffset={8}
					className="z-50 rounded-md border border-border-bright bg-surface-1 shadow-lg"
					style={{ maxWidth: "min(600px, 90vw)" }}
				>
					<div className="flex items-center justify-between px-3 py-2 border-b border-border">
						<span className="text-xs font-ui text-text-primary">Stash Diff</span>
						<Popover.Close className="p-0.5 rounded text-text-tertiary hover:text-text-primary cursor-pointer">
							<X size={14} />
						</Popover.Close>
					</div>
					{isLoading ? (
						<div className="flex items-center justify-center p-6">
							<Spinner size={18} />
						</div>
					) : diff ? (
						<pre className="text-xs font-mono whitespace-pre overflow-auto max-h-80 p-3 bg-surface-1 rounded-md">
							{diff}
						</pre>
					) : (
						<div className="p-3 text-xs text-readable-gray">No diff available.</div>
					)}
				</Popover.Content>
			</Popover.Portal>
		</Popover.Root>
	);
}

/* ------------------------------------------------------------------ */
/* Stash Entry Row                                                     */
/* ------------------------------------------------------------------ */

function StashEntryRow({
	entry,
	onPop,
	onApply,
	onDrop,
	onShowDiff,
}: {
	entry: RuntimeStashEntry;
	onPop: () => void;
	onApply: () => void;
	onDrop: () => void;
	onShowDiff: () => void;
}): React.ReactElement {
	const [menuOpen, setMenuOpen] = useState(false);
	return (
		<ContextMenu.Root onOpenChange={setMenuOpen}>
			<ContextMenu.Trigger asChild>
				<button
					type="button"
					aria-haspopup="menu"
					aria-expanded={menuOpen}
					aria-label={`Actions for stash #${entry.index}: ${entry.message}`}
					className="flex w-full min-w-0 cursor-pointer items-center gap-1.5 rounded-sm px-2 py-1.5 text-left hover:bg-surface-3 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-border-focus"
					onClick={(event) => {
						// Route native button activation (including Enter and Space) through the same Radix menu.
						const row = event.currentTarget;
						const { left, bottom } = row.getBoundingClientRect();
						row.dispatchEvent(
							new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: left, clientY: bottom }),
						);
					}}
				>
					{/* Index badge */}
					<span className="shrink-0 text-[11px] font-mono font-medium text-readable-gray bg-surface-2 rounded px-1 py-0.5">
						#{entry.index}
					</span>

					{/* Message (truncated) */}
					<span className="truncate flex-1 text-[13px] text-text-primary" title={entry.message}>
						{entry.message}
					</span>

					{/* Branch pill */}
					<span
						className="shrink-0 inline-flex items-center gap-1 text-[11px] text-readable-gray bg-surface-2 rounded-full px-1.5 py-0.5 max-w-[120px]"
						title={entry.branch}
					>
						<GitBranch size={10} className="shrink-0" />
						<span className="truncate">{entry.branch}</span>
					</span>

					{/* Relative date */}
					<span className="shrink-0 text-[11px] text-readable-gray">{formatRelativeTime(entry.date)}</span>
				</button>
			</ContextMenu.Trigger>
			<ContextMenu.Portal>
				<ContextMenu.Content className="z-50 min-w-[160px] rounded-md border border-border-bright bg-surface-1 p-1 shadow-lg">
					<ContextMenu.Item className={CONTEXT_MENU_ITEM_CLASS} onSelect={onPop}>
						<Archive size={14} className="text-text-secondary" />
						Pop
					</ContextMenu.Item>
					<ContextMenu.Item className={CONTEXT_MENU_ITEM_CLASS} onSelect={onApply}>
						<Copy size={14} className="text-text-secondary" />
						Apply
					</ContextMenu.Item>
					<ContextMenu.Item className={CONTEXT_MENU_ITEM_CLASS} onSelect={onShowDiff}>
						<Eye size={14} className="text-text-secondary" />
						Show Diff
					</ContextMenu.Item>
					<ContextMenu.Separator className="h-px bg-border my-1" />
					<ContextMenu.Item className={cn(CONTEXT_MENU_ITEM_CLASS, "text-readable-status-red")} onSelect={onDrop}>
						<Trash2 size={14} className="text-status-red" />
						Drop
					</ContextMenu.Item>
				</ContextMenu.Content>
			</ContextMenu.Portal>
		</ContextMenu.Root>
	);
}

/* ------------------------------------------------------------------ */
/* StashListSection                                                    */
/* ------------------------------------------------------------------ */

export interface StashListSectionProps {
	taskId: string | undefined;
	projectId: string;
	stashCount: number;
}

export function StashListSection({ taskId, projectId, stashCount }: StashListSectionProps): React.ReactElement {
	const { entries, isLoading, isExpanded, setExpanded, popStash, applyStash, dropStash, showStashDiff } = useStashList(
		taskId,
		projectId,
	);

	// Drop confirmation dialog state.
	const [dropDialogState, setDropDialogState] = useState<{ open: boolean; index: number; message: string }>({
		open: false,
		index: -1,
		message: "",
	});
	// Ref flag to prevent Radix AlertDialog double-fire (see AGENTS.md).
	const dropConfirmedRef = useRef(false);

	// Diff popover state.
	const [diffState, setDiffState] = useState<{ open: boolean; anchorIndex: number; diff: string; isLoading: boolean }>(
		{
			open: false,
			anchorIndex: -1,
			diff: "",
			isLoading: false,
		},
	);

	const handleRequestDrop = useCallback((entry: RuntimeStashEntry) => {
		setDropDialogState({ open: true, index: entry.index, message: entry.message });
	}, []);

	const handleConfirmDrop = useCallback(() => {
		dropConfirmedRef.current = true;
		const { index } = dropDialogState;
		setDropDialogState({ open: false, index: -1, message: "" });
		void dropStash(index);
	}, [dropDialogState, dropStash]);

	const handleCancelDrop = useCallback(() => {
		// Guard against double-fire: if confirm already ran, skip the cancel revert.
		if (dropConfirmedRef.current) {
			dropConfirmedRef.current = false;
			return;
		}
		setDropDialogState({ open: false, index: -1, message: "" });
	}, []);

	const handleShowDiff = useCallback(
		async (entry: RuntimeStashEntry) => {
			setDiffState({ open: true, anchorIndex: entry.index, diff: "", isLoading: true });
			const diff = await showStashDiff(entry.index);
			setDiffState((prev) => ({ ...prev, diff, isLoading: false }));
		},
		[showStashDiff],
	);

	return (
		<>
			<Collapsible.Root
				open={isExpanded}
				onOpenChange={setExpanded}
				className="flex max-h-[30%] min-h-10 flex-col data-[state=open]:min-h-20"
			>
				{/* Section header */}
				<Collapsible.Trigger asChild>
					<button
						type="button"
						className="flex h-10 w-full shrink-0 cursor-pointer items-center gap-2 border-t border-border bg-transparent px-3 text-left hover:bg-surface-3 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-border-focus"
					>
						<ChevronRight
							size={14}
							className={cn(
								"shrink-0 text-text-tertiary transition-transform duration-150",
								isExpanded && "rotate-90",
							)}
						/>
						<span className="text-[12.5px] font-semibold text-text-secondary">Stashes</span>
						{stashCount > 0 ? (
							<span className="font-mono text-[11.5px] text-readable-gray">{stashCount}</span>
						) : null}
					</button>
				</Collapsible.Trigger>

				<Collapsible.Content className="overflow-y-auto">
					<div className="pb-2">
						{isLoading ? (
							<div className="flex items-center justify-center py-4">
								<Spinner size={18} />
							</div>
						) : entries.length === 0 ? (
							<div className="px-3 py-3 text-[13px] text-readable-gray">No stashes</div>
						) : (
							<div className="flex flex-col">
								{entries.map((entry) => (
									<StashDiffPopover
										key={entry.index}
										open={diffState.open && diffState.anchorIndex === entry.index}
										onOpenChange={(open) => {
											if (!open) {
												setDiffState({ open: false, anchorIndex: -1, diff: "", isLoading: false });
											}
										}}
										diff={diffState.anchorIndex === entry.index ? diffState.diff : ""}
										isLoading={diffState.anchorIndex === entry.index ? diffState.isLoading : false}
									>
										<StashEntryRow
											entry={entry}
											onPop={() => void popStash(entry.index)}
											onApply={() => void applyStash(entry.index)}
											onDrop={() => handleRequestDrop(entry)}
											onShowDiff={() => void handleShowDiff(entry)}
										/>
									</StashDiffPopover>
								))}
							</div>
						)}
					</div>
				</Collapsible.Content>
			</Collapsible.Root>

			{/* Drop confirmation AlertDialog */}
			<AlertDialog open={dropDialogState.open} onOpenChange={(open) => !open && handleCancelDrop()}>
				<AlertDialogHeader>
					<AlertDialogTitle>Drop stash?</AlertDialogTitle>
				</AlertDialogHeader>
				<AlertDialogBody>
					<AlertDialogDescription>
						This will permanently remove stash{" "}
						<span className="font-mono font-medium">#{dropDialogState.index}</span>
						{dropDialogState.message ? (
							<>
								{" "}
								(<span className="font-ui">{dropDialogState.message}</span>)
							</>
						) : null}
						. This action cannot be undone.
					</AlertDialogDescription>
				</AlertDialogBody>
				<AlertDialogFooter>
					<AlertDialogCancel asChild>
						<Button variant="default" onClick={handleCancelDrop}>
							Cancel
						</Button>
					</AlertDialogCancel>
					<AlertDialogAction asChild>
						<Button variant="danger" onClick={handleConfirmDrop}>
							Drop
						</Button>
					</AlertDialogAction>
				</AlertDialogFooter>
			</AlertDialog>
		</>
	);
}
