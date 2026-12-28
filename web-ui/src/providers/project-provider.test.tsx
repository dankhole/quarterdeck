import { QUARTERDECK_RUNTIME_PROTOCOL_VERSION } from "@runtime-contract";
import { act, type ReactNode, type SetStateAction, useCallback, useRef, useState, useSyncExternalStore } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { notifyError } from "@/components/app-toaster";
import { createInitialBoardData } from "@/data/board-data";
import type { TaskNavigationAction } from "@/hooks/app/task-navigation";
import { createTaskNavigationStore } from "@/hooks/app/task-navigation-store";
import { useTaskNavigation } from "@/hooks/app/use-task-navigation";
import type { ProjectBoardSessionsState } from "@/hooks/project/project-sync";
import { clearProjectBoardCache, restoreProjectBoard, stashProjectBoard } from "@/runtime/project-board-cache";
import * as preload from "@/runtime/project-preload-cache";
import * as query from "@/runtime/project-state-query";
import type { RuntimeStateStreamTransportCallbacks } from "@/runtime/runtime-state-stream-transport";
import type { RuntimeProjectStateResponse } from "@/runtime/types";
import { createTestProjectStateResponse, createTestTaskSessionSummary } from "@/test-utils/task-session-factory";
import {
	ProjectProvider,
	useProjectNavigationContext,
	useProjectRuntimeStreamContext,
	useProjectSyncContext,
} from "./project-provider";

