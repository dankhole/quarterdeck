// @vitest-environment node

import { RUNTIME_DETAIL_TERMINAL_TASK_PREFIX } from "@runtime-contract";
import { describe, expect, it } from "vitest";
import { type AllTasksProjectionInput, projectAllTasks } from "@/hooks/inbox/all-tasks-projection";
import type { StartingActivityTask } from "@/hooks/inbox/starting-activity-store";
import { createProjectTaskNotificationKey } from "@/hooks/notifications/project-notifications";
import type { RuntimeProjectNotificationState } from "@/runtime/runtime-notification-projects";
import type { RuntimeNotificationTaskCard, RuntimeTaskSessionSummary } from "@/runtime/types";
import {
	createTestTaskNativeWorkEvidence,
	createTestTaskOutstandingInteraction,
	createTestTaskSessionSummary,
} from "@/test-utils/task-session-factory";
import type { BoardCard } from "@/types";
import { truncateTaskPromptLabel } from "@/utils/task-prompt";

const projects: AllTasksProjectionInput["projects"] = [{ id: "a", name: "Alpha" }];
const startingTask: StartingActivityTask = {
	projectId: "a",
	taskId: "task",
	taskCreatedAt: 1,
	title: "Accepted task",
	agentId: "pi",
	useWorktree: false,
	acceptedBoardRevision: 4,
	operationId: "operation",
};

function waiting(taskId: string, openedAt: number): RuntimeTaskSessionSummary {
	return createTestTaskSessionSummary({
		taskId,
		taskCreatedAt: 1,
		updatedAt: 100,
		outstandingInteraction: createTestTaskOutstandingInteraction({ openedAt }),
	});
}

function review(taskId: string, overrides: Partial<RuntimeTaskSessionSummary> = {}): RuntimeTaskSessionSummary {
	return createTestTaskSessionSummary({
		taskId,
		taskCreatedAt: 1,
		updatedAt: 100,
		state: "awaiting_review",
		reviewReason: "hook",
		...overrides,
	});
}

function bucket(
	summaries: RuntimeTaskSessionSummary[],
	overrides: Record<string, Partial<RuntimeNotificationTaskCard> | null> = {},
): RuntimeProjectNotificationState {
	return {
		sessions: Object.fromEntries(summaries.map((summary) => [summary.taskId, summary])),
		cards: Object.fromEntries(
			summaries
				.filter(({ taskId }) => overrides[taskId] !== null)
				.map(({ taskId }) => [
					taskId,
					{
						taskId,
						createdAt: 1,
						title: taskId,
						promptPreview: "A saved prompt",
						columnId: "review",
						...overrides[taskId],
					},
				]),
		),
	};
}

function project(summaries: RuntimeTaskSessionSummary[], input: Partial<AllTasksProjectionInput> = {}) {
	return projectAllTasks({
		notificationProjects: { a: bucket(summaries) },
		projects,
		currentBoard: null,
		seenReviews: {},
		...input,
	});
}

