import { act } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, expect, it, vi } from "vitest";
import { reconcileStartingActivityTasks, type StartingActivityTask } from "@/hooks/inbox/starting-activity-store";
import { createTestTaskSessionSummary } from "@/test-utils/task-session-factory";
import type { BoardData } from "@/types";
import { AllTasksProvider, useAllTasksContext } from "./all-tasks-provider";

const fixtures = vi.hoisted(() => ({
	board: { columns: [] } as BoardData,
	authoritativeBoardProjectId: null as string | null,
	currentRevision: null as number | null,
	isRuntimeDisconnected: false,
	startingTasks: [] as StartingActivityTask[],
}));
const projectId = "project";
const taskId = "task";
const projects = [{ id: projectId, name: "Project" }];
const notificationProjects = {
	[projectId]: {
		sessions: {
			[taskId]: createTestTaskSessionSummary({
				taskId,
				taskCreatedAt: 1,
				state: "awaiting_review",
				reviewReason: "hook",
			}),
		},
		cards: {
			[taskId]: { taskId, createdAt: 1, title: "Notification title", promptPreview: "Prompt", columnId: "review" },
		},
	},
};
vi.mock("@/providers/board-provider", () => ({ useBoardContext: () => ({ board: fixtures.board }) }));
vi.mock("@/providers/project-provider", () => ({
	useProjectNavigationContext: () => ({
		currentProjectId: projectId,
		projects,
		isRuntimeDisconnected: fixtures.isRuntimeDisconnected,
	}),
	useProjectSyncContext: () => ({
		authoritativeBoardProjectId: fixtures.authoritativeBoardProjectId,
		getAuthoritativeRevision: () => fixtures.currentRevision,
	}),
	useProjectNotificationContext: () => ({ notificationProjects }),
	useProjectRuntimeStreamContext: () => ({ streamedProjectState: null }),
}));
vi.mock("@/hooks/inbox/starting-activity-store", () => ({
	reconcileStartingActivityTasks: vi.fn(),
	useStartingActivityTasks: () => fixtures.startingTasks,
}));
vi.mock("@/hooks/inbox/use-inbox-seen-reviews", () => ({
	useInboxSeenReviews: () => ({ seenReviews: {}, markSeen: vi.fn() }),
}));

function Reader() {
	const { columns } = useAllTasksContext();
	return <span>{[...columns.in_progress, ...columns.review].map(({ title }) => title).join(", ")}</span>;
}

function boardWithTitle(title: string): BoardData {
	return {
		columns: [
			{
				id: "review",
				title: "Review",
				cards: [{ id: taskId, title, prompt: "Prompt", baseRef: "main", createdAt: 1, updatedAt: 1 }],
			},
		],
	};
}

beforeEach(() => {
	fixtures.board = { columns: [] };
	fixtures.authoritativeBoardProjectId = null;
	fixtures.currentRevision = null;
	fixtures.isRuntimeDisconnected = false;
	fixtures.startingTasks = [];
});

it("uses the notification title while a hover preload is visible and prefers the board only after live apply", async () => {
	const container = document.createElement("div");
	const root = createRoot(container);
	const render = async () =>
		act(async () =>
			root.render(
				<AllTasksProvider>
					<Reader />
				</AllTasksProvider>,
			),
		);
	try {
		fixtures.board = boardWithTitle("Stale hover title");
		await render();
		expect(container.textContent).toBe("Notification title");
		fixtures.board = boardWithTitle("Authoritative title");
		fixtures.authoritativeBoardProjectId = projectId;
		await render();
		expect(container.textContent).toBe("Authoritative title");
	} finally {
		await act(async () => root.unmount());
	}
});

it("uses the applied revision, not just the displayed board, to reject an absent accepted task", async () => {
	const container = document.createElement("div");
	const root = createRoot(container);
	const render = async () =>
		act(async () =>
			root.render(
				<AllTasksProvider>
					<Reader />
				</AllTasksProvider>,
			),
		);
	fixtures.startingTasks = [
		{
			projectId,
			taskId: "starting",
			taskCreatedAt: 2,
			acceptedBoardRevision: 4,
			operationId: "operation",
			title: "Accepted task",
			agentId: "pi",
		},
	];
	try {
		fixtures.authoritativeBoardProjectId = projectId;
		fixtures.currentRevision = 3;
		await render();
		expect(container.textContent).toBe("Accepted task");
		// The session notification has already arrived, but the applied board has no card yet.
		// It must not retire a placeholder before it can become an actual Activity row.
		const handoff = () => vi.mocked(reconcileStartingActivityTasks).mock.lastCall?.[0];
		expect(handoff()?.notificationProjects).toBe(notificationProjects);
		expect(handoff()?.hasVisibleSession(projectId, taskId, 1)).toBe(false);
		fixtures.board = boardWithTitle("Authoritative title");
		await render();
		expect(handoff()?.hasVisibleSession(projectId, taskId, 1)).toBe(true);
		expect(handoff()?.hasVisibleSession(projectId, taskId, 2)).toBe(false);
		fixtures.board = { columns: [] };
		fixtures.isRuntimeDisconnected = true;
		await render();
		expect(container.textContent).toBe("");
		fixtures.isRuntimeDisconnected = false;
		fixtures.currentRevision = 4;
		await render();
		expect(container.textContent).toBe("");
	} finally {
		await act(async () => root.unmount());
	}
});
