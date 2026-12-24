// @vitest-environment node

import { expect, it } from "vitest";
import { indexNotificationCardsFromBoard } from "@/runtime/runtime-notification-projects";
import type { RuntimeTaskLifecycleCommand, RuntimeTaskLifecycleResult } from "@/runtime/types";
import { createTestProjectStateResponse } from "@/test-utils/task-session-factory";
import { observeCreateAndStartActivity, reconcileStartingActivityTasks } from "./starting-activity-store";

it("retains acceptance when a switch replaces the active board with session-backed notification data", () => {
	const command = {
		kind: "create_and_start",
		operationId: "start-op",
		expectedRevision: 3,
		startedAt: 1,
		task: { taskId: "task", createdAt: 1, prompt: "Task", baseRef: "main" },
	} satisfies RuntimeTaskLifecycleCommand;
	const state = createTestProjectStateResponse({
		revision: 4,
		board: {
			columns: [
				{
					id: "in_progress",
					title: "In progress",
					cards: [{ id: "task", title: null, prompt: "Task", baseRef: "main", createdAt: 1, updatedAt: 1 }],
				},
			],
		},
	});
	const result = {
		ok: false,
		state,
		summary: null,
		operation: {
			projectId: "a",
			taskId: "task",
			taskCreatedAt: 1,
			operationId: "start-op",
			launchOperationId: "start-op",
			kind: "create_and_start",
			status: "pending",
			phase: "running_setup",
			sourceColumnId: "review",
			targetColumnId: "in_progress",
			acceptedBoardRevision: 4,
			outcomeCode: null,
			requestedAt: 1,
			updatedAt: 2,
			completedAt: null,
		},
	} satisfies RuntimeTaskLifecycleResult;
	const live = {
		projects: [{ id: "a" }, { id: "b" }],
		isRuntimeDisconnected: false,
		notificationProjects: { a: { cards: indexNotificationCardsFromBoard(state.board), sessions: {} } },
		hasVisibleSession: () => false,
	};
	reconcileStartingActivityTasks(live);
	const observation = observeCreateAndStartActivity("a", command);
	try {
		expect(observation.observe(result)).toBe(true);
		reconcileStartingActivityTasks({ ...live, notificationProjects: {} });
		expect(observation.signal.aborted).toBe(false);
		reconcileStartingActivityTasks({
			...live,
			authoritativeProject: { projectId: "a", state: { ...state, revision: 5, board: { columns: [] } } },
		});
		expect(observation.signal.aborted).toBe(true);
	} finally {
		observation.finish();
	}
});