describe("Activity projection", () => {
	it("carries the saved branch from inactive notifications and the authoritative board", () => {
		const summary = review("task");
		const remote = project([summary], {
			notificationProjects: { a: bucket([summary], { task: { branch: "feature/remote", baseRef: "develop" } }) },
		});
		expect(remote.columns.review[0]?.branch).toBe("feature/remote");
		expect(remote.columns.review[0]?.baseRef).toBe("develop");
		const current = project([summary], {
			notificationProjects: { a: bucket([summary], { task: { branch: "old-notification" } }) },
			currentBoard: {
				projectId: "a",
				revision: 4,
				board: {
					columns: [
						{
							id: "review",
							title: "Review",
							cards: [
								{
									id: "task",
									createdAt: 1,
									title: "Task",
									prompt: "",
									baseRef: "main",
									branch: "feature/current",
									updatedAt: 1,
								},
							],
						},
					],
				},
			},
		});
		expect(current.columns.review[0]?.branch).toBe("feature/current");
		expect(current.columns.review[0]?.baseRef).toBe("main");
	});

	it("puts accepted launches in progress without manufacturing attention or a review", () => {
		const result = project([], {
			startingTasks: [startingTask, startingTask],
			currentBoard: { projectId: "a", revision: 3, board: { columns: [] } },
		});
		expect(result.columns.in_progress).toEqual([
			expect.objectContaining({
				key: '["a","task"]',
				taskCreatedAt: 1,
				title: "Accepted task",
				agentId: "pi",
				useWorktree: false,
				visual: "starting",
				statusLabel: "Starting…",
				reviewMarker: null,
				unread: false,
			}),
		]);
		expect(result.columns.review).toEqual([]);
		expect(result.waitingEntries).toEqual([]);
		expect(result.nextWaitingEntry).toBeNull();
		expect(result.unreadReviewsByProject.size).toBe(0);
		expect(result).toMatchObject({ attentionCount: 0, unreadReviewCount: 0, hasUrgent: false });
	});

	it("prefers an exact canonical session even when observed before the receipt", () => {
		const summary = waiting("task", 3);
		const beforeReceipt = project([summary]);
		const afterReceipt = project([summary], { startingTasks: [startingTask] });
		expect(afterReceipt).toEqual(beforeReceipt);
		expect(afterReceipt.columns.review[0]).toMatchObject({ visual: "needs_input", key: '["a","task"]' });
	});

	it("bridges a session-backed Review move until Activity receives the notification", () => {
		const summary = waiting("task", 3);
		const currentBoard = {
			projectId: "a",
			revision: 5,
			board: {
				columns: [
					{
						id: "review" as const,
						title: "Review",
						cards: [{ id: "task", createdAt: 1, updatedAt: 2, title: "Task", prompt: "Prompt", baseRef: "main" }],
					},
				],
			},
			sessions: { task: summary },
		};
		const input = { currentBoard, startingTasks: [startingTask] };
		const pending = project([], input);
		expect(pending.columns.in_progress).toMatchObject([{ key: '["a","task"]', visual: "starting" }]);
		expect(pending.attentionCount).toBe(0);
		const launched = project([summary], input);
		expect(launched.columns.in_progress).toEqual([]);
		expect(launched.columns.review).toMatchObject([{ key: '["a","task"]', visual: "needs_input" }]);
	});

	it("distinguishes projects and generations with the same task ID", () => {
		const alert = waiting("task", 3);
		const result = project([], {
			projects: [...projects, { id: "b", name: "Beta" }],
			startingTasks: [startingTask],
			notificationProjects: {
				a: bucket([{ ...alert, taskCreatedAt: 0 }]),
				b: bucket([alert]),
			},
		});
		expect(result.columns.in_progress[0]).toMatchObject({ visual: "starting", key: '["a","task"]' });
		expect(result.waitingEntries.map(({ key }) => key)).toEqual(['["b","task"]']);
	});

	it("suppresses accepted placeholders contradicted by the current board or project availability", () => {
		const card: BoardCard = {
			id: "task",
			createdAt: 1,
			updatedAt: 1,
			title: "Live title",
			prompt: "Prompt",
			baseRef: "main",
		};
		const withBoard = (revision: number, id: "in_progress" | "review" | "trash", cards: BoardCard[]) =>
			project([], {
				startingTasks: [startingTask],
				currentBoard: { projectId: "a", revision, board: { columns: [{ id, title: id, cards }] } },
			}).columns.in_progress;
		expect(withBoard(3, "review", [card])).toHaveLength(1);
		expect(withBoard(4, "in_progress", [card])).toMatchObject([{ title: "Live title", visual: "starting" }]);
		expect(withBoard(4, "review", [])).toEqual([]);
		expect(withBoard(4, "review", [card])).toEqual([]);
		expect(withBoard(4, "trash", [card])).toEqual([]);
		expect(withBoard(4, "in_progress", [{ ...card, createdAt: 2 }])).toEqual([]);
		expect(project([], { startingTasks: [startingTask], projects: [] }).columns.in_progress).toEqual([]);
		expect(
			project([], {
				startingTasks: [startingTask],
				projects: [{ id: "a", name: "Alpha", availability: { status: "unavailable", reason: "missing" } }],
			}).columns.in_progress,
		).toEqual([]);
	});

	it("orders Review by status, newest event first without changing the waiting shortcut", () => {
		const result = project([
			waiting("question", 5),
			review("permission", {
				outstandingInteraction: createTestTaskOutstandingInteraction({
					kind: "permission",
					toolName: "Bash",
					openedAt: 10,
				}),
			}),
			review("error", { reviewReason: "error", warningMessage: "  Lost connection  ", updatedAt: 30 }),
			review("unknown", {
				outstandingInteraction: createTestTaskOutstandingInteraction({ status: "resolution_unknown" }),
				updatedAt: 20,
			}),
			review("exit-failed", { reviewReason: "exit", exitCode: 2, updatedAt: 40 }),
			review("turn", { lastHookAt: 45 }),
			review("exit-unknown", { reviewReason: "exit", exitCode: null, updatedAt: 50 }),
			review("exit-clean", { reviewReason: "exit", exitCode: 0, updatedAt: 65 }),
			review("stalled", { reviewReason: "stalled", updatedAt: 72 }),
		]);
		expect(result.columns.review.map(({ taskId, visual, waitingSince }) => [taskId, visual, waitingSince])).toEqual([
			["permission", "needs_input", 10],
			["question", "needs_input", 5],
			["error", "failed", 30],
			["unknown", "failed", 20],
			["stalled", "review", 72],
			["exit-clean", "review", 65],
			["exit-unknown", "review", 50],
			["turn", "review", 45],
			["exit-failed", "review", 40],
		]);
		expect(result).toMatchObject({ attentionCount: 9, hasUrgent: true, nextWaitingEntry: { taskId: "question" } });
		expect(project([review("exit", { reviewReason: "exit", exitCode: 1 })]).hasUrgent).toBe(false);
	});

	it("keeps reviews in event order across projects when marked seen", () => {
		const reply = (id: string, capturedAt: number) =>
			review(id, { completedResponses: [{ text: "Ready", sessionIndex: 1, capturedAt }] });
		const input = {
			projects: [...projects, { id: "b", name: "Beta" }],
			notificationProjects: {
				a: bucket([reply("new-seen", 90), reply("old-unread", 10)]),
				b: bucket([reply("old-seen", 60), reply("new-unread", 40)]),
			},
		};
		const before = project([], input);
		const result = project([], {
			...input,
			seenReviews: {
				[createProjectTaskNotificationKey("a", "new-seen")]: { taskCreatedAt: 1, marker: "hook::1:90", seenAt: 91 },
				[createProjectTaskNotificationKey("b", "old-seen")]: {
					taskCreatedAt: 1,
					marker: "hook::1:60",
					seenAt: 101,
				},
			},
		});
		expect(before.unreadReviewCount).toBe(4);
		expect(result.unreadReviewCount).toBe(2);
		for (const projection of [before, result]) {
			expect(projection.columns.review.map((entry) => entry.taskId)).toEqual([
				"new-seen",
				"old-seen",
				"new-unread",
				"old-unread",
			]);
		}
	});

	it("shows pins without changing Review priority, waiting shortcuts or seen marks", () => {
		const notificationProjects = {
			a: bucket([waiting("oldest-wait", 10), review("unseen", { lastHookAt: 15 })], {
				"oldest-wait": { pinned: false },
			}),
			b: bucket([review("seen", { lastHookAt: 20 }), waiting("newer-wait", 30)], {
				seen: { pinned: true },
				"newer-wait": { pinned: true },
			}),
		};
		const result = project([], {
			projects: [...projects, { id: "b", name: "Beta" }],
			notificationProjects,
			seenReviews: {
				[createProjectTaskNotificationKey("b", "seen")]: { taskCreatedAt: 1, marker: "hook:", seenAt: 40 },
			},
		});
		expect(result.columns.review.map(({ taskId, pinned, unread }) => [taskId, pinned, unread])).toEqual([
			["newer-wait", true, false],
			["oldest-wait", false, false],
			["seen", true, false],
			["unseen", undefined, true],
		]);
		expect(result.waitingEntries.map(({ taskId }) => taskId)).toEqual(["oldest-wait", "newer-wait"]);
		expect(result.nextWaitingEntry?.taskId).toBe("oldest-wait");
		expect(result.unreadReviewsByProject).toEqual(new Map([["a", new Map([["unseen", 1]])]]));
		expect(result.attentionCount).toBe(3);
	});

	it("orders In progress by newest creation regardless of pins", () => {
		const task = (id: string, createdAt: number) => review(id, { taskCreatedAt: createdAt, state: "idle" });
		const notificationProjects = {
			a: bucket(
				[task("pinned-later", 4), task("unpinned-later", 3), task("unpinned-first", 1), task("pinned-first", 2)],
				{
					"pinned-later": { columnId: "in_progress", createdAt: 4, pinned: true },
					"unpinned-later": { columnId: "in_progress", createdAt: 3 },
					"unpinned-first": { columnId: "in_progress", createdAt: 1 },
					"pinned-first": { columnId: "in_progress", createdAt: 2, pinned: true },
				},
			),
		};
		expect(project([], { notificationProjects }).columns.in_progress.map(({ taskId }) => taskId)).toEqual([
			"pinned-later",
			"unpinned-later",
			"pinned-first",
			"unpinned-first",
		]);
	});

	it("includes running and idle sessions but excludes Trash, stale matches, removed projects and cards without sessions", () => {
		const summaries = [
			review("running", {
				state: "running",
				agentId: "codex",
				sessionInstanceId: "process-1",
				pid: 123,
				nativeWorkEvidence: createTestTaskNativeWorkEvidence(),
			}),
			review("unconfirmed", { state: "running", agentId: "codex" }),
			review("response-submitted", {
				outstandingInteraction: createTestTaskOutstandingInteraction({ status: "response_submitted" }),
			}),
			review("interrupted", { reviewReason: "interrupted" }),
			review("idle", { state: "idle" }),
			review("trashed"),
			review("replacement"),
			review("missing"),
			review("bad-id"),
		];
		const activeBucket = bucket(summaries, {
			running: { columnId: "in_progress" },
			trashed: { columnId: "trash" },
			replacement: { createdAt: 2 },
			missing: null,
			"bad-id": { taskId: "other" },
		});
		const { columns, attentionCount, hasUrgent, nextWaitingEntry } = project(summaries, {
			notificationProjects: {
				a: {
					...activeBucket,
					cards: {
						...activeBucket.cards,
						saved: { taskId: "saved", title: "Saved", createdAt: 1, promptPreview: "", columnId: "review" },
					},
				},
				removed: bucket([waiting("x", 1)]),
			},
		});
		expect(columns.in_progress.map(({ taskId, visual }) => [taskId, visual])).toEqual([["running", "running"]]);
		expect(new Set(columns.review.map(({ taskId }) => taskId))).toEqual(
			new Set(["idle", "interrupted", "response-submitted", "unconfirmed"]),
		);
		expect({ attentionCount, hasUrgent, nextWaitingEntry }).toEqual({
			attentionCount: 0,
			hasUrgent: false,
			nextWaitingEntry: null,
		});
	});

	it("puts a needs-input agent in Review even when its board card is still In progress", () => {
		const task = waiting("waiting", 10);
		const result = project([task], {
			notificationProjects: { a: bucket([task], { waiting: { columnId: "in_progress" } }) },
		});
		expect(result.columns.in_progress).toEqual([]);
		expect(result.columns.review[0]).toMatchObject({ visual: "needs_input", statusLabel: "Needs input" });
		expect(result.nextWaitingEntry).toBe(result.columns.review[0]);
	});

	it("requires a board card even when the notification bucket contains an actionable detail terminal", () => {
		const detailTerminalId = `${RUNTIME_DETAIL_TERMINAL_TASK_PREFIX}task`;
		const detailTerminal = review(detailTerminalId, { reviewReason: "exit", exitCode: 1, agentId: null });
		const task = review("task");
		const notificationProjects = { a: bucket([detailTerminal, task], { [detailTerminalId]: null }) };
		const result = project([], { notificationProjects });
		expect(result.columns.review.map(({ taskId }) => taskId)).toEqual(["task"]);
		expect(result.attentionCount).toBe(1);
	});

	it("uses the oldest blocking subagent interaction unless a foreground question is waiting", () => {
		const olderWait = createTestTaskOutstandingInteraction({ kind: "permission", toolName: "Edit", openedAt: 20 });
		const foreground = createTestTaskOutstandingInteraction({ openedAt: 60 });
		const { columns } = project([
			review("background", {
				state: "running",
				outstandingInteraction: { ...foreground, status: "response_submitted" },
				subagentInteractions: [{ ...olderWait, openedAt: 30 }, olderWait],
			}),
			review("foreground", { outstandingInteraction: foreground, subagentInteractions: [olderWait] }),
		]);
		expect(columns.review.map(({ taskId, waitingSince }) => [taskId, waitingSince])).toEqual([
			["foreground", 60],
			["background", 20],
		]);
	});

	it("keeps Seen across launch restore and activity but resets it on a new completed response or card creation", () => {
		const key = createProjectTaskNotificationKey("a", "task");
		const mark = { taskCreatedAt: 1, marker: "hook::2:70", seenAt: 100 };
		const marks = { [key]: mark };
		const task = review("task", {
			sessionInstanceId: "run",
			startedAt: 10,
			lastHookAt: 55,
			completedResponses: [
				{ text: "latest", sessionIndex: 2, capturedAt: 70 },
				{ text: "earlier", sessionIndex: 1, capturedAt: 60 },
			],
		});
		const seen = project([task], { seenReviews: marks });
		expect(seen.columns.review[0]).toMatchObject({ reviewMarker: mark.marker, waitingSince: 70, unread: false });
		expect(seen.attentionCount).toBe(0);
		const restored = { ...task, sessionInstanceId: "next-run", startedAt: 110, updatedAt: 111 };
		expect(project([restored], { seenReviews: marks }).columns.review[0]).toMatchObject({
			reviewMarker: mark.marker,
			unread: false,
		});
		const activity = { ...task, lastHookAt: 112, updatedAt: 113 };
		expect(project([activity], { seenReviews: marks }).columns.review[0]).toMatchObject({
			waitingSince: 112,
			reviewMarker: mark.marker,
			unread: false,
		});
		expect(
			project(
				[
					{
						...task,
						completedResponses: [...task.completedResponses, { text: "latest", sessionIndex: 3, capturedAt: 80 }],
					},
				],
				{ seenReviews: marks },
			).attentionCount,
		).toBe(1);
		expect(project([task], { seenReviews: { [key]: { ...mark, taskCreatedAt: 0 } } }).attentionCount).toBe(1);
	});

	it.each([true, false])("ties Seen to the completed turn, not unchanged reply history (retained: %s)", (retained) => {
		const first = review("task", {
			foregroundCompletion: { id: "one", completedAt: 70 },
			completedResponses: retained ? [{ text: "Done", sessionIndex: 0, capturedAt: 20 }] : [],
		});
		const marker = project([first]).columns.review[0]?.reviewMarker;
		if (!marker) throw new Error("Expected a review marker");
		const key = createProjectTaskNotificationKey("a", "task");
		const seenReviews = { [key]: { taskCreatedAt: 1, marker, seenAt: 80 } };
		const restored = { ...first, sessionInstanceId: "restored", lastHookAt: 90, updatedAt: 100, exitCode: 0 };
		expect(project([restored], { seenReviews }).columns.review[0]).toMatchObject({
			waitingSince: 70,
			unread: false,
		});
		const next = { ...first, foregroundCompletion: { id: "two", completedAt: 70 } };
		const result = project([next], { seenReviews });
		expect(result.columns.review[0]).toMatchObject({ waitingSince: 70, unread: true });
		expect(result.unreadReviewCount).toBe(1);
		expect(result.unreadReviewsByProject.get("a")?.get("task")).toBe(1);
	});

	it("falls back to the review outcome alone when no response was captured", () => {
		const key = createProjectTaskNotificationKey("a", "task");
		const task = review("task", { reviewReason: "exit", exitCode: 2, startedAt: 5, lastHookAt: 50 });
		const seenReviews = { [key]: { taskCreatedAt: 1, marker: "exit:2", seenAt: 101 } };
		expect(project([task], { seenReviews }).columns.review[0]).toMatchObject({
			reviewMarker: "exit:2",
			waitingSince: 50,
			unread: false,
		});
		const active = { ...task, sessionInstanceId: "new", startedAt: 200, lastHookAt: 210, updatedAt: 220 };
		expect(project([active], { seenReviews }).columns.review[0]).toMatchObject({
			reviewMarker: "exit:2",
			waitingSince: 210,
			unread: false,
		});
		expect(project([{ ...task, exitCode: 3 }], { seenReviews }).columns.review[0]).toMatchObject({
			reviewMarker: "exit:3",
			unread: true,
		});
		expect(project([review("task")]).columns.review[0]).toMatchObject({ reviewMarker: "hook:", unread: true });
	});

	it("sorts ties by project display name then title; duplicate IDs and titles stay disambiguated", () => {
		const result = project([], {
			projects: [
				{
					id: "b",
					name: "A folder",
					displayName: "Beta",
					availability: { status: "unavailable", reason: "missing" },
				},
				{ id: "a", name: "Alpha" },
			],
			notificationProjects: {
				a: bucket([waiting("same", 40), waiting("second", 40), waiting("oldest", 10)], {
					same: { title: "Same title" },
					second: { title: "Before same title" },
				}),
				b: bucket([waiting("same", 40)], { same: { title: "Same title" } }),
			},
		});
		expect(
			result.columns.review.map(({ projectName, title, key, projectUnavailable }) => [
				projectName,
				title,
				key,
				projectUnavailable,
			]),
		).toEqual([
			["Alpha", "Before same title", '["a","second"]', false],
			["Alpha", "Same title", '["a","same"]', false],
			["Beta", "Same title", '["b","same"]', true],
			["Alpha", "oldest", '["a","oldest"]', false],
		]);
		expect(result.nextWaitingEntry?.taskId).toBe("oldest");
	});

	it("skips unavailable projects for Next Waiting Agent without hiding their rows", () => {
		const unavailable = {
			id: "b",
			name: "Beta",
			availability: { status: "unavailable", reason: "missing" },
		} as const;
		const notificationProjects = { a: bucket([waiting("can-open", 40)]), b: bucket([waiting("cannot-open", 5)]) };
		const result = project([], { projects: [...projects, unavailable], notificationProjects });
		expect(result.columns.review.map(({ taskId }) => taskId)).toEqual(["can-open", "cannot-open"]);
		expect(result.nextWaitingEntry?.taskId).toBe("can-open");
		expect(project([], { projects: [unavailable], notificationProjects }).nextWaitingEntry).toBeNull();
	});

	it("uses the same untitled prompt label as the board, without exposing its preview", () => {
		const task = review("task");
		const promptPreview = "A long prompt ".repeat(13).trim();
		const notificationProjects = { a: bucket([task], { task: { title: null, promptPreview } }) };
		expect(project([], { notificationProjects }).columns.review[0]).toMatchObject({
			title: truncateTaskPromptLabel(promptPreview),
		});
	});

	it("uses only the exact current board when present; does not fall back to a stale card", () => {
		const task = review("task");
		const card = {
			id: "task",
			title: "  ",
			prompt: "Live\n board prompt",
			createdAt: 1,
			updatedAt: 2,
			baseRef: "main",
			pinned: true,
		};
		const active = (
			cards: BoardCard[] = [card],
			id: "review" | "trash" = "review",
		): AllTasksProjectionInput["currentBoard"] => ({
			projectId: "a",
			revision: 2,
			board: { columns: [{ id, title: "Column", cards }] },
		});
		expect(project([task], { currentBoard: active() }).columns.review[0]).toMatchObject({
			title: "Live board prompt",
			pinned: true,
		});
		const notificationProjects = { a: bucket([task], { task: { pinned: true } }) };
		const liveUnpinned = project([], {
			notificationProjects,
			currentBoard: active([{ ...card, pinned: undefined }]),
		});
		expect(liveUnpinned.columns.review[0]?.pinned).toBeUndefined();
		expect(project([task], { currentBoard: active([], "review") }).attentionCount).toBe(0);
		expect(project([task], { currentBoard: active([card], "trash") }).attentionCount).toBe(0);
		expect(project([task], { currentBoard: active([{ ...card, createdAt: 2 }]) }).attentionCount).toBe(0);
		expect(project([task]).columns.review[0]?.title).toBe("task");
	});
});
