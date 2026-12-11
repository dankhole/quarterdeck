// @vitest-environment node

import { afterEach, describe, expect, it, vi } from "vitest";

import { createInitialBoardData } from "@/data/board-data";
import { addTaskToColumn, normalizeBoardData } from "@/state/board-state";
import {
	parsePersistedBoardCard,
	parsePersistedBoardPayload,
	parsePersistedTaskImages,
} from "@/state/board-state-parser";

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

describe("normalizeBoardData", () => {
	it("retains authoritative task links and explicit clears without dropping cards with an invalid link", () => {
		const task = { id: "linked", title: null, prompt: "Task", baseRef: "main", createdAt: 1, updatedAt: 2 };
		const pullRequestLink = {
			linkId: "pr-a",
			url: "https://github.com/example/repo/pull/1",
			provider: "github",
			host: "github.com",
			namespace: "example",
			repo: "repo",
			number: 1,
			linkedAt: 2,
		};
		const jiraLink = {
			linkId: "jira-a",
			url: "https://jira.example.test/browse/TEST-1",
			host: "jira.example.test",
			key: "TEST-1",
			linkedAt: 2,
		};
		const board = normalizeBoardData({
			columns: [
				{
					id: "review",
					cards: [
						{ ...task, pullRequestLink, jiraLink },
						{ ...task, id: "cleared", pullRequestLink: null, jiraLink: { ...jiraLink, key: "bad key" } },
						{ ...task, id: "future", pullRequestLink: { ...pullRequestLink, provider: "future" } },
					],
				},
			],
		});
		const cards = board?.columns.find((column) => column.id === "review")?.cards;
		expect(cards?.[0]).toMatchObject({ pullRequestLink, jiraLink });
		expect(cards?.[1]).toMatchObject({ id: "cleared", pullRequestLink: null });
		expect(cards?.[1]).not.toHaveProperty("jiraLink");
		expect(cards?.[2]).toMatchObject({ pullRequestLink: { ...pullRequestLink, provider: "unknown" } });
	});

	it("retains saved card colors through authoritative board normalization", () => {
		const task = {
			id: "colored",
			title: null,
			prompt: "Task",
			baseRef: "main",
			createdAt: 1,
			updatedAt: 1,
			colorIndex: 39,
		};
		const board = normalizeBoardData({ columns: [{ id: "review", cards: [task] }] });
		expect(board?.columns.find((column) => column.id === "review")?.cards[0]?.colorIndex).toBe(39);
	});
	it("merges legacy Backlog into Review and drops legacy status flags", () => {
		const task = { title: null, prompt: "Task", baseRef: "main", createdAt: 1, updatedAt: 1 };
		const board = normalizeBoardData({
			columns: [
				{ id: "backlog", cards: [{ ...task, id: "queued" }] },
				{
					id: "review",
					cards: [
						{ ...task, id: "finished" },
						{ ...task, id: "new", unstarted: true },
					],
				},
			],
		});
		expect(board?.columns.map((column) => column.id)).toEqual(["in_progress", "review", "trash"]);
		const cards = board?.columns.find((column) => column.id === "review")?.cards;
		expect(cards?.map((card) => card.id)).toEqual(["queued", "finished", "new"]);
		for (const card of cards ?? []) expect(card).not.toHaveProperty("unstarted");
	});

	it("retains Codex starting options through authoritative hydration", () => {
		const codexOptions = { model: "test-model", reasoningEffort: "high" };
		const card = parsePersistedBoardCard(
			{ id: "task-1", prompt: "Task", baseRef: "main", agentId: "codex", codexOptions },
			{ createTaskId: () => "unused" },
		);
		expect(card?.codexOptions).toEqual(codexOptions);
		expect(
			parsePersistedBoardCard({ ...card, codexOptions: { model: 42 } }, { createTaskId: () => "unused" })
				?.codexOptions,
		).toBeUndefined();
	});

	it("retains Pi starting options through authoritative hydration", () => {
		const piOptions = { model: { provider: "alpha", id: "test-model" } };
		const card = parsePersistedBoardCard(
			{ id: "task-1", prompt: "Task", baseRef: "main", agentId: "pi", piOptions },
			{ createTaskId: () => "unused" },
		);
		expect(card?.piOptions).toEqual(piOptions);
		expect(
			parsePersistedBoardCard({ ...card, piOptions: { model: 42 } }, { createTaskId: () => "unused" })?.piOptions,
		).toBeUndefined();
	});

	it("retains Claude starting options only for Claude cards through authoritative hydration", () => {
		const claudeOptions = { model: "sonnet", effort: "xhigh" };
		const card = parsePersistedBoardCard(
			{ id: "task-1", prompt: "Task", baseRef: "main", agentId: "claude", claudeOptions },
			{ createTaskId: () => "unused" },
		);
		expect(card?.claudeOptions).toEqual(claudeOptions);
		expect(
			parsePersistedBoardCard({ ...card, claudeOptions: { effort: "ultra" } }, { createTaskId: () => "unused" })
				?.claudeOptions,
		).toBeUndefined();
		expect(
			parsePersistedBoardCard(
				{ ...card, claudeOptions: { model: "opus", effort: "future_level" } },
				{ createTaskId: () => "unused" },
			)?.claudeOptions,
		).toEqual({ model: "opus" });
		expect(
			parsePersistedBoardCard({ ...card, agentId: "codex" }, { createTaskId: () => "unused" })?.claudeOptions,
		).toBeUndefined();
	});

	it("retains title ownership during authoritative board hydration without inventing legacy ownership", () => {
		const board = normalizeBoardData({
			columns: [
				{
					id: "backlog",
					cards: [true, false, undefined, "true"].map((titleAutoGenerated, index) => ({
						id: `task-${index}`,
						title: "Search Experience",
						titleAutoGenerated,
						prompt: "Improve search",
						baseRef: "main",
					})),
				},
			],
		});
		expect(
			board?.columns.find((column) => column.id === "review")?.cards.map((card) => card.titleAutoGenerated),
		).toEqual([true, false, undefined, undefined]);
	});

	it("creates tasks when randomUUID is unavailable", () => {
		vi.stubGlobal("crypto", { randomUUID: undefined });

		const board = addTaskToColumn(createInitialBoardData(), "review", {
			prompt: "Task A",
			baseRef: "main",
		});
		const unstartedCards = board.columns.find((column) => column.id === "review")?.cards ?? [];

		expect(unstartedCards).toHaveLength(1);
		expect(unstartedCards[0]?.id).toHaveLength(5);
	});

	it("uses random entropy when randomUUID is unavailable", () => {
		vi.stubGlobal("crypto", { randomUUID: undefined });
		vi.spyOn(Math, "random").mockReturnValue(0.123456789);

		const board = addTaskToColumn(createInitialBoardData(), "review", {
			prompt: "Task A",
			baseRef: "main",
		});
		const unstartedCards = board.columns.find((column) => column.id === "review")?.cards ?? [];

		expect(unstartedCards[0]?.id).toBe("44444");
	});

	it("keeps fallback task IDs fixed-length when random returns zero", () => {
		vi.stubGlobal("crypto", { randomUUID: undefined });
		vi.spyOn(Math, "random").mockReturnValue(0);

		const board = addTaskToColumn(createInitialBoardData(), "review", {
			prompt: "Task A",
			baseRef: "main",
		});
		const unstartedCards = board.columns.find((column) => column.id === "review")?.cards ?? [];

		expect(unstartedCards[0]?.id).toBe("00000");
		expect(unstartedCards[0]?.id).toHaveLength(5);
	});

	it("preserves string branch", () => {
		const rawBoard = {
			columns: [
				{
					id: "backlog",
					cards: [{ id: "a", prompt: "Task A", baseRef: "main", branch: "feat/foo" }],
				},
				{ id: "in_progress", cards: [] },
				{ id: "review", cards: [] },
				{ id: "trash", cards: [] },
			],
		};
		const board = normalizeBoardData(rawBoard);
		expect(board).not.toBeNull();
		const card = board!.columns.find((column) => column.id === "review")?.cards[0];
		expect(card?.branch).toBe("feat/foo");
	});

	it("preserves null branch", () => {
		const rawBoard = {
			columns: [
				{
					id: "backlog",
					cards: [{ id: "a", prompt: "Task A", baseRef: "main", branch: null }],
				},
				{ id: "in_progress", cards: [] },
				{ id: "review", cards: [] },
				{ id: "trash", cards: [] },
			],
		};
		const board = normalizeBoardData(rawBoard);
		expect(board).not.toBeNull();
		const card = board!.columns.find((column) => column.id === "review")?.cards[0];
		expect(card?.branch).toBeNull();
	});

	it("defaults undefined for missing branch", () => {
		const rawBoard = {
			columns: [
				{
					id: "backlog",
					cards: [{ id: "a", prompt: "Task A", baseRef: "main" }],
				},
				{ id: "in_progress", cards: [] },
				{ id: "review", cards: [] },
				{ id: "trash", cards: [] },
			],
		};
		const board = normalizeBoardData(rawBoard);
		expect(board).not.toBeNull();
		const card = board!.columns.find((column) => column.id === "review")?.cards[0];
		expect(card?.branch).toBeUndefined();
	});

	it("rejects non-string branch", () => {
		const rawBoard = {
			columns: [
				{
					id: "backlog",
					cards: [{ id: "a", prompt: "Task A", baseRef: "main", branch: 123 }],
				},
				{ id: "in_progress", cards: [] },
				{ id: "review", cards: [] },
				{ id: "trash", cards: [] },
			],
		};
		const board = normalizeBoardData(rawBoard);
		expect(board).not.toBeNull();
		const card = board!.columns.find((column) => column.id === "review")?.cards[0];
		expect(card?.branch).toBeUndefined();
	});

	it("handles cards without branch field (regression test 30)", () => {
		const rawBoard = {
			columns: [
				{
					id: "backlog",
					cards: [
						{ id: "a", prompt: "Old Card", baseRef: "main" },
						{ id: "b", prompt: "Card With Branch", baseRef: "main", branch: "feat/x" },
					],
				},
				{ id: "in_progress", cards: [] },
				{ id: "review", cards: [] },
				{ id: "trash", cards: [] },
			],
		};
		const board = normalizeBoardData(rawBoard);
		expect(board).not.toBeNull();
		const cards = board!.columns.find((column) => column.id === "review")?.cards ?? [];
		expect(cards).toHaveLength(2);
		expect(cards[0]?.branch).toBeUndefined();
		expect(cards[1]?.branch).toBe("feat/x");
	});
});

