import { type BeforeCapture, DragDropContext, Droppable, type DropResult } from "@hello-pangea/dnd";
import { ChevronRight, Trash2 } from "lucide-react";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { BoardCard } from "@/components/board/board-card";
import { CreateTaskButton } from "@/components/task/create-task-button";
import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";
import { ColumnIndicator } from "@/components/ui/column-indicator";
import { useCurrentProjectUnreadReviews } from "@/providers/all-tasks-provider";
import type { RuntimeTaskSessionSummary } from "@/runtime/types";
import { useReactiveCardState, useStableCardActions } from "@/state/card-actions-context";
import { findCardColumnId, isCardDropDisabled } from "@/state/drag-rules";
import { sortColumnCards } from "@/state/sort-column-cards";
import type { BoardCard as BoardCardModel, BoardColumn, BoardColumnId, CardSelection } from "@/types";

function ColumnSection({
	column,
	selectedCardId,
	defaultOpen,
	onCardClick,
	onCardDoubleClick,
	taskSessions,
	onClearTrash,
	activeDragSourceColumnId,
}: {
	column: BoardColumn;
	selectedCardId: string;
	defaultOpen: boolean;
	onCardClick: (card: BoardCardModel) => void;
	onCardDoubleClick?: (card: BoardCardModel) => void;
	taskSessions: Record<string, RuntimeTaskSessionSummary>;
	onClearTrash?: () => void;
	activeDragSourceColumnId?: BoardColumnId | null;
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
	const isDropDisabled = isCardDropDisabled(column.id, activeDragSourceColumnId ?? null);

	useEffect(() => {
		if (!column.cards.some((card) => card.id === selectedCardId)) {
			return;
		}
		setOpen(true);
	}, [column.cards, selectedCardId]);

	return (
		<div className="shrink-0">
			<div className="flex min-w-0 items-center gap-1">
				<button
					type="button"
					onClick={() => setOpen((prev) => !prev)}
					aria-expanded={open}
					aria-controls={contentId}
					className="flex h-8 min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-md px-1.5 text-left hover:bg-surface-3 focus-visible:outline-2 focus-visible:outline-border-focus"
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
						className="mr-1.5 size-6 text-text-tertiary"
						onClick={onClearTrash}
						disabled={!column.cards.some((card) => !card.pinned)}
						aria-label="Clear trash"
						title="Clear unpinned tasks permanently"
					/>
				) : null}
			</div>
			<div id={contentId} hidden={!open}>
				<Droppable droppableId={column.id} type="CARD" isDropDisabled={isDropDisabled}>
					{(provided) => (
						<div
							ref={provided.innerRef}
							{...provided.droppableProps}
							className="flex flex-col gap-1.5 pt-0.5 pb-2.5"
						>
							{sortColumnCards(column.cards, column.id).map((card, index) => (
								<BoardCard
									key={card.id}
									card={card}
									index={index}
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
									onClick={() => onCardClick(card)}
									onDoubleClick={onCardDoubleClick ? () => onCardDoubleClick(card) : undefined}
								/>
							))}
							{provided.placeholder}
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
					)}
				</Droppable>
			</div>
		</div>
	);
}

export function ColumnContextPanel({
	selection,
	onCardSelect,
	onCardDoubleClick,
	onTaskDragEnd,
	taskSessions,
	onCreateTask,
	onClearTrash,
	panelWidth,
}: {
	selection: CardSelection;
	onCardSelect: (taskId: string) => void;
	onCardDoubleClick?: (taskId: string) => void;
	onTaskDragEnd: (result: DropResult) => void;
	taskSessions: Record<string, RuntimeTaskSessionSummary>;
	onCreateTask?: () => void;
	onClearTrash?: () => void;
	panelWidth?: string;
}): React.ReactElement {
	const [activeDragSourceColumnId, setActiveDragSourceColumnId] = useState<BoardColumnId | null>(null);
	const scrollContainerRef = useRef<HTMLDivElement | null>(null);

	const handleBeforeCapture = useCallback(
		(start: BeforeCapture) => {
			setActiveDragSourceColumnId(findCardColumnId(selection.allColumns, start.draggableId));
		},
		[selection.allColumns],
	);

	const handleDragEnd = useCallback(
		(result: DropResult) => {
			setActiveDragSourceColumnId(null);
			onTaskDragEnd(result);
		},
		[onTaskDragEnd],
	);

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
			<DragDropContext onBeforeCapture={handleBeforeCapture} onDragEnd={handleDragEnd}>
				<div
					ref={scrollContainerRef}
					className="flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain px-1.5 pt-1.5 pb-2 [overflow-anchor:none]"
				>
					{selection.allColumns.map((column) => (
						<ColumnSection
							key={column.id}
							column={column}
							selectedCardId={selection.card.id}
							defaultOpen={column.id !== "trash"}
							onCardClick={(card) => onCardSelect(card.id)}
							onCardDoubleClick={onCardDoubleClick ? (card) => onCardDoubleClick(card.id) : undefined}
							taskSessions={taskSessions}
							onClearTrash={column.id === "trash" ? onClearTrash : undefined}
							activeDragSourceColumnId={activeDragSourceColumnId}
						/>
					))}
				</div>
			</DragDropContext>
			<div className="shrink-0 border-t border-border px-3.5 pt-2 pb-2.5 text-xs text-text-secondary">
				Double-click a task to open agent chat
			</div>
		</div>
	);
}
