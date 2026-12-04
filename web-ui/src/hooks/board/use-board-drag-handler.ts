import type { DropResult } from "@hello-pangea/dnd";
import type { Dispatch, SetStateAction } from "react";
import { useCallback } from "react";

import type { UseTaskLifecycleResult } from "@/hooks/board/use-task-lifecycle";
import { applyDragResult, findCardSelection } from "@/state/board-state";
import type { ProgrammaticCardMoveInFlight } from "@/state/drag-rules";
import type { BoardColumnId, BoardData } from "@/types";

interface ProgrammaticCardMoveBehavior {
	skipTrashWorkflow?: boolean;
	skipWorkingChangeWarning?: boolean;
}

interface UseBoardDragHandlerInput {
	board: BoardData;
	setBoard: Dispatch<SetStateAction<BoardData>>;
	presentLifecycleBoard: Dispatch<SetStateAction<BoardData>>;
	setSelectedTaskId: Dispatch<SetStateAction<string | null>>;
	resumeTaskFromTrash: UseTaskLifecycleResult["resumeTaskFromTrash"];
	consumeProgrammaticCardMove: (taskId: string) => {
		behavior?: ProgrammaticCardMoveBehavior;
		programmaticCardMoveInFlight?: ProgrammaticCardMoveInFlight;
	};
	requestMoveTaskToTrash: (
		taskId: string,
		fromColumnId: BoardColumnId,
		options?: { optimisticMoveApplied?: boolean; skipWorkingChangeWarning?: boolean },
	) => Promise<void>;
	resolvePendingProgrammaticTrashMove: (taskId: string) => void;
}

export interface UseBoardDragHandlerResult {
	handleDragEnd: (result: DropResult, options?: { selectDroppedTask?: boolean }) => void;
}

export function useBoardDragHandler({
	board,
	setBoard,
	presentLifecycleBoard,
	setSelectedTaskId,
	resumeTaskFromTrash,
	consumeProgrammaticCardMove,
	requestMoveTaskToTrash,
	resolvePendingProgrammaticTrashMove,
}: UseBoardDragHandlerInput): UseBoardDragHandlerResult {
	const handleDragEnd = useCallback(
		(result: DropResult, options?: { selectDroppedTask?: boolean }) => {
			const { behavior, programmaticCardMoveInFlight } = consumeProgrammaticCardMove(result.draggableId);
			const applied = applyDragResult(board, result, { programmaticCardMoveInFlight });
			if (applied.board === board) {
				resolvePendingProgrammaticTrashMove(result.draggableId);
				return;
			}
			if (options?.selectDroppedTask && result.type.startsWith("CARD")) {
				setSelectedTaskId(result.draggableId);
			}
			const moveEvent = applied.moveEvent;
			if (moveEvent?.toColumnId === "trash") {
				presentLifecycleBoard(applied.board);
				if (behavior?.skipTrashWorkflow) {
					resolvePendingProgrammaticTrashMove(moveEvent.taskId);
					return;
				}
				void requestMoveTaskToTrash(moveEvent.taskId, moveEvent.fromColumnId, {
					optimisticMoveApplied: true,
					skipWorkingChangeWarning: behavior?.skipWorkingChangeWarning,
				}).finally(() => resolvePendingProgrammaticTrashMove(moveEvent.taskId));
				return;
			}
			if (moveEvent?.fromColumnId === "trash" && moveEvent.toColumnId === "review") {
				presentLifecycleBoard(applied.board);
				const movedSelection = findCardSelection(applied.board, moveEvent.taskId);
				if (movedSelection) {
					void resumeTaskFromTrash(movedSelection.card, moveEvent.taskId, { optimisticMoveApplied: true });
				}
				return;
			}
			setBoard(applied.board);
		},
		[
			board,
			consumeProgrammaticCardMove,
			requestMoveTaskToTrash,
			resumeTaskFromTrash,
			presentLifecycleBoard,
			resolvePendingProgrammaticTrashMove,
			setBoard,
			setSelectedTaskId,
		],
	);

	return { handleDragEnd };
}
