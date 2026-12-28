// @vitest-environment node

import { describe, expect, it } from "vitest";
import { createInitialBoardData } from "@/data/board-data";
import {
	createInitialRuntimeStateStreamStore,
	mergeProjectSummariesByRevision,
	runtimeStateStreamReducer,
} from "@/runtime/runtime-state-stream-store";
import type {
	RuntimeNotificationTaskCard,
	RuntimeProjectStateResponse,
	RuntimeProjectSummary,
	RuntimeTaskSessionSummary,
} from "@/runtime/types";
import { createTestProjectStateResponse, createTestTaskSessionSummary } from "@/test-utils/task-session-factory";
import type { BoardData } from "@/types";

function createSessionSummary(taskId: string, updatedAt: number): RuntimeTaskSessionSummary {
	return createTestTaskSessionSummary({
		taskId,
		state: "running",
		agentId: "codex",
		sessionLaunchPath: "/tmp/project-a",
		startedAt: updatedAt - 10,
		updatedAt,
		lastOutputAt: updatedAt,
		lastHookAt: updatedAt,
	});
}

function createProjectState(
	revision: number,
	sessions: Record<string, RuntimeTaskSessionSummary>,
	boardTaskIds: readonly string[] = Object.keys(sessions),
): RuntimeProjectStateResponse {
	return createTestProjectStateResponse({
		board: createBoardWithTasks(boardTaskIds),
		sessions,
		revision,
	});
}

function createBoardWithTasks(taskIds: readonly string[]): BoardData {
	const board = createInitialBoardData();
	const now = 1;
	return {
		...board,
		columns: board.columns.map((column) =>
			column.id === "in_progress"
				? {
						...column,
						cards: taskIds.map((taskId) => ({
							id: taskId,
							title: null,
							prompt: `Prompt for ${taskId}`,
							baseRef: "main",
							createdAt: now,
							updatedAt: now,
						})),
					}
				: column,
		),
	};
}

