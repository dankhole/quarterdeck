import { ChevronRight, Trash2 } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { BoardCard } from "@/components/board/board-card";
import { CreateTaskButton } from "@/components/task/create-task-button";
import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";
import { ColumnIndicator } from "@/components/ui/column-indicator";
import { useCurrentProjectUnreadReviews } from "@/providers/all-tasks-provider";
import type { RuntimeTaskSessionSummary } from "@/runtime/types";
import { useReactiveCardState, useStableCardActions } from "@/state/card-actions-context";
import { sortColumnCards } from "@/state/sort-column-cards";
import type { BoardColumn, CardSelection } from "@/types";

function ColumnSection({
	column,
	selectedCardId,
	defaultOpen,
	onCardSelect,
	onCardDoubleClick,
	taskSessions,
	onClearTrash,
}: {
	column: BoardColumn;
	selectedCardId: string;
	defaultOpen: boolean;
	onCardSelect: (taskId: string) => void;
	onCardDoubleClick?: (taskId: string) => void;
	taskSessions: Record<string, RuntimeTaskSessionSummary>;
	onClearTrash?: () => void;
}): React.ReactElement {
	const {
		onStartTask,
		onRestartSessionTask,
		onMoveToTrashTask,
		onRestoreFromTrashTask,
		onHardDeleteTrashTask,
		onRegenerateTitleTask,
		onUpdateTaskTitle,
		onTogglePinTask,
		onTerminalWarmup,
		onTerminalCancelWarmup,
	} = useStableCardActions();
	const unreadReviews = useCurrentProjectUnreadReviews();
	const { moveToTrashLoadingById } = useReactiveCardState();
	const [open, setOpen] = useState(defaultOpen);
	const contentId = useId();
	const canClearTrash = column.id === "trash" && onClearTrash;

	useEffect(() => {
		if (!column.cards.some((card) => card.id === selectedCardId)) {
			return;
		}
		setOpen(true);
	}, [column.cards, selectedCardId]);

	return (
		<div className="kb-task-sidebar-section shrink-0">
			<div className="flex min-w-0 items-center gap-1">
				<button
					type="button"
					onClick={() => setOpen((prev) => !prev)}
					aria-expanded={open}
					aria-controls={contentId}
					className="kb-task-sidebar-column-header flex h-8 min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-md px-1.5 text-left hover:bg-surface-3 focus-visible:outline-2 focus-visible:outline-border-focus"
				>
					<ChevronRight
						size={16}
						aria-hidden="true"
						className={cn("shrink-0 text-text-tertiary motion-safe:transition-transform", open && "rotate-90")}
					/>
					<ColumnIndicator columnId={column.id} />
					<span className="truncate text-[13px] font-semibold">
						{column.id === "in_progress" ? "In progress" : column.title}
					</span>
					<span className="font-mono text-[11.5px] text-text-secondary tabular-nums">{column.cards.length}</span>
				</button>
				{canClearTrash ? (
					<Button
						icon={<Trash2 size={14} aria-hidden="true" />}
						variant="ghost"
						size="sm"
						className="mr-1.5 size-6!"
						onClick={onClearTrash}
						disabled={!column.cards.some((card) => !card.pinned)}
						aria-label="Clear trash"
						title="Clear unpinned tasks permanently"
					/>
				) : null}
			</div>
			<div id={contentId} hidden={!open}>
				<div className="kb-task-sidebar-cards flex flex-col gap-1.5 pt-0.5 pb-2.5">
					{sortColumnCards(column.cards, column.id).map((card) => (
						<BoardCard
							key={card.id}
							card={card}
							columnId={column.id}
							sessionSummary={taskSessions[card.id]}
							unreadReview={unreadReviews?.get(card.id) === card.createdAt}
							selected={card.id === selectedCardId}
							onStart={onStartTask}
							onRestartSession={onRestartSessionTask}
							onMoveToTrash={onMoveToTrashTask}
							onRestoreFromTrash={onRestoreFromTrashTask}
							onHardDelete={onHardDeleteTrashTask}
							isMoveToTrashLoading={moveToTrashLoadingById[card.id] ?? false}
							onRegenerateTitle={onRegenerateTitleTask}
							onUpdateTitle={onUpdateTaskTitle}
							onTogglePin={onTogglePinTask}
							onTerminalWarmup={onTerminalWarmup}
							onTerminalCancelWarmup={onTerminalCancelWarmup}
							onClick={onCardSelect}
							onDoubleClick={onCardDoubleClick ? () => onCardDoubleClick(card.id) : undefined}
						/>
					))}
					{column.cards.length === 0 ? (
						<p className="pt-1.5 pr-2.5 pb-2.5 pl-7 text-[12.5px] text-text-secondary">
							{column.id === "trash"
								? "Trash is empty."
								: column.id === "review"
									? "No tasks ready for review."
									: "No tasks in progress."}
						</p>
					) : null}
				</div>
			</div>
		</div>
	);
}

export function ColumnContextPanel({
	selection,
	onCardSelect,
	onCardDoubleClick,
	taskSessions,
	onCreateTask,
	onClearTrash,
	panelWidth,
}: {
	selection: CardSelection;
	onCardSelect: (taskId: string) => void;
	onCardDoubleClick?: (taskId: string) => void;
	taskSessions: Record<string, RuntimeTaskSessionSummary>;
	onCreateTask?: () => void;
	onClearTrash?: () => void;
	panelWidth?: string;
}): React.ReactElement {
	const scrollContainerRef = useRef<HTMLDivElement | null>(null);

	useEffect(() => {
		const scrollContainer = scrollContainerRef.current;
		if (!scrollContainer) {
			return;
		}
		const escapedTaskId = selection.card.id.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
		const selectedCardElement = scrollContainer.querySelector<HTMLElement>(`[data-task-id="${escapedTaskId}"]`);
		if (!selectedCardElement) {
			return;
		}

		const frameId = window.requestAnimationFrame(() => {
			selectedCardElement.scrollIntoView({
				block: "center",
				inline: "nearest",
			});
		});
		return () => {
			window.cancelAnimationFrame(frameId);
		};
	}, [selection.card.id, selection.column.id]);

	return (
		<div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-panel" style={{ width: panelWidth ?? "20%" }}>
			{onCreateTask ? <CreateTaskButton onClick={onCreateTask} /> : null}
			<div
				ref={scrollContainerRef}
				className="kb-task-sidebar-scroll flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain px-1.5 pt-1.5 pb-2 [overflow-anchor:none]"
			>
				{selection.allColumns.map((column) => (
					<ColumnSection
						key={column.id}
						column={column}
						selectedCardId={selection.card.id}
						defaultOpen={column.id !== "trash"}
						onCardSelect={onCardSelect}
						onCardDoubleClick={onCardDoubleClick}
						taskSessions={taskSessions}
						onClearTrash={column.id === "trash" ? onClearTrash : undefined}
					/>
				))}
			</div>
			<div className="shrink-0 border-t border-border px-3.5 pt-2 pb-2.5 text-xs text-text-secondary">
				Double-click a task to open agent chat
			</div>
		</div>
	);
}
