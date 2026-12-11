// @vitest-environment node

import { RUNTIME_DETAIL_TERMINAL_TASK_PREFIX } from "@runtime-contract";
import { describe, expect, it } from "vitest";
import { type InboxProjectionInput, projectInbox } from "@/hooks/inbox/inbox-projection";
import { createProjectTaskNotificationKey } from "@/hooks/notifications/project-notifications";
import type { RuntimeProjectNotificationState } from "@/runtime/runtime-notification-projects";
import type { RuntimeNotificationTaskCard, RuntimeTaskSessionSummary } from "@/runtime/types";
import {
	createTestTaskNativeWorkEvidence,
	createTestTaskOutstandingInteraction,
	createTestTaskSessionSummary,
} from "@/test-utils/task-session-factory";
import { truncateTaskPromptLabel } from "@/utils/task-prompt";

const projects: InboxProjectionInput["projects"] = [{ id: "a", name: "Alpha" }];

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

function project(summaries: RuntimeTaskSessionSummary[], input: Partial<InboxProjectionInput> = {}) {
	return projectInbox({
		notificationProjects: { a: bucket(summaries) },
		projects,
		currentBoard: null,
		seenReviews: {},
		...input,
	});
}

describe("Inbox projection", () => {
	it("groups classifier-derived prompts, failures, and reviews with reasons and wait starts", () => {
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
		expect(
			result.groups.map(({ id, entries }) => [
				id,
				entries.map(({ reason, waitingSince, destination }) => [reason, waitingSince, destination]),
			]),
		).toEqual([
			[
				"needs_input",
				[
					["Waiting for an answer", 5, "terminal"],
					["Waiting for permission · Bash", 10, "terminal"],
				],
			],
			[
				"failed",
				[
					["Outcome unknown", 20, "terminal"],
					["Lost connection", 30, "terminal"],
				],
			],
			[
				"ready_for_review",
				[
					["Exited with code 2", 40, "review"],
					["Finished a turn", 45, "review"],
					["Exited unexpectedly", 50, "review"],
					["Agent exited", 65, "review"],
					["Stalled", 72, "review"],
				],
			],
		]);
		expect(result).toMatchObject({ attentionCount: 9, hasUrgent: true, nextWaitingEntry: { taskId: "question" } });
		expect(
			result.groups[2]?.entries.filter(({ reasonTone }) => reasonTone === "warning").map(({ taskId }) => taskId),
		).toEqual(["exit-failed", "exit-unknown"]);
		expect(project([review("exit", { reviewReason: "exit", exitCode: 1 })]).hasUrgent).toBe(false);
	});

	it("excludes non-actionable summaries, Trash, missing and replaced cards, and removed projects", () => {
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
		const { groups, attentionCount, hasUrgent, nextWaitingEntry } = project(summaries, {
			notificationProjects: {
				a: bucket(summaries, {
					trashed: { columnId: "trash" },
					replacement: { createdAt: 2 },
					missing: null,
					"bad-id": { taskId: "other" },
				}),
				removed: bucket([waiting("x", 1)]),
			},
		});
		expect(groups.flatMap(({ entries }) => entries)).toEqual([]);
		expect({ attentionCount, hasUrgent, nextWaitingEntry }).toEqual({
			attentionCount: 0,
			hasUrgent: false,
			nextWaitingEntry: null,
		});
	});

	it("requires a board card even when the notification bucket contains an actionable detail terminal", () => {
		const detailTerminalId = `${RUNTIME_DETAIL_TERMINAL_TASK_PREFIX}task`;
		const detailTerminal = review(detailTerminalId, { reviewReason: "exit", exitCode: 1, agentId: null });
		const task = review("task");
		const notificationProjects = { a: bucket([detailTerminal, task], { [detailTerminalId]: null }) };
		const result = project([], { notificationProjects });
		expect(result.groups[2]?.entries.map(({ taskId }) => taskId)).toEqual(["task"]);
		expect(result.attentionCount).toBe(1);
	});

	it("uses the oldest blocking subagent interaction unless a foreground question is waiting", () => {
		const olderWait = createTestTaskOutstandingInteraction({ kind: "permission", toolName: "Edit", openedAt: 20 });
		const foreground = createTestTaskOutstandingInteraction({ openedAt: 60 });
		const { groups } = project([
			review("background", {
				state: "running",
				outstandingInteraction: { ...foreground, status: "response_submitted" },
				subagentInteractions: [{ ...olderWait, openedAt: 30 }, olderWait],
			}),
			review("foreground", { outstandingInteraction: foreground, subagentInteractions: [olderWait] }),
		]);
		expect(groups[0]?.entries.map(({ reason, waitingSince }) => [reason, waitingSince])).toEqual([
			["Subagent: Waiting for permission · Edit", 20],
			["Waiting for an answer", 60],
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
		expect(seen.groups[2]?.entries[0]).toMatchObject({ reviewMarker: mark.marker, waitingSince: 70, unread: false });
		expect(seen.groups[2]?.entries[0]?.excerpt).toEqual({ label: "Latest reply", text: "latest" });
		expect(seen.attentionCount).toBe(0);
		const restored = { ...task, sessionInstanceId: "next-run", startedAt: 110, updatedAt: 111 };
		expect(project([restored], { seenReviews: marks }).groups[2]?.entries[0]).toMatchObject({
			reviewMarker: mark.marker,
			unread: false,
		});
		const activity = { ...task, lastHookAt: 112, updatedAt: 113 };
		expect(project([activity], { seenReviews: marks }).groups[2]?.entries[0]).toMatchObject({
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

	it("falls back to the review outcome alone when no response was captured", () => {
		const key = createProjectTaskNotificationKey("a", "task");
		const task = review("task", { reviewReason: "exit", exitCode: 2, startedAt: 5, lastHookAt: 50 });
		const seenReviews = { [key]: { taskCreatedAt: 1, marker: "exit:2", seenAt: 101 } };
		expect(project([task], { seenReviews }).groups[2]?.entries[0]).toMatchObject({
			reviewMarker: "exit:2",
			waitingSince: 50,
			unread: false,
		});
		const active = { ...task, sessionInstanceId: "new", startedAt: 200, lastHookAt: 210, updatedAt: 220 };
		expect(project([active], { seenReviews }).groups[2]?.entries[0]).toMatchObject({
			reviewMarker: "exit:2",
			waitingSince: 210,
			unread: false,
		});
		expect(project([{ ...task, exitCode: 3 }], { seenReviews }).groups[2]?.entries[0]).toMatchObject({
			reviewMarker: "exit:3",
			unread: true,
		});
		expect(project([review("task")]).groups[2]?.entries[0]).toMatchObject({ reviewMarker: "hook:", unread: true });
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
			result.groups[0]?.entries.map(({ projectName, title, key, projectUnavailable }) => [
				projectName,
				title,
				key,
				projectUnavailable,
			]),
		).toEqual([
			["Alpha", "oldest", '["a","oldest"]', false],
			["Alpha", "Before same title", '["a","second"]', false],
			["Alpha", "Same title", '["a","same"]', false],
			["Beta", "Same title", '["b","same"]', true],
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
		expect(result.groups[0]?.entries.map(({ taskId }) => taskId)).toEqual(["cannot-open", "can-open"]);
		expect(result.nextWaitingEntry?.taskId).toBe("can-open");
		expect(project([], { projects: [unavailable], notificationProjects }).nextWaitingEntry).toBeNull();
	});

	it("uses the same untitled prompt label as the board and keeps the full excerpt on the entry", () => {
		const task = review("task");
		const promptPreview = "A long prompt ".repeat(13).trim();
		const notificationProjects = { a: bucket([task], { task: { title: null, promptPreview } }) };
		expect(project([], { notificationProjects }).groups[2]?.entries[0]).toMatchObject({
			title: truncateTaskPromptLabel(promptPreview),
			excerpt: { label: "Original prompt", text: promptPreview },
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
		};
		const active = (cards = [card], id: "review" | "trash" = "review"): InboxProjectionInput["currentBoard"] => ({
			projectId: "a",
			board: { columns: [{ id, title: "Column", cards }] },
		});
		expect(project([task], { currentBoard: active() }).groups[2]?.entries[0]?.title).toBe("Live board prompt");
		expect(project([task], { currentBoard: active([], "review") }).attentionCount).toBe(0);
		expect(project([task], { currentBoard: active([card], "trash") }).attentionCount).toBe(0);
		expect(project([task], { currentBoard: active([{ ...card, createdAt: 2 }]) }).attentionCount).toBe(0);
		expect(project([task]).groups[2]?.entries[0]?.title).toBe("task");
	});
});
