import { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createTaskNavigationStore, type TaskNavigationStore } from "@/hooks/app/task-navigation-store";
import { BoardContext, type BoardContextValue } from "@/providers/board-provider";
import { ProjectNavigationContext, type ProjectNavigationContextValue } from "@/providers/project-provider";
import {
	type SurfaceNavigationContextValue,
	SurfaceNavigationProvider,
	useSurfaceNavigationContext,
} from "@/providers/surface-navigation-provider";

import { LocalStorageKey } from "@/storage/local-storage-store";

function HookHarness({ onValue }: { onValue: (result: SurfaceNavigationContextValue) => void }): null {
	const value = useSurfaceNavigationContext();
	useEffect(() => {
		onValue(value);
	}, [onValue, value]);
	return null;
}

function createBoardContextValue(overrides: Partial<BoardContextValue> = {}): BoardContextValue {
	return {
		selectedTaskId: null,
		setSelectedTaskId: () => {},
		...overrides,
	} as unknown as BoardContextValue;
}

function selectedTask(id: string, createdAt = 1): Partial<BoardContextValue> {
	const card = { id, createdAt, updatedAt: createdAt, title: null, prompt: "Task", baseRef: "main" };
	const column = { id: "review" as const, title: "Review", cards: [card] };
	return { selectedTaskId: id, selectedCard: { card, column, allColumns: [column] } };
}

function createProjectNavigationContextValue(
	overrides: Partial<ProjectNavigationContextValue> = {},
): ProjectNavigationContextValue {
	return {
		hasNoProjects: false,
		isProjectSwitching: false,
		projectSwitch: null,
		...overrides,
	} as unknown as ProjectNavigationContextValue;
}

