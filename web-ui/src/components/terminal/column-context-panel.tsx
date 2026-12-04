import { type BeforeCapture, DragDropContext, Droppable, type DropResult } from "@hello-pangea/dnd";
import { ChevronDown, ChevronRight, Trash2 } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { BoardCard } from "@/components/board/board-card";
import { CreateTaskButton } from "@/components/task/create-task-button";
import { Button } from "@/components/ui/button";
import { ColumnIndicator } from "@/components/ui/column-indicator";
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
	const { moveToTrashLoadingById } = useReactiveCardState();
	const [open, setOpen] = useState(defaultOpen);
	const canClearTrash = column.id === "trash" && onClearTrash;
	const isDropDisabled = isCardDropDisabled(column.id, activeDragSourceColumnId ?? null);

	useEffect(() => {
		if (!column.cards.some((card) => card.id === selectedCardId)) {
			return;
		}
		setOpen(true);
	}, [column.cards, selectedCardId]);

	return (
		<div className="bg-surface-1 rounded-lg shrink-0">
			<div
				style={{
					display: "flex",
					alignItems: "center",
					height: 40,
				}}
			>
				<button
					type="button"
					onClick={() => setOpen((prev) => !prev)}
					className="hover:bg-surface-0 rounded-md"
					style={{
						height: 32,
						flex: "1 1 auto",
						minWidth: 0,
						display: "flex",
						alignItems: "center",
						gap: 8,
						padding: "0 8px",
						margin: "0 4px",
						background: "none",
						border: "none",
						cursor: "pointer",
						color: "inherit",
						textAlign: "left",
					}}
				>
					{open ? (
						<ChevronDown size={16} className="text-text-secondary" style={{ flexShrink: 0 }} />
					) : (
						<ChevronRight size={16} className="text-text-secondary" style={{ flexShrink: 0 }} />
					)}
					<span style={{ display: "flex", alignItems: "center", gap: 8 }}>
						<ColumnIndicator columnId={column.id} />
						<span style={{ fontWeight: 600, fontSize: 13 }}>{column.title}</span>
						<span className="text-text-secondary" style={{ fontSize: 11 }}>
							{column.cards.length}
						</span>
					</span>
				</button>
				{canClearTrash ? (
					<Button
						icon={<Trash2 size={14} />}
						variant="ghost"
						size="sm"
						className="text-status-red hover:text-status-red"
						onClick={onClearTrash}
						disabled={!column.cards.some((card) => !card.pinned)}
						aria-label="Clear trash"
						title="Clear unpinned tasks permanently"
						style={{ marginRight: 4 }}
					/>
				) : null}
			</div>
			<div style={{ display: open ? "block" : "none" }}>
				<Droppable droppableId={column.id} type="CARD" isDropDisabled={isDropDisabled}>
					{(provided) => (
						<div ref={provided.innerRef} {...provided.droppableProps} className="flex flex-col p-2">
							{sortColumnCards(column.cards, column.id).map((card, index) => (
								<BoardCard
									key={card.id}
									card={card}
									index={index}
									columnId={column.id}
									sessionSummary={taskSessions[card.id]}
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
								<div className="flex items-center justify-center py-4 text-text-tertiary text-xs">Empty</div>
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
		<div
			style={{
				display: "flex",
				flexDirection: "column",
				width: panelWidth ?? "20%",
				flex: "1 1 0",
				minHeight: 0,
				overflow: "hidden",
				background: "var(--color-surface-0)",
			}}
		>
			{onCreateTask ? <CreateTaskButton onClick={onCreateTask} /> : null}
			<DragDropContext onBeforeCapture={handleBeforeCapture} onDragEnd={handleDragEnd}>
				<div
					ref={scrollContainerRef}
					className="flex flex-col gap-2 p-2"
					style={{
						flex: "1 1 0",
						minHeight: 0,
						overflowY: "auto",
						overscrollBehavior: "contain",
						overflowAnchor: "none",
					}}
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
			<div className="px-3 py-2 text-text-tertiary text-[11px] text-center shrink-0">
				Double-click a task to open agent chat
			</div>
		</div>
	);
}