describe("Inbox notification cards", () => {
	const summary = createSessionSummary("shared", 100);
	function project(id: string): RuntimeProjectSummary {
		return {
			id,
			path: `/tmp/${id}`,
			name: id,
			boardRevision: 1,
			taskCounts: { in_progress: 1, review: 0, trash: 0 },
		};
	}
	function card(taskId: string, title: string): RuntimeNotificationTaskCard {
		return { taskId, title, createdAt: 1, promptPreview: "Prompt", columnId: "in_progress" };
	}

	it("seeds card baselines by project and applies cards under the same revision fence as summaries", () => {
		const snapshot = {
			type: "snapshot" as const,
			payload: {
				type: "snapshot" as const,
				currentProjectId: "a",
				projects: [project("a"), project("b")],
				projectState: null,
				projectMetadata: null,
				notificationSummariesByProject: { a: [summary], b: [summary] },
				notificationCardsByProject: { a: [card("shared", "A")], b: [card("shared", "B")] },
				notificationRevisionsByProject: { a: 3, b: 1 },
			},
		};
		const initial = runtimeStateStreamReducer(createInitialRuntimeStateStreamStore("a"), snapshot);
		const stale = runtimeStateStreamReducer(initial, {
			type: "task_notification",
			projectId: "a",
			notificationRevision: 2,
			summaries: [],
			cards: [card("shared", "stale")],
		});
		expect(stale).toBe(initial);
		const delta = runtimeStateStreamReducer(stale, {
			type: "task_notification",
			projectId: "a",
			notificationRevision: 4,
			summaries: [createSessionSummary("extra", 101)],
			cards: [card("shared", "Edited"), card("extra", "Extra")],
		});
		expect(delta.notificationMemory.projects.a?.cards).toEqual({
			shared: card("shared", "Edited"),
			extra: card("extra", "Extra"),
		});
		expect(delta.notificationMemory.projects.b?.cards?.shared?.title).toBe("B");
		const lateSnapshot = runtimeStateStreamReducer(delta, snapshot);
		expect(lateSnapshot.notificationMemory.projects.a).toBe(delta.notificationMemory.projects.a);
		const replaced = runtimeStateStreamReducer(delta, {
			type: "task_notification",
			projectId: "a",
			notificationRevision: 5,
			summaries: [summary],
			replace: true,
		});
		expect(replaced.notificationMemory.projects.a?.cards).toEqual({ shared: card("shared", "Edited") });
		const removed = runtimeStateStreamReducer(replaced, {
			type: "task_notification",
			projectId: "a",
			notificationRevision: 6,
			summaries: [],
			removedTaskIds: ["shared"],
		});
		expect(removed.notificationMemory.projects.a).toBeUndefined();
		expect(removed.notificationMemory.projects.b).toBe(initial.notificationMemory.projects.b);
		const emptyCards = runtimeStateStreamReducer(replaced, {
			type: "task_notification",
			projectId: "a",
			notificationRevision: 6,
			summaries: [summary],
			cards: [],
			replace: true,
		});
		expect(emptyCards.notificationMemory.projects.a?.cards).toEqual({});
	});

	it("applies a mixed snapshot without overwriting newer projects or losing empty project fences", () => {
		const snapshot = {
			type: "snapshot" as const,
			currentProjectId: null,
			projects: [project("a"), project("b"), project("c")],
			projectState: null,
			projectMetadata: null,
		};
		const initial = runtimeStateStreamReducer(createInitialRuntimeStateStreamStore(null), {
			type: "snapshot",
			payload: {
				...snapshot,
				notificationSummariesByProject: { a: [summary], b: [summary] },
				notificationRevisionsByProject: { a: 5, b: 1 },
			},
		});
		const next = runtimeStateStreamReducer(initial, {
			type: "snapshot",
			payload: {
				...snapshot,
				notificationSummariesByProject: { c: [summary] },
				notificationRevisionsByProject: { a: 4, b: 2, c: 1 },
			},
		});
		expect(next.notificationMemory.projects.a).toBe(initial.notificationMemory.projects.a);
		expect(next.notificationMemory.projects.b).toBeUndefined();
		expect(initial.notificationMemory.projects.b?.sessions.shared).toBe(summary);
		expect(next.notificationMemory.projects.c?.sessions.shared).toBe(summary);
		expect(next.notificationMemory.revisionsByProject).toEqual({ a: 5, b: 2, c: 1 });
		expect(initial.notificationMemory.revisionsByProject).toEqual({ a: 5, b: 1 });
	});

	it("keeps versioned cards and removals when a stale hover-preloaded board becomes visible", () => {
		const live = runtimeStateStreamReducer(createInitialRuntimeStateStreamStore("b"), {
			type: "task_notification",
			projectId: "a",
			notificationRevision: 5,
			summaries: [summary],
			cards: [card("shared", "New title")],
		});
		const openHoverPreload = {
			type: "requested_project_changed" as const,
			requestedProjectId: "a",
			preloadedProjectState: createProjectState(3, { shared: summary }),
		};
		const preloaded = runtimeStateStreamReducer(live, openHoverPreload);
		expect(preloaded.projectState?.board.columns.find(({ id }) => id === "in_progress")?.cards[0]?.title).toBeNull();
		expect(preloaded.notificationMemory).toBe(live.notificationMemory);
		const olderSnapshot = runtimeStateStreamReducer(preloaded, {
			type: "snapshot",
			payload: {
				type: "snapshot",
				currentProjectId: "a",
				projects: [project("a")],
				projectState: createProjectState(2, { shared: summary }),
				projectMetadata: null,
				notificationSummariesByProject: { a: [summary] },
				notificationRevisionsByProject: { a: 5 },
			},
		});
		expect(olderSnapshot.hasLiveProjectState).toBe(false);
		expect(olderSnapshot.notificationMemory.projects.a?.cards?.shared?.title).toBe("New title");
		const removed = runtimeStateStreamReducer(live, {
			type: "task_notification",
			projectId: "a",
			notificationRevision: 6,
			summaries: [],
			removedTaskIds: ["shared"],
		});
		expect(runtimeStateStreamReducer(removed, openHoverPreload).notificationMemory.projects.a).toBeUndefined();
	});

	it("applies inactive-project pin changes in revision order and drops tombstoned cards even when included in the payload", () => {
		const state = runtimeStateStreamReducer(createInitialRuntimeStateStreamStore("other-project"), {
			type: "task_notification",
			projectId: "a",
			notificationRevision: 1,
			summaries: [summary],
			cards: [card("shared", "Before rename"), card("old", "Old")],
		});
		const update = {
			type: "task_notification" as const,
			projectId: "a",
			notificationRevision: 3,
			summaries: [],
			cards: [{ ...card("shared", "Renamed"), pinned: true }, card("new", "New")],
		};
		const pinned = runtimeStateStreamReducer(state, update);
		expect(pinned.notificationMemory.projects.a?.cards).toEqual({
			shared: { ...card("shared", "Renamed"), pinned: true },
			old: card("old", "Old"),
			new: card("new", "New"),
		});
		expect(pinned.notificationMemory.projects.a?.sessions).toBe(state.notificationMemory.projects.a?.sessions);
		expect(pinned.notificationMemory.revisionsByProject.a).toBe(3);
		expect(
			runtimeStateStreamReducer(pinned, { ...update, notificationRevision: 2, cards: [card("shared", "Stale")] }),
		).toBe(pinned);
		const replaced = runtimeStateStreamReducer(pinned, {
			...update,
			notificationRevision: 4,
			summaries: [summary],
			cards: [card("shared", "Renamed"), card("new", "New")],
			replace: true,
			removedTaskIds: ["new"],
		});
		expect(replaced.notificationMemory.projects.a?.cards).toEqual({ shared: card("shared", "Renamed") });
	});

	it("refreshes titles and removes absent cards when the active project's authoritative board applies, without replacing notification sessions", () => {
		const initial = runtimeStateStreamReducer(createInitialRuntimeStateStreamStore("a"), {
			type: "task_notification",
			projectId: "a",
			notificationRevision: 6,
			summaries: [summary],
			cards: [card("shared", "Old"), card("removed", "Removed")],
		});
		const draft = createProjectState(3, { shared: createSessionSummary("shared", 200) });
		const board = {
			columns: draft.board.columns.map((column) => ({
				...column,
				cards: column.cards.map((item) => ({
					...item,
					title: "Renamed",
					pinned: true,
					prompt: `  Multiline\n  prompt ${"x".repeat(210)}`,
				})),
			})),
		};
		const action = { type: "project_state_updated" as const, projectId: "a", projectState: { ...draft, board } };
		expect(runtimeStateStreamReducer(initial, { ...action, projectId: "b" })).toBe(initial);
		const result = runtimeStateStreamReducer(initial, action);
		const cards = result.notificationMemory.projects.a?.cards;
		expect(cards?.shared).toMatchObject({
			title: "Renamed",
			pinned: true,
			promptPreview: expect.stringMatching(/^Multiline prompt /),
		});
		expect(cards?.shared?.promptPreview).toHaveLength(200);
		expect(cards?.removed).toBeUndefined();
		expect(result.notificationMemory.projects.a?.sessions.shared).toBe(summary);
		expect(result.notificationMemory.revisionsByProject.a).toBe(6);
	});
});