describe("SurfaceNavigationProvider", () => {
	let container: HTMLDivElement;
	let root: Root;
	let latestValue: SurfaceNavigationContextValue;
	let taskNavigation: TaskNavigationStore;
	let previousActEnvironment: boolean | undefined;

	beforeEach(() => {
		window.localStorage.clear();
		previousActEnvironment = (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean })
			.IS_REACT_ACT_ENVIRONMENT;
		(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
		taskNavigation = createTaskNavigationStore();
		latestValue = null as unknown as SurfaceNavigationContextValue;
	});

	afterEach(() => {
		act(() => {
			root.unmount();
		});
		container.remove();
		if (previousActEnvironment === undefined) {
			delete (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
		} else {
			(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
				previousActEnvironment;
		}
	});

	function renderProvider({
		board = {},
		project = {},
		onViewReady,
	}: {
		board?: Partial<BoardContextValue>;
		project?: Partial<ProjectNavigationContextValue>;
		onViewReady?: (value: SurfaceNavigationContextValue) => void;
	} = {}): void {
		act(() => {
			root.render(
				<ProjectNavigationContext.Provider value={createProjectNavigationContextValue(project)}>
					<BoardContext.Provider value={createBoardContextValue(board)}>
						<SurfaceNavigationProvider taskNavigation={taskNavigation}>
							<HookHarness
								onValue={(value) => {
									latestValue = value;
								}}
							/>
							{onViewReady && <HookHarness onValue={onViewReady} />}
						</SurfaceNavigationProvider>
					</BoardContext.Provider>
				</ProjectNavigationContext.Provider>,
			);
		});
	}

	it("starts on Board and Activity despite legacy persisted Inbox navigation", () => {
		window.localStorage.setItem(LocalStorageKey.DetailMainView, "inbox");
		renderProvider({
			project: { currentProjectId: null, navigationCurrentProjectId: "first", isProjectSwitching: true },
		});
		expect(latestValue.mainView).toBe("board");
		expect(latestValue.sidebar).toBe("all_tasks");
		renderProvider({
			project: { currentProjectId: "first", navigationCurrentProjectId: "first", isProjectSwitching: false },
		});
		expect(latestValue.mainView).toBe("board");
		expect(latestValue.sidebar).toBe("all_tasks");
	});

	it("shows Terminal for a task restored from the URL and keeps the startup sidebar", () => {
		renderProvider({ board: { selectedTaskId: "deep-linked-task" } });
		expect(latestValue.mainView).toBe("terminal");
		expect(latestValue.sidebar).toBe("all_tasks");
	});

	it("cancels queued task navigation at a surface entry point", () => {
		renderProvider();
		taskNavigation.setPending({
			target: { projectId: "second", taskId: "task" },
			source: "all-tasks",
			sidebar: "all_tasks",
		});
		act(() => latestValue.toggleSidebar("projects"));
		expect(taskNavigation.getPending()).toBeNull();
	});

	it("opens git history through the surface seam and switches to the git view", () => {
		renderProvider();

		expect(latestValue.mainView).toBe("board");
		expect(latestValue.isGitHistoryOpen).toBe(false);

		act(() => {
			latestValue.handleToggleGitHistory();
		});

		expect(latestValue.isGitHistoryOpen).toBe(true);
		expect(latestValue.mainView).toBe("git");
	});

	it("defers the Terminal fallback across task selection loss while loading a task destination", () => {
		renderProvider({ project: { currentProjectId: "first" }, board: { selectedTaskId: "source" } });
		const pending = {
			target: { projectId: "second", taskId: "one" },
			source: "all-tasks",
			sidebar: "all_tasks",
		} as const;
		const projectSwitch = { projectId: "second", kind: "task-destination" } as const;
		renderProvider({
			project: {
				currentProjectId: "second",
				navigationCurrentProjectId: "second",
				projectSwitch,
			},
			board: { pendingTaskDestination: pending },
		});
		expect(latestValue.mainView).toBe("terminal");
		expect(latestValue.sidebar).toBe("all_tasks");
		expect(latestValue.isTaskDestinationPending).toBe(true);
		act(() =>
			latestValue.commitTaskDestination({
				projectId: "second",
				taskId: "one",
				taskCreatedAt: 1,
				sidebar: "all_tasks",
			}),
		);
		renderProvider({
			project: { currentProjectId: "second", projectSwitch },
			board: { selectedTaskId: "one", pendingTaskDestination: null },
		});
		expect(latestValue.mainView).toBe("terminal");
		expect(latestValue.sidebar).toBe("all_tasks");
	});

	it("chooses Tasks for Board opens and retains Tasks when switching tasks there", () => {
		renderProvider();
		renderProvider({ board: { selectedTaskId: "one" } });
		expect(latestValue.mainView).toBe("terminal");
		expect(latestValue.sidebar).toBe("task_column");
		renderProvider({ board: { selectedTaskId: "two" } });
		expect(latestValue.mainView).toBe("terminal");
		expect(latestValue.sidebar).toBe("task_column");
		act(() => latestValue.openAllTasks());
		expect(latestValue.sidebar).toBe("all_tasks");
		expect(window.localStorage.getItem(LocalStorageKey.DetailLastSidebarTab)).toBe("task_column");
	});

	it("returns to Projects on a workspace switch", () => {
		renderProvider({ project: { currentProjectId: "first" } });
		renderProvider({
			project: {
				currentProjectId: "first",
				navigationCurrentProjectId: "second",
				isProjectSwitching: true,
				projectSwitch: { kind: "workspace", projectId: "second" },
			},
		});
		expect(latestValue.mainView).toBe("board");
		expect(latestValue.sidebar).toBe("projects");
	});

	it("opens Activity idempotently without changing the selected task or main view", () => {
		renderProvider();
		act(() => latestValue.toggleSidebar("projects"));
		const setSelectedTaskId = vi.fn();
		renderProvider({ board: { selectedTaskId: "one", setSelectedTaskId } });
		expect(latestValue.mainView).toBe("terminal");
		expect(latestValue.sidebar).toBe("task_column");
		act(() => latestValue.openAllTasks());
		act(() => latestValue.openAllTasks());
		expect(latestValue.mainView).toBe("terminal");
		expect(latestValue.sidebar).toBe("all_tasks");
		expect(setSelectedTaskId).not.toHaveBeenCalled();
	});

	it("deselects an unavailable task without hiding Activity", () => {
		renderProvider();
		const setSelectedTaskId = vi.fn();
		const board = { selectedTaskId: "one", setSelectedTaskId };
		act(() => latestValue.setMainView("terminal"));
		renderProvider({ board });
		expect(latestValue.mainView).toBe("terminal");
		renderProvider({
			board,
			project: {
				currentProjectId: "first",
				currentProjectAvailability: { status: "unavailable", reason: "missing" },
			},
		});
		expect(latestValue.mainView).toBe("board");
		expect(latestValue.sidebar).toBe("all_tasks");
		expect(setSelectedTaskId).toHaveBeenCalledWith(null);
	});

	it("reopens Projects on an unavailable project if the sidebar was collapsed", () => {
		renderProvider({ project: { currentProjectId: "first" } });
		act(() => latestValue.toggleSidebar("all_tasks"));
		expect(latestValue.sidebar).toBeNull();
		renderProvider({
			project: {
				currentProjectId: "first",
				currentProjectAvailability: { status: "unavailable", reason: "missing" },
			},
		});
		expect(latestValue.mainView).toBe("board");
		expect(latestValue.sidebar).toBe("projects");
		act(() => latestValue.toggleSidebar("projects"));
		expect(latestValue.sidebar).toBeNull();
	});

	it("maps a Git view to Board for folder-only projects", () => {
		renderProvider({
			project: {
				currentProjectId: "folder",
				projects: [
					{
						id: "folder",
						name: "Folder",
						path: "/folder",
						folderOnly: true,
						boardRevision: 0,
						taskCounts: { in_progress: 0, review: 0, trash: 0 },
					},
				],
			},
		});
		act(() => latestValue.setMainView("git"));
		expect(latestValue.mainView).toBe("board");
		expect(latestValue.visualMainView).toBe("board");
	});

	it("routes file navigation through the surface seam without going through GitContext", () => {
		renderProvider();

		act(() => {
			latestValue.navigateToFile({ targetView: "files", filePath: "src/app.tsx", lineNumber: 12 });
		});

		expect(latestValue.mainView).toBe("files");
		expect(latestValue.pendingFileNavigation).toEqual({
			targetView: "files",
			filePath: "src/app.tsx",
			lineNumber: 12,
		});
	});

	it.each(["compare", "uncommitted"])("delivers only the last Git request (%s) to a deferred view", (last) => {
		const source = { project: { currentProjectId: "first" }, board: selectedTask("one") };
		renderProvider(source);
		const file = { targetView: "git", filePath: "one.ts" } as const;
		const compare = { targetRef: "topic" };
		act(() => {
			if (last === "compare") {
				latestValue.navigateToFile(file);
				latestValue.openGitCompare(compare);
			} else {
				latestValue.openGitCompare(compare);
				latestValue.navigateToFile(file);
			}
		});

		const onViewReady = vi.fn<(value: SurfaceNavigationContextValue) => void>();
		renderProvider({ ...source, onViewReady });
		expect(onViewReady.mock.calls[0]?.[0]).toMatchObject({
			mainView: "git",
			pendingCompareNavigation: last === "compare" ? compare : null,
			pendingFileNavigation: last === "uncommitted" ? file : null,
		});
	});

	it.each([
		["another task", "first", selectedTask("two")],
		["Home", "first", { selectedTaskId: null, selectedCard: null }],
		["a recreated task", "first", selectedTask("one", 2)],
		["the same task ID in another project", "second", selectedTask("one")],
	] as const)("discards deferred file and compare requests on switching to %s", (_, projectId, board) => {
		const source = { project: { currentProjectId: "first" }, board: selectedTask("one") };
		renderProvider(source);
		act(() => latestValue.navigateToFile({ targetView: "files", filePath: "one.ts" }));
		act(() => latestValue.openGitCompare({ targetRef: "topic" }));
		expect(latestValue.pendingFileNavigation).not.toBeNull();
		expect(latestValue.pendingCompareNavigation).not.toBeNull();

		// Mount the consumer only after selection changes. Even its first effect must see no stale request.
		const onViewReady = vi.fn<(value: SurfaceNavigationContextValue) => void>();
		renderProvider({ project: { currentProjectId: projectId }, board, onViewReady });
		renderProvider({ ...source, onViewReady });
		expect(onViewReady).toHaveBeenCalled();
		for (const [value] of onViewReady.mock.calls) {
			expect(value.pendingFileNavigation).toBeNull();
			expect(value.pendingCompareNavigation).toBeNull();
		}
	});

	it("keeps pending requests through a view round trip and board refresh in the same task", () => {
		const project = { currentProjectId: "first" };
		renderProvider({ project, board: selectedTask("one") });
		const file = { targetView: "files", filePath: "one.ts", lineNumber: 12 } as const;
		const compare = { targetRef: "topic" };
		act(() => {
			latestValue.navigateToFile(file);
			latestValue.openGitCompare(compare);
		});
		renderProvider({ project, board: selectedTask("one") });
		expect(latestValue.pendingCompareNavigation).toEqual(compare);
		act(() => latestValue.clearPendingCompareNavigation());
		act(() => latestValue.setMainView("files"));
		expect(latestValue.pendingCompareNavigation).toBeNull();
		expect(latestValue.pendingFileNavigation).toEqual(file);
		act(() => latestValue.clearPendingFileNavigation());
		expect(latestValue.pendingFileNavigation).toBeNull();
	});

	it("stores the active file search scope for global search overlays", () => {
		renderProvider();

		expect(latestValue.activeFileSearchScope).toEqual({ taskId: null });

		act(() => {
			latestValue.setActiveFileSearchScope({ taskId: "task-1", baseRef: "main" });
		});

		expect(latestValue.activeFileSearchScope).toEqual({ taskId: "task-1", baseRef: "main" });
	});

	it("keeps git history closed when no project is available", () => {
		renderProvider({ project: { hasNoProjects: true } });

		act(() => {
			latestValue.handleToggleGitHistory();
		});

		expect(latestValue.isGitHistoryOpen).toBe(false);
		expect(latestValue.mainView).toBe("board");
	});
});
