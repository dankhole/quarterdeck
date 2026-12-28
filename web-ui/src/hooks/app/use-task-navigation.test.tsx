import { act, useSyncExternalStore } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { showAppToast } from "@/components/app-toaster";
import type { BoardCard } from "@/types";
import type { TaskNavigationAction } from "./task-navigation";
import { createTaskNavigationStore, type TaskNavigationStore } from "./task-navigation-store";
import { useTaskNavigation } from "./use-task-navigation";

vi.mock("@/components/app-toaster", () => ({ showAppToast: vi.fn() }));

const card: BoardCard = { id: "task", title: null, prompt: "Prompt", baseRef: "main", createdAt: 1, updatedAt: 1 };
const action: TaskNavigationAction = {
	target: { projectId: "second", taskId: card.id, taskCreatedAt: card.createdAt },
	source: "all-tasks",
	sidebar: "all_tasks",
};
const firstScope = { currentProjectId: "first", navigationProjectId: "first", boardProjectId: "first" };
const secondScope = { currentProjectId: "second", navigationProjectId: "second", boardProjectId: "second" };

describe("shared task navigation", () => {
	let root: Root;
	let input: Parameters<typeof useTaskNavigation>[2];
	let store: TaskNavigationStore;
	let requestTaskNavigation: ReturnType<typeof useTaskNavigation>;
	let frames: FrameRequestCallback[];
	function Harness(props: Parameters<typeof useTaskNavigation>[2]) {
		const pending = useSyncExternalStore(store.subscribe, store.getPending, store.getPending);
		requestTaskNavigation = useTaskNavigation(store, pending, props);
		return null;
	}
	async function render(overrides: Partial<typeof input> = {}) {
		input = { ...input, ...overrides };
		await act(async () => root.render(<Harness {...input} />));
	}
	async function request(overrides: Partial<TaskNavigationAction> = {}) {
		let accepted: boolean | undefined;
		await act(async () => {
			accepted = requestTaskNavigation({ ...action, ...overrides });
		});
		return accepted;
	}
	beforeEach(() => {
		vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
		frames = [];
		vi.stubGlobal("requestAnimationFrame", (frame: FrameRequestCallback) => frames.push(frame));
		root = createRoot(document.createElement("div"));
		store = createTaskNavigationStore();
		input = {
			enabled: true,
			taskDraftCount: 0,
			projects: [{ id: "first" }, { id: "second" }],
			...secondScope,
			isProjectSwitching: false,
			board: { columns: [{ id: "review", title: "Review", cards: [card] }] },
			loadTaskProject: vi.fn(),
			commitTaskDestination: vi.fn(),
			focusTaskDestination: vi.fn(),
			openBoard: vi.fn(),
		};
	});
	afterEach(() => {
		act(() => root.unmount());
		vi.unstubAllGlobals();
		vi.clearAllMocks();
	});

	it("retires pending project opens on accepted same-project navigation, not a refusal", async () => {
		const onAccepted = vi.fn();
		await render({ onAccepted, taskDraftCount: 1 });
		expect(await request()).toBe(false);
		expect(onAccepted).not.toHaveBeenCalled();
		await render({ taskDraftCount: 0 });
		expect(await request()).toBe(true);
		expect(onAccepted).toHaveBeenCalledOnce();
		expect(onAccepted).toHaveBeenCalledBefore(vi.mocked(input.commitTaskDestination));
		expect(input.loadTaskProject).not.toHaveBeenCalled();
	});

	it("protects drafts with the existing notification message before attempting a switch", async () => {
		await render({ ...firstScope, taskDraftCount: 1 });
		expect(await request()).toBe(false);
		expect(await request({ source: "notification", sidebar: "task_column" })).toBe(false);
		expect(showAppToast).toHaveBeenCalledWith(
			expect.objectContaining({ message: "Save or cancel your task draft before opening this notification." }),
		);
		expect(input.loadTaskProject).not.toHaveBeenCalled();
	});

	it.each(["notification", "work", "next-waiting-agent", "activity-show-tasks"] as const)(
		"commits a %s destination only after the destination's applied authoritative board",
		async (source) => {
			const matchingAction = { ...action, source, sidebar: "task_column" } as const;
			await render(firstScope);
			await request(matchingAction);
			expect(input.loadTaskProject).toHaveBeenCalledExactlyOnceWith(matchingAction, "second");
			await render({ navigationProjectId: "second", isProjectSwitching: true });
			await render({ ...secondScope, boardProjectId: null, isProjectSwitching: false });
			expect(input.commitTaskDestination).not.toHaveBeenCalled();
			await render(secondScope);
			expect(input.commitTaskDestination).toHaveBeenCalledExactlyOnceWith(
				{ projectId: "second", taskId: "task", taskCreatedAt: 1, sidebar: "task_column" },
				matchingAction,
			);
			expect(input.openBoard).not.toHaveBeenCalled();
		},
	);

	it("waits for Start and open to commit its own draft closure, but does not bypass other drafts", async () => {
		await render({ ...firstScope, isCreateDraftOpen: true, taskDraftCount: 1 });
		await request({ source: "created-task", sidebar: "task_column" });
		expect(input.loadTaskProject).not.toHaveBeenCalled();
		expect(showAppToast).not.toHaveBeenCalled();
		await render({ isCreateDraftOpen: false, taskDraftCount: 0 });
		expect(input.loadTaskProject).toHaveBeenCalledOnce();
		await render(secondScope);
		expect(input.commitTaskDestination).toHaveBeenCalledOnce();

		await render({ ...firstScope, isCreateDraftOpen: true, taskDraftCount: 2 });
		await request({ source: "created-task", sidebar: "task_column" });
		await render({ isCreateDraftOpen: false, taskDraftCount: 1 });
		expect(input.loadTaskProject).toHaveBeenCalledTimes(1);
		expect(store.getPending()).toBeNull();
		expect(showAppToast).toHaveBeenCalledOnce();
	});

	it.each(["deleted", "replaced"])("refuses a %s task even when the preload matched", async (failure) => {
		await render(firstScope);
		const onOpened = vi.fn();
		await request({ onOpened });
		await render({ ...secondScope, boardProjectId: null });
		expect(input.commitTaskDestination).not.toHaveBeenCalled();
		expect(onOpened).not.toHaveBeenCalled();
		await render({
			...secondScope,
			board: {
				columns: [
					{ id: "review", title: "Review", cards: failure === "deleted" ? [] : [{ ...card, createdAt: 2 }] },
				],
			},
		});
		expect(input.commitTaskDestination).not.toHaveBeenCalled();
		expect(onOpened).not.toHaveBeenCalled();
		expect(showAppToast).toHaveBeenCalledWith(
			expect.objectContaining({ message: "That task is no longer available" }),
		);
	});

	it("lets a newer request supersede an in-flight project switch back to the currently shown project", async () => {
		await render(firstScope);
		const skipped = vi.fn();
		const opened = vi.fn();
		await request({ onOpened: skipped });
		await render({ navigationProjectId: "second", isProjectSwitching: true });
		const back = {
			target: { ...action.target, projectId: "first" },
			source: "notification",
			sidebar: "task_column",
			onOpened: opened,
		} as const;
		await request(back);
		expect(input.loadTaskProject).toHaveBeenLastCalledWith(back, "first");
		await render({ ...secondScope, navigationProjectId: "first" });
		expect(input.commitTaskDestination).not.toHaveBeenCalled();
		await render({ ...firstScope, isProjectSwitching: false });
		expect(input.commitTaskDestination).toHaveBeenCalledExactlyOnceWith(
			{ projectId: "first", taskId: "task", taskCreatedAt: 1, sidebar: "task_column" },
			back,
		);
		expect(skipped).not.toHaveBeenCalled();
		expect(opened).toHaveBeenCalledOnce();
	});

	it("does not focus a committed task after a newer action supersedes its deferred frame", async () => {
		await render(secondScope);
		await request();
		expect(frames).toHaveLength(1);
		await request({ target: { ...action.target, projectId: "first" } });
		frames.shift()?.(0);
		expect(input.focusTaskDestination).not.toHaveBeenCalled();
		await render(firstScope);
		frames.shift()?.(0);
		expect(input.focusTaskDestination).toHaveBeenCalledExactlyOnceWith({
			projectId: "first",
			taskId: "task",
			taskCreatedAt: 1,
			sidebar: "all_tasks",
		});
	});

	it.each([null, "removed-task"])("keeps the Board fallback for a notification targeting %j", async (taskId) => {
		await render(firstScope);
		await request({ target: { projectId: "second", taskId }, source: "notification" });
		expect(input.loadTaskProject).toHaveBeenCalledOnce();
		await render(secondScope);
		expect(input.openBoard).toHaveBeenCalledOnce();
		expect(input.commitTaskDestination).not.toHaveBeenCalled();
		expect(showAppToast).not.toHaveBeenCalled();
	});

	it("refuses an unavailable target before switching", async () => {
		await render({
			...firstScope,
			projects: [{ id: "second", availability: { status: "unavailable", reason: "missing" } }],
		});
		expect(await request()).toBe(false);
		expect(showAppToast).toHaveBeenCalledWith(
			expect.objectContaining({ message: "That project is no longer available" }),
		);
		expect(input.loadTaskProject).not.toHaveBeenCalled();
	});

	it("cannot open a task when the user cancels the pending project switch", async () => {
		await render(firstScope);
		const onOpened = vi.fn();
		await request({ onOpened });
		await act(async () => store.cancel());
		await render(secondScope);
		expect(input.commitTaskDestination).not.toHaveBeenCalled();
		expect(onOpened).not.toHaveBeenCalled();
	});
});
