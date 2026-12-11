// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InboxView } from "@/components/inbox/inbox-view";
import { createInitialBoardData } from "@/data/board-data";
import type { InboxEntry } from "@/hooks/inbox/inbox-types";
import { InboxProvider } from "@/providers/inbox-provider";
import type { RuntimeProjectNotificationStateMap } from "@/runtime/runtime-notification-projects";
import type { RuntimeProjectSummary, RuntimeUiPreferences } from "@/runtime/types";
import { collectLegacyUiPreferences, sharedUiPreferences } from "@/storage/shared-ui-preferences";
import { createTestTaskOutstandingInteraction, createTestTaskSessionSummary } from "@/test-utils/task-session-factory";

const projects: RuntimeProjectSummary[] = [
	{ id: "a", name: "Alpha", path: "/tmp/a", boardRevision: 1, taskCounts: { in_progress: 0, review: 2, trash: 0 } },
	{
		id: "b",
		name: "Beta",
		path: "/tmp/b",
		boardRevision: 1,
		taskCounts: { in_progress: 0, review: 1, trash: 0 },
		availability: { status: "unavailable", reason: "missing" },
	},
];
let notificationProjects: RuntimeProjectNotificationStateMap;
let runtimeLoading: boolean;
let authoritativeBoardProjectId: string | null;

vi.mock("@/providers/project-provider", () => ({
	useProjectNavigationContext: () => ({ currentProjectId: "a", projects }),
	useProjectSyncContext: () => ({ authoritativeBoardProjectId }),
	useProjectNotificationContext: () => ({ notificationProjects }),
}));
vi.mock("@/providers/board-provider", () => ({
	useBoardContext: () => ({ board: createInitialBoardData(), isInitialRuntimeLoad: runtimeLoading }),
}));

const now = 1_000_000;
const reviewKey = '["a","review"]';
const waiting = createTestTaskSessionSummary({
	taskId: "waiting",
	taskCreatedAt: 1,
	agentId: "pi",
	outstandingInteraction: createTestTaskOutstandingInteraction({ openedAt: now - 12 * 60_000 - 30_000 }),
});
const review = createTestTaskSessionSummary({
	taskId: "review",
	taskCreatedAt: 2,
	state: "awaiting_review",
	reviewReason: "hook",
	agentId: "codex",
	sessionInstanceId: "run",
	completedResponses: [{ text: "Added a regression test.", capturedAt: now - 120_000, sessionIndex: 1 }],
});
let preferences: RuntimeUiPreferences = { revision: 0, values: {}, collapsedProjectGroups: {} };

