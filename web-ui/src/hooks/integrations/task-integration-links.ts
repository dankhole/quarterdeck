import type { BoardCard, BoardData } from "@/types";
import type { TaskLinkChange } from "./use-link-task-dialog";

export function applyLinkChange(board: BoardData, card: BoardCard, change: TaskLinkChange): BoardData {
	const columnIndex = board.columns.findIndex(({ cards }) => cards.some(({ id }) => id === card.id));
	const column = board.columns[columnIndex];
	if (!column || column.id === "trash") return board;
	const liveIndex = column.cards.findIndex(({ id, createdAt }) => id === card.id && createdAt === card.createdAt);
	const live = column.cards[liveIndex];
	if (!live) return board;
	const field = change.kind === "pull_request" ? "pullRequestLink" : "jiraLink";
	if (live[field]?.linkId !== card[field]?.linkId) return board;
	const cards = column.cards.slice();
	cards[liveIndex] = { ...live, [field]: change.value, updatedAt: Date.now() };
	const columns = board.columns.slice();
	columns[columnIndex] = { ...column, cards };
	return { ...board, columns };
}
