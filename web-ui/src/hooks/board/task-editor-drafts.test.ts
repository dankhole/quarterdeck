// @vitest-environment node

import { describe, expect, it } from "vitest";
import { createResetTaskCreateDraft, createTaskEditDraft, createTaskOnBoard } from "@/hooks/board/task-editor-drafts";
import type { BoardCard, BoardData } from "@/types";

function createTask(id: string, prompt: string, overrides: Partial<BoardCard> = {}): BoardCard {
	return {
		id,
		title: null,
		prompt,
		baseRef: "main",
		createdAt: 1,
		updatedAt: 1,
		...overrides,
	};
}

function createBoard(tasks: BoardCard[] = []): BoardData {
	return {
		columns: [
			{ id: "review", title: "Review", cards: tasks },
			{ id: "in_progress", title: "In Progress", cards: [] },

			{ id: "trash", title: "Trash", cards: [] },
		],
	};
}

describe("task-editor-drafts", () => {
	it("creates folder tasks without a branch", () => {
		const options = {
			board: createBoard(),
			prompt: "Parent work",
			images: [],
			branchRef: "",
			defaultBranchRef: "",
			useWorktree: false,
			branchName: "",
			createFeatureBranch: false,
			agentId: "codex" as const,
		};
		const single = createTaskOnBoard(options);
		expect(single.createdTask).toMatchObject({ baseRef: "", useWorktree: false });
		expect(createTaskOnBoard({ ...options, useWorktree: true }).createdTask).toBeNull();
	});
	it("keeps Codex starting options only for Codex", () => {
		const options = {
			board: createBoard(),
			prompt: "Single task",
			images: [],
			branchRef: "main",
			defaultBranchRef: "main",
			useWorktree: true,
			branchName: "",
			createFeatureBranch: false,
			codexOptions: { model: "test-model", reasoningEffort: "high" },
		};
		expect(createTaskOnBoard({ ...options, agentId: "codex" }).createdTask?.codexOptions).toEqual(
			options.codexOptions,
		);
		expect(createTaskOnBoard({ ...options, agentId: "claude" }).createdTask?.codexOptions).toBeUndefined();
		expect(createTaskOnBoard({ ...options, agentId: "pi" }).createdTask?.codexOptions).toBeUndefined();
	});
	it("keeps Pi starting options only for Pi", () => {
		const options = {
			board: createBoard(),
			prompt: "Single task",
			images: [],
			branchRef: "main",
			defaultBranchRef: "main",
			useWorktree: true,
			branchName: "",
			createFeatureBranch: false,
			piOptions: { model: { provider: "alpha", id: "test-model" } },
		};
		expect(createTaskOnBoard({ ...options, agentId: "pi" }).createdTask?.piOptions).toEqual(options.piOptions);
		expect(createTaskOnBoard({ ...options, agentId: "claude" }).createdTask?.piOptions).toBeUndefined();
		expect(createTaskOnBoard({ ...options, agentId: "codex" }).createdTask?.piOptions).toBeUndefined();
	});
	it("keeps Claude starting options only for Claude", () => {
		const options = {
			board: createBoard(),
			prompt: "Single task",
			images: [],
			branchRef: "main",
			defaultBranchRef: "main",
			useWorktree: true,
			branchName: "",
			createFeatureBranch: false,
			claudeOptions: { model: "opus", effort: "max" as const },
		};
		expect(createTaskOnBoard({ ...options, agentId: "claude" }).createdTask?.claudeOptions).toEqual(
			options.claudeOptions,
		);
		expect(createTaskOnBoard({ ...options, agentId: "codex" }).createdTask?.claudeOptions).toBeUndefined();
		expect(createTaskOnBoard({ ...options, agentId: "pi" }).createdTask?.claudeOptions).toBeUndefined();
	});

	it("returns a stable reset draft for the create flow", () => {
		expect(createResetTaskCreateDraft("main", "claude")).toMatchObject({
			prompt: "",
			images: [],
			agentId: "claude",
			useWorktree: true,
			createFeatureBranch: false,
			branchName: "",
			branchRef: "main",
		});
	});

	it("seeds reset drafts with the configured worktree choice without remembering prior overrides", () => {
		expect(createResetTaskCreateDraft("main", "claude", false).useWorktree).toBe(false);
		expect(createResetTaskCreateDraft("main", "claude", true).useWorktree).toBe(true);
		expect(createResetTaskCreateDraft("main", "claude", undefined).useWorktree).toBe(true);
	});

	it("copies saved prompt and images into an edit draft without workspace settings", () => {
		const task = createTask("task-1", "  Original prompt  ", {
			images: [{ id: "img-1", data: "abc", mimeType: "image/png" }],
			workingDirectory: "/workspace",
		});
		const draft = createTaskEditDraft(task);
		expect(draft).toEqual({ prompt: "Original prompt", images: task.images });
		expect(draft.images[0]).not.toBe(task.images?.[0]);
	});

	it("prepares a new task with the requested feature branch", () => {
		const single = createTaskOnBoard({
			board: createBoard(),
			prompt: "Ship release",
			images: [],
			branchRef: "main",
			defaultBranchRef: "main",
			agentId: "codex",
			useWorktree: true,
			branchName: "feature/ship-release",
			createFeatureBranch: true,
		});
		expect(single.createdTask).toMatchObject({
			id: expect.any(String),
			prompt: "Ship release",
			agentId: "codex",
			baseRef: "main",
			branch: "feature/ship-release",
		});
		expect(single.board.columns[0]?.cards).toEqual([single.createdTask]);
	});
});
