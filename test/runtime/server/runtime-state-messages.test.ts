import { describe, expect, it } from "vitest";

import type { RuntimeProjectStateResponse, RuntimeTaskSessionSummary } from "../../../src/core";
import {
	RUNTIME_NOTIFICATION_TASK_PROMPT_PREVIEW_MAX,
	runtimeStateStreamSnapshotMessageSchema,
	runtimeStateStreamTaskNotificationMessageSchema,
	toNotificationTaskPromptPreview,
} from "../../../src/core/api/streams";
import { collectNotificationTaskCards } from "../../../src/server/runtime-notification-task-cards";
import {
	buildProjectStateUpdatedMessage,
	buildSnapshotMessage,
	buildTaskNotificationMessage,
	buildTaskSessionsUpdatedMessage,
	toBrowserProjectStateResponse,
	toBrowserSessionResponse,
} from "../../../src/server/runtime-state-messages";
import { createBoard, createReviewBoard } from "../../utilities/board-factory";
import { createTestTaskSessionSummary } from "../../utilities/task-session-factory";

function createSummaryWithReceipts(): RuntimeTaskSessionSummary {
	return createTestTaskSessionSummary({
		taskId: "task-1",
		lastProviderHookOccurredAt: 200,
		localForegroundInterrupt: {
			sessionInstanceId: "codex-process-1",
			provider: "codex",
			scopeId: "turn-1",
			occurredAt: 150,
			toolUseIds: ["tool"],
			awaitingNativeStart: true,
		},
		recentProviderHookDeliveryIds: ["00000000-0000-4000-8000-000000000001"],
		recentProviderHookOrderObservations: [
			{
				event: "to_review",
				deliveryId: "00000000-0000-4000-8000-000000000001",
				occurredAt: 200,
				source: "codex",
				sessionInstanceId: "codex-process-1",
				hookEventName: "Stop",
				notificationType: null,
				turnId: "turn-1",
				promptId: null,
				toolUseId: null,
				elicitationId: null,
				toolName: null,
			},
		],
	});
}

function createProjectState(summary: RuntimeTaskSessionSummary): RuntimeProjectStateResponse {
	return {
		repoPath: "/repo",
		statePath: "/state",
		git: { currentBranch: "main", defaultBranch: "main", branches: ["main"] },
		board: createBoard("Task"),
		sessions: { [summary.taskId]: summary },
		revision: 3,
	};
}

function expectStripped(summary: RuntimeTaskSessionSummary | undefined): void {
	expect(summary).not.toHaveProperty("localForegroundInterrupt");
	expect(summary).toMatchObject({
		taskId: "task-1",
		lastProviderHookOccurredAt: 200,
		recentProviderHookDeliveryIds: [],
		recentProviderHookOrderObservations: [],
	});
}

