// @vitest-environment node

import { applyProjectBoardCommands } from "@runtime-board-commands";
import { runtimeProjectBoardCommandBatchEnvelopeSchema } from "@runtime-contract";
import { describe, expect, it } from "vitest";

import { createInitialBoardData } from "@/data/board-data";
import {
	addTaskToColumnWithResult,
	moveTaskToColumn,
	removeTask,
	toggleTaskPinned,
	updateTask,
} from "@/state/board-state";
import type { BoardCard } from "@/types";

import {
	applyPendingProjectBoardCommands,
	deriveProjectBoardCommands,
	matchesTaskPromptEdit,
	prepareTaskPromptEdit,
} from "./project-board-command-sync";

function applyDerived(
	before: ReturnType<typeof createInitialBoardData>,
	after: ReturnType<typeof createInitialBoardData>,
) {
	const commands = deriveProjectBoardCommands(before, after);
	return { commands, board: applyProjectBoardCommands(before, commands).board };
}

const pullRequestLink: NonNullable<BoardCard["pullRequestLink"]> = {
	linkId: "pr-first",
	url: "https://github.com/example/repo/pull/10",
	provider: "github",
	host: "github.com",
	namespace: "example",
	repo: "repo",
	number: 10,
	linkedAt: 1,
};
const jiraLink: NonNullable<BoardCard["jiraLink"]> = {
	linkId: "jira-first",
	url: "https://jira.example.test/browse/TEST-12",
	host: "jira.example.test",
	key: "TEST-12",
	linkedAt: 1,
};

function boardWithCard(card: BoardCard) {
	const board = createInitialBoardData();
	return {
		...board,
		columns: board.columns.map((column) => (column.id === "review" ? { ...column, cards: [card] } : column)),
	};
}

const task: BoardCard = {
	id: "a",
	title: null,
	prompt: "Task",
	baseRef: "main",
	createdAt: 1,
	updatedAt: 1,
};

