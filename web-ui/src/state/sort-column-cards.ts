import type { BoardCard, BoardColumnId } from "@/types";

/** Review follows manual board order. In progress and Trash show the latest changes first. */
export function sortColumnCards(cards: readonly BoardCard[], columnId: BoardColumnId): BoardCard[] {
	return columnId === "review" ? [...cards] : [...cards].sort((a, b) => b.updatedAt - a.updatedAt);
}