describe("notification task cards", () => {
	it("truncates after whitespace normalization, including across long runs at the preview boundary", () => {
		const limit = RUNTIME_NOTIFICATION_TASK_PROMPT_PREVIEW_MAX;
		const padding = " \n\t\u00a0".repeat(limit);
		const almostFull = "x".repeat(limit - 1);
		expect(toNotificationTaskPromptPreview(padding)).toBe("");
		expect(toNotificationTaskPromptPreview(`${padding}first${padding}second`)).toBe("first second");
		expect(toNotificationTaskPromptPreview(`${almostFull}${padding}`)).toBe(almostFull);
		expect(toNotificationTaskPromptPreview(`${almostFull}${padding}next`)).toBe(`${almostFull} `);
	});

	it("carries bounded board identity for linked summaries, including Trash, but not orphans", () => {
		const projectId = "project-1";
		const summary = createSummaryWithReceipts();
		const trashedSummary = createTestTaskSessionSummary({ taskId: "trashed" });
		const orphanSummary = createTestTaskSessionSummary({ taskId: "orphan" });
		const prefix = "Start here ";
		const excerptTail = "x".repeat(RUNTIME_NOTIFICATION_TASK_PROMPT_PREVIEW_MAX - prefix.length);
		const board = createReviewBoard("task-1", `  Start\n\there   ${excerptTail}more`, "trashed");
		const reviewCard = board.columns.find((column) => column.id === "review")?.cards[0];
		const trashCard = board.columns.find((column) => column.id === "trash")?.cards[0];
		if (!reviewCard || !trashCard) throw new Error("Expected the fixture's Review and Trash cards");
		reviewCard.title = "Named task";
		reviewCard.colorIndex = 65;
		reviewCard.pinned = true;
		reviewCard.useWorktree = false;
		reviewCard.baseRef = "develop";
		const summaries = [summary, trashedSummary, orphanSummary];
		const cards = collectNotificationTaskCards(board, summaries);
		const notification = buildTaskNotificationMessage(projectId, 7, summaries, {
			cards,
			removedTaskIds: ["deleted"],
		});
		expect(runtimeStateStreamTaskNotificationMessageSchema.parse(notification)).toMatchObject({
			notificationRevision: 7,
			removedTaskIds: ["deleted"],
			cards: [
				{
					taskId: "task-1",
					createdAt: reviewCard.createdAt,
					title: "Named task",
					colorIndex: 65,
					pinned: true,
					useWorktree: false,
					baseRef: "develop",
					promptPreview: `${prefix}${excerptTail}`,
					columnId: "review",
				},
				{
					taskId: "trashed",
					createdAt: trashCard.createdAt,
					title: null,
					promptPreview: "Already trashed task",
					columnId: "trash",
				},
			],
		});
		expect(notification.summaries.map((entry) => entry.taskId)).toEqual(["task-1", "trashed", "orphan"]);
		expectStripped(notification.summaries[0]);

		const snapshot = buildSnapshotMessage(
			"build",
			null,
			[],
			null,
			{ [projectId]: [summary] },
			{ [projectId]: 7 },
			undefined,
			{ [projectId]: collectNotificationTaskCards(board, [summary]) },
		);
		expect(runtimeStateStreamSnapshotMessageSchema.parse(snapshot)).toMatchObject({
			notificationRevisionsByProject: { [projectId]: 7 },
			notificationCardsByProject: { [projectId]: [cards[0]] },
		});
	});

	it("distinguishes a board read with no matching cards from a fallback without board identity", () => {
		expect(buildTaskNotificationMessage("project-1", 1, [], { replace: true, cards: [] })).toMatchObject({
			replace: true,
			cards: [],
		});
		expect(buildTaskNotificationMessage("project-1", 2, [], { replace: true })).not.toHaveProperty("cards");
	});
});

describe("browser-facing session summaries", () => {
	it("omits durable-only provider ordering receipts from every stream message carrying summaries", () => {
		const summary = createSummaryWithReceipts();
		const projectState = createProjectState(summary);

		const snapshot = buildSnapshotMessage("build", "project-1", [], projectState, { "project-1": [summary] });
		expectStripped(snapshot.projectState?.sessions["task-1"]);
		expectStripped(snapshot.notificationSummariesByProject?.["project-1"]?.[0]);
		expectStripped(buildProjectStateUpdatedMessage("project-1", projectState).projectState.sessions["task-1"]);
		expectStripped(buildTaskSessionsUpdatedMessage("project-1", [summary]).summaries[0]);
		expectStripped(buildTaskNotificationMessage("project-1", 1, [summary]).summaries[0]);
		expect(buildSnapshotMessage("build", null, [], null).projectState).toBeNull();
	});

	it("strips state and summary on browser-bound tRPC responses", () => {
		const summary = createSummaryWithReceipts();
		const response = toBrowserSessionResponse({ ok: true, state: createProjectState(summary), summary });
		expect(response.ok).toBe(true);
		expectStripped(response.state.sessions["task-1"]);
		expectStripped(response.summary);
		expect(toBrowserSessionResponse({ ok: false, summary: null })).toEqual({ ok: false, summary: null });
		expect(summary.recentProviderHookOrderObservations).toHaveLength(1);
	});

	it("omits the local negative boundary even when there are no provider receipts", () => {
		const summary = {
			...createSummaryWithReceipts(),
			recentProviderHookDeliveryIds: [],
			recentProviderHookOrderObservations: [],
		};
		expectStripped(toBrowserSessionResponse({ summary }).summary);
		expect(summary.localForegroundInterrupt?.scopeId).toBe("turn-1");
	});

	it("leaves the authoritative state untouched for persistence", () => {
		const summary = createSummaryWithReceipts();
		const projectState = createProjectState(summary);

		const browserState = toBrowserProjectStateResponse(projectState);
		expectStripped(browserState.sessions["task-1"]);
		expect(browserState.board).toBe(projectState.board);
		expect(browserState.revision).toBe(3);
		expect(projectState.sessions["task-1"]?.recentProviderHookOrderObservations).toHaveLength(1);
		expect(summary.recentProviderHookDeliveryIds).toHaveLength(1);
		expect(summary.localForegroundInterrupt?.scopeId).toBe("turn-1");
	});
});
