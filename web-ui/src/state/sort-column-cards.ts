import type { BoardCard, BoardColumnId } from "@/types";

/**
 * Sorts column cards for display.
 * - Review: pinned first, retaining the board's manual order within each group.
 * - Trash: most-recently-trashed first.
 * - Other columns: pinned first, then most-recently-updated.
 */
export function sortColumnCards(cards: readonly BoardCard[], columnId: BoardColumnId): BoardCard[] {
	if (columnId === "trash") {
		return [...cards].sort((a, b) => b.updatedAt - a.updatedAt);
	}
	return [...cards].sort((a, b) => {
		const aPinned = a.pinned ? 1 : 0;
		const bPinned = b.pinned ? 1 : 0;
		if (aPinned !== bPinned) return bPinned - aPinned;
		return columnId === "review" ? 0 : b.updatedAt - a.updatedAt;
	});
}