describe("runtimeStateStreamReducer", () => {
	it("seeds preloaded project state and notification memory on requested project change", () => {
		const preloadedSession = createSessionSummary("task-1", 200);
		const preloadedProjectState = createProjectState(3, {
			"task-1": preloadedSession,
		});
		const initialState = createInitialRuntimeStateStreamStore(null);

		const nextState = runtimeStateStreamReducer(initialState, {
			type: "requested_project_changed",
			preloadedProjectState,
			requestedProjectId: "project-a",
		});

		expect(nextState.currentProjectId).toBe("project-a");
		expect(nextState.projectState?.sessions["task-1"]?.updatedAt).toBe(200);
		expect(nextState.notificationMemory.projects["project-a"]?.sessions["task-1"]?.updatedAt).toBe(200);
		expect(nextState.hasReceivedSnapshot).toBe(true);
		expect(nextState.hasLiveProjectState).toBe(false);
		expect(nextState.isRuntimeReady).toBe(false);
	});

	it("keeps the runtime ready across cold or preloaded switches, but only trusts a fresh destination board", () => {
		const snapshot = (projectId: string, revision: number, cards: string[]) => ({
			type: "snapshot" as const,
			payload: {
				type: "snapshot" as const,
				currentProjectId: projectId,
				projects: [],
				projectMetadata: null,
				projectState: createProjectState(revision, {}, cards),
			},
		});
		const ready = runtimeStateStreamReducer(createInitialRuntimeStateStreamStore(null), snapshot("first", 5, []));
		expect(ready).toMatchObject({ isRuntimeReady: true, hasLiveProjectState: true });
		const cold = runtimeStateStreamReducer(ready, {
			type: "requested_project_changed",
			requestedProjectId: "second",
			preloadedProjectState: null,
		});
		expect(cold).toMatchObject({ isRuntimeReady: true, hasLiveProjectState: false, hasReceivedSnapshot: false });
		const preloaded = runtimeStateStreamReducer(ready, {
			type: "requested_project_changed",
			requestedProjectId: "second",
			preloadedProjectState: createProjectState(2, {}, ["deleted-task"]),
		});
		expect(preloaded).toMatchObject({ isRuntimeReady: true, hasLiveProjectState: false, hasReceivedSnapshot: true });
		expect(preloaded.projectState?.board.columns.flatMap(({ cards }) => cards.map(({ id }) => id))).toEqual([
			"deleted-task",
		]);
		const olderSnapshot = runtimeStateStreamReducer(preloaded, snapshot("second", 1, []));
		expect(olderSnapshot.hasLiveProjectState).toBe(false);
		const fresh = runtimeStateStreamReducer(olderSnapshot, snapshot("second", 3, []));
		expect(fresh).toMatchObject({ isRuntimeReady: true, hasLiveProjectState: true });
		expect(fresh.projectState?.board.columns.flatMap(({ cards }) => cards)).toEqual([]);
		const disconnected = runtimeStateStreamReducer(fresh, { type: "stream_disconnected", message: "Disconnected" });
		expect(disconnected).toMatchObject({
			isRuntimeReady: false,
			hasLiveProjectState: false,
			isRuntimeDisconnected: true,
		});
	});

	it("admits a recovery only for the current project, generation and compatible connection", () => {
		const project = {
			id: "a",
			name: "A",
			path: "/a",
			boardRevision: 3,
			taskCounts: { in_progress: 0, review: 1, trash: 0 },
		};
		const snapshot = {
			type: "snapshot" as const,
			payload: {
				type: "snapshot" as const,
				currentProjectId: project.id,
				projects: [project],
				projectState: null,
				projectMetadata: null,
			},
		};
		const missing = runtimeStateStreamReducer(createInitialRuntimeStateStreamStore(project.id), snapshot);
		const read = {
			type: "project_state_recovered" as const,
			projectId: project.id,
			connectionEpoch: missing.connectionEpoch,
			fullStateEpoch: missing.fullStateEpoch,
			minimumRevision: 0,
			baseline: null,
			projectState: createProjectState(3, {}),
		};
		expect(runtimeStateStreamReducer(missing, { ...read, projectId: "b" })).toBe(missing);
		expect(runtimeStateStreamReducer(missing, { ...read, projectState: createProjectState(2, {}) })).toBe(missing);
		expect(runtimeStateStreamReducer(missing, { type: "stream_action", streamGeneration: 9, action: read })).toBe(
			missing,
		);
		const offline = runtimeStateStreamReducer(missing, { type: "stream_disconnected", message: "offline" });
		expect(runtimeStateStreamReducer(offline, { ...read, connectionEpoch: offline.connectionEpoch })).toBe(offline);
		const reconnected = runtimeStateStreamReducer(offline, snapshot);
		expect(runtimeStateStreamReducer(reconnected, read)).toBe(reconnected);
		expect(
			runtimeStateStreamReducer(reconnected, { ...read, connectionEpoch: reconnected.connectionEpoch }),
		).toMatchObject({
			hasLiveProjectState: true,
			projectState: read.projectState,
		});
	});

	it.each([4, 5])("keeps the live session set when the eager read returns revision %i", (revision) => {
		const boardTaskIds = ["task"];
		const project = {
			id: "second",
			path: "/tmp/project-a",
			name: "Second",
			boardRevision: 5,
			taskCounts: { in_progress: 1, review: 0, trash: 0 },
		};
		const ready = { ...createInitialRuntimeStateStreamStore("first"), isRuntimeReady: true, projects: [project] };
		const pending = runtimeStateStreamReducer(ready, {
			type: "stream_generation_changed",
			streamGeneration: 1,
			requestedProjectId: "second",
			preloadedProjectState: null,
			refreshDestination: true,
		});
		const homeShell = createSessionSummary("__home_terminal__", 200);
		const live = runtimeStateStreamReducer(pending, {
			type: "snapshot",
			payload: {
				type: "snapshot",
				currentProjectId: "second",
				projects: [project],
				projectMetadata: null,
				projectState: createProjectState(5, { [homeShell.taskId]: homeShell }, boardTaskIds),
			},
		});
		const incoming = createProjectState(revision, { task: createSessionSummary("task", 100) }, boardTaskIds);
		const finishRead = (projectState: RuntimeProjectStateResponse) =>
			runtimeStateStreamReducer(live, { type: "destination_refresh_finished", projectId: "second", projectState });
		const settled = finishRead(incoming);
		expect(settled.destinationRefresh).toBe("settled");
		expect(settled.projectState).toBe(live.projectState);
		const newerBoard = finishRead({
			...incoming,
			revision: 6,
			git: { currentBranch: null, defaultBranch: null, branches: [] },
		});
		expect(newerBoard.projectState?.revision).toBe(6);
		expect(newerBoard.projectState?.git).toEqual(live.projectState?.git);
		const withNewerLocation = finishRead({ ...incoming, repoPath: "/new", metadataRevision: 2 });
		expect(withNewerLocation.projectState).toMatchObject({ revision: 5, repoPath: "/new", metadataRevision: 2 });
		expect(withNewerLocation.projectState?.sessions).toEqual({ [homeShell.taskId]: homeShell });
	});

	it("keeps newer preloaded sessions when the initial snapshot replays older data", () => {
		const preloadedProjectState = createProjectState(3, {
			"task-1": createSessionSummary("task-1", 200),
		});
		const preloadedState = runtimeStateStreamReducer(createInitialRuntimeStateStreamStore("project-a"), {
			type: "requested_project_changed",
			preloadedProjectState,
			requestedProjectId: "project-a",
		});

		const nextState = runtimeStateStreamReducer(preloadedState, {
			type: "snapshot",
			payload: {
				type: "snapshot",
				currentProjectId: "project-a",
				projects: [
					{
						id: "project-a",
						path: "/tmp/project-a",
						name: "Project A",
						boardRevision: 0,
						taskCounts: { in_progress: 1, review: 0, trash: 0 },
					},
				],
				projectState: createProjectState(3, {
					"task-1": createSessionSummary("task-1", 100),
				}),
				projectMetadata: null,
			},
		});

		expect(nextState.projectState?.sessions["task-1"]?.updatedAt).toBe(200);
		expect(nextState.notificationMemory.projects["project-a"]?.sessions["task-1"]?.updatedAt).toBe(200);
	});

	it("never reconciles same-shaped task sessions across project snapshots", () => {
		const projectAState = runtimeStateStreamReducer(createInitialRuntimeStateStreamStore("project-a"), {
			type: "snapshot",
			payload: {
				type: "snapshot",
				currentProjectId: "project-a",
				projects: [],
				projectState: createProjectState(3, {
					"shared-task-id": createSessionSummary("shared-task-id", 500),
				}),
				projectMetadata: null,
			},
		});
		const projectBState = runtimeStateStreamReducer(projectAState, {
			type: "snapshot",
			payload: {
				type: "snapshot",
				currentProjectId: "project-b",
				projects: [],
				projectState: createProjectState(1, {
					"shared-task-id": createSessionSummary("shared-task-id", 100),
				}),
				projectMetadata: null,
			},
		});

		expect(projectBState.currentProjectId).toBe("project-b");
		expect(projectBState.projectState?.sessions["shared-task-id"]?.updatedAt).toBe(100);
	});

	it("keeps newer current sessions when a project-state update replays older data", () => {
		const currentState = runtimeStateStreamReducer(createInitialRuntimeStateStreamStore("project-a"), {
			type: "requested_project_changed",
			preloadedProjectState: createProjectState(3, {
				"task-1": createSessionSummary("task-1", 200),
			}),
			requestedProjectId: "project-a",
		});

		const nextState = runtimeStateStreamReducer(currentState, {
			type: "project_state_updated",
			projectId: "project-a",
			projectState: createProjectState(3, {
				"task-1": createSessionSummary("task-1", 100),
			}),
		});

		expect(nextState.projectState?.sessions["task-1"]?.updatedAt).toBe(200);
		expect(nextState.notificationMemory.projects["project-a"]?.sessions["task-1"]?.updatedAt).toBe(200);
	});

	it("drops stale tasks missing from a later authoritative project snapshot", () => {
		const preloadedProjectState = createProjectState(3, {
			"task-1": createSessionSummary("task-1", 200),
			"task-2": createSessionSummary("task-2", 150),
		});
		const preloadedState = runtimeStateStreamReducer(createInitialRuntimeStateStreamStore("project-a"), {
			type: "requested_project_changed",
			preloadedProjectState,
			requestedProjectId: "project-a",
		});

		const nextState = runtimeStateStreamReducer(preloadedState, {
			type: "snapshot",
			payload: {
				type: "snapshot",
				currentProjectId: "project-a",
				projects: [
					{
						id: "project-a",
						path: "/tmp/project-a",
						name: "Project A",
						boardRevision: 0,
						taskCounts: { in_progress: 1, review: 0, trash: 0 },
					},
				],
				projectState: createProjectState(4, {
					"task-1": createSessionSummary("task-1", 100),
				}),
				projectMetadata: null,
			},
		});

		expect(nextState.projectState?.sessions["task-1"]?.updatedAt).toBe(200);
		expect(nextState.projectState?.sessions["task-2"]).toBeUndefined();
	});

	it("merges later task-session deltas and keeps notification memory monotonic", () => {
		const snapshotState = runtimeStateStreamReducer(createInitialRuntimeStateStreamStore("project-a"), {
			type: "snapshot",
			payload: {
				type: "snapshot",
				currentProjectId: "project-a",
				projects: [
					{
						id: "project-a",
						path: "/tmp/project-a",
						name: "Project A",
						boardRevision: 0,
						taskCounts: { in_progress: 1, review: 0, trash: 0 },
					},
				],
				projectState: createProjectState(1, {
					"task-1": createSessionSummary("task-1", 100),
				}),
				projectMetadata: null,
			},
		});

		const withDelta = runtimeStateStreamReducer(snapshotState, {
			type: "task_sessions_updated",
			projectId: "project-a",
			summaries: [createSessionSummary("task-1", 250)],
		});
		const withInitialNotification = runtimeStateStreamReducer(withDelta, {
			type: "task_notification",
			projectId: "project-a",
			notificationRevision: 1,
			summaries: [createSessionSummary("task-1", 200)],
		});
		const withOlderNotification = runtimeStateStreamReducer(withInitialNotification, {
			type: "task_notification",
			projectId: "project-a",
			notificationRevision: 2,
			summaries: [createSessionSummary("task-1", 150)],
		});

		expect(withDelta.projectState?.sessions["task-1"]?.updatedAt).toBe(250);
		expect(withInitialNotification.notificationMemory.projects["project-a"]?.sessions["task-1"]?.updatedAt).toBe(200);
		expect(withOlderNotification.notificationMemory.projects["project-a"]?.sessions["task-1"]?.updatedAt).toBe(200);

		const withNewerNotification = runtimeStateStreamReducer(withOlderNotification, {
			type: "task_notification",
			projectId: "project-a",
			notificationRevision: 3,
			summaries: [createSessionSummary("task-1", 300)],
		});

		expect(withNewerNotification.notificationMemory.projects["project-a"]?.sessions["task-1"]?.updatedAt).toBe(300);
	});

	it("seeds cross-project notification memory from the initial snapshot", () => {
		const nextState = runtimeStateStreamReducer(createInitialRuntimeStateStreamStore("project-a"), {
			type: "snapshot",
			payload: {
				type: "snapshot",
				currentProjectId: "project-a",
				projects: [
					{
						id: "project-a",
						path: "/tmp/project-a",
						name: "Project A",
						boardRevision: 0,
						taskCounts: { in_progress: 1, review: 0, trash: 0 },
					},
					{
						id: "project-b",
						path: "/tmp/project-b",
						name: "Project B",
						boardRevision: 0,
						taskCounts: { in_progress: 1, review: 0, trash: 0 },
					},
				],
				projectState: createProjectState(1, {
					"task-1": createSessionSummary("task-1", 100),
				}),
				projectMetadata: null,
				notificationSummariesByProject: {
					"project-b": [createSessionSummary("task-2", 150)],
				},
			},
		});

		expect(nextState.notificationMemory.projects["project-a"]?.sessions["task-1"]?.updatedAt).toBe(100);
		expect(nextState.notificationMemory.projects["project-b"]?.sessions["task-2"]?.updatedAt).toBe(150);
	});

	it("replaces project notification buckets from authoritative snapshots", () => {
		const snapshotState = runtimeStateStreamReducer(createInitialRuntimeStateStreamStore("project-a"), {
			type: "snapshot",
			payload: {
				type: "snapshot",
				currentProjectId: "project-a",
				projects: [
					{
						id: "project-a",
						path: "/tmp/project-a",
						name: "Project A",
						boardRevision: 0,
						taskCounts: { in_progress: 0, review: 0, trash: 0 },
					},
					{
						id: "project-b",
						path: "/tmp/project-b",
						name: "Project B",
						boardRevision: 0,
						taskCounts: { in_progress: 0, review: 0, trash: 0 },
					},
				],
				projectState: createProjectState(1, {}),
				projectMetadata: null,
			},
		});
		const withStaleNotification = runtimeStateStreamReducer(snapshotState, {
			type: "task_notification",
			projectId: "project-b",
			notificationRevision: 1,
			summaries: [createSessionSummary("stale-task", 100)],
		});

		const nextState = runtimeStateStreamReducer(withStaleNotification, {
			type: "snapshot",
			payload: {
				type: "snapshot",
				currentProjectId: "project-a",
				projects: [
					{
						id: "project-a",
						path: "/tmp/project-a",
						name: "Project A",
						boardRevision: 0,
						taskCounts: { in_progress: 0, review: 0, trash: 0 },
					},
					{
						id: "project-b",
						path: "/tmp/project-b",
						name: "Project B",
						boardRevision: 0,
						taskCounts: { in_progress: 1, review: 0, trash: 0 },
					},
				],
				projectState: createProjectState(2, {}),
				projectMetadata: null,
				notificationSummariesByProject: {
					"project-b": [createSessionSummary("live-task", 200)],
				},
				notificationRevisionsByProject: {
					"project-b": 2,
				},
			},
		});

		expect(nextState.notificationMemory.projects["project-b"]?.sessions["live-task"]?.updatedAt).toBe(200);
		expect(nextState.notificationMemory.projects["project-b"]?.sessions["stale-task"]).toBeUndefined();
	});

	it("clears stale active-project notifications through the notification projection owner", () => {
		const withStaleNotification = runtimeStateStreamReducer(createInitialRuntimeStateStreamStore("project-a"), {
			type: "task_notification",
			projectId: "project-a",
			notificationRevision: 1,
			summaries: [createSessionSummary("orphan-task", 100)],
		});

		const nextState = runtimeStateStreamReducer(withStaleNotification, {
			type: "task_notification",
			projectId: "project-a",
			notificationRevision: 2,
			summaries: [],
			replace: true,
		});

		expect(nextState.notificationMemory.projects["project-a"]).toBeUndefined();
	});

	it("removes notification tasks from live tombstone deltas", () => {
		const withNotification = runtimeStateStreamReducer(createInitialRuntimeStateStreamStore("project-a"), {
			type: "task_notification",
			projectId: "project-a",
			notificationRevision: 1,
			summaries: [createSessionSummary("task-1", 100)],
		});

		const nextState = runtimeStateStreamReducer(withNotification, {
			type: "task_notification",
			projectId: "project-a",
			notificationRevision: 2,
			summaries: [],
			removedTaskIds: ["task-1"],
		});

		expect(nextState.notificationMemory.projects["project-a"]).toBeUndefined();
	});

	it("replaces notification buckets from authoritative notification deltas", () => {
		const withNotification = runtimeStateStreamReducer(createInitialRuntimeStateStreamStore("project-a"), {
			type: "task_notification",
			projectId: "project-a",
			notificationRevision: 1,
			summaries: [createSessionSummary("stale-task", 100)],
		});

		const replaced = runtimeStateStreamReducer(withNotification, {
			type: "task_notification",
			projectId: "project-a",
			notificationRevision: 2,
			summaries: [createSessionSummary("live-task", 200)],
			replace: true,
		});

		expect(replaced.notificationMemory.projects["project-a"]?.sessions["live-task"]?.updatedAt).toBe(200);
		expect(replaced.notificationMemory.projects["project-a"]?.sessions["stale-task"]).toBeUndefined();

		const cleared = runtimeStateStreamReducer(replaced, {
			type: "task_notification",
			projectId: "project-a",
			notificationRevision: 3,
			summaries: [],
			replace: true,
		});

		expect(cleared.notificationMemory.projects["project-a"]).toBeUndefined();
	});

	it("prunes notification state for removed projects on projects_updated", () => {
		const snapshotState = runtimeStateStreamReducer(createInitialRuntimeStateStreamStore("project-a"), {
			type: "snapshot",
			payload: {
				type: "snapshot",
				currentProjectId: "project-a",
				projects: [
					{
						id: "project-a",
						path: "/tmp/project-a",
						name: "Project A",
						boardRevision: 0,
						taskCounts: { in_progress: 1, review: 0, trash: 0 },
					},
					{
						id: "project-b",
						path: "/tmp/project-b",
						name: "Project B",
						boardRevision: 0,
						taskCounts: { in_progress: 1, review: 0, trash: 0 },
					},
				],
				projectState: createProjectState(1, {
					"task-1": createSessionSummary("task-1", 100),
				}),
				projectMetadata: null,
			},
		});

		const withOtherProjectNotification = runtimeStateStreamReducer(snapshotState, {
			type: "task_notification",
			projectId: "project-b",
			notificationRevision: 1,
			summaries: [createSessionSummary("task-2", 150)],
		});

		const nextState = runtimeStateStreamReducer(withOtherProjectNotification, {
			type: "projects_updated",
			payload: {
				type: "projects_updated",
				currentProjectId: "project-a",
				projects: [
					{
						id: "project-a",
						path: "/tmp/project-a",
						name: "Project A",
						boardRevision: 0,
						taskCounts: { in_progress: 1, review: 0, trash: 0 },
					},
				],
			},
			nextProjectId: "project-a",
		});

		expect(nextState.notificationMemory.projects["project-a"]?.sessions["task-1"]?.updatedAt).toBe(100);
		expect(nextState.notificationMemory.projects["project-b"]).toBeUndefined();
	});

	it("pairs project pills with the board revision included in a snapshot", () => {
		const nextState = runtimeStateStreamReducer(createInitialRuntimeStateStreamStore("project-a"), {
			type: "snapshot",
			payload: {
				type: "snapshot",
				currentProjectId: "project-a",
				projects: [
					{
						id: "project-a",
						path: "/tmp/project-a",
						name: "Project A",
						boardRevision: 1,
						taskCounts: { in_progress: 0, review: 1, trash: 0 },
					},
				],
				projectState: createProjectState(3, {
					"task-1": createSessionSummary("task-1", 100),
				}),
				projectMetadata: null,
			},
		});

		expect(nextState.projects[0]).toMatchObject({
			boardRevision: 3,
			taskCounts: { in_progress: 1, review: 0, trash: 0 },
		});
	});

	it("does not regress pills or board state when stream messages arrive out of order", () => {
		const current = runtimeStateStreamReducer(createInitialRuntimeStateStreamStore("project-a"), {
			type: "snapshot",
			payload: {
				type: "snapshot",
				currentProjectId: "project-a",
				projects: [
					{
						id: "project-a",
						path: "/tmp/project-a",
						name: "Project A",
						boardRevision: 5,
						taskCounts: { in_progress: 1, review: 0, trash: 0 },
					},
				],
				projectState: createProjectState(5, {
					"task-1": createSessionSummary("task-1", 100),
				}),
				projectMetadata: null,
			},
		});
		const afterStaleProjects = runtimeStateStreamReducer(current, {
			type: "projects_updated",
			nextProjectId: "project-a",
			payload: {
				type: "projects_updated",
				currentProjectId: "project-a",
				projects: [
					{
						id: "project-a",
						path: "/tmp/project-a",
						name: "Project A",
						boardRevision: 4,
						taskCounts: { in_progress: 0, review: 1, trash: 0 },
					},
				],
			},
		});
		const afterStaleState = runtimeStateStreamReducer(afterStaleProjects, {
			type: "project_state_updated",
			projectId: "project-a",
			projectState: createProjectState(4, {}),
		});

		expect(afterStaleProjects.projects[0]?.boardRevision).toBe(5);
		expect(afterStaleProjects.projects[0]?.taskCounts.in_progress).toBe(1);
		expect(afterStaleState).toBe(afterStaleProjects);
	});

	it("keeps exact counts for a project after switching away at the same board revision", () => {
		const projectAState = runtimeStateStreamReducer(createInitialRuntimeStateStreamStore("project-a"), {
			type: "snapshot",
			payload: {
				type: "snapshot",
				currentProjectId: "project-a",
				projects: [
					{
						id: "project-a",
						path: "/tmp/project-a",
						name: "Project A",
						boardRevision: 5,
						taskCounts: { in_progress: 1, review: 0, trash: 0 },
					},
				],
				projectState: createProjectState(5, {
					"task-a": createSessionSummary("task-a", 100),
				}),
				projectMetadata: null,
			},
		});
		const switching = runtimeStateStreamReducer(projectAState, {
			type: "requested_project_changed",
			requestedProjectId: "project-b",
			preloadedProjectState: null,
		});
		expect(switching.currentProjectId).toBe("project-b");

		const projectBState = runtimeStateStreamReducer(switching, {
			type: "snapshot",
			payload: {
				type: "snapshot",
				currentProjectId: "project-b",
				projects: [
					{
						id: "project-a",
						path: "/tmp/project-a-renamed",
						name: "Project A Renamed",
						boardRevision: 5,
						taskCounts: { in_progress: 0, review: 1, trash: 0 },
					},
					{
						id: "project-b",
						path: "/tmp/project-b",
						name: "Project B",
						boardRevision: 2,
						taskCounts: { in_progress: 0, review: 0, trash: 0 },
					},
				],
				projectState: createProjectState(2, {}),
				projectMetadata: null,
			},
		});

		expect(projectBState.projects.find((project) => project.id === "project-a")).toMatchObject({
			path: "/tmp/project-a-renamed",
			name: "Project A Renamed",
			boardRevision: 5,
			taskCounts: { in_progress: 1, review: 0, trash: 0 },
		});
	});

	it("allows an unproven same-revision project summary to self-heal", () => {
		const fallbackState = runtimeStateStreamReducer(createInitialRuntimeStateStreamStore("project-a"), {
			type: "projects_updated",
			payload: {
				type: "projects_updated",
				currentProjectId: "project-a",
				projects: [
					{
						id: "project-a",
						path: "/tmp/project-a",
						name: "Project A",
						boardRevision: 0,
						taskCounts: { in_progress: 0, review: 0, trash: 0 },
					},
				],
			},
			nextProjectId: "project-a",
		});
		const recovered = runtimeStateStreamReducer(fallbackState, {
			type: "projects_updated",
			payload: {
				type: "projects_updated",
				currentProjectId: "project-a",
				projects: [
					{
						id: "project-a",
						path: "/tmp/project-a",
						name: "Project A",
						boardRevision: 0,
						taskCounts: { in_progress: 0, review: 2, trash: 0 },
					},
				],
			},
			nextProjectId: "project-a",
		});

		expect(recovered.projects[0]?.taskCounts.review).toBe(2);
	});

	it("rejects every action delivered by an obsolete stream generation", () => {
		const current = runtimeStateStreamReducer(createInitialRuntimeStateStreamStore("project-a"), {
			type: "stream_generation_changed",
			streamGeneration: 2,
			requestedProjectId: "project-a",
			preloadedProjectState: null,
		});
		const stale = runtimeStateStreamReducer(current, {
			type: "stream_action",
			streamGeneration: 1,
			action: {
				type: "task_title_updated",
				projectId: "project-a",
				taskId: "task-a",
				title: "Stale title",
			},
		});

		expect(stale).toBe(current);
	});

	it("rejects project-scoped actions that do not match the active project", () => {
		const current = createInitialRuntimeStateStreamStore("project-b");
		const stale = runtimeStateStreamReducer(current, {
			type: "task_base_ref_updated",
			projectId: "project-a",
			taskId: "shared-task-id",
			baseRef: "stale-base",
		});

		expect(stale).toBe(current);
	});

	it("ignores stale notification replacements and resets ordering on reconnect", () => {
		const current = runtimeStateStreamReducer(createInitialRuntimeStateStreamStore("project-a"), {
			type: "task_notification",
			projectId: "project-a",
			notificationRevision: 5,
			summaries: [createSessionSummary("new-task", 500)],
		});
		const stale = runtimeStateStreamReducer(current, {
			type: "task_notification",
			projectId: "project-a",
			notificationRevision: 4,
			summaries: [createSessionSummary("stale-task", 400)],
			replace: true,
		});
		expect(stale).toBe(current);

		const reconnected = runtimeStateStreamReducer(stale, { type: "stream_connected" });
		const newRuntimeBaseline = runtimeStateStreamReducer(reconnected, {
			type: "task_notification",
			projectId: "project-a",
			notificationRevision: 1,
			summaries: [],
			replace: true,
		});
		expect(newRuntimeBaseline.notificationMemory.projects["project-a"]).toBeUndefined();
	});
});

