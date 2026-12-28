import { applyProjectBoardCommands as reduceBoardCommands } from "@runtime-board-commands";
import type {
	RuntimeProjectBoardCommandBatchEnvelope,
	RuntimeProjectBoardCommandExecutionResult,
} from "@runtime-contract";
import { act, useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createInitialBoardData } from "@/data/board-data";
import { createTaskNavigationStore } from "@/hooks/app/task-navigation-store";
import { useTaskNavigation } from "@/hooks/app/use-task-navigation";
import type { ProjectBoardSessionsState } from "@/hooks/project/project-sync";
import { useProjectSync } from "@/hooks/project/use-project-sync";
import { clearProjectBoardCache, restoreProjectBoard, stashProjectBoard } from "@/runtime/project-board-cache";
import * as preloadCacheModule from "@/runtime/project-preload-cache";
import { ProjectStateConflictError } from "@/runtime/project-state-query";
import type { RuntimeProjectStateResponse, RuntimeTaskSessionSummary } from "@/runtime/types";
import {
	createTestProjectStateResponse,
	createTestTaskHookActivity,
	createTestTaskSessionSummary,
} from "@/test-utils/task-session-factory";
import type { BoardData } from "@/types";

const fetchProjectStateMock = vi.hoisted(() => vi.fn());
const applyProjectBoardCommandsMock = vi.hoisted(() => vi.fn());
const notifyErrorMock = vi.hoisted(() => vi.fn());
const showAppToastMock = vi.hoisted(() => vi.fn());

vi.mock("@/runtime/project-state-query", () => ({
	fetchProjectState: fetchProjectStateMock,
	applyProjectBoardCommands: applyProjectBoardCommandsMock,
	ProjectStateConflictError: class extends Error {
		readonly currentRevision: number;

		constructor(currentRevision: number) {
			super("Project state revision conflict.");
			this.currentRevision = currentRevision;
		}
	},
}));

vi.mock("@/components/app-toaster", () => ({
	notifyError: notifyErrorMock,
	showAppToast: showAppToastMock,
}));

// Spy on the real module (not mocked) so the hover-preload hydration gate can
// be asserted without re-wrapping it on every test (vi.spyOn on an
// already-spied export would nest wrappers across tests).
const setSelectedProjectHydratingSpy = vi.spyOn(preloadCacheModule, "setSelectedProjectHydrating");

function createBoard(taskId: string): BoardData {
	return createBoardInColumn("review", taskId);
}

function createBoardWithPrompt(taskId: string, prompt: string): BoardData {
	const board = createBoard(taskId);
	const card = board.columns.find((column) => column.id === "review")?.cards[0];
	if (!card) {
		throw new Error(`Expected task ${taskId} in the backlog.`);
	}
	return {
		...board,
		columns: board.columns.map((column) =>
			column.id === "review"
				? {
						...column,
						cards: column.cards.map((candidate) =>
							candidate.id === taskId ? { ...candidate, prompt, updatedAt: candidate.updatedAt + 1 } : candidate,
						),
					}
				: column,
		),
	};
}

function createBoardInColumn(columnId: "review" | "in_progress" | "trash", taskId: string): BoardData {
	return {
		columns: [
			{
				id: "review",
				title: "Review",
				cards:
					columnId === "review"
						? [
								{
									id: taskId,
									title: null,
									prompt: `Prompt ${taskId}`,
									baseRef: "main",
									createdAt: 1,
									updatedAt: 1,
								},
							]
						: [],
			},
			{
				id: "in_progress",
				title: "In Progress",
				cards:
					columnId === "in_progress"
						? [
								{
									id: taskId,
									title: null,
									prompt: `Prompt ${taskId}`,
									baseRef: "main",
									createdAt: 1,
									updatedAt: 1,
								},
							]
						: [],
			},
			{
				id: "trash",
				title: "Trash",
				cards:
					columnId === "trash"
						? [
								{
									id: taskId,
									title: null,
									prompt: `Prompt ${taskId}`,
									baseRef: "main",
									createdAt: 1,
									updatedAt: 1,
								},
							]
						: [],
			},
		],
	};
}

function createProjectState(taskId: string, revision: number): RuntimeProjectStateResponse {
	return createTestProjectStateResponse({
		board: createBoard(taskId),
		sessions: {},
		revision,
	});
}

function createSessionSummary(
	taskId: string,
	updatedAt: number,
	finalMessage: string | null,
): RuntimeTaskSessionSummary {
	return createTestTaskSessionSummary({
		taskId,
		state: finalMessage ? "awaiting_review" : "running",
		agentId: "claude",
		sessionLaunchPath: "/tmp/project-a",
		startedAt: updatedAt - 100,
		updatedAt,
		lastOutputAt: updatedAt,
		reviewReason: finalMessage ? "hook" : null,
		exitCode: null,
		lastHookAt: updatedAt,
		latestHookActivity: finalMessage
			? createTestTaskHookActivity({
					activityText: `Final: ${finalMessage}`,
					finalMessage,
					hookEventName: "agent_end",
					source: "hook",
				})
			: null,
	});
}

function createProjectStateWithSessions(
	taskId: string,
	revision: number,
	sessions: Record<string, RuntimeTaskSessionSummary>,
): RuntimeProjectStateResponse {
	return createTestProjectStateResponse({
		...createProjectState(taskId, revision),
		sessions,
	});
}

function createDeferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (reason?: unknown) => void;
	const promise = new Promise<T>((nextResolve, nextReject) => {
		resolve = nextResolve;
		reject = nextReject;
	});
	return { promise, resolve, reject };
}

interface HookSnapshot {
	board: BoardData;
	projectPath: string | null;
	boardProjectId: string | null;
	authoritativeBoardProjectId: string | null;
	sessions: Record<string, RuntimeTaskSessionSummary>;
	isServedFromBoardCache: boolean;
	refreshProjectState: ReturnType<typeof useProjectSync>["refreshProjectState"];
	resetProjectSyncState: (targetProjectId?: string | null) => void;
	setBoard: ReturnType<typeof useProjectSync>["setBoard"];
	submitTaskPromptEdit: ReturnType<typeof useProjectSync>["submitTaskPromptEdit"];
	presentLifecycleBoard: ReturnType<typeof useProjectSync>["presentLifecycleBoard"];
	flushBoardCommands: ReturnType<typeof useProjectSync>["flushBoardCommands"];
	getAuthoritativeRevision: ReturnType<typeof useProjectSync>["getAuthoritativeRevision"];
	applyLifecycleProjectState: ReturnType<typeof useProjectSync>["applyLifecycleProjectState"];
}

function assertSnapshot(snapshot: HookSnapshot | null, message: string): asserts snapshot is HookSnapshot {
	if (snapshot === null) {
		throw new Error(message);
	}
}

function HookHarness({
	currentProjectId = "project-a",
	streamedProjectState,
	hasLiveProjectState = true,
	hasNoProjects = false,
	hasReceivedSnapshot = true,
	isDocumentVisible = false,
	onSnapshot,
}: {
	currentProjectId?: string | null;
	streamedProjectState: RuntimeProjectStateResponse | null;
	hasLiveProjectState?: boolean;
	hasNoProjects?: boolean;
	hasReceivedSnapshot?: boolean;
	isDocumentVisible?: boolean;
	onSnapshot: (snapshot: HookSnapshot) => void;
}): null {
	const [projectBoardSessions, setProjectBoardSessionsState] = useState<ProjectBoardSessionsState>(() => ({
		board: createInitialBoardData(),
		sessions: {},
	}));
	const projectBoardSessionsRef = useRef(projectBoardSessions);
	const { board, sessions } = projectBoardSessions;
	const [recovery, setRecovery] = useState<{ projectId: string; state: RuntimeProjectStateResponse } | null>(null);
	const recoverProjectState = useCallback(
		(projectId: string, state: RuntimeProjectStateResponse, minimumRevision: number) => {
			if (state.revision >= minimumRevision) setRecovery({ projectId, state });
		},
		[],
	);
	const recovered = recovery?.projectId === currentProjectId ? recovery.state : null;

	const setProjectBoardSessions = useCallback(
		(nextState: ProjectBoardSessionsState | ((current: ProjectBoardSessionsState) => ProjectBoardSessionsState)) => {
			const resolved = typeof nextState === "function" ? nextState(projectBoardSessionsRef.current) : nextState;
			projectBoardSessionsRef.current = resolved;
			setProjectBoardSessionsState(resolved);
		},
		[],
	);
	const {
		boardProjectId,
		authoritativeBoardProjectId,
		projectPath,
		refreshProjectState,
		resetProjectSyncState,
		isServedFromBoardCache,
		setBoard,
		submitTaskPromptEdit,
		presentLifecycleBoard,
		flushBoardCommands,
		getAuthoritativeRevision,
		applyLifecycleProjectState,
	} = useProjectSync({
		currentProjectId,
		recoverProjectState,
		streamedProjectState: recovered ?? streamedProjectState,
		hasLiveProjectState: Boolean(recovered) || hasLiveProjectState,
		hasNoProjects,
		hasReceivedSnapshot,
		isDocumentVisible,
		projectBoardSessionsRef,
		setProjectBoardSessions,
	});

	useEffect(() => {
		onSnapshot({
			board,
			projectPath,
			boardProjectId,
			authoritativeBoardProjectId,
			sessions,
			isServedFromBoardCache,
			refreshProjectState,
			resetProjectSyncState,
			setBoard,
			submitTaskPromptEdit,
			presentLifecycleBoard,
			flushBoardCommands,
			getAuthoritativeRevision,
			applyLifecycleProjectState,
		});
	}, [
		applyLifecycleProjectState,
		authoritativeBoardProjectId,
		board,
		boardProjectId,
		projectPath,
		isServedFromBoardCache,
		onSnapshot,
		refreshProjectState,
		resetProjectSyncState,
		setBoard,
		presentLifecycleBoard,
		flushBoardCommands,
		getAuthoritativeRevision,
		sessions,
		submitTaskPromptEdit,
	]);

	return null;
}

