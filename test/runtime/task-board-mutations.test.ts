import { describe, expect, it } from "vitest";

import type { RuntimeBoardData } from "../../src/core";
import {
	addTaskToColumn,
	deleteTasksFromBoard,
	moveTaskToColumn,
	pruneOrphanSessionsForBroadcast,
	pruneOrphanSessionsForNotification,
	pruneOrphanSessionsForNotificationDelta,
	pruneOrphanSessionsForPersist,
	updateTask,
} from "../../src/core";
import { createTestTaskSessionSummary } from "../utilities/task-session-factory";

function createBoard(): RuntimeBoardData {
	return {
		columns: [
			{ id: "in_progress", title: "In Progress", cards: [] },
			{ id: "review", title: "Review", cards: [] },
			{ id: "trash", title: "Trash", cards: [] },
		],
	};
}

describe("deleteTasksFromBoard", () => {
	it("removes a trashed task without affecting other cards", () => {
		const createA = addTaskToColumn(createBoard(), "review", { prompt: "Task A", baseRef: "main" }, () => "aaaaa111");
		const createB = addTaskToColumn(createA.board, "review", { prompt: "Task B", baseRef: "main" }, () => "bbbbb111");
		const trashed = moveTaskToColumn(createB.board, "bbbbb", "trash");
		const deleted = deleteTasksFromBoard(trashed.board, ["bbbbb"]);

		expect(deleted.deleted).toBe(true);
		expect(deleted.deletedTaskIds).toEqual(["bbbbb"]);
		expect(deleted.board.columns.find((column) => column.id === "trash")?.cards).toEqual([]);
	});

	it("removes multiple trashed tasks at once", () => {
		const createA = addTaskToColumn(createBoard(), "trash", { prompt: "Task A", baseRef: "main" }, () => "aaaaa111");
		const createB = addTaskToColumn(createA.board, "trash", { prompt: "Task B", baseRef: "main" }, () => "bbbbb111");

		const deleted = deleteTasksFromBoard(createB.board, ["aaaaa", "bbbbb"]);

		expect(deleted.deleted).toBe(true);
		expect(deleted.deletedTaskIds.sort()).toEqual(["aaaaa", "bbbbb"]);
		expect(deleted.board.columns.find((column) => column.id === "trash")?.cards).toEqual([]);
	});
});

describe("task images", () => {
	it("preserves images when creating and updating tasks", () => {
		const created = addTaskToColumn(
			createBoard(),
			"review",
			{
				prompt: "Task with image",
				baseRef: "main",
				images: [
					{
						id: "img-1",
						data: "abc123",
						mimeType: "image/png",
					},
				],
			},
			() => "aaaaa111",
		);

		expect(created.task.images).toEqual([
			{
				id: "img-1",
				data: "abc123",
				mimeType: "image/png",
			},
		]);

		const updated = updateTask(created.board, created.task.id, {
			prompt: "Task with updated image",
			baseRef: "main",
			images: [
				{
					id: "img-2",
					data: "def456",
					mimeType: "image/jpeg",
				},
			],
		});

		expect(updated.task?.images).toEqual([
			{
				id: "img-2",
				data: "def456",
				mimeType: "image/jpeg",
			},
		]);
	});

	it("allows existing tasks to be marked with an unresolved base ref", () => {
		const created = addTaskToColumn(
			createBoard(),
			"in_progress",
			{ prompt: "Task A", baseRef: "main" },
			() => "aaaaa111",
		);

		const updated = updateTask(created.board, created.task.id, {
			prompt: "Task A",
			baseRef: "",
		});

		expect(updated.updated).toBe(true);
		expect(updated.task?.baseRef).toBe("");
	});
});