let socket: RuntimeStateStreamTransportCallbacks;
vi.mock("@/runtime/runtime-state-stream-transport", () => ({
	startRuntimeStateStreamTransport: (_projectId: string | null, handlers: RuntimeStateStreamTransportCallbacks) => {
		socket = handlers;
		return { acceptCurrentConnection: vi.fn(), switchProject: vi.fn(), dispose: vi.fn() };
	},
}));
vi.mock("@/providers/project-runtime-provider", () => ({
	ProjectRuntimeProvider: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("@/components/app-toaster", () => ({ notifyError: vi.fn(), showAppToast: vi.fn() }));

function projectState(revision: number, createdAt = 2): RuntimeProjectStateResponse {
	const board = createInitialBoardData();
	board.columns
		.find(({ id }) => id === "review")
		?.cards.push({
			id: "shared-id",
			title: "Task",
			prompt: "Prompt",
			baseRef: "main",
			createdAt,
			updatedAt: createdAt,
		});
	return createTestProjectStateResponse({ board, revision, repoPath: "/b" });
}

async function snapshot(currentProjectId: string, projectState: RuntimeProjectStateResponse | null) {
	await act(async () =>
		socket.onMessage({
			type: "snapshot",
			runtimeProtocolVersion: QUARTERDECK_RUNTIME_PROTOCOL_VERSION,
			currentProjectId,
			projectState,
			projectMetadata: null,
			projects: ["a", "b", "c"].map((id) => ({
				id,
				name: id,
				path: `/${id}`,
				boardRevision: 1,
				taskCounts: { in_progress: 0, review: 1, trash: 0 },
			})),
		}),
	);
}

function pendingRead() {
	let resolve!: (value: RuntimeProjectStateResponse) => void;
	const promise = new Promise<RuntimeProjectStateResponse>((done) => {
		resolve = done;
	});
	vi.mocked(query.fetchProjectState).mockReturnValueOnce(promise);
	return async (state: RuntimeProjectStateResponse) => act(async () => resolve(state));
}

describe("task destination hydration", () => {
	let root: Root;
	let navigation: ReturnType<typeof useProjectNavigationContext>;
	let stream: ReturnType<typeof useProjectRuntimeStreamContext>;
	let sync: ReturnType<typeof useProjectSyncContext>;
	let sessions: ProjectBoardSessionsState["sessions"];
	let navigate: ReturnType<typeof useTaskNavigation>;
	const commit = vi.fn();
	const open = async (projectId = "b", source: TaskNavigationAction["source"] = "all-tasks") => {
		await act(async () => {
			navigate({ source, target: { projectId, taskId: "shared-id", taskCreatedAt: 2 }, sidebar: "task_column" });
		});
	};

	beforeEach(async () => {
		vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
		vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
		const initial = { ...projectState(1, 1), repoPath: "/a" };
		const read = vi.spyOn(query, "fetchProjectState").mockResolvedValue(initial);
		const store = createTaskNavigationStore();
		function Route({ board }: Pick<ProjectBoardSessionsState, "board">) {
			navigation = useProjectNavigationContext();
			stream = useProjectRuntimeStreamContext();
			sync = useProjectSyncContext();
			const pending = useSyncExternalStore(store.subscribe, store.getPending);
			navigate = useTaskNavigation(store, pending, {
				enabled: stream.isRuntimeReady && !stream.isRuntimeDisconnected,
				taskDraftCount: 0,
				projects: navigation.projects,
				currentProjectId: navigation.currentProjectId,
				navigationProjectId: navigation.navigationCurrentProjectId,
				boardProjectId: sync.authoritativeBoardProjectId,
				isCurrentProjectUnavailable: navigation.currentProjectAvailability?.status === "unavailable",
				isProjectSwitching: navigation.isProjectSwitching,
				board,
				loadTaskProject: navigation.loadTaskDestinationProject,
				commitTaskDestination: commit,
				focusTaskDestination: vi.fn(),
				openBoard: vi.fn(),
			});
			return null;
		}
		function Harness() {
			const [state, setState] = useState<ProjectBoardSessionsState>({
				board: createInitialBoardData(),
				sessions: {},
			});
			sessions = state.sessions;
			const ref = useRef(state);
			const apply = useCallback((next: SetStateAction<ProjectBoardSessionsState>) => {
				ref.current = typeof next === "function" ? next(ref.current) : next;
				setState(ref.current);
			}, []);
			return (
				<ProjectProvider
					onProjectSwitchStart={vi.fn()}
					cancelTaskNavigation={store.cancel}
					projectBoardSessionsRef={ref}
					setProjectBoardSessions={apply}
				>
					<Route board={state.board} />
				</ProjectProvider>
			);
		}
		root = createRoot(document.createElement("div"));
		await act(async () => root.render(<Harness />));
		expect(read).not.toHaveBeenCalled();
		await snapshot("a", initial);
		expect(read).toHaveBeenCalledExactlyOnceWith("a");
		read.mockClear();
	});

	afterEach(async () => {
		await act(async () => root.unmount());
		vi.useRealTimers();
		vi.restoreAllMocks();
		vi.clearAllMocks();
		vi.unstubAllGlobals();
		clearProjectBoardCache();
	});

	it.each(["all-tasks", "next-waiting-agent", "notification"] as const)(
		"opens %s with a fresh scoped read before the socket snapshot, without a second refresh",
		async (source) => {
			const finish = pendingRead();
			await open("b", source);
			expect(query.fetchProjectState).toHaveBeenCalledExactlyOnceWith(
				"b",
				expect.any(AbortSignal),
				"task-destination",
			);
			expect(commit).not.toHaveBeenCalled();
			await finish(projectState(3));
			expect(stream.hasReceivedSnapshot).toBe(false);
			expect(sync.authoritativeBoardProjectId).toBe("b");
			expect(commit).toHaveBeenCalledExactlyOnceWith(
				expect.objectContaining({ projectId: "b", taskCreatedAt: 2 }),
				expect.objectContaining({ source }),
			);
			await snapshot("b", null);
			await snapshot("b", projectState(2, 1));
			expect(stream.streamedProjectState?.revision).toBe(3);
			expect(sync.getAuthoritativeRevision()).toBe(3);
			await snapshot("b", projectState(4));
			expect(sync.getAuthoritativeRevision()).toBe(4);
			expect(query.fetchProjectState).toHaveBeenCalledOnce();
		},
	);

	it("keeps ordinary workspace switches on their existing snapshot trigger", async () => {
		await act(async () => navigation.handleSelectProject("b"));
		expect(query.fetchProjectState).not.toHaveBeenCalled();
		vi.mocked(query.fetchProjectState).mockResolvedValueOnce(projectState(2));
		await snapshot("b", projectState(2));
		expect(query.fetchProjectState).toHaveBeenCalledExactlyOnceWith("b");
	});

	it("does not confirm a hover preload with an older response or refetch while that read is pending", async () => {
		vi.useFakeTimers();
		vi.spyOn(preload, "consumeProjectPreload").mockReturnValueOnce(projectState(3));
		const finish = pendingRead();
		await open();
		await act(async () => vi.advanceTimersByTimeAsync(2_000));
		expect(query.fetchProjectState).toHaveBeenCalledOnce();
		await finish(projectState(2));
		expect(sync.authoritativeBoardProjectId).toBeNull();
		expect(commit).not.toHaveBeenCalled();
		await snapshot("b", projectState(4, 3));
		expect(sync.authoritativeBoardProjectId).toBe("b");
		expect(commit).not.toHaveBeenCalled();
	});

	it("can display a hover preview without granting it a command revision", async () => {
		vi.spyOn(preload, "consumeProjectPreload").mockReturnValueOnce(projectState(3));
		const send = vi.spyOn(query, "applyProjectBoardCommands").mockRejectedValue(new Error("Unexpected command"));
		pendingRead();
		await open();
		expect(sync.boardProjectId).toBe("b");
		expect(sync.getAuthoritativeRevision()).toBeNull();
		await act(async () => {
			sync.setBoard((board) => ({
				...board,
				columns: board.columns.map((column) => ({
					...column,
					cards: column.cards.map((card) => ({ ...card, title: "Not authorized" })),
				})),
			}));
		});
		expect(send).not.toHaveBeenCalled();
		expect(restoreProjectBoard("b")).toBeNull();
	});

	it.each(["hover", "cache"])("uses the fresh card identity, not a same-revision %s presentation", async (source) => {
		if (source === "hover") vi.spyOn(preload, "consumeProjectPreload").mockReturnValueOnce(projectState(2));
		else {
			stashProjectBoard("b", {
				board: projectState(2).board,
				sessions: {},
				authoritativeRevision: 2,
				projectPath: "/b",
				projectGit: null,
			});
		}
		const finish = pendingRead();
		await open();
		await finish(projectState(2, 3));
		expect(sync.authoritativeBoardProjectId).toBe("b");
		expect(commit).not.toHaveBeenCalled();
	});

	it("checks fresh availability before opening even with a cached board", async () => {
		stashProjectBoard("b", {
			board: projectState(1).board,
			sessions: {},
			authoritativeRevision: 1,
			projectPath: "/b",
			projectGit: null,
		});
		const finish = pendingRead();
		await open();
		expect(sync.isServedFromBoardCache).toBe(true);
		expect(commit).not.toHaveBeenCalled();
		await finish({ ...projectState(1), availability: { status: "unavailable", reason: "not_git_repository" } });
		expect(navigation.currentProjectAvailability?.status).toBe("unavailable");
		expect(commit).not.toHaveBeenCalled();
	});

	it("lets the socket win, ignoring a late lower revision", async () => {
		const finish = pendingRead();
		await open();
		await snapshot("b", projectState(5));
		expect(commit).toHaveBeenCalledOnce();
		await finish(projectState(4, 3));
		expect(sync.getAuthoritativeRevision()).toBe(5);
		expect(query.fetchProjectState).toHaveBeenCalledOnce();
	});

	it("ignores earlier visits to the same project even when their response has a higher revision", async () => {
		const first = pendingRead();
		const second = pendingRead();
		const last = pendingRead();
		await open();
		const firstSignal = vi.mocked(query.fetchProjectState).mock.calls[0]?.[1];
		await open("c");
		const secondSignal = vi.mocked(query.fetchProjectState).mock.calls[1]?.[1];
		await open();
		expect(firstSignal?.aborted).toBe(true);
		expect(secondSignal?.aborted).toBe(true);
		expect(vi.mocked(query.fetchProjectState).mock.calls[2]?.[1]?.aborted).toBe(false);
		await first(projectState(8));
		await second(projectState(7));
		expect(commit).not.toHaveBeenCalled();
		await last(projectState(4));
		expect(sync.getAuthoritativeRevision()).toBe(4);
		expect(commit).toHaveBeenCalledOnce();
	});

	it.each([false, true])("recovers a null socket snapshot even if HTTP hangs (preloaded: %s)", async (warm) => {
		vi.useFakeTimers();
		if (warm) vi.spyOn(preload, "consumeProjectPreload").mockReturnValueOnce(projectState(3));
		const finish = pendingRead();
		vi.mocked(query.fetchProjectState).mockResolvedValueOnce(projectState(5));
		await open();
		const signal = vi.mocked(query.fetchProjectState).mock.calls[0]?.[1];
		await snapshot("b", null);
		expect(signal?.aborted).toBe(true);
		await act(async () => vi.advanceTimersByTimeAsync(1_000));
		expect(commit).toHaveBeenCalledOnce();
		expect(query.fetchProjectState).toHaveBeenCalledTimes(2);
		await finish(projectState(4, 3));
		expect(sync.getAuthoritativeRevision()).toBe(5);
	});

	it("repairs the stream baseline and accepts the next progress-only delta when both initial reads fail", async () => {
		vi.useFakeTimers();
		const summary = createTestTaskSessionSummary({ taskId: "shared-id", updatedAt: 10, state: "running" });
		vi.mocked(query.fetchProjectState)
			.mockRejectedValueOnce(new Error("retry"))
			.mockResolvedValueOnce({ ...projectState(4), sessions: { [summary.taskId]: summary } });
		await open();
		await snapshot("b", null);
		expect(commit).not.toHaveBeenCalled();
		await act(async () => vi.advanceTimersByTimeAsync(1_000));
		expect(commit).toHaveBeenCalledOnce();
		expect(query.fetchProjectState).toHaveBeenCalledTimes(2);
		expect(notifyError).not.toHaveBeenCalled();
		expect(stream.streamedProjectState?.revision).toBe(4);
		expect(sync.authoritativeBoardProjectId).toBe("b");
		const progress = { ...summary, progressMessage: "Working" };
		await act(async () => socket.onMessage({ type: "task_sessions_updated", projectId: "b", summaries: [progress] }));
		expect(stream.streamedProjectState?.sessions[summary.taskId]).toEqual(progress);
		expect(sessions[summary.taskId]).toEqual(progress);
		expect(sync.getAuthoritativeRevision()).toBe(4);
		expect(query.fetchProjectState).toHaveBeenCalledTimes(2);
		expect(commit).toHaveBeenCalledOnce();
	});

	it.each(["recovery", "workspace"])(
		"does not roll back live sessions when a late %s read has the same board revision",
		async (mode) => {
			vi.useFakeTimers();
			const live = createTestTaskSessionSummary({ taskId: "shared-id", updatedAt: 10, progressMessage: "Current" });
			const shell = createTestTaskSessionSummary({ taskId: "__home_terminal__", updatedAt: 12 });
			const removed = createTestTaskSessionSummary({ taskId: "removed", updatedAt: 15 });
			await act(async () => navigation.handleSelectProject("b"));
			const finish = pendingRead();
			if (mode === "recovery") {
				await snapshot("b", null);
				await act(async () => vi.advanceTimersByTimeAsync(1_000));
			}
			await snapshot("b", projectState(4));
			await act(async () =>
				socket.onMessage({ type: "task_sessions_updated", projectId: "b", summaries: [live, shell] }),
			);
			expect(query.fetchProjectState).toHaveBeenCalledOnce();
			await finish({
				...projectState(4),
				sessions: { [live.taskId]: { ...live, progressMessage: "Stale" }, removed },
			});
			expect(stream.streamedProjectState?.sessions).toEqual({ [live.taskId]: live, [shell.taskId]: shell });
			expect(sessions).toEqual(stream.streamedProjectState?.sessions);
		},
	);

	async function startConflict() {
		vi.spyOn(query, "applyProjectBoardCommands").mockRejectedValueOnce(new query.ProjectStateConflictError(2));
		let flush!: ReturnType<typeof sync.flushBoardCommands>;
		await act(async () => {
			sync.setBoard((board) => ({
				...board,
				columns: board.columns.map((column) => ({
					...column,
					cards: column.cards.map((card) => ({ ...card, title: "Edit" })),
				})),
			}));
			flush = sync.flushBoardCommands();
		});
		expect(query.fetchProjectState).toHaveBeenCalledExactlyOnceWith("a");
		return { flush };
	}

	const progress = (text: string) =>
		createTestTaskSessionSummary({ taskId: "shared-id", updatedAt: 10, state: "running", progressMessage: text });
	const sendProgress = (text: string) =>
		act(async () => socket.onMessage({ type: "task_sessions_updated", projectId: "a", summaries: [progress(text)] }));

	it("keeps the conflict floor across progress before and after a failed read and retries stale boards", async () => {
		vi.useFakeTimers();
		let reject!: (error: Error) => void;
		vi.mocked(query.fetchProjectState)
			.mockReturnValueOnce(
				new Promise<RuntimeProjectStateResponse>((_, fail) => {
					reject = fail;
				}),
			)
			.mockResolvedValueOnce({ ...projectState(1, 1), repoPath: "/a" });
		const { flush } = await startConflict();
		await sendProgress("before failure");
		expect(sync.getAuthoritativeRevision()).toBeNull();
		await act(async () => {
			reject(new Error("offline"));
			expect(await flush).toMatchObject({ ok: false });
		});
		await sendProgress("after failure");
		expect(sync.getAuthoritativeRevision()).toBeNull();
		expect(sync.authoritativeBoardProjectId).toBeNull();
		await act(async () => vi.advanceTimersByTimeAsync(1_000));
		expect(query.fetchProjectState).toHaveBeenCalledTimes(2);
		expect(sync.getAuthoritativeRevision()).toBeNull();
		const finish = pendingRead();
		await act(async () => vi.advanceTimersByTimeAsync(2_000));
		await sendProgress("during retry");
		await finish({ ...projectState(2, 1), repoPath: "/a", sessions: { "shared-id": progress("older") } });
		expect(sync.getAuthoritativeRevision()).toBe(2);
		expect(stream.streamedProjectState?.revision).toBe(2);
		expect(sessions["shared-id"]?.progressMessage).toBe("during retry");
	});

	it.each(["none", "delta", "full"])(
		"advances the stream on successful conflict repair with an intervening update: %s",
		async (update) => {
			vi.useFakeTimers();
			const removed = createTestTaskSessionSummary({ taskId: "removed", updatedAt: 1 });
			const initial = { ...projectState(1, 1), repoPath: "/a", sessions: { removed } };
			await snapshot("a", initial);
			const finish = pendingRead();
			const { flush } = await startConflict();
			if (update === "full") {
				await act(async () =>
					socket.onMessage({
						type: "project_state_updated",
						projectId: "a",
						projectState: { ...initial, sessions: {} },
					}),
				);
			}
			if (update !== "none") await sendProgress("live");
			const fromRead = createTestTaskSessionSummary({ taskId: "from-read", updatedAt: 2 });
			await finish({
				...projectState(2, 1),
				repoPath: "/a",
				sessions: {
					"shared-id": progress("http"),
					...(update === "full" ? { removed } : { "from-read": fromRead }),
				},
			});
			expect(await flush).toMatchObject({ ok: false });
			expect(sync.getAuthoritativeRevision()).toBe(2);
			expect(stream.streamedProjectState?.revision).toBe(2);
			expect(sessions["shared-id"]?.progressMessage).toBe(update === "none" ? "http" : "live");
			expect(sessions.removed).toBeUndefined();
			if (update !== "full") expect(sessions["from-read"]).toEqual(fromRead);
			await sendProgress("next delta");
			expect(sessions["shared-id"]?.progressMessage).toBe("next delta");
			expect(stream.streamedProjectState?.sessions).toEqual(sessions);
			expect(query.fetchProjectState).toHaveBeenCalledOnce();
		},
	);

	it("retries below the cache floor and repairs an unusably old live snapshot", async () => {
		vi.useFakeTimers();
		stashProjectBoard("b", {
			board: projectState(5).board,
			sessions: {},
			authoritativeRevision: 5,
			projectPath: "/b",
			projectGit: null,
		});
		vi.mocked(query.fetchProjectState).mockResolvedValueOnce(projectState(4)).mockResolvedValueOnce(projectState(6));
		await act(async () => navigation.handleSelectProject("b"));
		await snapshot("b", projectState(3));
		expect(sync.getAuthoritativeRevision()).toBeNull();
		expect(stream.streamedProjectState?.revision).toBe(3);
		await act(async () => vi.advanceTimersByTimeAsync(1_000));
		expect(sync.getAuthoritativeRevision()).toBe(6);
		expect(stream.streamedProjectState?.revision).toBe(6);
	});

	it("does not open a task when recovery finds an unavailable project", async () => {
		vi.useFakeTimers();
		vi.mocked(query.fetchProjectState)
			.mockRejectedValueOnce(new Error("retry"))
			.mockResolvedValueOnce({
				...projectState(4),
				availability: { status: "unavailable", reason: "not_git_repository" },
			});
		await open();
		await snapshot("b", null);
		await act(async () => vi.advanceTimersByTimeAsync(1_000));
		expect(navigation.currentProjectAvailability?.status).toBe("unavailable");
		expect(commit).not.toHaveBeenCalled();
	});

	it("times out a stuck eager read and leaves recovery to the socket and retries", async () => {
		vi.useFakeTimers();
		const finish = pendingRead();
		vi.mocked(query.fetchProjectState).mockResolvedValueOnce(projectState(4));
		await open();
		const signal = vi.mocked(query.fetchProjectState).mock.calls[0]?.[1];
		await act(async () => vi.advanceTimersByTimeAsync(5_000));
		expect(signal?.aborted).toBe(true);
		await finish(projectState(9));
		expect(sync.authoritativeBoardProjectId).toBeNull();
		await snapshot("b", null);
		await act(async () => vi.advanceTimersByTimeAsync(1_000));
		expect(sync.getAuthoritativeRevision()).toBe(4);
		expect(commit).toHaveBeenCalledOnce();
	});

	it("replaces an equal-revision hover preview even when the switch disconnected before its read settled", async () => {
		vi.spyOn(preload, "consumeProjectPreload").mockReturnValueOnce(projectState(3, 1));
		pendingRead();
		await open();
		expect(sync.getAuthoritativeRevision()).toBeNull();
		await act(async () => socket.onDisconnected("Disconnected"));
		pendingRead(); // Observe the socket apply independently of its normal refresh.
		await snapshot("b", projectState(3, 2));
		expect(sync.getAuthoritativeRevision()).toBe(3);
		expect(commit).not.toHaveBeenCalled();
		await open();
		expect(commit).toHaveBeenCalledOnce();
	});

	it("retires a pending read on disconnect and restores normal refresh on reconnect", async () => {
		const finish = pendingRead();
		await open();
		const signal = vi.mocked(query.fetchProjectState).mock.calls[0]?.[1];
		await act(async () => socket.onDisconnected("Disconnected"));
		expect(signal?.aborted).toBe(true);
		expect(stream.isRuntimeReady).toBe(false);
		vi.mocked(query.fetchProjectState).mockResolvedValueOnce(projectState(4));
		await snapshot("b", projectState(4));
		await finish(projectState(9));
		expect(sync.getAuthoritativeRevision()).toBe(4);
		expect(query.fetchProjectState).toHaveBeenCalledTimes(2);
		expect(commit).not.toHaveBeenCalled();
	});
});
