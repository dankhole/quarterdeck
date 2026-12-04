// @vitest-environment node

import type { DropResult } from "@hello-pangea/dnd";
import { describe, expect, it } from "vitest";
import { applyDragResult, getTaskColumnId } from "@/state/board-state";
import { sortColumnCards } from "@/state/sort-column-cards";
import type { BoardCard, BoardData } from "@/types";

const task = (id: string, updatedAt: number, pinned?: boolean): BoardCard => ({
	id,
	title: null,
	prompt: id,
	baseRef: "main",
	createdAt: 1,
	updatedAt,
	pinned,
});
const board: BoardData = {
	columns: [
		{ id: "in_progress", title: "In Progress", cards: [task("running", 1)] },
		{ id: "review", title: "Review", cards: [task("draft", 1), task("prior-chat", 20), task("pin", 10, true)] },
		{ id: "trash", title: "Trash", cards: [task("older", 1), task("newer", 20)] },
	],
};

function drag(draggableId: string, source: DropResult["source"], destination: DropResult["destination"]): DropResult {
	return { draggableId, source, destination, type: "CARD", mode: "SNAP", reason: "DROP", combine: null };
}

describe("applyDragResult", () => {
	it.each([
		["draft", "review", "in_progress"],
		["running", "in_progress", "review"],
	] as const)(
		"rejects %s across Review/In Progress, including a forged programmatic move",
		(taskId, fromColumnId, toColumnId) => {
			const result = drag(taskId, { droppableId: fromColumnId, index: 0 }, { droppableId: toColumnId, index: 0 });
			expect(applyDragResult(board, result).board).toBe(board);
			expect(
				applyDragResult(board, result, {
					programmaticCardMoveInFlight: { taskId, fromColumnId, toColumnId, insertAtTop: true },
				}).board,
			).toBe(board);
		},
	);

	it("reorders both kinds of Review card by ID against displayed pin order", () => {
		const moved = applyDragResult(
			board,
			drag("prior-chat", { droppableId: "review", index: 2 }, { droppableId: "review", index: 1 }),
		);
		const review = moved.board.columns.find((column) => column.id === "review")!;
		expect(sortColumnCards(review.cards, "review").map((card) => card.id)).toEqual(["pin", "prior-chat", "draft"]);
		expect(moved.moveEvent).toBeUndefined();
	});

	it("previews Restore at the runtime's top position and identifies the task by ID", () => {
		const moved = applyDragResult(
			board,
			drag("newer", { droppableId: "trash", index: 0 }, { droppableId: "review", index: 2 }),
		);
		expect(moved.moveEvent).toEqual({ taskId: "newer", fromColumnId: "trash", toColumnId: "review" });
		expect(moved.board.columns.find((column) => column.id === "review")?.cards.map((card) => card.id)).toEqual([
			"newer",
			"pin",
			"draft",
			"prior-chat",
		]);
		expect(getTaskColumnId(moved.board, "older")).toBe("trash");
	});

	it("supports ordinary trash drops and preserves top insertion for the explicit Trash action", () => {
		const result = drag("draft", { droppableId: "review", index: 1 }, { droppableId: "trash", index: 2 });
		expect(
			applyDragResult(board, result)
				.board.columns.find((column) => column.id === "trash")
				?.cards.map((card) => card.id),
		).toEqual(["newer", "older", "draft"]);
		const moved = applyDragResult(board, result, {
			programmaticCardMoveInFlight: {
				taskId: "draft",
				fromColumnId: "review",
				toColumnId: "trash",
				insertAtTop: true,
			},
		});
		expect(moved.moveEvent).toEqual({ taskId: "draft", fromColumnId: "review", toColumnId: "trash" });
		expect(moved.board.columns.find((column) => column.id === "trash")?.cards.map((card) => card.id)).toEqual([
			"draft",
			"newer",
			"older",
		]);
	});
});