describe("branch persistence on cards", () => {
	it("moveTaskToColumn preserves branch on trashed card", () => {
		const created = addTaskToColumn(
			createBoard(),
			"in_progress",
			{ prompt: "Task A", baseRef: "main" },
			() => "aaaaa111",
		);
		// Set branch directly on the card in board state
		const board: RuntimeBoardData = {
			...created.board,
			columns: created.board.columns.map((col) =>
				col.id === "in_progress"
					? {
							...col,
							cards: col.cards.map((card) =>
								card.id === created.task.id
									? { ...card, branch: "feat/my-work", workingDirectory: "/tmp/wt" }
									: card,
							),
						}
					: col,
			),
		};

		const trashed = moveTaskToColumn(board, created.task.id, "trash");
		const trashedCard = trashed.board.columns
			.find((c) => c.id === "trash")
			?.cards.find((c) => c.id === created.task.id);
		expect(trashedCard?.branch).toBe("feat/my-work");
		expect(trashedCard?.workingDirectory).toBe("/tmp/wt");
	});

	it("keeps the exact workspace and branch through trash and restore", () => {
		const workingDirectory = "/tmp/worktrees/aaaaa/project-before-rename";
		const created = addTaskToColumn(
			createBoard(),
			"in_progress",
			{ prompt: "Task A", baseRef: "main" },
			() => "aaaaa111",
		);
		const board: RuntimeBoardData = {
			...created.board,
			columns: created.board.columns.map((col) =>
				col.id === "in_progress"
					? {
							...col,
							cards: col.cards.map((card) =>
								card.id === created.task.id ? { ...card, branch: "feat/my-work", workingDirectory } : card,
							),
						}
					: col,
			),
		};

		const trashed = moveTaskToColumn(board, created.task.id, "trash");
		const trashedCard = trashed.board.columns
			.find((c) => c.id === "trash")
			?.cards.find((c) => c.id === created.task.id);
		expect(trashedCard?.workingDirectory).toBe(workingDirectory);
		expect(trashedCard?.branch).toBe("feat/my-work");

		const restored = moveTaskToColumn(trashed.board, created.task.id, "review");
		expect(restored.task?.workingDirectory).toBe(workingDirectory);
		expect(restored.task?.branch).toBe("feat/my-work");
	});

	it("addTaskToColumn sets branch from input", () => {
		const created = addTaskToColumn(
			createBoard(),
			"review",
			{ prompt: "Task A", baseRef: "main", branch: "feat/new" },
			() => "aaaaa111",
		);
		expect(created.task.branch).toBe("feat/new");
	});

	it("addTaskToColumn omits branch when not provided", () => {
		const created = addTaskToColumn(createBoard(), "review", { prompt: "Task A", baseRef: "main" }, () => "aaaaa111");
		expect(created.task.branch).toBeUndefined();
	});

	it("existing worktree creation without branch works unchanged (regression test 29)", () => {
		const created = addTaskToColumn(createBoard(), "review", { prompt: "Task A", baseRef: "main" }, () => "aaaaa111");
		// When no branch is provided, the task should have no branch field
		expect(created.task.branch).toBeUndefined();
		expect(created.task.prompt).toBe("Task A");
		expect(created.task.baseRef).toBe("main");
	});

	it("retains a detached task workspace and exact resume identity while trashed", () => {
		const created = addTaskToColumn(
			createBoard(),
			"in_progress",
			{ prompt: "Task A", baseRef: "main" },
			() => "aaaaa111",
		);
		const board: RuntimeBoardData = {
			...created.board,
			columns: created.board.columns.map((col) =>
				col.id === "in_progress"
					? {
							...col,
							cards: col.cards.map((card) =>
								card.id === created.task.id ? { ...card, workingDirectory: "/tmp/wt" } : card,
							),
						}
					: col,
			),
		};

		const trashed = moveTaskToColumn(board, created.task.id, "trash");
		const trashedCard = trashed.board.columns
			.find((c) => c.id === "trash")
			?.cards.find((c) => c.id === created.task.id);
		expect(trashedCard?.workingDirectory).toBe("/tmp/wt");
		expect(trashedCard?.branch).toBeUndefined();

		const summary = createTestTaskSessionSummary({
			taskId: created.task.id,
			pid: null,
			resumeSessionId: "exact-provider-session",
			sessionLaunchPath: "/tmp/wt",
		});
		expect(pruneOrphanSessionsForPersist({ [created.task.id]: summary }, trashed.board)).toEqual({
			[created.task.id]: summary,
		});
		const restored = moveTaskToColumn(trashed.board, created.task.id, "review");
		expect(restored.task?.workingDirectory).toBe("/tmp/wt");
		expect(restored.task?.branch).toBeUndefined();
	});
});

