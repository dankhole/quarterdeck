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

function createProjectNavigationContextValue(
	overrides: Partial<ProjectNavigationContextValue> = {},
): ProjectNavigationContextValue {
	return {
		hasNoProjects: false,
		isProjectSwitching: false,
		projectSwitchCount: 0,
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
	}: {
		board?: Partial<BoardContextValue>;
		project?: Partial<ProjectNavigationContextValue>;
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
						</SurfaceNavigationProvider>
					</BoardContext.Provider>
				</ProjectNavigationContext.Provider>,
			);
		});
	}

	it("keeps Inbox + Projects when the project requested at mount is still loading", () => {
		renderProvider({
			project: { currentProjectId: null, navigationCurrentProjectId: "first", isProjectSwitching: true },
		});
		expect(latestValue.mainView).toBe("inbox");
		expect(latestValue.sidebar).toBe("projects");
		renderProvider({
			project: { currentProjectId: "first", navigationCurrentProjectId: "first", isProjectSwitching: false },
		});
		expect(latestValue.mainView).toBe("inbox");
		renderProvider({
			project: {
				currentProjectId: "first",
				navigationCurrentProjectId: "second",
				isProjectSwitching: true,
				projectSwitchCount: 1,
			},
		});
		expect(latestValue.mainView).toBe("board");
	});

	it("does not leave Inbox when the runtime substitutes a registered project for the removed startup URL", () => {
		renderProvider({ project: { currentProjectId: "removed", navigationCurrentProjectId: "removed" } });
		renderProvider({
			project: { currentProjectId: "fallback", navigationCurrentProjectId: "fallback", isProjectSwitching: true },
		});
		expect(latestValue.mainView).toBe("inbox");
		expect(latestValue.sidebar).toBe("projects");
	});

	it("cancels queued task navigation at a surface entry point", () => {
		renderProvider();
		taskNavigation.setPending({
			target: { projectId: "second", taskId: "task", destination: "terminal" },
			source: "inbox",
		});
		act(() => latestValue.setMainView("inbox"));
		expect(taskNavigation.getPending()).toBeNull();
	});

	it("opens git history through the surface seam and switches to the git view", () => {
		renderProvider();

		expect(latestValue.mainView).toBe("inbox");
		expect(latestValue.isGitHistoryOpen).toBe(false);

		act(() => {
			latestValue.handleToggleGitHistory();
		});

		expect(latestValue.isGitHistoryOpen).toBe(true);
		expect(latestValue.mainView).toBe("git");
	});

	it.each(["inbox", "board"] as const)("selects Terminal + Tasks from %s, then goes to Board on deselect", (view) => {
		renderProvider();
		act(() => latestValue.setMainView(view));
		renderProvider({ board: { selectedTaskId: "one" } });
		expect(latestValue.mainView).toBe("terminal");
		expect(latestValue.sidebar).toBe("task_column");
		renderProvider();
		expect(latestValue.mainView).toBe("board");
		expect(latestValue.sidebar).toBe("projects");
	});

	it("Inbox preserves task selection and sidebar, while Board deselects and opens Projects", () => {
		renderProvider();
		const setSelectedTaskId = vi.fn();
		renderProvider({ board: { selectedTaskId: "one", setSelectedTaskId } });
		act(() => latestValue.setMainView("inbox"));
		expect(latestValue.sidebar).toBe("task_column");
		expect(setSelectedTaskId).not.toHaveBeenCalled();
		act(() => latestValue.setMainView("board"));
		expect(latestValue.sidebar).toBe("projects");
		expect(setSelectedTaskId).toHaveBeenCalledExactlyOnceWith(null);
	});

	it("keeps Inbox on deselect but resets view and sidebar when switching projects", () => {
		renderProvider();
		renderProvider({ board: { selectedTaskId: "one" } });
		act(() => latestValue.setMainView("inbox"));
		renderProvider();
		expect(latestValue.mainView).toBe("inbox");
		expect(latestValue.sidebar).toBe("projects");
		renderProvider({ project: { isProjectSwitching: true, projectSwitchCount: 1 } });
		expect(latestValue.mainView).toBe("board");
		expect(latestValue.sidebar).toBe("projects");
	});

	it("keeps Inbox but deselects an unusable task and reopens Projects", () => {
		renderProvider();
		const setSelectedTaskId = vi.fn();
		const board = { selectedTaskId: "one", setSelectedTaskId };
		renderProvider({ board });
		act(() => latestValue.setMainView("inbox"));
		expect(latestValue.sidebar).toBe("task_column");
		renderProvider({ board, project: { currentProjectAvailability: { status: "unavailable", reason: "missing" } } });
		expect(latestValue.mainView).toBe("inbox");
		expect(latestValue.sidebar).toBe("projects");
		expect(setSelectedTaskId).toHaveBeenCalledWith(null);
	});

	it("reopens a collapsed Projects panel on an unavailable project even without a selected task", () => {
		renderProvider({ project: { currentProjectId: "first" } });
		act(() => latestValue.toggleSidebar("projects"));
		expect(latestValue.sidebar).toBeNull();
		renderProvider({
			project: {
				currentProjectId: "first",
				currentProjectAvailability: { status: "unavailable", reason: "missing" },
			},
		});
		expect(latestValue.mainView).toBe("inbox");
		expect(latestValue.sidebar).toBe("projects");
		// Opening Projects is a transition default, not a lock on the panel.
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

	it("opens the explicit Git tab and replaces prior Git navigation and history", () => {
		renderProvider();
		act(() => latestValue.openGitHistory());
		act(() => latestValue.openGitCompare({ targetRef: "old-base" }));
		act(() => latestValue.openTaskGitReview());
		expect(latestValue.mainView).toBe("git");
		expect(latestValue.isGitHistoryOpen).toBe(false);
		expect(latestValue.pendingCompareNavigation).toBeNull();
		expect(latestValue.pendingUncommittedNavigation).toBe(true);
		act(() => latestValue.clearPendingUncommittedNavigation());
		expect(latestValue.pendingUncommittedNavigation).toBe(false);
		act(() => latestValue.openTaskGitReview({ sourceRef: "task", targetRef: "base" }));
		expect(latestValue.pendingCompareNavigation).toEqual({ sourceRef: "task", targetRef: "base" });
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
		expect(latestValue.mainView).toBe("inbox");
	});
});