describe("project location ordering", () => {
	const project: RuntimeProjectSummary = {
		id: "project-a",
		name: "Old",
		path: "/old",
		boardRevision: 8,
		metadataRevision: 1,
		taskCounts: { in_progress: 2, review: 0, trash: 0 },
	};
	const moved: RuntimeProjectSummary = {
		...project,
		name: "New",
		path: "/new",
		boardRevision: 7,
		metadataRevision: 2,
	};

	it("accepts new names and paths while preserving newer board counts", () => {
		const merged = mergeProjectSummariesByRevision(
			[project],
			[{ ...moved, taskCounts: { in_progress: 1, review: 0, trash: 0 } }],
		);
		expect(merged[0]).toMatchObject({
			name: "New",
			path: "/new",
			metadataRevision: 2,
			boardRevision: 8,
			taskCounts: project.taskCounts,
		});
		expect(mergeProjectSummariesByRevision(merged, [{ ...project, boardRevision: 9 }])[0]).toMatchObject({
			name: "New",
			path: "/new",
			metadataRevision: 2,
			boardRevision: 9,
		});
	});

	it("applies management responses to existing identities and retains the board when unavailable", () => {
		const oldState = createTestProjectStateResponse({ revision: 8, metadataRevision: 1, repoPath: "/old" });
		const state = {
			...createInitialRuntimeStateStreamStore("project-a"),
			projects: [project],
			projectState: oldState,
		};
		const next = runtimeStateStreamReducer(state, {
			type: "project_management_updated",
			project: { ...moved, availability: { status: "unavailable", reason: "missing" } },
		});
		expect(next.projectState).toMatchObject({
			repoPath: "/new",
			metadataRevision: 2,
			revision: 8,
			availability: { status: "unavailable" },
		});
		expect(next.projectState?.board).toBe(oldState.board);
		const removed = runtimeStateStreamReducer(next, {
			type: "project_management_updated",
			project: { ...moved, id: "removed" },
		});
		expect(removed).toBe(next);
	});

	it("keeps a known unavailable folder closed to previews and equal-revision destination reads", () => {
		const unavailable = { status: "unavailable", reason: "missing" } as const;
		const initial = {
			...createInitialRuntimeStateStreamStore(null),
			isRuntimeReady: true,
			projects: [{ ...project, availability: unavailable }],
		};
		const available = createTestProjectStateResponse({
			revision: 8,
			metadataRevision: 1,
			availability: { status: "available" },
		});
		const preview = runtimeStateStreamReducer(initial, {
			type: "stream_generation_changed",
			streamGeneration: 1,
			refreshDestination: true,
			requestedProjectId: project.id,
			preloadedProjectState: { ...available, metadataRevision: 2 },
		});
		expect(preview.projects[0]?.availability).toEqual(unavailable);
		const read = runtimeStateStreamReducer(preview, {
			type: "destination_refresh_finished",
			projectId: project.id,
			projectState: available,
		});
		expect(read.projectState?.availability).toEqual(unavailable);
		expect(read.projects[0]?.availability).toEqual(unavailable);
	});

	it("fences old-path states, snapshots, and Git metadata after a location response", () => {
		const oldState = createTestProjectStateResponse({ revision: 8, metadataRevision: 1, repoPath: "/old" });
		const initial = {
			...createInitialRuntimeStateStreamStore("project-a"),
			projects: [moved],
			projectState: { ...oldState, repoPath: "/new", metadataRevision: 2 },
		};
		const state = runtimeStateStreamReducer(initial, {
			type: "project_state_updated",
			projectId: "project-a",
			projectState: { ...oldState, revision: 9 },
		});
		expect(state.projectState).toMatchObject({ repoPath: "/new", revision: 9, metadataRevision: 2 });
		const snapshot = runtimeStateStreamReducer(state, {
			type: "snapshot",
			payload: {
				type: "snapshot",
				currentProjectId: "project-a",
				projects: [project],
				projectState: oldState,
				projectMetadata: {
					metadataRevision: 1,
					homeGitSummary: null,
					homeGitStateVersion: 5,
					homeStashCount: 0,
					taskWorktrees: [],
				},
			},
		});
		expect(snapshot.projectState).toMatchObject({ repoPath: "/new", revision: 9, metadataRevision: 2 });
		expect(snapshot.projects[0]?.path).toBe("/new");
		expect(snapshot.projectMetadata).toBeNull();
		const lateMetadata = runtimeStateStreamReducer(snapshot, {
			type: "project_metadata_updated",
			projectId: "project-a",
			projectMetadata: {
				metadataRevision: 1,
				homeGitSummary: null,
				homeGitStateVersion: 6,
				homeStashCount: 0,
				taskWorktrees: [],
			},
		});
		expect(lateMetadata).toBe(snapshot);
	});
});