describe("shutdown-coordinator moveTaskToTrash preserves branch", () => {
	it("preserves branch on trashed card via moveTaskToColumn spread", () => {
		const created = addTaskToColumn(
			createBoard(),
			"in_progress",
			{ prompt: "Task A", baseRef: "main" },
			() => "aaaaa111",
		);
		const board: RuntimeBoardData = {
			...created.board,
			columns: created.board.columns.map((col) =>
				col.id === "in_progress"
					? {
							...col,
							cards: col.cards.map((card) =>
								card.id === created.task.id ? { ...card, branch: "feat/shutdown-work" } : card,
							),
						}
					: col,
			),
		};

		// moveTaskToColumn uses the same ...task spread pattern as shutdown-coordinator
		const moved = moveTaskToColumn(board, created.task.id, "trash");
		expect(moved.moved).toBe(true);
		const trashedCard = moved.board.columns
			.find((c) => c.id === "trash")
			?.cards.find((c) => c.id === created.task.id);
		expect(trashedCard?.branch).toBe("feat/shutdown-work");
	});
});

describe("pruneOrphanSessionsForPersist", () => {
	function boardWithCards(cardIds: string[]): RuntimeBoardData {
		let board = createBoard();
		for (const id of cardIds) {
			const created = addTaskToColumn(board, "review", { prompt: id, baseRef: "main" }, () => `${id}1234`);
			board = created.board;
		}
		return board;
	}

	it("keeps summaries for cards currently on the board", () => {
		const board = boardWithCards(["aaaaa"]);
		const boardCardId = board.columns.find((c) => c.id === "review")?.cards[0]?.id ?? "";
		const sessions = {
			[boardCardId]: createTestTaskSessionSummary({ taskId: boardCardId }),
		};

		const pruned = pruneOrphanSessionsForPersist(sessions, board);

		expect(Object.keys(pruned)).toEqual([boardCardId]);
	});

	it("drops summaries for tasks no longer on the board", () => {
		const board = boardWithCards(["aaaaa"]);
		const sessions = {
			"orphan-task": createTestTaskSessionSummary({
				taskId: "orphan-task",
				state: "awaiting_review",
				reviewReason: "hook",
			}),
		};

		const pruned = pruneOrphanSessionsForPersist(sessions, board);

		expect(pruned).toEqual({});
	});

	it("drops live shell summaries that have no card (shells are ephemeral)", () => {
		const board = boardWithCards([]);
		const sessions = {
			__home_terminal__: createTestTaskSessionSummary({
				taskId: "__home_terminal__",
				state: "running",
				pid: 12345,
			}),
		};

		const pruned = pruneOrphanSessionsForPersist(sessions, board);

		expect(pruned).toEqual({});
	});
});

function boardWithCard(columnId: RuntimeBoardData["columns"][number]["id"]) {
	return addTaskToColumn(createBoard(), columnId, { prompt: "Task", baseRef: "main" }, () => "aaaaa111", 100);
}

