import { createHash } from "node:crypto";
import type { RuntimeBoardData, RuntimeTaskSessionSummary } from "../core";
import { type RuntimeNotificationTaskCard, toNotificationTaskPromptPreview } from "../core/api/streams.js";

/** Project card identity for board tasks with a summary, including any still linked to Trash. */
export function collectNotificationTaskCards(
	board: RuntimeBoardData,
	summaries: RuntimeTaskSessionSummary[],
): RuntimeNotificationTaskCard[] {
	const remainingTaskIds = new Set(summaries.map((summary) => summary.taskId));
	const cards: RuntimeNotificationTaskCard[] = [];
	if (remainingTaskIds.size === 0) return cards;
	for (const column of board.columns) {
		for (const card of column.cards) {
			if (!remainingTaskIds.delete(card.id)) continue;
			cards.push({
				taskId: card.id,
				createdAt: card.createdAt,
				title: card.title,
				promptPreview: toNotificationTaskPromptPreview(card.prompt),
				colorIndex: card.colorIndex,
				pinned: card.pinned,
				useWorktree: card.useWorktree,
				branch: card.branch,
				baseRef: card.baseRef,
				columnId: column.id,
			});
			if (remainingTaskIds.size === 0) return cards;
		}
	}
	return cards;
}

/** Includes Trash so both restore and deletion can trigger a replacement; ignores card order. */
export function fingerprintNotificationTaskCards(cards: RuntimeNotificationTaskCard[]): string {
	const ordered = [...cards].sort((left, right) => left.taskId.localeCompare(right.taskId));
	return createHash("sha256").update(JSON.stringify(ordered)).digest("hex");
}