describe("useProjectSync", () => {
	let container: HTMLDivElement;
	let root: Root;
	let previousActEnvironment: boolean | undefined;

	beforeEach(() => {
		fetchProjectStateMock.mockReset();
		applyProjectBoardCommandsMock.mockReset();
		notifyErrorMock.mockReset();
		showAppToastMock.mockReset();
		setSelectedProjectHydratingSpy.mockClear();
		previousActEnvironment = (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean })
			.IS_REACT_ACT_ENVIRONMENT;
		(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		clearProjectBoardCache();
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

	it("adopts the runtime's initial project snapshot after mounting without a requested project", async () => {
		const snapshots: HookSnapshot[] = [];
		const onSnapshot = (snapshot: HookSnapshot) => snapshots.push(snapshot);
		stashProjectBoard("project-a", {
			board: createBoard("cached-task"),
			sessions: {},
			authoritativeRevision: 99,
			projectPath: "/cached",
			projectGit: null,
		});
		await act(async () =>
			root.render(
				<HookHarness
					currentProjectId={null}
					streamedProjectState={null}
					hasReceivedSnapshot={false}
					onSnapshot={onSnapshot}
				/>,
			),
		);
		const state = createProjectState("runtime-task", 8);
		await act(async () =>
			root.render(<HookHarness currentProjectId="project-a" streamedProjectState={state} onSnapshot={onSnapshot} />),
		);
		expect(snapshots.at(-1)?.boardProjectId).toBe("project-a");
		expect(snapshots.at(-1)?.projectPath).toBe(state.repoPath);
		expect(snapshots.at(-1)?.getAuthoritativeRevision()).toBe(8);
		expect(snapshots.at(-1)?.board.columns.find((column) => column.id === "review")?.cards[0]?.id).toBe(
			"runtime-task",
		);
		expect(snapshots.at(-1)?.isServedFromBoardCache).toBe(false);
		expect(fetchProjectStateMock).not.toHaveBeenCalled();
	});
	it("adopts the first project after an authoritative empty-project snapshot without an explicit switch", async () => {
		const snapshots: HookSnapshot[] = [];
		const onSnapshot = (snapshot: HookSnapshot) => snapshots.push(snapshot);
		await act(async () =>
			root.render(
				<HookHarness currentProjectId={null} streamedProjectState={null} hasNoProjects onSnapshot={onSnapshot} />,
			),
		);
		expect(snapshots.at(-1)?.boardProjectId).toBeNull();
		await act(async () =>
			root.render(
				<HookHarness
					currentProjectId="project-a"
					streamedProjectState={createProjectState("first-task", 1)}
					onSnapshot={onSnapshot}
				/>,
			),
		);
		expect(snapshots.at(-1)?.boardProjectId).toBe("project-a");
		expect(snapshots.at(-1)?.getAuthoritativeRevision()).toBe(1);
		expect(snapshots.at(-1)?.board.columns.find((column) => column.id === "review")?.cards[0]?.id).toBe("first-task");
	});
	it("does not auto-adopt an older snapshot after an explicit initial project switch", async () => {
		const snapshots: HookSnapshot[] = [];
		const onSnapshot = (snapshot: HookSnapshot) => snapshots.push(snapshot);
		await act(async () =>
			root.render(<HookHarness currentProjectId={null} streamedProjectState={null} onSnapshot={onSnapshot} />),
		);
		await act(async () => snapshots.at(-1)?.resetProjectSyncState("project-b"));
		await act(async () =>
			root.render(
				<HookHarness
					currentProjectId="project-a"
					streamedProjectState={createProjectState("stale-task", 8)}
					onSnapshot={onSnapshot}
				/>,
			),
		);
		expect(snapshots.at(-1)?.boardProjectId).toBeNull();
		expect(snapshots.at(-1)?.getAuthoritativeRevision()).toBeNull();
		await act(async () =>
			root.render(
				<HookHarness
					currentProjectId="project-b"
					streamedProjectState={createProjectState("selected-task", 2)}
					onSnapshot={onSnapshot}
				/>,
			),
		);
		expect(snapshots.at(-1)?.boardProjectId).toBe("project-b");
		expect(snapshots.at(-1)?.board.columns.find((column) => column.id === "review")?.cards[0]?.id).toBe(
			"selected-task",
		);
	});
	it("does not reactivate a cleared initial target from a late snapshot", async () => {
		const snapshots: HookSnapshot[] = [];
		const onSnapshot = (snapshot: HookSnapshot) => snapshots.push(snapshot);
		await act(async () =>
			root.render(<HookHarness currentProjectId={null} streamedProjectState={null} onSnapshot={onSnapshot} />),
		);
		await act(async () => snapshots.at(-1)?.resetProjectSyncState(null));
		await act(async () =>
			root.render(
				<HookHarness
					currentProjectId="project-a"
					streamedProjectState={createProjectState("late-task", 8)}
					onSnapshot={onSnapshot}
				/>,
			),
		);
		expect(snapshots.at(-1)?.boardProjectId).toBeNull();
		expect(snapshots.at(-1)?.getAuthoritativeRevision()).toBeNull();
	});
	it("does not adopt a different project after ownership is established without an explicit reset", async () => {
		const snapshots: HookSnapshot[] = [];
		const onSnapshot = (snapshot: HookSnapshot) => snapshots.push(snapshot);
		await act(async () =>
			root.render(
				<HookHarness streamedProjectState={createProjectState("owned-task", 8)} onSnapshot={onSnapshot} />,
			),
		);
		await act(async () =>
			root.render(
				<HookHarness
					currentProjectId="project-b"
					streamedProjectState={createProjectState("unowned-task", 2)}
					onSnapshot={onSnapshot}
				/>,
			),
		);
		expect(snapshots.at(-1)?.boardProjectId).toBe("project-a");
		expect(snapshots.at(-1)?.board.columns.find((column) => column.id === "review")?.cards[0]?.id).toBe("owned-task");
	});
	it("preserves a same-project location update when an older-path refresh finishes later", async () => {
		const deferred = createDeferred<RuntimeProjectStateResponse>();
		fetchProjectStateMock.mockReturnValue(deferred.promise);
		const snapshots: HookSnapshot[] = [];
		const onSnapshot = (snapshot: HookSnapshot) => {
			snapshots.push(snapshot);
		};
		const initial = { ...createProjectState("saved-task", 8), metadataRevision: 1, repoPath: "/old" };
		await act(async () => {
			root.render(<HookHarness streamedProjectState={initial} onSnapshot={onSnapshot} />);
		});
		let refreshPromise: Promise<void> | undefined;
		await act(async () => {
			refreshPromise = snapshots.at(-1)?.refreshProjectState();
		});
		await act(async () => {
			root.render(
				<HookHarness
					streamedProjectState={{ ...initial, revision: 7, metadataRevision: 2, repoPath: "/new" }}
					onSnapshot={onSnapshot}
				/>,
			);
		});
		expect(snapshots.at(-1)?.projectPath).toBe("/new");
		expect(snapshots.at(-1)?.getAuthoritativeRevision()).toBe(8);
		await act(async () => {
			deferred.resolve({ ...createProjectState("newer-task", 9), metadataRevision: 1, repoPath: "/old" });
			await refreshPromise;
		});
		expect(snapshots.at(-1)?.projectPath).toBe("/new");
		expect(snapshots.at(-1)?.getAuthoritativeRevision()).toBe(9);
	});

	it("retains the current project's board cache across an availability flip at the same path", async () => {
		// Seed the cache as if the user viewed this project earlier in the session.
		stashProjectBoard("project-a", {
			board: createBoard("cached-task"),
			sessions: {},
			authoritativeRevision: 1,
			projectPath: "/tmp/project-a",
			projectGit: null,
			metadataRevision: 1,
			availability: { status: "available" },
		});
		let latestSnapshot: HookSnapshot | null = null;
		const onSnapshot = (snapshot: HookSnapshot) => {
			latestSnapshot = snapshot;
		};
		await act(async () => {
			root.render(
				<HookHarness
					streamedProjectState={{
						...createProjectState("saved-task", 1),
						metadataRevision: 1,
						availability: { status: "available" },
					}}
					onSnapshot={onSnapshot}
				/>,
			);
		});
		await act(async () => {
			root.render(
				<HookHarness
					streamedProjectState={{
						...createProjectState("saved-task", 2),
						metadataRevision: 2,
						availability: { status: "unavailable", reason: "not_git_repository" },
					}}
					onSnapshot={onSnapshot}
				/>,
			);
		});
		assertSnapshot(latestSnapshot, "Expected a hook snapshot after the availability flip.");
		expect(restoreProjectBoard("project-a")).not.toBeNull();
	});

	it("ignores a stale refresh response after the sync state is reset during a project transition", async () => {
		const deferred = createDeferred<RuntimeProjectStateResponse>();
		fetchProjectStateMock.mockReturnValue(deferred.promise);

		let latestSnapshot: HookSnapshot | null = null;
		let refreshPromise: Promise<void> | null = null;

		await act(async () => {
			root.render(
				<HookHarness
					streamedProjectState={createProjectState("persisted-task", 1)}
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
		});

		assertSnapshot(latestSnapshot, "Expected an initial hook snapshot.");
		const initialSnapshot: HookSnapshot = latestSnapshot;
		expect(initialSnapshot.board.columns.find((column) => column.id === "review")?.cards[0]?.id).toBe(
			"persisted-task",
		);
		expect(initialSnapshot.boardProjectId).toBe("project-a");

		await act(async () => {
			refreshPromise = initialSnapshot.refreshProjectState();
		});

		await act(async () => {
			initialSnapshot.resetProjectSyncState();
		});

		await act(async () => {
			deferred.resolve(createProjectState("stale-task", 1));
			await refreshPromise;
		});

		assertSnapshot(latestSnapshot, "Expected a hook snapshot.");
		const snapshot: HookSnapshot = latestSnapshot;
		expect(snapshot.board.columns.find((column) => column.id === "review")?.cards[0]?.id).toBe("persisted-task");
		expect(snapshot.board.columns.find((column) => column.id === "review")?.cards[0]?.id).not.toBe("stale-task");
	});

	it("clears board ownership while an uncached switch target loads", async () => {
		let latestSnapshot: HookSnapshot | null = null;

		await act(async () => {
			root.render(
				<HookHarness
					currentProjectId="project-a"
					streamedProjectState={createProjectState("persisted-task", 1)}
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
		});

		assertSnapshot(latestSnapshot, "Expected an initial hook snapshot.");
		const initialSnapshot: HookSnapshot = latestSnapshot;

		await act(async () => {
			initialSnapshot.resetProjectSyncState("project-b");
		});

		assertSnapshot(latestSnapshot, "Expected an uncached target snapshot.");
		const targetSnapshot: HookSnapshot = latestSnapshot;
		expect(targetSnapshot.board.columns.every((column) => column.cards.length === 0)).toBe(true);
		expect(targetSnapshot.boardProjectId).toBeNull();
		expect(targetSnapshot.isServedFromBoardCache).toBe(false);
	});

	it("keeps board ownership on the latest target across rapid switches and stale snapshots", async () => {
		for (const [projectId, taskId, revision] of [
			["project-b", "cached-b-task", 3],
			["project-c", "cached-c-task", 4],
		] as const) {
			stashProjectBoard(projectId, {
				board: createBoard(taskId),
				sessions: {},
				authoritativeRevision: revision,
				projectPath: `/tmp/${projectId}`,
				projectGit: {
					currentBranch: "main",
					defaultBranch: "main",
					branches: ["main"],
				},
			});
		}

		let latestSnapshot: HookSnapshot | null = null;
		const onSnapshot = (snapshot: HookSnapshot) => {
			latestSnapshot = snapshot;
		};

		await act(async () => {
			root.render(
				<HookHarness
					currentProjectId="project-a"
					streamedProjectState={createProjectState("persisted-task", 1)}
					onSnapshot={onSnapshot}
				/>,
			);
		});

		assertSnapshot(latestSnapshot, "Expected an initial hook snapshot.");
		const initialSnapshot: HookSnapshot = latestSnapshot;
		await act(async () => {
			initialSnapshot.resetProjectSyncState("project-b");
		});

		assertSnapshot(latestSnapshot, "Expected the first cached target snapshot.");
		const firstTargetSnapshot: HookSnapshot = latestSnapshot;
		expect(firstTargetSnapshot.board.columns.find((column) => column.id === "review")?.cards[0]?.id).toBe(
			"cached-b-task",
		);
		expect(firstTargetSnapshot.boardProjectId).toBe("project-b");

		await act(async () => {
			firstTargetSnapshot.resetProjectSyncState("project-c");
		});

		assertSnapshot(latestSnapshot, "Expected the latest cached target snapshot.");
		const latestTargetSnapshot: HookSnapshot = latestSnapshot;
		expect(latestTargetSnapshot.board.columns.find((column) => column.id === "review")?.cards[0]?.id).toBe(
			"cached-c-task",
		);
		expect(latestTargetSnapshot.boardProjectId).toBe("project-c");

		await act(async () => {
			root.render(
				<HookHarness
					currentProjectId="project-b"
					streamedProjectState={createProjectState("stale-b-task", 4)}
					onSnapshot={onSnapshot}
				/>,
			);
		});

		assertSnapshot(latestSnapshot, "Expected stale project B state to be ignored.");
		const staleSnapshot: HookSnapshot = latestSnapshot;
		expect(staleSnapshot.board.columns.find((column) => column.id === "review")?.cards[0]?.id).toBe("cached-c-task");
		expect(staleSnapshot.boardProjectId).toBe("project-c");

		await act(async () => {
			root.render(
				<HookHarness
					currentProjectId="project-c"
					streamedProjectState={{
						...createProjectState("authoritative-c-task", 4),
						repoPath: "/tmp/project-c",
						statePath: "/tmp/project-c/.quarterdeck",
					}}
					onSnapshot={onSnapshot}
				/>,
			);
		});

		assertSnapshot(latestSnapshot, "Expected the project C authoritative handoff.");
		const authoritativeSnapshot: HookSnapshot = latestSnapshot;
		expect(authoritativeSnapshot.board.columns.find((column) => column.id === "review")?.cards[0]?.id).toBe(
			"authoritative-c-task",
		);
		expect(authoritativeSnapshot.boardProjectId).toBe("project-c");
		expect(authoritativeSnapshot.isServedFromBoardCache).toBe(false);
	});

	it("replaces a restored cached board with the first live board, even at the same revision", async () => {
		stashProjectBoard("project-b", {
			board: createBoard("cached-task"),
			sessions: {},
			authoritativeRevision: 3,
			projectPath: "/tmp/project-b",
			projectGit: {
				currentBranch: "main",
				defaultBranch: "main",
				branches: ["main"],
			},
		});

		let latestSnapshot: HookSnapshot | null = null;

		await act(async () => {
			root.render(
				<HookHarness
					currentProjectId="project-a"
					streamedProjectState={createProjectState("persisted-task", 1)}
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
		});

		assertSnapshot(latestSnapshot, "Expected an initial hook snapshot.");
		const initialSnapshot: HookSnapshot = latestSnapshot;

		await act(async () => {
			initialSnapshot.resetProjectSyncState("project-b");
		});

		assertSnapshot(latestSnapshot, "Expected a cached hook snapshot.");
		const cachedSnapshot: HookSnapshot = latestSnapshot;
		expect(cachedSnapshot.board.columns.find((column) => column.id === "review")?.cards[0]?.id).toBe("cached-task");
		expect(cachedSnapshot.boardProjectId).toBe("project-b");
		expect(cachedSnapshot.isServedFromBoardCache).toBe(true);

		await act(async () => {
			root.render(
				<HookHarness
					currentProjectId="project-b"
					streamedProjectState={{
						...createProjectState("authoritative-task", 3),
						repoPath: "/tmp/project-b",
						statePath: "/tmp/project-b/.quarterdeck",
					}}
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
		});

		assertSnapshot(latestSnapshot, "Expected an authoritative hook snapshot.");
		const authoritativeSnapshot: HookSnapshot = latestSnapshot;
		expect(authoritativeSnapshot.board.columns.find((column) => column.id === "review")?.cards[0]?.id).toBe(
			"authoritative-task",
		);
		expect(authoritativeSnapshot.boardProjectId).toBe("project-b");
		expect(authoritativeSnapshot.isServedFromBoardCache).toBe(false);
	});

	it("keeps a restored cached board stable when only same-revision session data changes", async () => {
		stashProjectBoard("project-b", {
			board: createBoardInColumn("in_progress", "task-1"),
			sessions: {
				"task-1": createSessionSummary("task-1", 1000, null),
			},
			authoritativeRevision: 3,
			projectPath: "/tmp/project-b",
			projectGit: {
				currentBranch: "main",
				defaultBranch: "main",
				branches: ["main"],
			},
		});

		let latestSnapshot: HookSnapshot | null = null;

		await act(async () => {
			root.render(
				<HookHarness
					currentProjectId="project-a"
					streamedProjectState={createProjectState("persisted-task", 1)}
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
		});

		assertSnapshot(latestSnapshot, "Expected an initial hook snapshot.");
		const initialSnapshot: HookSnapshot = latestSnapshot;

		await act(async () => {
			initialSnapshot.resetProjectSyncState("project-b");
		});

		assertSnapshot(latestSnapshot, "Expected a cached hook snapshot.");
		const cachedSnapshot: HookSnapshot = latestSnapshot;
		expect(cachedSnapshot.board.columns.find((column) => column.id === "in_progress")?.cards[0]?.id).toBe("task-1");

		await act(async () => {
			root.render(
				<HookHarness
					currentProjectId="project-b"
					streamedProjectState={{
						...createProjectState("task-1", 3),
						repoPath: "/tmp/project-b",
						statePath: "/tmp/project-b/.quarterdeck",
						board: createBoardInColumn("in_progress", "task-1"),
						sessions: {
							"task-1": createSessionSummary("task-1", 2000, "Ready for review"),
						},
					}}
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
		});

		assertSnapshot(latestSnapshot, "Expected an authoritative hook snapshot.");
		const authoritativeSnapshot: HookSnapshot = latestSnapshot;
		expect(authoritativeSnapshot.board.columns.find((column) => column.id === "in_progress")?.cards[0]?.id).toBe(
			"task-1",
		);
		expect(authoritativeSnapshot.board.columns.find((column) => column.id === "review")?.cards).toHaveLength(0);
	});

	it("ignores streamed project state for the previous project after a switch reset targets a new project", async () => {
		stashProjectBoard("project-b", {
			board: createBoard("cached-task"),
			sessions: {},
			authoritativeRevision: 2,
			projectPath: "/tmp/project-b",
			projectGit: {
				currentBranch: "main",
				defaultBranch: "main",
				branches: ["main"],
			},
		});

		let latestSnapshot: HookSnapshot | null = null;

		await act(async () => {
			root.render(
				<HookHarness
					currentProjectId="project-a"
					streamedProjectState={createProjectState("persisted-task", 1)}
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
		});

		assertSnapshot(latestSnapshot, "Expected an initial hook snapshot.");
		const initialSnapshot: HookSnapshot = latestSnapshot;

		await act(async () => {
			initialSnapshot.resetProjectSyncState("project-b");
		});

		await act(async () => {
			root.render(
				<HookHarness
					currentProjectId="project-a"
					streamedProjectState={createProjectState("stale-project-a-task", 2)}
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
		});

		assertSnapshot(latestSnapshot, "Expected a cached hook snapshot after stale rerender.");
		const snapshot: HookSnapshot = latestSnapshot;
		expect(snapshot.board.columns.find((column) => column.id === "review")?.cards[0]?.id).toBe("cached-task");
		expect(snapshot.board.columns.find((column) => column.id === "review")?.cards[0]?.id).not.toBe(
			"stale-project-a-task",
		);
	});

	it("clears task sessions missing from refreshed authoritative project state", async () => {
		const existingSummary = createSessionSummary("task-1", 1000, "All done");
		fetchProjectStateMock.mockResolvedValue(createProjectState("persisted-task", 2));

		let latestSnapshot: HookSnapshot | null = null;

		await act(async () => {
			root.render(
				<HookHarness
					streamedProjectState={createProjectStateWithSessions("persisted-task", 1, {
						"task-1": existingSummary,
					})}
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
		});

		assertSnapshot(latestSnapshot, "Expected an initial hook snapshot.");
		const initialSnapshot: HookSnapshot = latestSnapshot;
		expect(initialSnapshot.sessions["task-1"]?.latestHookActivity?.finalMessage).toBe("All done");

		await act(async () => {
			await initialSnapshot.refreshProjectState();
		});

		assertSnapshot(latestSnapshot, "Expected a hook snapshot after refresh.");
		const refreshedSnapshot: HookSnapshot = latestSnapshot;
		expect(refreshedSnapshot.sessions["task-1"]).toBeUndefined();
	});

	it("drops cached-restore session entries once authoritative project state arrives without them", async () => {
		stashProjectBoard("project-b", {
			board: createBoard("cached-task"),
			sessions: {
				"task-1": createSessionSummary("task-1", 1000, "Cached review"),
			},
			authoritativeRevision: 3,
			projectPath: "/tmp/project-b",
			projectGit: {
				currentBranch: "main",
				defaultBranch: "main",
				branches: ["main"],
			},
		});

		let latestSnapshot: HookSnapshot | null = null;

		await act(async () => {
			root.render(
				<HookHarness
					currentProjectId="project-a"
					streamedProjectState={createProjectState("persisted-task", 1)}
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
		});

		assertSnapshot(latestSnapshot, "Expected an initial hook snapshot.");
		const initialSnapshot: HookSnapshot = latestSnapshot;

		await act(async () => {
			initialSnapshot.resetProjectSyncState("project-b");
		});

		assertSnapshot(latestSnapshot, "Expected a cached hook snapshot.");
		const cachedSnapshot: HookSnapshot = latestSnapshot;
		expect(cachedSnapshot.sessions["task-1"]?.latestHookActivity?.finalMessage).toBe("Cached review");

		await act(async () => {
			root.render(
				<HookHarness
					currentProjectId="project-b"
					streamedProjectState={{
						...createProjectState("authoritative-task", 3),
						repoPath: "/tmp/project-b",
						statePath: "/tmp/project-b/.quarterdeck",
					}}
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
		});

		assertSnapshot(latestSnapshot, "Expected an authoritative hook snapshot.");
		const authoritativeSnapshot: HookSnapshot = latestSnapshot;
		expect(authoritativeSnapshot.sessions["task-1"]).toBeUndefined();
	});

	it("keeps session reconciliation monotonic without overriding the newer runtime board", async () => {
		const newerReviewSummary = createSessionSummary("task-1", 2000, "Ready for review");
		const staleRunningSummary = createSessionSummary("task-1", 1000, null);

		let latestSnapshot: HookSnapshot | null = null;

		await act(async () => {
			root.render(
				<HookHarness
					streamedProjectState={{
						...createProjectStateWithSessions("task-1", 1, {
							"task-1": newerReviewSummary,
						}),
						board: createBoardInColumn("review", "task-1"),
					}}
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
		});

		assertSnapshot(latestSnapshot, "Expected an initial hook snapshot.");
		const initialSnapshot: HookSnapshot = latestSnapshot;
		expect(initialSnapshot.sessions["task-1"]?.updatedAt).toBe(2000);
		expect(initialSnapshot.sessions["task-1"]?.state).toBe("awaiting_review");
		expect(initialSnapshot.board.columns.find((column) => column.id === "review")?.cards[0]?.id).toBe("task-1");

		await act(async () => {
			root.render(
				<HookHarness
					streamedProjectState={{
						...createProjectStateWithSessions("task-1", 2, {
							"task-1": staleRunningSummary,
						}),
						board: createBoardInColumn("in_progress", "task-1"),
					}}
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
		});

		assertSnapshot(latestSnapshot, "Expected a hook snapshot after rerender.");
		const rerenderedSnapshot: HookSnapshot = latestSnapshot;
		expect(rerenderedSnapshot.sessions["task-1"]?.updatedAt).toBe(2000);
		expect(rerenderedSnapshot.sessions["task-1"]?.state).toBe("awaiting_review");
		expect(rerenderedSnapshot.board.columns.find((column) => column.id === "in_progress")?.cards[0]?.id).toBe(
			"task-1",
		);
		expect(rerenderedSnapshot.board.columns.find((column) => column.id === "review")?.cards).toHaveLength(0);
	});

	it("does not refresh project state before the initial runtime snapshot resolves", async () => {
		let latestSnapshot: HookSnapshot | null = null;

		await act(async () => {
			root.render(
				<HookHarness
					streamedProjectState={null}
					hasReceivedSnapshot={false}
					isDocumentVisible={true}
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
		});

		expect(fetchProjectStateMock).not.toHaveBeenCalled();
		expect(latestSnapshot).not.toBeNull();
	});

	it("retries project state refresh with bounded backoff until the project hydrates, notifying only once per retry series", async () => {
		vi.useFakeTimers();
		try {
			const hydrated = createProjectState("recovered-task", 5);
			fetchProjectStateMock
				.mockRejectedValueOnce(new Error("boom"))
				.mockRejectedValueOnce(new Error("boom again"))
				.mockResolvedValueOnce(hydrated);
			let latestSnapshot: HookSnapshot | null = null;

			await act(async () => {
				root.render(
					<HookHarness
						streamedProjectState={null}
						hasReceivedSnapshot={true}
						isDocumentVisible={true}
						onSnapshot={(snapshot) => {
							latestSnapshot = snapshot;
						}}
					/>,
				);
			});
			expect(fetchProjectStateMock).not.toHaveBeenCalled();

			// First attempt at the 1s initial backoff delay.
			await act(async () => {
				await vi.advanceTimersByTimeAsync(1_000);
			});
			expect(fetchProjectStateMock).toHaveBeenCalledTimes(1);
			expect(notifyErrorMock).toHaveBeenCalledTimes(1);

			// Second attempt at the doubled 2s delay; the one-shot failure notice
			// must not repeat for a second failure in the same retry series.
			await act(async () => {
				await vi.advanceTimersByTimeAsync(2_000);
			});
			expect(fetchProjectStateMock).toHaveBeenCalledTimes(2);
			expect(notifyErrorMock).toHaveBeenCalledTimes(1);

			// Third attempt at the next doubled delay (4s) succeeds and hydrates.
			await act(async () => {
				await vi.advanceTimersByTimeAsync(4_000);
			});
			expect(fetchProjectStateMock).toHaveBeenCalledTimes(3);
			assertSnapshot(latestSnapshot, "Expected a hydrated snapshot.");
			const hydratedSnapshot: HookSnapshot = latestSnapshot;
			expect(hydratedSnapshot.boardProjectId).toBe("project-a");
			expect(hydratedSnapshot.board.columns.find((column) => column.id === "review")?.cards[0]?.id).toBe(
				"recovered-task",
			);
			expect(notifyErrorMock).toHaveBeenCalledTimes(1);
			// Hydrating clears the hover-preload gate for this project.
			expect(setSelectedProjectHydratingSpy).toHaveBeenLastCalledWith(null);
		} finally {
			vi.useRealTimers();
		}
	});

	it.each(["missing board", "hover preload"])(
		"opens a pending task once request-fenced getState recovers a %s",
		async (mode) => {
			vi.useFakeTimers();
			try {
				const projectId = "project-a";
				const taskId = "recovered-task";
				const projects = [{ id: projectId }];
				const preload = mode === "hover preload" ? createProjectState(taskId, 2) : null;
				const accepted = createProjectState(taskId, 4);
				const store = createTaskNavigationStore();
				const commitTaskDestination = vi.fn();
				if (preload) fetchProjectStateMock.mockResolvedValueOnce(createProjectState("older-task", 1));
				else fetchProjectStateMock.mockRejectedValueOnce(new Error("Temporary failure"));
				fetchProjectStateMock.mockResolvedValueOnce(accepted);
				function PendingNavigation({ snapshot }: { snapshot: HookSnapshot }) {
					const pending = useSyncExternalStore(store.subscribe, store.getPending, store.getPending);
					useTaskNavigation(store, pending, {
						enabled: true,
						taskDraftCount: 0,
						projects,
						currentProjectId: projectId,
						navigationProjectId: projectId,
						isProjectSwitching: false,
						boardProjectId: snapshot.authoritativeBoardProjectId,
						board: snapshot.board,
						loadTaskProject: vi.fn(),
						commitTaskDestination,
						focusTaskDestination: vi.fn(),
						openBoard: vi.fn(),
					});
					return null;
				}
				function Harness({ connected }: { connected: boolean }) {
					const [snapshot, setSnapshot] = useState<HookSnapshot | null>(null);
					return (
						<>
							<HookHarness
								currentProjectId={connected ? projectId : null}
								streamedProjectState={connected ? preload : null}
								hasLiveProjectState={false}
								hasReceivedSnapshot={connected}
								isDocumentVisible
								onSnapshot={setSnapshot}
							/>
							{connected && snapshot && <PendingNavigation snapshot={snapshot} />}
						</>
					);
				}
				await act(async () => root.render(<Harness connected={false} />));
				await act(async () => root.render(<Harness connected />));
				await act(async () => {
					store.setPending({
						target: { projectId, taskId, taskCreatedAt: 1 },
						source: "all-tasks",
						sidebar: "all_tasks",
					});
				});
				expect(commitTaskDestination).not.toHaveBeenCalled();
				expect(store.getPending()).not.toBeNull();
				// Let React commit a submitted baseline between retry deadlines.
				await act(async () => vi.advanceTimersByTimeAsync(1_000));
				await act(async () => vi.advanceTimersByTimeAsync(2_000));
				expect(fetchProjectStateMock.mock.calls).toEqual([[projectId], [projectId]]);
				expect(commitTaskDestination).toHaveBeenCalledExactlyOnceWith(
					{ projectId, taskId, taskCreatedAt: 1, sidebar: "all_tasks" },
					expect.objectContaining({ source: "all-tasks" }),
				);
				expect(store.getPending()).toBeNull();
			} finally {
				vi.useRealTimers();
			}
		},
	);

	it("stops gating this project's hover preload after a bounded number of retry attempts, while retries keep running", async () => {
		vi.useFakeTimers();
		try {
			fetchProjectStateMock.mockRejectedValue(new Error("still broken"));

			await act(async () => {
				root.render(
					<HookHarness
						streamedProjectState={null}
						hasReceivedSnapshot={true}
						isDocumentVisible={true}
						onSnapshot={() => {}}
					/>,
				);
			});
			// Attempt 0 (the initial 1s scheduling) gates this exact project.
			expect(setSelectedProjectHydratingSpy).toHaveBeenLastCalledWith("project-a");

			// Attempts 1, 2, 3 (delays 2s, 4s, 8s) stay gated to this project.
			await act(async () => {
				await vi.advanceTimersByTimeAsync(1_000);
			});
			expect(setSelectedProjectHydratingSpy).toHaveBeenLastCalledWith("project-a");
			await act(async () => {
				await vi.advanceTimersByTimeAsync(2_000);
			});
			expect(setSelectedProjectHydratingSpy).toHaveBeenLastCalledWith("project-a");
			await act(async () => {
				await vi.advanceTimersByTimeAsync(4_000);
			});
			expect(setSelectedProjectHydratingSpy).toHaveBeenLastCalledWith("project-a");
			expect(fetchProjectStateMock).toHaveBeenCalledTimes(3);

			// The 5th scheduling pass (attempt === 4) stops gating this project's
			// own hover preload, even though hydration still has not succeeded.
			await act(async () => {
				await vi.advanceTimersByTimeAsync(8_000);
			});
			expect(setSelectedProjectHydratingSpy).toHaveBeenLastCalledWith(null);

			// Retries continue in the background at the capped interval.
			await act(async () => {
				await vi.advanceTimersByTimeAsync(10_000);
			});
			expect(fetchProjectStateMock).toHaveBeenCalledTimes(5);
		} finally {
			vi.useRealTimers();
		}
	});

	it("refetches project state once on an explicit project switch but not on every streamed delta", async () => {
		fetchProjectStateMock.mockResolvedValue(createProjectState("refetched-task", 99));
		let latestSnapshot: HookSnapshot | null = null;
		const onSnapshot = (snapshot: HookSnapshot) => {
			latestSnapshot = snapshot;
		};

		await act(async () => {
			root.render(
				<HookHarness
					currentProjectId="project-a"
					streamedProjectState={createProjectState("task-1", 1)}
					hasReceivedSnapshot={true}
					isDocumentVisible={true}
					onSnapshot={onSnapshot}
				/>,
			);
		});
		expect(fetchProjectStateMock).toHaveBeenCalledTimes(1);

		// A plain streamed delta for the same project must not trigger another refetch.
		await act(async () => {
			root.render(
				<HookHarness
					currentProjectId="project-a"
					streamedProjectState={createProjectState("task-1", 2)}
					hasReceivedSnapshot={true}
					isDocumentVisible={true}
					onSnapshot={onSnapshot}
				/>,
			);
		});
		expect(fetchProjectStateMock).toHaveBeenCalledTimes(1);

		// An explicit project switch (resetProjectSyncState, as real navigation does) still gets its own refetch.
		assertSnapshot(latestSnapshot, "Expected a hook snapshot before the switch.");
		const beforeSwitchSnapshot: HookSnapshot = latestSnapshot;
		await act(async () => {
			beforeSwitchSnapshot.resetProjectSyncState("project-b");
		});
		await act(async () => {
			root.render(
				<HookHarness
					currentProjectId="project-b"
					streamedProjectState={createProjectState("task-b", 1)}
					hasReceivedSnapshot={true}
					isDocumentVisible={true}
					onSnapshot={onSnapshot}
				/>,
			);
		});
		expect(fetchProjectStateMock).toHaveBeenCalledTimes(2);
		assertSnapshot(latestSnapshot, "Expected a hook snapshot after the switch.");
		const afterSwitchSnapshot: HookSnapshot = latestSnapshot;
		expect(afterSwitchSnapshot.boardProjectId).toBe("project-b");
	});

	it("shows a non-error notice instead of silently discarding a board edit while hydration is pending", async () => {
		stashProjectBoard("project-b", {
			board: createBoard("cached-task"),
			sessions: {},
			authoritativeRevision: 3,
			projectPath: "/tmp/project-b",
			projectGit: null,
		});
		let latestSnapshot: HookSnapshot | null = null;

		await act(async () => {
			root.render(
				<HookHarness
					currentProjectId="project-a"
					streamedProjectState={createProjectState("persisted-task", 1)}
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
		});
		assertSnapshot(latestSnapshot, "Expected an initial hook snapshot.");
		const initialSnapshot: HookSnapshot = latestSnapshot;

		await act(async () => {
			initialSnapshot.resetProjectSyncState("project-b");
		});
		// Real navigation re-renders with the switched-to project id once the
		// cached board is showing; without it, setBoard's project-identity fence
		// (still "project-a" here) would reject the edit before ever reaching
		// the hydration check this test is exercising.
		await act(async () => {
			root.render(
				<HookHarness
					currentProjectId="project-b"
					streamedProjectState={null}
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
		});
		assertSnapshot(latestSnapshot, "Expected a cached hook snapshot.");
		const cachedSnapshot: HookSnapshot = latestSnapshot;
		expect(cachedSnapshot.isServedFromBoardCache).toBe(true);
		expect(cachedSnapshot.getAuthoritativeRevision()).toBeNull();

		await act(async () => {
			cachedSnapshot.setBoard(createBoard("attempted-edit"));
		});

		expect(showAppToastMock).toHaveBeenCalledTimes(1);
		expect(showAppToastMock).toHaveBeenCalledWith(
			expect.objectContaining({ message: expect.stringContaining("Still syncing") }),
			"project-board-not-ready",
		);
		expect(applyProjectBoardCommandsMock).not.toHaveBeenCalled();
		// The cached board stays exactly as it was — the edit was not silently applied.
		expect(cachedSnapshot.board.columns.find((column) => column.id === "review")?.cards[0]?.id).toBe("cached-task");
	});

	it("accepts runtime-owned work-column placement during authoritative hydrate", async () => {
		let latestSnapshot: HookSnapshot | null = null;

		await act(async () => {
			root.render(
				<HookHarness
					streamedProjectState={{
						...createProjectState("task-1", 1),
						board: createBoardInColumn("in_progress", "task-1"),
						sessions: {
							"task-1": createSessionSummary("task-1", 1000, "Ready for review"),
						},
					}}
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
		});

		assertSnapshot(latestSnapshot, "Expected a projected hook snapshot.");
		const snapshot: HookSnapshot = latestSnapshot;
		expect(snapshot.board.columns.find((column) => column.id === "in_progress")?.cards[0]?.id).toBe("task-1");
		expect(snapshot.board.columns.find((column) => column.id === "review")?.cards).toHaveLength(0);
	});

	it("renders an ordinary edit optimistically, commits an explicit command batch, and flushes the result", async () => {
		const committed = createProjectState("persisted-task", 2);
		committed.board = createBoardWithPrompt("persisted-task", "Edited prompt");
		const commandResult = createDeferred<{
			state: RuntimeProjectStateResponse;
			changed: boolean;
			acceptedChange: boolean;
			replayed: boolean;
		}>();
		applyProjectBoardCommandsMock.mockReturnValue(commandResult.promise);
		let latestSnapshot: HookSnapshot | null = null;

		await act(async () => {
			root.render(
				<HookHarness
					streamedProjectState={createProjectState("persisted-task", 1)}
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
		});

		assertSnapshot(latestSnapshot, "Expected an initial hook snapshot.");
		const initialSnapshot: HookSnapshot = latestSnapshot;
		let flushPromise: Promise<{ ok: boolean; message?: string }> | null = null;
		await act(async () => {
			initialSnapshot.setBoard(createBoardWithPrompt("persisted-task", "Edited prompt"));
			flushPromise = initialSnapshot.flushBoardCommands();
		});

		const optimisticSnapshot = latestSnapshot as HookSnapshot | null;
		assertSnapshot(optimisticSnapshot, "Expected an optimistic hook snapshot.");
		expect(optimisticSnapshot.board.columns.find((column) => column.id === "review")?.cards[0]?.prompt).toBe(
			"Edited prompt",
		);
		expect(applyProjectBoardCommandsMock).toHaveBeenCalledWith(
			"project-a",
			expect.objectContaining({
				expectedRevision: 1,
				commandId: expect.stringMatching(/^browser:/),
				commands: [
					expect.objectContaining({
						kind: "update_task",
						taskId: "persisted-task",
						prompt: "Edited prompt",
					}),
				],
			}),
		);

		commandResult.resolve({ state: committed, changed: true, acceptedChange: true, replayed: false });
		const pendingFlush = flushPromise as Promise<{ ok: boolean; message?: string }> | null;
		if (!pendingFlush) throw new Error("Expected a pending board command flush.");
		await act(async () => {
			await pendingFlush;
		});
		expect(await pendingFlush).toEqual({ ok: true });
	});

	it.each([
		"accepted",
		"rejected",
		"superseded replay",
		"different prompt",
		"wrong project",
		"wrong task identity",
	] as const)("certifies only an exact prompt-edit revision (%s)", async (scenario) => {
		const initial = createProjectState("persisted-task", 1);
		const task = initial.board.columns.find((column) => column.id === "review")?.cards[0];
		if (!task) throw new Error("Expected a task");
		const committed = createProjectState(task.id, scenario === "superseded replay" ? 3 : 2);
		committed.board = createBoardWithPrompt(
			task.id,
			scenario === "superseded replay" || scenario === "different prompt" ? "Another edit" : "New edit",
		);
		if (scenario === "rejected") {
			applyProjectBoardCommandsMock.mockRejectedValue(new ProjectStateConflictError(2));
			fetchProjectStateMock.mockResolvedValue(committed);
		} else {
			applyProjectBoardCommandsMock.mockResolvedValue({
				state: committed,
				changed: true,
				acceptedChange: true,
				replayed: scenario === "superseded replay",
			});
		}
		let latestSnapshot: HookSnapshot | null = null;
		await act(async () => {
			root.render(
				<HookHarness
					streamedProjectState={initial}
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
		});
		assertSnapshot(latestSnapshot, "Expected an initial hook snapshot.");
		const snapshot: HookSnapshot = latestSnapshot;
		await act(async () => {
			const revision = await snapshot.submitTaskPromptEdit({
				projectId: scenario === "wrong project" ? "project-b" : "project-a",
				taskId: task.id,
				taskCreatedAt: scenario === "wrong task identity" ? task.createdAt + 1 : task.createdAt,
				prompt: "New edit",
				images: [],
			});
			expect(revision).toBe(scenario === "accepted" ? 2 : null);
		});
		if (scenario === "wrong project" || scenario === "wrong task identity")
			expect(applyProjectBoardCommandsMock).not.toHaveBeenCalled();
		else expect(applyProjectBoardCommandsMock).toHaveBeenCalledOnce();
	});

	it("does not edit or certify a replacement task after an earlier replay advances the queue", async () => {
		const taskId = "persisted-task";
		const initial = createProjectState(taskId, 1);
		const original = initial.board.columns.find((column) => column.id === "review")?.cards[0];
		const replacement = createProjectState(taskId, 5);
		const replacementCard = replacement.board.columns.find((column) => column.id === "review")?.cards[0];
		if (!original || !replacementCard) throw new Error("Expected task fixtures");
		replacementCard.createdAt = original.createdAt + 1;
		replacementCard.prompt = "New edit";
		const earlier = createDeferred<RuntimeProjectBoardCommandExecutionResult>();
		applyProjectBoardCommandsMock
			.mockReturnValueOnce(earlier.promise)
			.mockImplementationOnce(async (_projectId: string, envelope: RuntimeProjectBoardCommandBatchEnvelope) => {
				const reduced = reduceBoardCommands(replacement.board, envelope.commands);
				expect(reduced).toEqual({ board: replacement.board, changed: false });
				return {
					state: { ...replacement, revision: 6, board: reduced.board },
					changed: false,
					acceptedChange: false,
					replayed: false,
				};
			});
		let latestSnapshot: HookSnapshot | null = null;
		await act(async () =>
			root.render(
				<HookHarness
					streamedProjectState={initial}
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			),
		);
		assertSnapshot(latestSnapshot, "Expected an initial hook snapshot.");
		const snapshot: HookSnapshot = latestSnapshot;
		let accepted: Promise<number | null> | undefined;
		await act(async () => {
			snapshot.setBoard(createBoardWithPrompt(taskId, "Earlier edit"));
			accepted = snapshot.submitTaskPromptEdit({
				projectId: "project-a",
				taskId,
				taskCreatedAt: original.createdAt,
				prompt: "New edit",
				images: [],
			});
		});
		await act(async () => {
			earlier.resolve({ state: replacement, changed: false, acceptedChange: true, replayed: true });
			expect(await accepted).toBeNull();
		});
		expect(applyProjectBoardCommandsMock).toHaveBeenNthCalledWith(
			2,
			"project-a",
			expect.objectContaining({
				expectedRevision: 5,
				commands: [
					expect.objectContaining({
						kind: "update_task",
						expectedTaskCreatedAt: original.createdAt,
						sourceColumnId: "review",
					}),
				],
			}),
		);
	});

	it("never caches an optimistic overlay as authoritative during a project switch", async () => {
		const committed = createProjectState("persisted-task", 2);
		committed.board = createBoardWithPrompt("persisted-task", "Edited prompt");
		const commandResult = createDeferred<{
			state: RuntimeProjectStateResponse;
			changed: boolean;
			acceptedChange: boolean;
			replayed: boolean;
		}>();
		applyProjectBoardCommandsMock.mockReturnValue(commandResult.promise);
		let latestSnapshot: HookSnapshot | null = null;

		await act(async () => {
			root.render(
				<HookHarness
					streamedProjectState={createProjectState("persisted-task", 1)}
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
		});

		assertSnapshot(latestSnapshot, "Expected an initial hook snapshot.");
		const initialSnapshot: HookSnapshot = latestSnapshot;
		await act(async () => {
			initialSnapshot.setBoard(createBoardWithPrompt("persisted-task", "Edited prompt"));
		});
		assertSnapshot(latestSnapshot, "Expected an optimistic hook snapshot.");
		const optimisticSnapshot: HookSnapshot = latestSnapshot;
		await act(async () => {
			optimisticSnapshot.resetProjectSyncState("project-b");
		});

		const cachedBeforeCommit = restoreProjectBoard("project-a");
		expect(cachedBeforeCommit?.authoritativeRevision).toBe(1);
		expect(cachedBeforeCommit?.board.columns.find((column) => column.id === "review")?.cards[0]?.id).toBe(
			"persisted-task",
		);
		expect(cachedBeforeCommit?.board.columns.find((column) => column.id === "review")?.cards[0]?.prompt).toBe(
			"Prompt persisted-task",
		);

		commandResult.resolve({ state: committed, changed: true, acceptedChange: true, replayed: false });
		await vi.waitFor(() => {
			const cachedAfterCommit = restoreProjectBoard("project-a");
			expect(cachedAfterCommit?.authoritativeRevision).toBe(2);
			expect(cachedAfterCommit?.board.columns.find((column) => column.id === "review")?.cards[0]?.prompt).toBe(
				"Edited prompt",
			);
		});
	});

	it("restores authoritative state and rebases the queue after a revision conflict", async () => {
		const refresh = createDeferred<RuntimeProjectStateResponse>();
		fetchProjectStateMock.mockReturnValue(refresh.promise);
		applyProjectBoardCommandsMock.mockRejectedValue(new ProjectStateConflictError(2));
		let latestSnapshot: HookSnapshot | null = null;

		await act(async () => {
			root.render(
				<HookHarness
					streamedProjectState={createProjectState("persisted-task", 1)}
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
		});

		assertSnapshot(latestSnapshot, "Expected an initial hook snapshot.");
		const initialSnapshot: HookSnapshot = latestSnapshot;
		let flushPromise: Promise<{ ok: boolean; message?: string }> | null = null;
		await act(async () => {
			initialSnapshot.setBoard(createBoardWithPrompt("persisted-task", "Local edit"));
			flushPromise = initialSnapshot.flushBoardCommands();
			await Promise.resolve();
		});

		await vi.waitFor(() => {
			assertSnapshot(latestSnapshot, "Expected a restored hook snapshot.");
			expect(latestSnapshot.board.columns.find((column) => column.id === "review")?.cards[0]?.id).toBe(
				"persisted-task",
			);
		});

		refresh.resolve(createProjectState("remote-task", 2));
		const pendingFlush = flushPromise as Promise<{ ok: boolean; message?: string }> | null;
		if (!pendingFlush) throw new Error("Expected a pending board command flush.");
		await act(async () => {
			await pendingFlush;
		});
		expect(await pendingFlush).toMatchObject({ ok: false });
		const refreshedSnapshot = latestSnapshot as HookSnapshot | null;
		assertSnapshot(refreshedSnapshot, "Expected a refreshed hook snapshot.");
		expect(refreshedSnapshot.board.columns.find((column) => column.id === "review")?.cards[0]?.id).toBe(
			"remote-task",
		);

		applyProjectBoardCommandsMock.mockResolvedValue({
			state: createProjectState("remote-task", 3),
			changed: false,
			acceptedChange: false,
			replayed: false,
		});
		await act(async () => {
			refreshedSnapshot.setBoard(createBoardWithPrompt("remote-task", "Retried edit"));
			await refreshedSnapshot.flushBoardCommands();
		});
		expect(applyProjectBoardCommandsMock).toHaveBeenLastCalledWith(
			"project-a",
			expect.objectContaining({ expectedRevision: 2 }),
		);
	});

	it.each(["project-b", "project-a"])("keeps %s editable after a superseded conflict read fails", async (target) => {
		const read = createDeferred<RuntimeProjectStateResponse>();
		fetchProjectStateMock.mockReturnValueOnce(read.promise);
		// Neither B nor a new visit to A inherits the first visit's revision floor.
		applyProjectBoardCommandsMock.mockRejectedValueOnce(new ProjectStateConflictError(9));
		let sync!: HookSnapshot;
		const onSnapshot = (snapshot: HookSnapshot) => {
			sync = snapshot;
		};
		const render = async (projectId: string, revision: number) => {
			await act(async () =>
				root.render(
					<HookHarness
						currentProjectId={projectId}
						streamedProjectState={createProjectState(projectId, revision)}
						onSnapshot={onSnapshot}
					/>,
				),
			);
		};
		await render("project-a", 1);
		let flush!: ReturnType<HookSnapshot["flushBoardCommands"]>;
		await act(async () => {
			sync.setBoard(createBoardWithPrompt("project-a", "conflicting edit"));
			flush = sync.flushBoardCommands();
		});
		expect(fetchProjectStateMock).toHaveBeenCalledExactlyOnceWith("project-a");
		await act(async () => sync.resetProjectSyncState("project-b"));
		await render("project-b", 4);
		if (target === "project-a") {
			await act(async () => sync.resetProjectSyncState(target));
			await render(target, 7);
		}
		const revision = target === "project-a" ? 7 : 4;
		expect(sync.getAuthoritativeRevision()).toBe(revision);
		await act(async () => {
			read.reject(new Error("late failure"));
			expect(await flush).toMatchObject({ ok: false });
		});
		expect(notifyErrorMock).not.toHaveBeenCalled();
		expect(sync.getAuthoritativeRevision()).toBe(revision);
		applyProjectBoardCommandsMock.mockResolvedValueOnce({ state: createProjectState(target, revision + 1) });
		await act(async () => {
			sync.setBoard(createBoardWithPrompt(target, "new edit"));
			await sync.flushBoardCommands();
		});
		expect(applyProjectBoardCommandsMock).toHaveBeenLastCalledWith(
			target,
			expect.objectContaining({ expectedRevision: revision }),
		);
	});

	it("keeps an intervening stream revision and queue when the current conflict read fails", async () => {
		const read = createDeferred<RuntimeProjectStateResponse>();
		fetchProjectStateMock.mockReturnValueOnce(read.promise);
		applyProjectBoardCommandsMock.mockRejectedValueOnce(new ProjectStateConflictError(2));
		let sync!: HookSnapshot;
		const onSnapshot = (snapshot: HookSnapshot) => {
			sync = snapshot;
		};
		await act(async () =>
			root.render(<HookHarness streamedProjectState={createProjectState("task", 1)} onSnapshot={onSnapshot} />),
		);
		await act(async () => sync.setBoard(createBoardWithPrompt("task", "local edit")));
		expect(fetchProjectStateMock).toHaveBeenCalledOnce();
		await act(async () =>
			root.render(<HookHarness streamedProjectState={createProjectState("task", 3)} onSnapshot={onSnapshot} />),
		);
		await act(async () => {
			read.reject(new Error("late failure"));
			await sync.flushBoardCommands();
		});
		expect(sync.getAuthoritativeRevision()).toBe(3);
		applyProjectBoardCommandsMock.mockResolvedValueOnce({ state: createProjectState("task", 4) });
		await act(async () => {
			sync.setBoard(createBoardWithPrompt("task", "new edit"));
			await sync.flushBoardCommands();
		});
		expect(applyProjectBoardCommandsMock).toHaveBeenLastCalledWith(
			"project-a",
			expect.objectContaining({ expectedRevision: 3 }),
		);
	});

	it("retries an ambiguous transport failure with the same durable command identity", async () => {
		const committed = createProjectState("persisted-task", 2);
		committed.board = createBoardWithPrompt("persisted-task", "Edited prompt");
		applyProjectBoardCommandsMock
			.mockRejectedValueOnce(new Error("response lost"))
			.mockResolvedValueOnce({ state: committed, changed: false, acceptedChange: true, replayed: true });
		let latestSnapshot: HookSnapshot | null = null;

		await act(async () => {
			root.render(
				<HookHarness
					streamedProjectState={createProjectState("persisted-task", 1)}
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
		});

		assertSnapshot(latestSnapshot, "Expected an initial hook snapshot.");
		const initialSnapshot: HookSnapshot = latestSnapshot;
		await act(async () => {
			initialSnapshot.setBoard(createBoardWithPrompt("persisted-task", "Edited prompt"));
			await initialSnapshot.flushBoardCommands();
		});

		expect(applyProjectBoardCommandsMock).toHaveBeenCalledTimes(2);
		expect(applyProjectBoardCommandsMock.mock.calls[1]).toEqual(applyProjectBoardCommandsMock.mock.calls[0]);
	});

	it("restores a cancelled optimistic lifecycle move from the same authoritative revision", async () => {
		let latestSnapshot: HookSnapshot | null = null;
		const state = createProjectState("persisted-task", 1);
		await act(async () => {
			root.render(
				<HookHarness
					streamedProjectState={state}
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
		});
		assertSnapshot(latestSnapshot, "Expected an initial hook snapshot.");
		const initial: HookSnapshot = latestSnapshot;
		await act(async () => {
			initial.presentLifecycleBoard(createBoardInColumn("trash", "persisted-task"));
		});
		assertSnapshot(latestSnapshot, "Expected an optimistic snapshot.");
		const optimistic: HookSnapshot = latestSnapshot;
		expect(optimistic.board.columns.find((column) => column.id === "trash")?.cards).toHaveLength(1);
		fetchProjectStateMock.mockResolvedValueOnce(state);
		await act(async () => {
			await optimistic.refreshProjectState({ restoreLifecyclePresentation: true });
		});
		assertSnapshot(latestSnapshot, "Expected a restored snapshot.");
		const restored: HookSnapshot = latestSnapshot;
		expect(restored.board.columns.find((column) => column.id === "review")?.cards[0]?.id).toBe("persisted-task");
		expect(restored.board.columns.find((column) => column.id === "trash")?.cards).toHaveLength(0);
		expect(restored.getAuthoritativeRevision()).toBe(1);
		expect(applyProjectBoardCommandsMock).not.toHaveBeenCalled();
	});

	it("rejects the whole setBoard batch when it contains a lifecycle move and accepts presentation-only rollback", async () => {
		let latestSnapshot: HookSnapshot | null = null;

		await act(async () => {
			root.render(
				<HookHarness
					streamedProjectState={createProjectState("persisted-task", 1)}
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
		});

		assertSnapshot(latestSnapshot, "Expected an initial hook snapshot.");
		const initialSnapshot: HookSnapshot = latestSnapshot;
		const mixedLifecycleBoard = createBoardInColumn("in_progress", "persisted-task");
		const movedCard = mixedLifecycleBoard.columns.find((column) => column.id === "in_progress")?.cards[0];
		if (!movedCard) {
			throw new Error("Expected the lifecycle test task in progress.");
		}
		movedCard.prompt = "A generic edit that must not be partially persisted";
		movedCard.updatedAt += 1;
		await act(async () => {
			initialSnapshot.setBoard(mixedLifecycleBoard);
		});

		const rejectedSnapshot = latestSnapshot as HookSnapshot | null;
		assertSnapshot(rejectedSnapshot, "Expected a snapshot after the rejected generic lifecycle move.");
		expect(rejectedSnapshot.board.columns.find((column) => column.id === "review")?.cards[0]?.id).toBe(
			"persisted-task",
		);
		expect(rejectedSnapshot.board.columns.find((column) => column.id === "review")?.cards[0]?.prompt).toBe(
			"Prompt persisted-task",
		);
		expect(rejectedSnapshot.board.columns.find((column) => column.id === "in_progress")?.cards).toHaveLength(0);
		expect(applyProjectBoardCommandsMock).not.toHaveBeenCalled();

		await act(async () => {
			rejectedSnapshot.presentLifecycleBoard(createBoardInColumn("in_progress", "persisted-task"));
		});

		const optimisticSnapshot = latestSnapshot as HookSnapshot | null;
		assertSnapshot(optimisticSnapshot, "Expected an optimistic lifecycle snapshot.");
		expect(optimisticSnapshot.board.columns.find((column) => column.id === "in_progress")?.cards[0]?.id).toBe(
			"persisted-task",
		);
		expect(await optimisticSnapshot.flushBoardCommands()).toEqual({ ok: true });
		expect(optimisticSnapshot.getAuthoritativeRevision()).toBe(1);
		expect(applyProjectBoardCommandsMock).not.toHaveBeenCalled();

		await act(async () => {
			optimisticSnapshot.applyLifecycleProjectState(createProjectState("persisted-task", 2));
		});

		const rolledBackSnapshot = latestSnapshot as HookSnapshot | null;
		assertSnapshot(rolledBackSnapshot, "Expected an authoritative lifecycle rollback.");
		expect(rolledBackSnapshot.board.columns.find((column) => column.id === "review")?.cards[0]?.id).toBe(
			"persisted-task",
		);
		expect(rolledBackSnapshot.board.columns.find((column) => column.id === "in_progress")?.cards).toHaveLength(0);
		expect(rolledBackSnapshot.getAuthoritativeRevision()).toBe(2);
	});
});
