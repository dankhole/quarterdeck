import type { BoardColumn, BoardColumnId } from "@/types";

export interface ProgrammaticCardMoveInFlight {
	taskId: string;
	fromColumnId: BoardColumnId;
	toColumnId: BoardColumnId;
	insertAtTop: boolean;
}

export function isAllowedCrossColumnCardMove(fromColumnId: BoardColumnId, toColumnId: BoardColumnId): boolean {
	return (toColumnId === "trash" && fromColumnId !== "trash") || (fromColumnId === "trash" && toColumnId === "review");
}

export function findCardColumnId(columns: ReadonlyArray<BoardColumn>, taskId: string): BoardColumnId | null {
	for (const column of columns) {
		if (column.cards.some((card) => card.id === taskId)) {
			return column.id;
		}
	}
	return null;
}

export function isCardDropDisabled(columnId: BoardColumnId, activeDragSourceColumnId: BoardColumnId | null): boolean {
	if (!activeDragSourceColumnId) return false;
	if (activeDragSourceColumnId === columnId) return columnId === "trash";
	return !isAllowedCrossColumnCardMove(activeDragSourceColumnId, columnId);
}
