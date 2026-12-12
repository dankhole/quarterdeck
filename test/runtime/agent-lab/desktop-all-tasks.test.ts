import { describe, expect, it } from "vitest";
import { createDesktopAllTasksBoard } from "../../../scripts/agent-lab/desktop-all-tasks";
import { applyProjectBoardCommand } from "../../../src/core/project-board-command";

describe("All tasks Agent Lab fixture", () => {
	it("creates a complete board and allows Start's Review-to-In-Progress move", () => {
		const board = createDesktopAllTasksBoard(100);
		expect(board.columns.map(({ id }) => id)).toEqual(["in_progress", "review", "trash"]);
		const review = board.columns.find(({ id }) => id === "review");
		const task = review?.cards[0];
		if (!task) throw new Error("Expected the seeded saved task in Review");

		const move = applyProjectBoardCommand(board, {
			kind: "move_task",
			taskId: task.id,
			sourceColumnId: "review",
			targetColumnId: "in_progress",
			targetIndex: 0,
			updatedAt: 101,
		});
		expect(move.changed).toBe(true);
		expect(move.board.columns.find(({ id }) => id === "in_progress")?.cards).toEqual([{ ...task, updatedAt: 101 }]);
	});
});