describe("cached project metadata across switches", () => {
	const projectA: RuntimeProjectSummary = {
		id: "project-a",
		name: "Project A",
		path: "/project-a",
		boardRevision: 3,
		metadataRevision: 1,
		taskCounts: { in_progress: 0, review: 0, trash: 0 },
	};
	const projectB: RuntimeProjectSummary = {
		id: "project-b",
		name: "Project B",
		path: "/project-b",
		boardRevision: 1,
		metadataRevision: 1,
		taskCounts: { in_progress: 0, review: 0, trash: 0 },
	};

	function createGitSummary(changedFiles: number) {
		return {
			currentBranch: "main",
			upstreamBranch: "origin/main",
			changedFiles,
			additions: changedFiles,
			deletions: 0,
			aheadCount: 0,
			behindCount: 0,
		};
	}

	it("serves last-known metadata when switching back to a project whose state hasn't changed", () => {
		const projectAState = createTestProjectStateResponse({
			revision: 3,
			metadataRevision: 1,
			repoPath: "/project-a",
		});
		const initial = {
			...createInitialRuntimeStateStreamStore("project-a"),
			projects: [projectA, projectB],
			projectState: projectAState,
		};

		const withMetadata = runtimeStateStreamReducer(initial, {
			type: "project_metadata_updated",
			projectId: "project-a",
			projectMetadata: {
				metadataRevision: 1,
				homeGitSummary: createGitSummary(2),
				homeGitStateVersion: 5,
				homeStashCount: 0,
				taskWorktrees: [],
			},
		});
		expect(withMetadata.projectMetadata?.homeGitSummary?.changedFiles).toBe(2);

		const switchedAway = runtimeStateStreamReducer(withMetadata, {
			type: "requested_project_changed",
			requestedProjectId: "project-b",
			preloadedProjectState: null,
		});
		// The target project's own metadata isn't known yet (never cached for
		// project-b), so it correctly shows nothing rather than project-a's data.
		expect(switchedAway.projectMetadata).toBeNull();

		const switchedBack = runtimeStateStreamReducer(switchedAway, {
			type: "requested_project_changed",
			requestedProjectId: "project-a",
			preloadedProjectState: null,
		});
		// Switching back to project-a immediately shows its last-known metadata
		// instead of nulling it out while the server resends the real value.
		expect(switchedBack.projectMetadata?.homeGitSummary?.changedFiles).toBe(2);
	});

	it("does not serve stale cached metadata once the project's revision has advanced", () => {
		const projectAState = createTestProjectStateResponse({
			revision: 3,
			metadataRevision: 1,
			repoPath: "/project-a",
		});
		const initial = {
			...createInitialRuntimeStateStreamStore("project-a"),
			projects: [projectA, projectB],
			projectState: projectAState,
		};

		const withMetadata = runtimeStateStreamReducer(initial, {
			type: "project_metadata_updated",
			projectId: "project-a",
			projectMetadata: {
				metadataRevision: 1,
				homeGitSummary: createGitSummary(2),
				homeGitStateVersion: 5,
				homeStashCount: 0,
				taskWorktrees: [],
			},
		});

		const switchedAway = runtimeStateStreamReducer(withMetadata, {
			type: "requested_project_changed",
			requestedProjectId: "project-b",
			preloadedProjectState: null,
		});

		// project-a relocated/changed while away: its summary now carries a
		// newer metadataRevision than the cached entry describes.
		const relocated = runtimeStateStreamReducer(switchedAway, {
			type: "projects_updated",
			nextProjectId: "project-b",
			payload: {
				type: "projects_updated",
				currentProjectId: "project-b",
				projects: [{ ...projectA, metadataRevision: 2, path: "/project-a-new" }, projectB],
			},
		});

		const switchedBack = runtimeStateStreamReducer(relocated, {
			type: "requested_project_changed",
			requestedProjectId: "project-a",
			preloadedProjectState: null,
		});
		expect(switchedBack.projectMetadata).toBeNull();
	});
});

