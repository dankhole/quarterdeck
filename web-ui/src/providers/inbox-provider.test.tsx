import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { createTestTaskSessionSummary } from "@/test-utils/task-session-factory";
import type { BoardData } from "@/types";
import { InboxProvider, useInboxContext } from "./inbox-provider";

const fixtures = vi.hoisted(() => ({
	board: { columns: [] } as BoardData,
	authoritativeBoardProjectId: null as string | null,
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
	useProjectNavigationContext: () => ({ currentProjectId: projectId, projects }),
	useProjectSyncContext: () => ({ authoritativeBoardProjectId: fixtures.authoritativeBoardProjectId }),
	useProjectNotificationContext: () => ({ notificationProjects }),
}));
vi.mock("@/hooks/inbox/use-inbox-seen-reviews", () => ({
	useInboxSeenReviews: () => ({ seenReviews: {}, markSeen: vi.fn() }),
}));

function Reader() {
	const { groups } = useInboxContext();
	return <span>{groups.find(({ id }) => id === "ready_for_review")?.entries[0]?.title}</span>;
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

it("uses the notification title while a hover preload is visible and prefers the board only after live apply", async () => {
	const container = document.createElement("div");
	const root = createRoot(container);
	const render = async () =>
		act(async () =>
			root.render(
				<InboxProvider>
					<Reader />
				</InboxProvider>,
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
