import {
	DndContext,
	type DragEndEvent,
	DragOverlay,
	KeyboardSensor,
	PointerSensor,
	useSensor,
	useSensors,
} from "@dnd-kit/core";
import { sortableKeyboardCoordinates } from "@dnd-kit/sortable";
import type { DropResult } from "@hello-pangea/dnd";
import { type ReactNode, useCallback, useEffect, useMemo, useState } from "react";
import { BoardColumn } from "@/components/board/board-column";
import type { RuntimeTaskSessionSummary } from "@/runtime/types";
import { boardGridCollision } from "@/state/board-grid-collision";
import { resolveBoardGridDrop } from "@/state/board-grid-drag";
import type { BoardReplyScope } from "@/state/board-reply-drafts";
import { findCardColumnId, type ProgrammaticCardMoveInFlight } from "@/state/drag-rules";
import type { BoardCard, BoardData } from "@/types";

export type RequestProgrammaticCardMove = (move: ProgrammaticCardMoveInFlight) => boolean;

// Module-level (not inline per render): dnd-kit's useSensor memoizes its
// descriptor on `[sensor, options]`, so a fresh options object on every
// render produces a new `sensors` array, which cascades into new
// listeners/attributes for every drag handle on every render — defeating
// memo(BoardCard) for every card, not just the one that changed.
const POINTER_SENSOR_OPTIONS = { activationConstraint: { distance: 8 } };
const KEYBOARD_SENSOR_OPTIONS = { coordinateGetter: sortableKeyboardCoordinates };

export function QuarterdeckBoard({
	data,
	readOnly = false,
	replyScope,
	taskSessions,
	onCardSelect,
	onClearTrash,
	editingTaskId,
	inlineTaskEditor,
	onEditTask,
	onDragEnd,
	onRequestProgrammaticCardMoveReady,
}: {
	data: BoardData;
	readOnly?: boolean;
	replyScope?: BoardReplyScope;
	taskSessions: Record<string, RuntimeTaskSessionSummary>;
	onCardSelect: (taskId: string) => void;
	onClearTrash?: () => void;
	editingTaskId?: string | null;
	inlineTaskEditor?: ReactNode;
	onEditTask?: (card: BoardCard) => void;
	onDragEnd: (result: DropResult) => void;
	onRequestProgrammaticCardMoveReady?: (requestMove: RequestProgrammaticCardMove | null) => void;
}): React.ReactElement {
	const [activeDragTaskId, setActiveDragTaskId] = useState<string | null>(null);
	const showCreateHint = !readOnly && !data.columns.some(({ id, cards }) => id !== "trash" && cards.length > 0);
	const sensors = useSensors(
		useSensor(PointerSensor, POINTER_SENSOR_OPTIONS),
		useSensor(KeyboardSensor, KEYBOARD_SENSOR_OPTIONS),
	);
	const sourceColumnId = activeDragTaskId ? findCardColumnId(data.columns, activeDragTaskId) : null;
	const activeCard = useMemo(
		() => data.columns.flatMap((column) => column.cards).find((card) => card.id === activeDragTaskId),
		[data.columns, activeDragTaskId],
	);
	const requestProgrammaticCardMove = useCallback<RequestProgrammaticCardMove>(
		(move) => {
			if (
				readOnly ||
				move.fromColumnId === move.toColumnId ||
				activeDragTaskId ||
				findCardColumnId(data.columns, move.taskId) !== move.fromColumnId
			)
				return false;
			const result = resolveBoardGridDrop(data, move.taskId, move.toColumnId, move);
			if (!result) return false;
			// Keep the existing lifecycle intent path; grid layout no longer synthesizes horizontal keyboard drags.
			onDragEnd(result);
			return true;
		},
		[activeDragTaskId, data, onDragEnd, readOnly],
	);
	useEffect(() => {
		onRequestProgrammaticCardMoveReady?.(requestProgrammaticCardMove);
		return () => onRequestProgrammaticCardMoveReady?.(null);
	}, [onRequestProgrammaticCardMoveReady, requestProgrammaticCardMove]);
	const handleDragEnd = ({ active, over }: DragEndEvent) => {
		setActiveDragTaskId(null);
		if (readOnly || !over) return;
		const result = resolveBoardGridDrop(data, String(active.id), String(over.id));
		if (result) onDragEnd(result);
	};
	// Stable across re-renders that don't touch readOnly/activeDragTaskId/
	// onCardSelect, so BoardColumn's own click-handler memoization (and in
	// turn memo(BoardCard)) isn't defeated by a fresh closure on every render.
	const handleCardClick = useCallback(
		(card: BoardCard) => {
			if (!readOnly && !activeDragTaskId) onCardSelect(card.id);
		},
		[readOnly, activeDragTaskId, onCardSelect],
	);
	return (
		<div className="flex min-h-0 min-w-0 flex-1 flex-col">
			<DndContext
				sensors={sensors}
				collisionDetection={boardGridCollision}
				onDragStart={({ active }) => {
					if (!readOnly) setActiveDragTaskId(String(active.id));
				}}
				onDragCancel={() => setActiveDragTaskId(null)}
				onDragEnd={handleDragEnd}
			>
				<div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
					<section className="kb-board" aria-label="Task board">
						{data.columns.map((column) => (
							<BoardColumn
								key={column.id}
								column={column}
								readOnly={readOnly}
								showCreateHint={showCreateHint}
								taskSessions={taskSessions}
								replyScope={replyScope}
								onClearTrash={column.id === "trash" ? onClearTrash : undefined}
								editingTaskId={editingTaskId}
								inlineTaskEditor={inlineTaskEditor}
								onEditTask={onEditTask}
								activeDragSourceColumnId={sourceColumnId}
								onCardClick={handleCardClick}
							/>
						))}
					</section>
				</div>
				<DragOverlay dropAnimation={null}>
					{!readOnly && activeCard ? (
						<div className="rounded-xl border border-accent bg-surface-2 px-5 py-4 text-sm font-medium shadow-xl">
							{activeCard.title || "Task"}
						</div>
					) : null}
				</DragOverlay>
			</DndContext>
		</div>
	);
}