describe("InboxView", () => {
	let container: HTMLDivElement;
	let root: Root;
	let previousActEnv: boolean | undefined;
	const onOpenEntry = vi.fn<(entry: InboxEntry) => boolean>();

	beforeEach(async () => {
		previousActEnv = (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
		(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
		container = document.createElement("div");
		document.body.append(container);
		root = createRoot(container);
		onOpenEntry.mockReset().mockReturnValue(true);
		runtimeLoading = false;
		authoritativeBoardProjectId = "previous-project";
		vi.useFakeTimers();
		vi.setSystemTime(now);
		notificationProjects = {
			a: {
				sessions: { waiting, review },
				cards: {
					waiting: {
						taskId: "waiting",
						createdAt: 1,
						title: "Check permissions",
						promptPreview: "Inspect the deployment logs.",
						columnId: "review",
					},
					review: {
						taskId: "review",
						createdAt: 2,
						title: "Fix retry budget",
						promptPreview: "Fix a bug.",
						columnId: "review",
					},
				},
			},
			b: {
				sessions: { waiting },
				cards: {
					waiting: {
						taskId: "waiting",
						createdAt: 1,
						title: "Cannot reach folder",
						promptPreview: "Prompt",
						columnId: "review",
					},
				},
			},
		};
		preferences = { ...preferences, revision: preferences.revision + 1, inboxSeenReviews: {} };
		await sharedUiPreferences.initialize(
			{
				read: async () => preferences,
				patch: async (patch) => {
					const marks = { ...preferences.inboxSeenReviews };
					for (const [key, mark] of Object.entries(patch.inboxSeenReviews ?? {})) {
						if (mark) marks[key] = mark;
						else delete marks[key];
					}
					preferences = { ...preferences, revision: preferences.revision + 1, inboxSeenReviews: marks };
					return preferences;
				},
			},
			collectLegacyUiPreferences(null),
			vi.fn(),
		);
	});

	afterEach(async () => {
		await act(async () => root.unmount());
		container.remove();
		vi.useRealTimers();
		(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = previousActEnv;
	});

	const render = () =>
		act(() =>
			root.render(
				<InboxProvider>
					<InboxView onOpenEntry={onOpenEntry} />
				</InboxProvider>,
			),
		);
	const rows = () => [...container.querySelectorAll<HTMLButtonElement>("button[aria-pressed][tabindex]")];
	const rowAt = (index: number) => {
		const row = rows()[index];
		if (!row) throw new Error(`Missing Inbox row at index ${index}`);
		return row;
	};
	const button = (text: string) =>
		[...container.querySelectorAll<HTMLButtonElement>("button")].find((item) => item.textContent?.trim() === text);
	const preview = () => container.querySelector('aside[aria-label="Task preview"]');
	const press = (target: HTMLElement, key: string) =>
		act(() => target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })));

	it("previews prompt text, advances with the clock, and skips disabled projects when navigating by arrow keys", async () => {
		render();
		const waitingRow = rowAt(0);
		const disabledRow = rowAt(1);
		const reviewRow = rowAt(2);
		expect(waitingRow.textContent).toContain("waiting 12m");
		expect(waitingRow.getAttribute("aria-keyshortcuts")).toBe("Enter");
		expect(reviewRow.textContent).toContain("ready 2m ago");
		expect(preview()?.textContent).toContain("Inspect the deployment logs.");
		expect(preview()?.textContent).toContain("The Inbox doesn't approve or send anything.");
		expect(preview()?.querySelector("kbd")?.textContent).toBe("Enter");
		expect(disabledRow.disabled).toBe(true);
		expect(disabledRow.textContent).toContain("Project folder unavailable");
		act(() => vi.advanceTimersByTime(30_000));
		expect(waitingRow.textContent).toContain("waiting 13m");
		press(waitingRow, "ArrowDown");
		expect(document.activeElement).toBe(reviewRow);
		expect(preview()?.textContent).toContain("Added a regression test.");
		press(reviewRow, "ArrowUp");
		expect(document.activeElement).toBe(waitingRow);
		press(waitingRow, "Enter");
		expect(onOpenEntry).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ taskId: "waiting", destination: "terminal" }),
		);
		expect(sharedUiPreferences.readInboxSeenReviews()).toEqual({});
	});

	it("filters the groups by project and status with counts, including an empty state", () => {
		render();
		expect(button("All 3")).toBeDefined();
		expect(button("Needs input 2")).toBeDefined();
		const select = container.querySelector<HTMLSelectElement>('select[aria-label="Filter Inbox by project"]')!;
		const status = container.querySelector('[role="status"][aria-live="polite"]');
		expect(status?.textContent).toBe("3 matching tasks");
		expect([...select.options].map(({ value }) => value)).toEqual(["", "a", "b"]);
		act(() => {
			select.value = "b";
			select.dispatchEvent(new Event("change", { bubbles: true }));
		});
		expect(button("All 1")).toBeDefined();
		expect(status?.textContent).toBe("1 matching task");
		expect(rows()).toHaveLength(1);
		expect(preview()).toBeNull();
		act(() => button("Failed 0")?.click());
		expect(container.textContent).toContain("No tasks match these filters");
		expect(onOpenEntry).not.toHaveBeenCalled();
	});

	it.each(["Enter", "Open terminal", "Review changes"])(
		"marks a review Seen once navigation is accepted via %s",
		async (action) => {
			onOpenEntry.mockImplementation(() => {
				expect(sharedUiPreferences.readInboxSeenReviews()[reviewKey]).toBeUndefined();
				return true;
			});
			render();
			const reviewRow = rowAt(2);
			act(() => reviewRow.click());
			expect(onOpenEntry).not.toHaveBeenCalled();
			if (action === "Enter") press(reviewRow, "Enter");
			else act(() => button(action)?.click());
			expect(onOpenEntry).toHaveBeenCalledExactlyOnceWith(
				expect.objectContaining({
					projectId: "a",
					taskId: "review",
					destination: action === "Open terminal" ? "terminal" : "review",
				}),
			);
			await act(() => sharedUiPreferences.flush());
			expect(sharedUiPreferences.readInboxSeenReviews()[reviewKey]).toMatchObject({
				taskCreatedAt: 2,
				marker: `hook::1:${now - 120_000}`,
			});
			expect(rows().some((row) => row.textContent?.includes("Fix retry budget"))).toBe(false);
			const seen = button("Seen (1)");
			expect(seen?.getAttribute("aria-expanded")).toBe("false");
			act(() => seen?.click());
			expect(rows().some((row) => row.textContent?.includes("Fix retry budget"))).toBe(true);
		},
	);

	it("keeps the review unread when the shell refuses navigation", () => {
		onOpenEntry.mockReturnValue(false);
		render();
		const row = rowAt(2);
		act(() => row.click());
		act(() => button("Review changes")?.click());
		expect(onOpenEntry).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ taskId: "review", destination: "review" }),
		);
		expect(sharedUiPreferences.readInboxSeenReviews()).toEqual({});
		expect(button("Seen (1)")).toBeUndefined();
		expect(button("Mark seen")).toBeDefined();
		expect(rowAt(2)).toBe(row);
	});

	it("shows non-zero exit warnings in both the review row and its preview", () => {
		notificationProjects = {
			...notificationProjects,
			a: {
				...notificationProjects.a,
				sessions: { waiting, review: { ...review, reviewReason: "exit", exitCode: 3 } },
			},
		};
		render();
		const row = rowAt(2);
		expect(row.closest('section[aria-label="Ready for review"]')).not.toBeNull();
		expect(row.textContent).toContain("Warning: Exited with code 3");
		act(() => row.click());
		expect(preview()?.textContent).toContain("Warning: Exited with code 3");
	});

	it("uses failure-specific time copy", () => {
		notificationProjects = {
			...notificationProjects,
			a: {
				...notificationProjects.a,
				sessions: { review: { ...review, reviewReason: "error", updatedAt: now - 300_000 } },
			},
		};
		render();
		expect(rowAt(1).closest('section[aria-label="Failed"]')).not.toBeNull();
		expect(rowAt(1).textContent).toContain("failed 5m ago");
	});

	it("marks Seen without opening a task and shows a later review as unread", async () => {
		render();
		act(() => rowAt(2).click());
		act(() => button("Mark seen")?.click());
		await act(() => sharedUiPreferences.flush());
		expect(button("Seen (1)")).toBeDefined();
		expect(onOpenEntry).not.toHaveBeenCalled();
		notificationProjects = {
			...notificationProjects,
			a: {
				...notificationProjects.a,
				sessions: {
					waiting,
					review: {
						...review,
						completedResponses: [
							...review.completedResponses,
							{ text: "A newer reply.", capturedAt: now, sessionIndex: 2 },
						],
					},
				},
			},
		};
		render();
		expect(button("Seen (1)")).toBeUndefined();
		act(() => rowAt(2).click());
		expect(preview()?.textContent).toContain("A newer reply.");
		expect(button("Mark seen")).toBeDefined();
	});

	it("uses notification cards until the selected project's live board is available", () => {
		// A hover preload or restored cache for "a" is not authoritative yet.
		authoritativeBoardProjectId = null;
		render();
		expect(rows()).toHaveLength(3);
		authoritativeBoardProjectId = "a";
		render();
		// The live board intentionally has no tasks. Only the other project remains.
		expect(rows()).toHaveLength(1);
		expect(rowAt(0).textContent).toContain("Cannot reach folder");
	});

	it("does not imply that the Inbox is empty while the initial runtime state is loading", () => {
		notificationProjects = {};
		runtimeLoading = true;
		render();
		expect(container.textContent).toContain("Loading Inbox…");
		runtimeLoading = false;
		render();
		expect(container.textContent).toContain("You’re all caught up");
	});
});
