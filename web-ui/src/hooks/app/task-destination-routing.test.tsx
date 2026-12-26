import { act, useLayoutEffect, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useDetailTaskNavigation } from "@/hooks/project/use-detail-task-navigation";
import type { ProjectSwitch } from "@/hooks/project/use-project-navigation";
import { BoardContext, type BoardContextValue, useBoardContext } from "@/providers/board-provider";
import { ProjectNavigationContext, type ProjectNavigationContextValue } from "@/providers/project-provider";
import { SurfaceNavigationProvider, useSurfaceNavigationContext } from "@/providers/surface-navigation-provider";
import type { BoardData } from "@/types";
import { buildProjectPathname } from "@/utils/app-utils";
import { isTaskDestinationLoading, type TaskNavigationAction } from "./task-navigation";
import { createTaskNavigationStore } from "./task-navigation-store";
import { useTaskNavigation } from "./use-task-navigation";

function boardFor(createdAt: number): BoardData {
	return {
		columns: [
			{
				id: "review",
				title: "Review",
				cards: [
					{
						id: "local-id",
						title: `Task ${createdAt}`,
						prompt: "Prompt",
						baseRef: "main",
						createdAt,
						updatedAt: createdAt,
					},
				],
			},
		],
	};
}

const sourceBoard = boardFor(1);
const destinationBoard = boardFor(2);
const noBoard = { columns: [] };
const switchToSecond: ProjectSwitch = { projectId: "second", kind: "task-destination" };
const destination: TaskNavigationAction = {
	target: { projectId: "second", taskId: "local-id", taskCreatedAt: 2 },
	source: "all-tasks",
	sidebar: "all_tasks",
};

type Scope = {
	projectId: string;
	requestedProjectId: string;
	boardProjectId: string | null;
	authoritativeBoardProjectId: string | null;
	board: BoardData;
	projectSwitch: ProjectSwitch | null;
	streamPending?: boolean;
};

const initial: Scope = {
	projectId: "first",
	requestedProjectId: "first",
	boardProjectId: "first",
	authoritativeBoardProjectId: "first",
	board: sourceBoard,
	projectSwitch: null,
};

describe("task destination presentation", () => {
	beforeEach(() => {
		vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
		window.history.replaceState({}, "", `${buildProjectPathname("first")}?task=local-id#workspace`);
	});
	afterEach(() => {
		vi.unstubAllGlobals();
		window.history.replaceState({}, "", "/");
	});

	it.each(["cold", "warm", "direct-read-first"])(
		"never commits a wrong-scope detail or home surface while crossing a %s project",
		async (temperature) => {
			const store = createTaskNavigationStore();
			const root = createRoot(document.createElement("div"));
			const commits: string[] = [];
			const loadProject = vi.fn();
			let navigate!: ReturnType<typeof useTaskNavigation>;
			function Route({ scope }: { scope: Scope }) {
				const { selectedCard, pendingTaskDestination } = useBoardContext();
				const surface = useSurfaceNavigationContext();
				const loading = isTaskDestinationLoading(pendingTaskDestination, {
					currentProjectId: scope.projectId,
					authoritativeBoardProjectId: scope.authoritativeBoardProjectId,
					isProjectSwitching: scope.projectId !== scope.requestedProjectId,
					mainView: surface.mainView,
					selectedTask: selectedCard?.card ?? null,
				});
				const route = loading
					? "loading"
					: selectedCard
						? `${surface.mainView}:${selectedCard.card.createdAt}`
						: surface.mainView;
				useLayoutEffect(() => {
					commits.push(`${scope.projectId}:${route}:${surface.sidebar}`);
				}, [scope.projectId, route, surface.sidebar]);
				navigate = useTaskNavigation(store, pendingTaskDestination, {
					enabled: true,
					taskDraftCount: 0,
					projects: [{ id: "first" }, { id: "second" }],
					currentProjectId: scope.projectId,
					navigationProjectId: scope.requestedProjectId,
					boardProjectId: scope.authoritativeBoardProjectId,
					isProjectSwitching: scope.projectId !== scope.requestedProjectId,
					board: scope.board,
					loadTaskProject: loadProject,
					commitTaskDestination: surface.commitTaskDestination,
					focusTaskDestination: () => {},
					openBoard: () => surface.setMainView("board", { showProjects: true }),
				});
				return null;
			}
			function Harness({ scope }: { scope: Scope }) {
				const pending = useSyncExternalStore(store.subscribe, store.getPending, store.getPending);
				const selection = useDetailTaskNavigation({
					board: scope.board,
					boardProjectId: scope.authoritativeBoardProjectId,
					currentProjectId: scope.projectId,
					navigationProjectId: scope.requestedProjectId,
					hasReceivedSnapshot: !scope.streamPending && scope.authoritativeBoardProjectId !== null,
					isProjectMetadataPending: scope.boardProjectId !== scope.projectId,
					isTaskDestinationPending: pending !== null,
				});
				return (
					<ProjectNavigationContext.Provider
						value={
							{
								currentProjectId: scope.projectId,
								projectSwitch: scope.projectSwitch,
							} as ProjectNavigationContextValue
						}
					>
						<BoardContext.Provider value={{ ...selection, pendingTaskDestination: pending } as BoardContextValue}>
							<SurfaceNavigationProvider taskNavigation={store}>
								<Route scope={scope} />
							</SurfaceNavigationProvider>
						</BoardContext.Provider>
					</ProjectNavigationContext.Provider>
				);
			}
			const render = async (scope: Scope) => await act(async () => root.render(<Harness scope={scope} />));
			try {
				await render(initial);
				commits.length = 0;
				await act(async () => {
					navigate(destination);
				});
				expect(loadProject).toHaveBeenCalledExactlyOnceWith(destination, "second");
				await render({ ...initial, requestedProjectId: "second", projectSwitch: switchToSecond });
				// A render may see the new project before the old board has been replaced.
				await render({
					...initial,
					projectId: "second",
					requestedProjectId: "second",
					authoritativeBoardProjectId: null,
					projectSwitch: switchToSecond,
				});
				await render({
					projectId: "second",
					requestedProjectId: "second",
					boardProjectId: temperature === "warm" ? "second" : null,
					authoritativeBoardProjectId: null,
					board: temperature === "warm" ? destinationBoard : noBoard,
					projectSwitch: switchToSecond,
				});
				expect(window.location.pathname).toBe(buildProjectPathname("first"));
				expect(commits).toEqual(["first:loading:all_tasks", "second:loading:all_tasks"]);
				const confirmed: Scope = {
					projectId: "second",
					requestedProjectId: "second",
					boardProjectId: "second",
					authoritativeBoardProjectId: "second",
					board: destinationBoard,
					projectSwitch: switchToSecond,
				};
				if (temperature === "direct-read-first") {
					await render({ ...confirmed, streamPending: true });
					expect(commits.at(-1)).toBe("second:terminal:2:all_tasks");
					expect(window.location.pathname).toBe(buildProjectPathname("second"));
				}
				await render(confirmed);
				expect(commits).toEqual([
					"first:loading:all_tasks",
					"second:loading:all_tasks",
					"second:terminal:2:all_tasks",
				]);
				expect(`${window.location.pathname}${window.location.search}${window.location.hash}`).toBe(
					`${buildProjectPathname("second")}?task=local-id#workspace`,
				);
			} finally {
				act(() => root.unmount());
			}
		},
	);
});