describe("organization ordering", () => {
	it("does not let stale project lists resurrect removed entries or roll back groups", () => {
		const project = {
			id: "a",
			name: "A",
			path: "/tmp/a",
			boardRevision: 1,
			taskCounts: { in_progress: 0, review: 0, trash: 0 },
		};
		const organization = {
			id: "index",
			revision: 5,
			groups: [{ id: "g", name: "Work" }],
			membership: { a: "g" },
			projectOrder: ["a"],
		};
		const state = { ...createInitialRuntimeStateStreamStore("a"), organization, projects: [project] };
		const result = runtimeStateStreamReducer(state, {
			type: "projects_updated",
			nextProjectId: "a",
			payload: {
				type: "projects_updated",
				currentProjectId: "a",
				organization: { ...organization, revision: 4, groups: [] },
				projects: [
					{ ...project, boardRevision: 2, taskCounts: { in_progress: 2, review: 0, trash: 0 } },
					{ ...project, id: "removed" },
				],
			},
		});
		expect(result.organization).toEqual(organization);
		expect(result.projects.map((item) => item.id)).toEqual(["a"]);
		expect(result.projects[0]?.taskCounts.in_progress).toBe(2);
		const lateReceipt = runtimeStateStreamReducer(result, {
			type: "organization_updated",
			organization: { ...organization, revision: 3 },
		});
		expect(lateReceipt.organization?.revision).toBe(5);
	});
});
