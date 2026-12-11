import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { showAppToast } from "@/components/app-toaster";
import type { BoardCard, ReviewTaskWorktreeSnapshot } from "@/types";
import { TASK_REVIEW_WAIT_MS } from "./task-navigation";
import { createTaskNavigationStore, type TaskNavigationStore } from "./task-navigation-store";
import { useTaskNavigation } from "./use-task-navigation";

vi.mock("@/components/app-toaster", () => ({ showAppToast: vi.fn() }));

const card: BoardCard = { id: "task", title: null, prompt: "Prompt", baseRef: "main", createdAt: 1, updatedAt: 1 };
const target = { projectId: "second", taskId: card.id, taskCreatedAt: card.createdAt, destination: "review" as const };
const snapshot: ReviewTaskWorktreeSnapshot = {
	taskId: "task",
	path: "/second/task",
	baseRef: "main",
	branch: "task-branch",
	isDetached: false,
	headCommit: null,
	changedFiles: 0,
	additions: null,
	deletions: null,
	hasUnmergedChanges: true,
	behindBaseCount: null,
	behindRemoteBaseCount: null,
	conflictState: null,
};

describe("shared task navigation", () => {
	let root: Root;
	let input: Parameters<typeof useTaskNavigation>[1];
	let store: TaskNavigationStore;
	let actions: ReturnType<typeof useTaskNavigation>;
	function Harness(props: Parameters<typeof useTaskNavigation>[1]) {
		actions = useTaskNavigation(store, props);
		return null;
	}
	async function render(overrides: Partial<typeof input> = {}) {
		input = { ...input, ...overrides };
		await act(async () => root.render(<Harness {...input} />));
	}
	async function request(destination: "review" | "terminal" = "review") {
		let accepted: boolean | undefined;
		await act(async () => {
			accepted = actions.requestTaskNavigation({ ...target, destination });
		});
		return accepted;
	}
	beforeEach(() => {
		vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
		root = createRoot(document.createElement("div"));
		store = createTaskNavigationStore();
		input = {
			enabled: true,
			taskDraftCount: 0,
			projects: [{ id: "first" }, { id: "second" }],
			currentProjectId: "second",
			navigationProjectId: "second",
			boardProjectId: "second",
			isProjectSwitching: false,
			board: { columns: [{ id: "review", title: "Review", cards: [card] }] },
			selectedCard: card,
			worktreeSnapshot: null,
			worktreeProjectId: "second",
			selectProject: vi.fn(),
			selectTask: vi.fn(),
			openBoard: vi.fn(),
			openTerminal: vi.fn(),
			openGitReview: vi.fn(),
		};
	});
	afterEach(() => {
		act(() => root.unmount());
		vi.useRealTimers();
		vi.unstubAllGlobals();
		vi.clearAllMocks();
	});

	it("protects drafts with the existing notification message before attempting a switch", async () => {
		await render({ currentProjectId: "first", taskDraftCount: 1 });
		expect(await request()).toBe(false);
		await act(async () => {
			expect(
				actions.requestTaskNavigation(
					{ projectId: "second", taskId: "task", destination: "terminal" },
					"notification",
				),
			).toBe(false);
		});
		expect(showAppToast).toHaveBeenCalledWith(
			expect.objectContaining({ message: "Save or cancel your task draft before opening this notification." }),
		);
		expect(input.selectProject).not.toHaveBeenCalled();
	});

	it("opens the notified task only after crossing projects and waiting for the right board", async () => {
		await render({
			currentProjectId: "first",
			navigationProjectId: "first",
			boardProjectId: "first",
			selectedCard: null,
		});
		await act(async () => {
			expect(
				actions.requestTaskNavigation(
					{ projectId: "second", taskId: "task", destination: "terminal" },
					"notification",
				),
			).toBe(true);
		});
		expect(input.selectProject).toHaveBeenCalledExactlyOnceWith("second");
		await render({ navigationProjectId: "second", isProjectSwitching: true });
		await render({ currentProjectId: "second", isProjectSwitching: false });
		expect(input.selectTask).not.toHaveBeenCalled();
		await render({ boardProjectId: "second" });
		expect(input.selectTask).toHaveBeenCalledExactlyOnceWith("task");
		expect(input.openTerminal).toHaveBeenCalledExactlyOnceWith("task");
	});

	it("waits past the hover-preloaded board and refuses a task deleted before authoritative apply", async () => {
		await render({ currentProjectId: "first", navigationProjectId: "first", boardProjectId: "first" });
		expect(await request("terminal")).toBe(true);
		await render({ currentProjectId: "second", navigationProjectId: "second", boardProjectId: null });
		// The old task is visible on the preload but no authoritative board is applied yet.
		expect(input.board.columns[0]?.cards[0]?.id).toBe("task");
		expect(input.selectTask).not.toHaveBeenCalled();
		expect(showAppToast).not.toHaveBeenCalled();
		await render({ boardProjectId: "second", board: { columns: [] } });
		expect(input.selectTask).not.toHaveBeenCalled();
		expect(showAppToast).toHaveBeenCalledWith(
			expect.objectContaining({ message: "That task is no longer available" }),
		);
	});

	it("lets a newer native notification supersede an Inbox request during hydration", async () => {
		await render({ currentProjectId: "first", navigationProjectId: "first", boardProjectId: "first" });
		await request("terminal");
		await render({ currentProjectId: "second", navigationProjectId: "second", boardProjectId: null });
		await act(async () => {
			expect(
				actions.requestTaskNavigation(
					{ projectId: "first", taskId: "task", destination: "terminal" },
					"notification",
				),
			).toBe(true);
		});
		expect(input.selectProject).toHaveBeenLastCalledWith("first");
		await render({ boardProjectId: "second" });
		expect(input.selectTask).not.toHaveBeenCalled();
		await render({ currentProjectId: "first", navigationProjectId: "first", boardProjectId: "first" });
		expect(input.selectTask).toHaveBeenCalledExactlyOnceWith("task");
	});

	it("warns instead of selecting a task replaced during project hydration", async () => {
		await render({ currentProjectId: "first", navigationProjectId: "first", boardProjectId: "first" });
		await request("terminal");
		await render({
			currentProjectId: "second",
			navigationProjectId: "second",
			boardProjectId: "second",
			board: { columns: [{ id: "review", title: "Review", cards: [{ ...card, createdAt: 2 }] }] },
		});
		expect(showAppToast).toHaveBeenCalledWith(
			expect.objectContaining({ message: "That task is no longer available" }),
		);
		expect(input.selectTask).not.toHaveBeenCalled();
		expect(input.openBoard).not.toHaveBeenCalled();
	});

	it("refuses an unavailable target instead of navigating to it", async () => {
		await render({
			currentProjectId: "first",
			projects: [{ id: "second", availability: { status: "unavailable", reason: "missing" } }],
		});
		expect(await request()).toBe(false);
		expect(showAppToast).toHaveBeenCalledWith(
			expect.objectContaining({ message: "That project is no longer available" }),
		);
		expect(input.selectProject).not.toHaveBeenCalled();
	});

	it.each([null, "removed-task"])(
		"keeps the legacy Board fallback for a notification targeting %j",
		async (taskId) => {
			await render({ currentProjectId: "first", navigationProjectId: "first", boardProjectId: "first" });
			await act(async () => {
				expect(
					actions.requestTaskNavigation({ projectId: "second", taskId, destination: "terminal" }, "notification"),
				).toBe(true);
			});
			expect(input.selectProject).toHaveBeenCalledExactlyOnceWith("second");
			await render({ currentProjectId: "second", navigationProjectId: "second", boardProjectId: "second" });
			expect(input.openBoard).toHaveBeenCalledOnce();
			expect(input.selectTask).not.toHaveBeenCalled();
			expect(showAppToast).not.toHaveBeenCalled();
		},
	);

	it("rejects an already-stale Inbox row synchronously", async () => {
		await render({ board: { columns: [] } });
		act(() => {
			expect(actions.requestTaskNavigation(target)).toBe(false);
			expect(showAppToast).toHaveBeenCalledWith(
				expect.objectContaining({ message: "That task is no longer available" }),
			);
		});
		expect(input.selectTask).not.toHaveBeenCalled();
	});

	it.each([0, 3])("uses the right project's task snapshot (%d changed files) for Git review", async (changedFiles) => {
		await render({ worktreeSnapshot: { ...snapshot, changedFiles }, worktreeProjectId: "first" });
		await request();
		expect(input.selectTask).toHaveBeenCalledExactlyOnceWith("task");
		expect(input.openGitReview).not.toHaveBeenCalled();
		await render({ worktreeProjectId: "second" });
		expect(input.openGitReview).toHaveBeenCalledExactlyOnceWith(
			...(changedFiles ? [] : [{ sourceRef: "task-branch", targetRef: "main" }]),
		);
		expect(input.openTerminal).not.toHaveBeenCalled();
	});

	it("falls back to Terminal after the deadline, and immediately for folder-only projects", async () => {
		vi.useFakeTimers();
		await render();
		await request();
		await act(async () => {
			vi.advanceTimersByTime(TASK_REVIEW_WAIT_MS - 1);
		});
		expect(input.openTerminal).not.toHaveBeenCalled();
		await act(async () => {
			vi.advanceTimersByTime(1);
		});
		expect(input.openTerminal).toHaveBeenCalledExactlyOnceWith("task");
		await render({ projects: [{ id: "second", folderOnly: true }] });
		await request();
		expect(input.openTerminal).toHaveBeenCalledTimes(2);
	});

	it.each(["explicit navigation", "disconnect or freeze", "newer request"])(
		"cancels a pending review on %s",
		async (reason) => {
			vi.useFakeTimers();
			await render();
			await request();
			if (reason === "explicit navigation") await act(async () => store.cancel());
			else if (reason === "disconnect or freeze") await render({ enabled: false });
			else await request("terminal");
			await render({ enabled: true, worktreeSnapshot: snapshot });
			await act(async () => {
				vi.advanceTimersByTime(TASK_REVIEW_WAIT_MS);
			});
			expect(input.openGitReview).not.toHaveBeenCalled();
			expect(input.openTerminal).toHaveBeenCalledTimes(reason === "newer request" ? 1 : 0);
		},
	);
});