describe("pruneOrphanSessionsForBroadcast", () => {
	it("keeps summaries for cards currently on the board", () => {
		const { board, task } = boardWithCard("review");
		const boardCardId = task.id;
		const sessions = {
			[boardCardId]: createTestTaskSessionSummary({ taskId: boardCardId, taskCreatedAt: task.createdAt }),
		};

		const pruned = pruneOrphanSessionsForBroadcast(sessions, board);

		expect(Object.keys(pruned)).toEqual([boardCardId]);
	});

	it("keeps live shell summaries even when the board has no matching card", () => {
		const board = createBoard();
		const sessions = {
			__home_terminal__: createTestTaskSessionSummary({
				taskId: "__home_terminal__",
				state: "running",
				pid: 12345,
			}),
		};

		const pruned = pruneOrphanSessionsForBroadcast(sessions, board);

		expect(pruned).toEqual(sessions);
	});

	it("drops idle summaries for tasks no longer on the board", () => {
		const { board } = boardWithCard("review");
		const sessions = {
			"orphan-task": createTestTaskSessionSummary({
				taskId: "orphan-task",
				state: "awaiting_review",
				reviewReason: "hook",
				pid: null,
			}),
		};

		const pruned = pruneOrphanSessionsForBroadcast(sessions, board);

		expect(pruned).toEqual({});
	});
});

describe("pruneOrphanSessionsForNotification", () => {
	it.each(["in_progress", "review"] as const)("keeps current summaries in %s", (columnId) => {
		const { board, task } = boardWithCard(columnId);
		const sessions = {
			[task.id]: createTestTaskSessionSummary({
				taskId: task.id,
				taskCreatedAt: task.createdAt,
				state: "awaiting_review",
				reviewReason: "hook",
			}),
		};

		expect(pruneOrphanSessionsForNotification(sessions, board)).toEqual(sessions);
	});

	it("drops summaries for trashed cards even when the identity matches", () => {
		const { board, task } = boardWithCard("trash");
		const sessions = {
			[task.id]: createTestTaskSessionSummary({ taskId: task.id, taskCreatedAt: task.createdAt }),
		};
		expect(pruneOrphanSessionsForNotification(sessions, board)).toEqual({});
	});
});

it("excludes live sessions from a previous card with the same ID from all projections", () => {
	const { board, task } = boardWithCard("review");
	const sessions = {
		[task.id]: createTestTaskSessionSummary({
			taskId: task.id,
			taskCreatedAt: task.createdAt - 1,
			pid: 1234,
			updatedAt: 200,
		}),
	};
	expect(pruneOrphanSessionsForBroadcast(sessions, board)).toEqual({});
	expect(pruneOrphanSessionsForNotification(sessions, board)).toEqual({});
	expect(pruneOrphanSessionsForNotificationDelta(sessions, board)).toEqual({});
});

describe("pruneOrphanSessionsForNotificationDelta", () => {
	it("keeps live deltas linked to Review while board save catches up", () => {
		const { board, task } = boardWithCard("review");
		const sessions = {
			[task.id]: createTestTaskSessionSummary({
				taskId: task.id,
				taskCreatedAt: task.createdAt,
				state: "running",
				pid: 1234,
			}),
		};

		expect(pruneOrphanSessionsForNotificationDelta(sessions, board)).toEqual(sessions);
	});

	it("keeps processless board-linked review deltas until authoritative replacement", () => {
		const { board, task } = boardWithCard("review");
		const sessions = {
			[task.id]: createTestTaskSessionSummary({
				taskId: task.id,
				taskCreatedAt: task.createdAt,
				state: "awaiting_review",
				reviewReason: "hook",
				pid: null,
			}),
		};

		expect(pruneOrphanSessionsForNotificationDelta(sessions, board)).toEqual(sessions);
	});

	it("drops non-live orphan deltas", () => {
		const { board } = boardWithCard("in_progress");
		const sessions = {
			orphan: createTestTaskSessionSummary({
				taskId: "orphan",
				state: "awaiting_review",
				reviewReason: "hook",
				pid: null,
			}),
		};

		const pruned = pruneOrphanSessionsForNotificationDelta(sessions, board);

		expect(pruned).toEqual({});
	});
});
