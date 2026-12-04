import type { DropResult } from "@hello-pangea/dnd";
import { findCardColumnId, isAllowedCrossColumnCardMove, type ProgrammaticCardMoveInFlight } from "@/state/drag-rules";
import { sortColumnCards } from "@/state/sort-column-cards";
import type { BoardData } from "@/types";

/** Translate a spatial grid target to the existing board/lifecycle intent. Resolve by ID, never DOM order. */
export function resolveBoardGridDrop(
	board: BoardData,
	taskId: string,
	targetId: string,
	programmaticMove?: ProgrammaticCardMoveInFlight,
): DropResult | null {
	const from = findCardColumnId(board.columns, taskId);
	const to = board.columns.find((column) => column.id === targetId)?.id ?? findCardColumnId(board.columns, targetId);
	if (!from || !to) return null;
	const source = board.columns.find((column) => column.id === from)!;
	const target = board.columns.find((column) => column.id === to)!;
	if (from === to ? from === "trash" : !isAllowedCrossColumnCardMove(from, to)) return null;
	const sourceIndex = sortColumnCards(source.cards, from).findIndex((card) => card.id === taskId);
	const targetIndex = sortColumnCards(target.cards, to).findIndex((candidate) => candidate.id === targetId);
	return {
		draggableId: taskId,
		type: "CARD",
		reason: "DROP",
		mode: "FLUID",
		combine: null,
		source: { droppableId: from, index: sourceIndex },
		destination: {
			droppableId: to,
			index: programmaticMove?.insertAtTop ? 0 : targetIndex >= 0 ? targetIndex : target.cards.length,
		},
	};
}