describe("project board command sync", () => {
	it("sends a guarded link command after creation when the new card already has links", () => {
		const after = boardWithCard({ ...task, pullRequestLink, jiraLink });
		const result = applyDerived(createInitialBoardData(), after);
		expect(result.commands).toEqual([
			expect.objectContaining({ kind: "create_task", taskId: task.id }),
			{
				kind: "set_task_links",
				taskId: task.id,
				expectedTaskCreatedAt: task.createdAt,
				pullRequestLink: { expectedLinkId: null, value: pullRequestLink },
				jiraLink: { expectedLinkId: null, value: jiraLink },
				updatedAt: task.updatedAt,
			},
		]);
		expect(result.board.columns.find((column) => column.id === "review")?.cards[0]).toMatchObject({
			pullRequestLink,
			jiraLink,
		});
	});

	it("emits guarded replacement and unlink parts without an ordinary card edit", () => {
		const before = boardWithCard({ ...task, pullRequestLink, jiraLink });
		const replacement = { ...pullRequestLink, linkId: "pr-second", linkedAt: 2 };
		const after = boardWithCard({ ...task, pullRequestLink: replacement, jiraLink: null, updatedAt: 2 });
		const result = applyDerived(before, after);
		expect(result.commands).toEqual([
			{
				kind: "set_task_links",
				taskId: task.id,
				expectedTaskCreatedAt: task.createdAt,
				pullRequestLink: { expectedLinkId: pullRequestLink.linkId, value: replacement },
				jiraLink: { expectedLinkId: jiraLink.linkId, value: null },
				updatedAt: 2,
			},
		]);
		expect(result.board).toEqual(after);

		const newer = boardWithCard({
			...task,
			pullRequestLink: { ...replacement, linkId: "pr-newer" },
			jiraLink: null,
			updatedAt: 3,
		});
		expect(applyPendingProjectBoardCommands(newer, [result.commands])).toBe(newer);
	});

	it("compares only link identity and omits unchanged parts", () => {
		const before = boardWithCard({ ...task, pullRequestLink });
		const sameIdentity = { ...task, pullRequestLink: { ...pullRequestLink }, jiraLink: null };
		expect(deriveProjectBoardCommands(before, boardWithCard(sameIdentity))).toEqual([]);
		expect(deriveProjectBoardCommands(before, boardWithCard({ ...sameIdentity, jiraLink, updatedAt: 2 }))).toEqual([
			{
				kind: "set_task_links",
				taskId: task.id,
				expectedTaskCreatedAt: task.createdAt,
				jiraLink: { expectedLinkId: null, value: jiraLink },
				updatedAt: 2,
			},
		]);
	});

	it("reproduces multi-task creation and final ordering", () => {
		const before = createInitialBoardData();
		const first = addTaskToColumnWithResult(before, "review", {
			prompt: "First",
			baseRef: "main",
			agentId: "codex",
			codexOptions: { model: "test-model", reasoningEffort: "high" },
			useWorktree: true,
		});
		const second = addTaskToColumnWithResult(first.board, "review", {
			prompt: "Second",
			baseRef: "main",
			agentId: "claude",
			claudeOptions: { model: "opus", effort: "high" },
			useWorktree: false,
		});

		const result = applyDerived(before, second.board);

		expect(result.commands).toContainEqual(
			expect.objectContaining({ kind: "create_task", claudeOptions: { model: "opus", effort: "high" } }),
		);
		expect(result.commands.filter((command) => command.kind === "create_task")).toHaveLength(2);
		expect(result.board).toEqual(second.board);
	});

	it("preserves Pi ownership when creating a durable backlog task", () => {
		const before = createInitialBoardData();
		const created = addTaskToColumnWithResult(before, "review", {
			prompt: "Use Pi",
			piOptions: { model: { provider: "alpha", id: "test-model" } },
			baseRef: "main",
			agentId: "pi",
			useWorktree: true,
		});

		const result = applyDerived(before, created.board);

		expect(result.commands).toContainEqual(
			expect.objectContaining({
				kind: "create_task",
				agentId: "pi",
				piOptions: { model: { provider: "alpha", id: "test-model" } },
			}),
		);
		expect(result.board).toEqual(created.board);
	});

	it("reproduces editable and runtime metadata patches", () => {
		const created = addTaskToColumnWithResult(createInitialBoardData(), "review", {
			prompt: "Original",
			baseRef: "main",
			agentId: "codex",
			useWorktree: true,
		});
		const edited = updateTask(created.board, created.task.id, {
			prompt: "Updated",
			baseRef: "develop",
			useWorktree: false,
		});
		const backlog = edited.board.columns.find((column) => column.id === "review");
		if (!backlog?.cards[0]) throw new Error("Missing test task.");
		backlog.cards[0] = {
			...backlog.cards[0],
			title: "Updated title",
			titleAutoGenerated: false,
			agentId: "claude",
			baseRefPinned: true,
			workingDirectory: "/tmp/task",
			branch: "feature/task",
			pinned: true,
			updatedAt: 500,
		};

		const result = applyDerived(created.board, edited.board);

		expect(result.commands.some((command) => command.kind === "update_task")).toBe(true);
		expect(result.commands.some((command) => command.kind === "patch_task")).toBe(true);
		expect(result.board).toEqual(edited.board);
	});

	it("keeps generated title ownership when editing the prompt or pinning a task", () => {
		const initial = createInitialBoardData();
		const card: BoardCard = {
			id: "generated-task",
			title: "Search Experience",
			titleAutoGenerated: true,
			prompt: "Improve search",
			baseRef: "main",
			createdAt: 1,
			updatedAt: 1,
		};
		const before = {
			...initial,
			columns: initial.columns.map((column) => (column.id === "review" ? { ...column, cards: [card] } : column)),
		};
		const edited = updateTask(before, card.id, { prompt: "Improve recommendations too", baseRef: "develop" });
		const pinned = toggleTaskPinned(edited.board, card.id);
		const result = applyDerived(before, pinned.board);
		expect(result.commands).toHaveLength(1);
		expect(result.commands[0]).not.toHaveProperty("title");
		expect(result.board.columns.find((column) => column.id === "review")?.cards[0]).toMatchObject({
			title: "Search Experience",
			titleAutoGenerated: true,
			prompt: "Improve recommendations too",
			baseRef: "develop",
			pinned: true,
		});
		expect(result.board).toEqual(pinned.board);
	});

	it("preserves unpinning through serialized commands and pending overlays", () => {
		const created = addTaskToColumnWithResult(createInitialBoardData(), "review", {
			prompt: "Pinned task",
			baseRef: "main",
		});
		const pinned = toggleTaskPinned(created.board, created.task.id);
		const unpinned = toggleTaskPinned(pinned.board, created.task.id);
		const commands = deriveProjectBoardCommands(pinned.board, unpinned.board);
		const envelope = runtimeProjectBoardCommandBatchEnvelopeSchema.parse(
			JSON.parse(JSON.stringify({ commandId: "browser:unpin", expectedRevision: 1, commands })),
		);

		expect(envelope.commands).toEqual([
			{ kind: "patch_task", taskId: created.task.id, pinned: false, updatedAt: created.task.updatedAt },
		]);
		expect(applyProjectBoardCommands(pinned.board, envelope.commands).board).toEqual(unpinned.board);
		expect(applyPendingProjectBoardCommands(pinned.board, [commands])).toEqual(unpinned.board);
		expect(
			applyPendingProjectBoardCommands(created.board, [
				deriveProjectBoardCommands(created.board, pinned.board),
				commands,
			]),
		).toEqual(unpinned.board);
	});

	it("preserves removal of the last image through serialized commands and pending overlays", () => {
		const created = addTaskToColumnWithResult(createInitialBoardData(), "review", {
			prompt: "Task with an attachment",
			baseRef: "main",
			images: [{ id: "image-1", data: "YQ==", mimeType: "image/png" }],
		});
		const command = prepareTaskPromptEdit(created.board, {
			taskId: created.task.id,
			taskCreatedAt: created.task.createdAt,
			prompt: created.task.prompt,
			images: [],
		});
		if (!command) throw new Error("Expected a prompt edit command");
		const commands = [command];
		const edited = applyProjectBoardCommands(created.board, commands);
		const envelope = runtimeProjectBoardCommandBatchEnvelopeSchema.parse(
			JSON.parse(JSON.stringify({ commandId: "browser:remove-image", expectedRevision: 1, commands })),
		);

		expect(envelope.commands).toEqual([
			expect.objectContaining({ kind: "update_task", taskId: created.task.id, images: [] }),
		]);
		expect(applyProjectBoardCommands(created.board, envelope.commands).board).toEqual(edited.board);
		expect(applyPendingProjectBoardCommands(created.board, [commands])).toEqual(edited.board);
	});

	it("keeps stored image references and adds new uploads inline when editing", () => {
		const stored = { id: "image-1", mimeType: "image/png", sha256: "a".repeat(64), byteLength: 1 };
		const upload = { id: "image-2", data: "Yg==", mimeType: "image/png" };
		const created = addTaskToColumnWithResult(createInitialBoardData(), "review", {
			prompt: "Task with a stored attachment",
			baseRef: "main",
			images: [stored],
		});
		const command = prepareTaskPromptEdit(created.board, {
			taskId: created.task.id,
			taskCreatedAt: created.task.createdAt,
			prompt: created.task.prompt,
			images: [stored, upload],
		});
		expect(command).toMatchObject({ kind: "update_task", images: [stored, upload] });
		if (!command) throw new Error("Expected a prompt edit command");
		const edited = applyProjectBoardCommands(created.board, [command]);

		// An authoritative reference for the same upload is not a user edit.
		const committedImages = [stored, { id: "image-2", mimeType: "image/png", sha256: "b".repeat(64), byteLength: 1 }];
		const committed = {
			columns: edited.board.columns.map((column) => ({
				...column,
				cards: column.cards.map((card) =>
					card.id === created.task.id ? { ...card, images: committedImages } : card,
				),
			})),
		};
		expect(deriveProjectBoardCommands(edited.board, committed)).toEqual([]);
	});

	it("edits only the saved prompt and rejects a replaced task identity", () => {
		const before = createInitialBoardData();
		const card: BoardCard = {
			id: "same-id",
			createdAt: 1,
			updatedAt: 1,
			prompt: "Original",
			title: "Generated",
			titleAutoGenerated: true,
			baseRef: "release",
			baseRefPinned: true,
			branch: "feature/live",
			workingDirectory: "/workspace",
			useWorktree: true,
			agentId: "codex",
			codexOptions: { model: "test-model" },
			pinned: true,
		};
		before.columns.find((column) => column.id === "review")?.cards.push(card);
		const edit = { taskId: card.id, taskCreatedAt: card.createdAt, prompt: "Revised", images: [] };
		expect(prepareTaskPromptEdit(before, { ...edit, taskCreatedAt: 0 })).toBeNull();
		const command = prepareTaskPromptEdit(before, edit);
		if (!command) throw new Error("Expected a prompt edit command");
		const result = applyProjectBoardCommands(before, [command]);
		expect(result.board.columns.find((column) => column.id === "review")?.cards[0]).toMatchObject({
			...card,
			updatedAt: expect.any(Number),
			prompt: "Revised",
		});
	});

	it("matches an accepted base-ref edit only when the board contains the requested ref", () => {
		const created = addTaskToColumnWithResult(createInitialBoardData(), "review", {
			prompt: "Task",
			baseRef: "main",
		});
		const edit = {
			taskId: created.task.id,
			taskCreatedAt: created.task.createdAt,
			prompt: "Task",
			images: [],
			baseRefChange: { expected: "main", value: "release" },
		};
		const command = prepareTaskPromptEdit(created.board, edit);
		expect(command).toMatchObject({ unassignedBaseRefChange: { expected: "main", value: "release" } });
		expect(command).not.toHaveProperty("baseRef");
		if (!command) throw new Error("Expected a base-ref edit command");
		expect(matchesTaskPromptEdit(created.board, edit)).toBe(false);
		expect(matchesTaskPromptEdit(applyProjectBoardCommands(created.board, [command]).board, edit)).toBe(true);
	});

	it("preserves an explicit manual rename even when the title words stay the same", () => {
		const initial = createInitialBoardData();
		const card: BoardCard = {
			id: "generated-task",
			title: "Search Experience",
			titleAutoGenerated: true,
			prompt: "Improve search",
			baseRef: "main",
			createdAt: 1,
			updatedAt: 1,
		};
		const before = {
			...initial,
			columns: initial.columns.map((column) => (column.id === "review" ? { ...column, cards: [card] } : column)),
		};
		const after = {
			...before,
			columns: before.columns.map((column) => ({
				...column,
				cards: column.cards.map((task) => ({ ...task, titleAutoGenerated: false })),
			})),
		};
		const result = applyDerived(before, after);
		expect(result.commands).toHaveLength(1);
		expect(result.commands[0]).toMatchObject({ kind: "update_task", title: card.title });
		expect(result.board).toEqual(after);
	});

	it("does not persist a patch for Windows path casing alone", () => {
		const created = addTaskToColumnWithResult(createInitialBoardData(), "review", {
			prompt: "Task",
			baseRef: "main",
		});
		const withPath = {
			...created.board,
			columns: created.board.columns.map((column) => ({
				...column,
				cards: column.cards.map((card) =>
					card.id === created.task.id ? { ...card, workingDirectory: "C:\\Repo\\Task" } : card,
				),
			})),
		};
		const caseAlias = {
			...withPath,
			columns: withPath.columns.map((column) => ({
				...column,
				cards: column.cards.map((card) =>
					card.id === created.task.id ? { ...card, workingDirectory: "c:/repo/task/" } : card,
				),
			})),
		};

		expect(deriveProjectBoardCommands(withPath, caseAlias)).toEqual([]);
	});

	it("reproduces moves and deletion", () => {
		const first = addTaskToColumnWithResult(createInitialBoardData(), "review", {
			prompt: "First",
			baseRef: "main",
		});
		const second = addTaskToColumnWithResult(first.board, "review", {
			prompt: "Second",
			baseRef: "main",
		});
		const moved = moveTaskToColumn(second.board, first.task.id, "in_progress", { insertAtTop: true });
		const deleted = removeTask(moved.board, first.task.id);

		const result = applyDerived(second.board, deleted.board);

		expect(result.commands.some((command) => command.kind === "delete_tasks")).toBe(true);
		expect(result.board).toEqual(deleted.board);
	});

	it("overlays pending batches in issue order", () => {
		const before = createInitialBoardData();
		const created = addTaskToColumnWithResult(before, "review", { prompt: "Task", baseRef: "main" });
		const moved = moveTaskToColumn(created.board, created.task.id, "in_progress", { insertAtTop: true });
		const createCommands = deriveProjectBoardCommands(before, created.board);
		const moveCommands = deriveProjectBoardCommands(created.board, moved.board);

		expect(applyPendingProjectBoardCommands(before, [createCommands, moveCommands])).toEqual(moved.board);
	});

	it("represents a large reorder as one bounded command", () => {
		const initial = createInitialBoardData();
		const cards: BoardCard[] = Array.from({ length: 600 }, (_, index) => ({
			id: `task-${index}`,
			title: `Task ${index}`,
			prompt: `Prompt ${index}`,
			baseRef: "main",
			createdAt: index,
			updatedAt: index,
		}));
		const before = {
			...initial,
			columns: initial.columns.map((column) => (column.id === "review" ? { ...column, cards } : column)),
		};
		const after = {
			...before,
			columns: before.columns.map((column) =>
				column.id === "review" ? { ...column, cards: [...cards].reverse() } : column,
			),
		};

		const result = applyDerived(before, after);

		expect(result.commands).toEqual([
			{
				kind: "reorder_column",
				columnId: "review",
				taskIds: after.columns.find((column) => column.id === "review")?.cards.map((card) => card.id),
			},
		]);
		expect(() =>
			runtimeProjectBoardCommandBatchEnvelopeSchema.parse({
				commandId: "browser:large-reorder",
				expectedRevision: 1,
				commands: result.commands,
			}),
		).not.toThrow();
		expect(result.board).toEqual(after);
	});
});