describe("board-state parser helpers", () => {
	it("parses persisted payload columns and ignores invalid column entries", () => {
		const parsed = parsePersistedBoardPayload({
			columns: [
				{ id: "backlog", cards: [{ prompt: "Task A", baseRef: "main" }] },
				{ id: "unknown", cards: [] },
				{ id: "review", cards: "nope" },
			],
			dependencies: [{ fromTaskId: "a", toTaskId: "b" }],
		});

		expect(parsed).toEqual({
			columns: [{ id: "backlog", cards: [{ prompt: "Task A", baseRef: "main" }] }],
		});
	});

	it("parses cards with the same defaults as the legacy normalization path", () => {
		const legacyCardField = ["start", "In", "Plan", "Mode"].join("");
		const card = parsePersistedBoardCard(
			{
				prompt: "  Task A  ",
				baseRef: "  main  ",
				[legacyCardField]: true,
				images: [{ id: "img-1", data: "data", mimeType: "image/png" }, { id: 123 }],
				workingDirectory: null,
				branch: 123,
			},
			{ createTaskId: () => "task-1", now: 42 },
		);

		expect(card).toEqual({
			id: "task-1",
			title: null,
			prompt: "Task A",
			images: [{ id: "img-1", data: "data", mimeType: "image/png" }],
			baseRef: "main",
			useWorktree: undefined,
			workingDirectory: null,
			branch: undefined,
			pinned: undefined,
			createdAt: 42,
			updatedAt: 42,
		});
		expect(legacyCardField in (card as unknown as Record<string, unknown>)).toBe(false);
	});

	it("preserves an empty base ref as an unresolved task state", () => {
		const card = parsePersistedBoardCard(
			{
				prompt: "Task A",
				baseRef: "   ",
			},
			{ createTaskId: () => "task-1", now: 42 },
		);

		expect(card?.baseRef).toBe("");
	});

	it("preserves pinned base-ref state", () => {
		const card = parsePersistedBoardCard(
			{
				prompt: "Task A",
				baseRef: "main",
				baseRefPinned: true,
			},
			{ createTaskId: () => "task-1", now: 42 },
		);

		expect(card?.baseRefPinned).toBe(true);
	});

	it("filters invalid persisted images and returns undefined when none survive", () => {
		expect(parsePersistedTaskImages([{ id: "img-1", data: "data", mimeType: "image/png" }, { id: 1 }])).toEqual([
			{ id: "img-1", data: "data", mimeType: "image/png" },
		]);
		expect(parsePersistedTaskImages([{ id: 1 }])).toBeUndefined();
	});

	it("keeps stored image references from authoritative state", () => {
		const ref = { id: "img-1", name: "a.png", mimeType: "image/png", sha256: "a".repeat(64), byteLength: 4 };
		expect(parsePersistedTaskImages([ref, { ...ref, sha256: "not-a-hash" }])).toEqual([ref]);
		const card = parsePersistedBoardCard(
			{ id: "task-a", prompt: "Task A", baseRef: "main", images: [ref] },
			{ createTaskId: () => "task-1", now: 42 },
		);
		expect(card?.images).toEqual([ref]);
	});
});
