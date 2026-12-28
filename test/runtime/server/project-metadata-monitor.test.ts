import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { RuntimeBoardData, RuntimeGitSyncSummary } from "../../../src/core";
import type { TaskMetadataObservation } from "../../../src/core/runtime-board-projection";
import type {
	CachedHomeGitMetadata,
	CachedTaskWorktreeMetadata,
	LoadedTaskWorktreeMetadata,
	ResolvedTaskWorktreeMetadataInput,
	TrackedTaskWorktree,
} from "../../../src/server/project-metadata-loaders";
import {
	createProjectMetadataMonitor,
	PROJECT_METADATA_IDLE_RETIREMENT_GRACE_MS,
} from "../../../src/server/project-metadata-monitor";
import { loadTaskWorktreeMetadataBatch } from "../../../src/server/project-metadata-task-projection";

const loaderMocks = vi.hoisted(() => ({
	loadHomeGitMetadata: vi.fn(),
	loadTaskWorktreeMetadata: vi.fn(),
	loadTaskWorktreeMetadataBatch: vi.fn(),
	resolveTaskWorktreeMetadataInput: vi.fn(),
}));

const workdirMocks = vi.hoisted(() => ({
	probeGitWorkdirState: vi.fn(),
	resolveBaseRefForBranch: vi.fn(),
	runGit: vi.fn(),
}));

vi.mock("../../../src/server/project-metadata-loaders", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../../src/server/project-metadata-loaders")>();
	return {
		...actual,
		loadHomeGitMetadata: loaderMocks.loadHomeGitMetadata,
		loadTaskWorktreeMetadata: loaderMocks.loadTaskWorktreeMetadata,
		loadTaskWorktreeMetadataBatch: loaderMocks.loadTaskWorktreeMetadataBatch,
		resolveTaskWorktreeMetadataInput: loaderMocks.resolveTaskWorktreeMetadataInput,
	};
});

vi.mock("../../../src/workdir", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../../src/workdir")>();
	return {
		...actual,
		probeGitWorkdirState: workdirMocks.probeGitWorkdirState,
		resolveBaseRefForBranch: workdirMocks.resolveBaseRefForBranch,
		runGit: workdirMocks.runGit,
	};
});

type TestTaskInput = {
	taskId: string;
	columnId: "review" | "in_progress" | "trash";
	branch?: string;
	baseRef?: string;
	workingDirectory?: string | null;
	useWorktree?: boolean;
	createdAt?: number;
};

function createBoard(tasks: TestTaskInput[]): RuntimeBoardData {
	return {
		columns: [
			{
				id: "in_progress",
				title: "In Progress",
				cards: tasks.filter((task) => task.columnId === "in_progress").map(createCard),
			},
			{
				id: "review",
				title: "Review",
				cards: tasks.filter((task) => task.columnId === "review").map(createCard),
			},
			{
				id: "trash",
				title: "Trash",
				cards: tasks.filter((task) => task.columnId === "trash").map(createCard),
			},
		],
	};
}

function createCard(task: TestTaskInput) {
	const card = {
		id: task.taskId,
		title: null,
		prompt: `Prompt for ${task.taskId}`,
		branch: task.branch,
		baseRef: task.baseRef ?? "main",
		workingDirectory: task.workingDirectory === undefined ? `/worktrees/${task.taskId}` : task.workingDirectory,
		createdAt: task.createdAt ?? 1,
		updatedAt: task.createdAt ?? 1,
	};
	if (task.useWorktree !== undefined) {
		return { ...card, useWorktree: task.useWorktree };
	}
	return card;
}

function createGitSummary(branch: string): RuntimeGitSyncSummary {
	return {
		currentBranch: branch,
		upstreamBranch: `origin/${branch}`,
		changedFiles: 0,
		additions: 0,
		deletions: 0,
		aheadCount: 0,
		behindCount: 0,
	};
}

let versionCounter = 1;

function createHomeMetadata(
	_projectPath: string,
	branch: string,
	currentHomeGit?: Pick<CachedHomeGitMetadata, "stashCount">,
): CachedHomeGitMetadata {
	return {
		summary: createGitSummary(branch),
		conflictState: null,
		stashCount: currentHomeGit?.stashCount ?? 0,
		stateToken: `home:${branch}:${versionCounter}`,
		stateVersion: versionCounter++,
	};
}

function createTaskMetadata(
	task: TrackedTaskWorktree,
	options?: {
		branch?: string | null;
		path?: string;
		changedFiles?: number;
	},
): CachedTaskWorktreeMetadata {
	const branch = options?.branch ?? `branch/${task.taskId}`;
	const path = options?.path ?? task.workingDirectory ?? `/worktrees/${task.taskId}`;
	const changedFiles = options?.changedFiles ?? 0;
	return {
		data: {
			taskId: task.taskId,
			path,
			exists: true,
			baseRef: task.baseRef,
			branch,
			isDetached: branch === null,
			headCommit: `head-${versionCounter}`,
			changedFiles,
			additions: changedFiles,
			deletions: 0,
			hasUnmergedChanges: false,
			behindBaseCount: 0,
			behindRemoteBaseCount: null,
			conflictState: null,
			stateVersion: versionCounter++,
		},
		stateToken: `task:${task.taskId}:${versionCounter}`,
		baseRefCommit: `base:${task.baseRef}`,
		originBaseRefCommit: `origin:${task.baseRef}:${versionCounter}`,
		lastKnownBranch: branch,
	};
}

function createDeferred<T>() {
	let resolve: ((value: T) => void) | null = null;
	let reject: ((error: unknown) => void) | null = null;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	if (!resolve || !reject) {
		throw new Error("Expected deferred handlers to be assigned.");
	}
	return {
		promise,
		resolve: resolve as (value: T) => void,
		reject: reject as (error: unknown) => void,
	};
}

describe("ProjectMetadataMonitor", () => {
	beforeEach(() => {
		versionCounter = 1;
		loaderMocks.loadHomeGitMetadata.mockReset();
		loaderMocks.loadTaskWorktreeMetadata.mockReset();
		loaderMocks.loadTaskWorktreeMetadataBatch.mockReset();
		loaderMocks.resolveTaskWorktreeMetadataInput.mockReset();
		workdirMocks.probeGitWorkdirState.mockReset();
		workdirMocks.resolveBaseRefForBranch.mockReset();
		workdirMocks.runGit.mockReset();

		loaderMocks.loadHomeGitMetadata.mockImplementation(
			async (projectPath: string, currentHomeGit: CachedHomeGitMetadata) => {
				return createHomeMetadata(projectPath, `home-${projectPath}`, currentHomeGit);
			},
		);
		loaderMocks.loadTaskWorktreeMetadata.mockImplementation(async (path: string, task: TrackedTaskWorktree) => {
			return createTaskMetadata(task, { path: task.useWorktree === false ? path : undefined });
		});
		loaderMocks.resolveTaskWorktreeMetadataInput.mockImplementation(
			async (projectPath: string, task: TrackedTaskWorktree, current: CachedTaskWorktreeMetadata | null) => {
				const path =
					task.useWorktree === false ? projectPath : (task.workingDirectory ?? `/worktrees/${task.taskId}`);
				return {
					task,
					current,
					pathInfo: {
						taskId: task.taskId,
						path,
						normalizedPath: path,
						exists: true,
						baseRef: task.baseRef,
					},
				};
			},
		);
		loaderMocks.loadTaskWorktreeMetadataBatch.mockImplementation(
			async (inputs: ResolvedTaskWorktreeMetadataInput[]) => {
				const loaded: LoadedTaskWorktreeMetadata[] = [];
				for (const input of inputs) {
					loaded.push({
						taskId: input.task.taskId,
						probeSucceeded: true,
						metadata: await loaderMocks.loadTaskWorktreeMetadata(input.pathInfo.path, input.task, input.current),
					});
				}
				return loaded;
			},
		);
		workdirMocks.resolveBaseRefForBranch.mockResolvedValue(null);
		workdirMocks.runGit.mockResolvedValue({ ok: true, stdout: "", stderr: "", exitCode: 0 });
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it.each([false, true])("peeks only matching assigned desktop samples (useWorktree = %s)", async (useWorktree) => {
		const monitor = createProjectMetadataMonitor({ onMetadataUpdated: vi.fn() });
		const scope = { projectId: "project-1", repoPath: "/repo-1", metadataRevision: 4 };
		const input = { ...scope, projectPath: scope.repoPath, isDocumentVisible: false };
		const task = { taskId: "task-1", columnId: "in_progress", workingDirectory: null, useWorktree } as const;
		const checkout = useWorktree ? "/worktrees/task-1" : scope.repoPath;
		const assigned = { ...task, workingDirectory: checkout };
		const unassignedCard = createCard(task);
		const card = createCard(assigned);
		const sample = createTaskMetadata(
			{ taskId: task.taskId, baseRef: "main", workingDirectory: checkout, useWorktree },
			{ changedFiles: 3 },
		);
		try {
			expect(monitor.peekTaskUncommittedChanges(scope, card)).toBeUndefined();
			expect(loaderMocks.loadTaskWorktreeMetadata).not.toHaveBeenCalled();
			loaderMocks.loadTaskWorktreeMetadata.mockResolvedValue(sample);
			await monitor.connectProject({ ...input, board: createBoard([task]) });
			expect(monitor.peekTaskUncommittedChanges(scope, unassignedCard)).toBeUndefined();

			// Assignment may catch up after desktop discovers this exact checkout.
			// An indeterminate refresh keeps the existing desktop sample, not an empty one.
			loaderMocks.loadTaskWorktreeMetadata.mockImplementation(async (_path, _task, current) => current);
			const afterAssignment = await monitor.updateProjectState({ ...input, board: createBoard([assigned]) });
			expect(loaderMocks.loadTaskWorktreeMetadata.mock.lastCall?.[2]).toBe(sample);
			expect(afterAssignment.taskWorktrees).toEqual([sample.data]);
			loaderMocks.loadTaskWorktreeMetadata.mockClear();
			expect(monitor.peekTaskUncommittedChanges(scope, card)).toBe(true);
			expect(monitor.peekTaskUncommittedChanges({ ...scope, projectId: "other" }, card)).toBeUndefined();
			expect(monitor.peekTaskUncommittedChanges({ ...scope, repoPath: "/other" }, card)).toBeUndefined();
			expect(monitor.peekTaskUncommittedChanges({ ...scope, metadataRevision: 3 }, card)).toBeUndefined();
			expect(monitor.peekTaskUncommittedChanges({ ...scope, metadataRevision: undefined }, card)).toBeUndefined();
			expect(monitor.peekTaskUncommittedChanges(scope, { ...card, createdAt: 2 })).toBeUndefined();
			expect(monitor.peekTaskUncommittedChanges(scope, { ...card, workingDirectory: "/different" })).toBeUndefined();
			expect(loaderMocks.loadTaskWorktreeMetadata).not.toHaveBeenCalled();

			for (const data of [
				{ ...sample.data, changedFiles: 0 },
				{ ...sample.data, changedFiles: null },
				{ ...sample.data, exists: false },
				sample.data,
			]) {
				loaderMocks.loadTaskWorktreeMetadata.mockResolvedValue({ ...sample, data });
				await monitor.updateProjectState({ ...input, board: createBoard([assigned]) });
				expect(monitor.peekTaskUncommittedChanges(scope, card)).toBe(data === sample.data ? true : undefined);
			}
			await monitor.suspendProject(scope.projectId);
			expect(monitor.peekTaskUncommittedChanges(scope, card)).toBeUndefined();
		} finally {
			monitor.close();
		}
	});

	it("fences cached and in-flight metadata across a same-ID card replacement", async () => {
		const monitor = createProjectMetadataMonitor({ onMetadataUpdated: vi.fn() });
		const scope = { projectId: "project-1", repoPath: "/repo-1", metadataRevision: 4 };
		const input = { ...scope, projectPath: scope.repoPath, isDocumentVisible: false };
		const task = { taskId: "task-1", columnId: "review", workingDirectory: "/worktrees/task-1" } as const;
		const replacement = { ...task, createdAt: 2 };
		const oldSample = createTaskMetadata({ ...task, baseRef: "main" }, { changedFiles: 3 });
		const inFlight = createDeferred<CachedTaskWorktreeMetadata>();
		const current = createDeferred<CachedTaskWorktreeMetadata>();
		try {
			loaderMocks.loadTaskWorktreeMetadata.mockResolvedValue(oldSample);
			await monitor.connectProject({ ...input, board: createBoard([task]) });
			expect(monitor.peekTaskUncommittedChanges(scope, createCard(task))).toBe(true);
			loaderMocks.loadTaskWorktreeMetadata.mockReset();
			loaderMocks.loadTaskWorktreeMetadata.mockReturnValueOnce(inFlight.promise).mockReturnValue(current.promise);
			const refresh = monitor.updateProjectState({ ...input, board: createBoard([task]) });
			await vi.waitFor(() => expect(loaderMocks.loadTaskWorktreeMetadata).toHaveBeenCalledTimes(1));
			const replace = monitor.updateProjectState({ ...input, board: createBoard([replacement]) });
			expect(monitor.peekTaskUncommittedChanges(scope, createCard(task))).toBeUndefined();
			expect(monitor.peekTaskUncommittedChanges(scope, createCard(replacement))).toBeUndefined();
			inFlight.resolve(oldSample);
			await vi.waitFor(() => expect(loaderMocks.loadTaskWorktreeMetadata).toHaveBeenCalledTimes(2));
			expect(loaderMocks.loadTaskWorktreeMetadata.mock.lastCall?.[2]).toBeNull();
			expect(monitor.peekTaskUncommittedChanges(scope, createCard(replacement))).toBeUndefined();
			current.resolve(createTaskMetadata({ ...task, baseRef: "main" }, { changedFiles: 1 }));
			await Promise.all([refresh, replace]);
			expect(monitor.peekTaskUncommittedChanges(scope, createCard(replacement))).toBe(true);
		} finally {
			monitor.close();
		}
	});

	it("caps automatic fetches globally without consuming local probe capacity", async () => {
		const fetch = createDeferred<{ ok: boolean; stdout: string; stderr: string; exitCode: number }>();
		workdirMocks.runGit.mockReturnValue(fetch.promise);
		const monitor = createProjectMetadataMonitor({ onMetadataUpdated: vi.fn() });
		const tasks = createDeferred<void>();
		const projects = ["a", "b", "c"].map((id) => ({
			projectId: id,
			projectPath: `/repo-${id}`,
			board: createBoard([
				{ taskId: `${id}-1`, columnId: "in_progress" },
				{ taskId: `${id}-2`, columnId: "in_progress" },
			]),
		}));
		try {
			const metadata = await Promise.all(projects.map((project) => monitor.connectProject(project)));
			expect(workdirMocks.runGit).toHaveBeenCalledTimes(2);
			expect(metadata.map((snapshot) => snapshot.taskWorktrees.length)).toEqual([2, 2, 2]);
			expect(loaderMocks.loadHomeGitMetadata).toHaveBeenCalledTimes(3);
			expect(monitor.getDiagnosticSnapshot()).toMatchObject({
				globalProbeLimit: { activeCount: 0, pendingCount: 0, concurrency: 4 },
				remoteFetchLimit: { scope: "global", activeCount: 2, pendingCount: 1, concurrency: 2 },
			});
			for (const scope of [{ projectId: "c" }, { projectId: "c", taskId: "c-1" }]) {
				expect(monitor.getDiagnosticSnapshot(scope)).toMatchObject({
					remoteFetchLimit: { scope: "global", activeCount: 2, pendingCount: 1, concurrency: 2 },
					projects: [{ projectId: "c", remoteFetch: { fetchInFlight: true } }],
				});
			}

			loaderMocks.loadTaskWorktreeMetadata.mockImplementation(async (_path: string, task: TrackedTaskWorktree) => {
				await tasks.promise;
				return createTaskMetadata(task);
			});
			loaderMocks.loadTaskWorktreeMetadata.mockClear();
			monitor.requestTaskRefresh("a", "a-1");
			monitor.requestTaskRefresh("a", "a-2");
			await vi.waitFor(() => expect(loaderMocks.loadTaskWorktreeMetadata).toHaveBeenCalledTimes(2));
			expect(monitor.getDiagnosticSnapshot({ projectId: "a" }).projects[0]?.probeLimit.activeCount).toBe(2);
		} finally {
			tasks.resolve();
			monitor.close();
			fetch.resolve({ ok: true, stdout: "", stderr: "", exitCode: 0 });
			await Promise.all(projects.map((project) => monitor.suspendProject(project.projectId)));
		}
	});

	it("reports global fetch slots as free while scoped post-fetch refreshes are still running", async () => {
		const home = createDeferred<CachedHomeGitMetadata>();
		loaderMocks.loadHomeGitMetadata.mockReturnValue(home.promise);
		const monitor = createProjectMetadataMonitor({ onMetadataUpdated: vi.fn() });
		const connecting = monitor.connectProject({ projectId: "a", projectPath: "/repo-a", board: createBoard([]) });
		try {
			await vi.waitFor(() => expect(workdirMocks.runGit).toHaveBeenCalledOnce());
			await vi.waitFor(() =>
				expect(monitor.getDiagnosticSnapshot({ projectId: "a" })).toMatchObject({
					remoteFetchLimit: { scope: "global", activeCount: 0, pendingCount: 0, concurrency: 2 },
					projects: [{ remoteFetch: { fetchInFlight: true }, refresher: { homeRefreshInFlight: true } }],
				}),
			);
		} finally {
			home.resolve(createHomeMetadata("/repo-a", "main"));
			await connecting;
			await monitor.suspendProject("a");
			monitor.close();
		}
	});

	it("does not launch a queued fetch after its controller is purged", async () => {
		const fetch = createDeferred<{ ok: boolean; stdout: string; stderr: string; exitCode: number }>();
		workdirMocks.runGit.mockReturnValue(fetch.promise);
		const onRemoteFetchCompleted = vi.fn();
		const monitor = createProjectMetadataMonitor({ onMetadataUpdated: vi.fn(), onRemoteFetchCompleted });
		try {
			for (const id of ["a", "b", "c"]) {
				await monitor.connectProject({ projectId: id, projectPath: `/repo-${id}`, board: createBoard([]) });
			}
			expect(monitor.getDiagnosticSnapshot().remoteFetchLimit.pendingCount).toBe(1);
			monitor.purgeProject("c");
			const drained = monitor.suspendProject("c");
			fetch.resolve({ ok: true, stdout: "", stderr: "", exitCode: 0 });
			await drained;
			expect(workdirMocks.runGit).toHaveBeenCalledTimes(2);
			expect(onRemoteFetchCompleted.mock.calls.some(([projectId]) => projectId === "c")).toBe(false);
		} finally {
			monitor.close();
			fetch.resolve({ ok: true, stdout: "", stderr: "", exitCode: 0 });
			await Promise.all(["a", "b", "c"].map((id) => monitor.suspendProject(id)));
		}
	});

	it("retains unavailable client visibility without attaching Git monitoring, then resumes at the current location", async () => {
		const onMetadataUpdated = vi.fn();
		const monitor = createProjectMetadataMonitor({ onMetadataUpdated });
		const project = { projectId: "unavailable", projectPath: "/old", board: createBoard([]) };
		try {
			await monitor.connectProject({ ...project, available: false, metadataRevision: 1, clientId: "a" });
			await monitor.connectProject({ ...project, available: false, metadataRevision: 1, clientId: "b" });
			expect(monitor.getDiagnosticSnapshot().projects).toEqual([]);
			expect(loaderMocks.loadHomeGitMetadata).not.toHaveBeenCalled();
			expect(workdirMocks.runGit).not.toHaveBeenCalled();
			await monitor.updateProjectState({ ...project, projectPath: "/new", metadataRevision: 2 });
			expect(monitor.getDiagnosticSnapshot().projects[0]?.connectedClientCount).toBe(2);
			expect(onMetadataUpdated).toHaveBeenCalledWith(
				"unavailable",
				expect.objectContaining({
					metadataRevision: 2,
					homeGitSummary: expect.objectContaining({ currentBranch: "home-/new" }),
				}),
			);
		} finally {
			monitor.close();
		}
	});

	it("drains an in-flight fetch and metadata read before relocation and fences their publications", async () => {
		const onMetadataUpdated = vi.fn();
		const monitor = createProjectMetadataMonitor({ onMetadataUpdated });
		const home = createDeferred<CachedHomeGitMetadata>();
		const fetch = createDeferred<{ ok: boolean; stdout: string; stderr: string; exitCode: number }>();
		loaderMocks.loadHomeGitMetadata.mockReturnValueOnce(home.promise);
		workdirMocks.runGit.mockReturnValueOnce(fetch.promise);
		const project = { projectId: "relocate", projectPath: "/before", board: createBoard([]) };
		try {
			const connecting = monitor.connectProject({ ...project, metadataRevision: 1, clientId: "browser" });
			await vi.waitFor(() => expect(workdirMocks.runGit).toHaveBeenCalled());
			let suspended = false;
			const suspending = monitor.suspendProject(project.projectId).then(() => {
				suspended = true;
			});
			await Promise.resolve();
			expect(suspended).toBe(false);
			home.resolve(createHomeMetadata("/before", "old"));
			await connecting;
			expect(suspended).toBe(false);
			fetch.resolve({ ok: true, stdout: "", stderr: "", exitCode: 0 });
			await suspending;
			expect(onMetadataUpdated).not.toHaveBeenCalled();
			await monitor.updateProjectState({ ...project, projectPath: "/after", metadataRevision: 2 });
			expect(onMetadataUpdated).toHaveBeenCalledWith("relocate", expect.objectContaining({ metadataRevision: 2 }));
			expect(monitor.getDiagnosticSnapshot().projects[0]?.connectedClientCount).toBe(1);
		} finally {
			monitor.close();
		}
	});

	it("retains existing subscriptions when a new connection observes the relocated folder first", async () => {
		const monitor = createProjectMetadataMonitor({ onMetadataUpdated: vi.fn() });
		const project = { projectId: "relocated-connect", projectPath: "/before", board: createBoard([]) };
		try {
			await monitor.connectProject({ ...project, metadataRevision: 1, clientId: "first" });
			await monitor.connectProject({ ...project, projectPath: "/after", metadataRevision: 2, clientId: "second" });
			expect(monitor.getDiagnosticSnapshot().projects[0]?.connectedClientCount).toBe(2);
			monitor.disconnectProject(project.projectId, "second");
			expect(monitor.getDiagnosticSnapshot().projects[0]?.connectedClientCount).toBe(1);
			monitor.disconnectProject(project.projectId, "first");
			// The controller is retained idle for the grace window instead of
			// vanishing immediately, so a quick reconnect can reuse its cache.
			expect(monitor.getDiagnosticSnapshot().projects[0]?.connectedClientCount).toBe(0);
		} finally {
			monitor.close();
		}
	});

	it("drains a retired metadata read when the final client disconnects before relocation", async () => {
		const onMetadataUpdated = vi.fn();
		const monitor = createProjectMetadataMonitor({ onMetadataUpdated });
		const home = createDeferred<CachedHomeGitMetadata>();
		loaderMocks.loadHomeGitMetadata.mockReturnValueOnce(home.promise);
		try {
			const connecting = monitor.connectProject({
				projectId: "disconnected",
				projectPath: "/before",
				board: createBoard([]),
				clientId: "browser",
				isDocumentVisible: false,
			});
			await vi.waitFor(() => expect(loaderMocks.loadHomeGitMetadata).toHaveBeenCalled());
			monitor.disconnectProject("disconnected", "browser");
			let suspended = false;
			const suspending = monitor.suspendProject("disconnected").then(() => {
				suspended = true;
			});
			await Promise.resolve();
			expect(suspended).toBe(false);
			home.resolve(createHomeMetadata("/before", "old"));
			await Promise.all([connecting, suspending]);
			expect(onMetadataUpdated).not.toHaveBeenCalled();
		} finally {
			monitor.close();
		}
	});

	it("never stamps a former path's late result with the current metadata revision", async () => {
		const onMetadataUpdated = vi.fn();
		const monitor = createProjectMetadataMonitor({ onMetadataUpdated });
		const old = createDeferred<CachedHomeGitMetadata>();
		loaderMocks.loadHomeGitMetadata.mockReturnValueOnce(old.promise);
		const project = { projectId: "generation", projectPath: "/old", board: createBoard([]) };
		try {
			const connecting = monitor.connectProject({
				...project,
				metadataRevision: 1,
				clientId: "browser",
				isDocumentVisible: false,
			});
			await vi.waitFor(() => expect(loaderMocks.loadHomeGitMetadata).toHaveBeenCalled());
			await monitor.updateProjectState({ ...project, projectPath: "/new", metadataRevision: 2 });
			onMetadataUpdated.mockClear();
			old.resolve(createHomeMetadata("/old", "stale"));
			await connecting;
			expect(onMetadataUpdated).not.toHaveBeenCalled();
		} finally {
			monitor.close();
		}
	});

	it.each(["disable", "disconnect"] as const)(
		"does not revive a monitor when clients %s during Git enablement",
		async (action) => {
			vi.useFakeTimers();
			const deferred = createDeferred<CachedHomeGitMetadata>();
			loaderMocks.loadHomeGitMetadata.mockReturnValueOnce(deferred.promise);
			const monitor = createProjectMetadataMonitor({ onMetadataUpdated: vi.fn() });
			const project = { projectId: "folder-race", projectPath: "/folder", board: createBoard([]) };
			try {
				await monitor.connectProject({ ...project, folderOnly: true, clientId: "a" });
				await monitor.connectProject({ ...project, folderOnly: true, clientId: "b" });
				const enabling = monitor.updateProjectState({ ...project, folderOnly: false });
				await vi.waitFor(() => expect(loaderMocks.loadHomeGitMetadata).toHaveBeenCalled());
				if (action === "disable") await monitor.updateProjectState({ ...project, folderOnly: true });
				else {
					monitor.disconnectProject(project.projectId, "a");
					monitor.disconnectProject(project.projectId, "b");
				}
				deferred.resolve(createHomeMetadata("/folder", "home"));
				await enabling;
				if (action === "disconnect") {
					// Disconnecting doesn't revive active polling, but (unlike
					// disabling folder-only mode) it also doesn't retire the
					// controller immediately: it's kept idle for the grace window
					// so a quick reconnect could reuse its cache.
					expect(monitor.getDiagnosticSnapshot().projects[0]?.connectedClientCount).toBe(0);
				} else {
					expect(monitor.getDiagnosticSnapshot().projects).toEqual([]);
				}
				loaderMocks.loadHomeGitMetadata.mockClear();
				workdirMocks.runGit.mockClear();
				await vi.advanceTimersByTimeAsync(120_000);
				expect(loaderMocks.loadHomeGitMetadata).not.toHaveBeenCalled();
				expect(workdirMocks.runGit).not.toHaveBeenCalled();
				if (action === "disconnect") {
					await vi.advanceTimersByTimeAsync(PROJECT_METADATA_IDLE_RETIREMENT_GRACE_MS);
					expect(monitor.getDiagnosticSnapshot().projects).toEqual([]);
				}
			} finally {
				monitor.close();
			}
		},
	);

	it("suspends folder Git probes and resumes existing client subscriptions when Git is enabled", async () => {
		const monitor = createProjectMetadataMonitor({ onMetadataUpdated: vi.fn() });
		const project = { projectId: "folder", projectPath: "/folder", board: createBoard([]) };
		try {
			await monitor.connectProject({ ...project, folderOnly: true, clientId: "browser" });
			expect(loaderMocks.loadHomeGitMetadata).not.toHaveBeenCalled();
			await monitor.updateProjectState({ ...project, folderOnly: false });
			expect(loaderMocks.loadHomeGitMetadata).toHaveBeenCalled();
			expect(monitor.getDiagnosticSnapshot().projects[0]?.connectedClientCount).toBe(1);
			await monitor.updateProjectState({ ...project, folderOnly: true });
			expect(monitor.getDiagnosticSnapshot().projects).toEqual([]);
			loaderMocks.loadHomeGitMetadata.mockClear();
			monitor.requestHomeRefresh("folder");
			expect(loaderMocks.loadHomeGitMetadata).not.toHaveBeenCalled();
			monitor.disconnectProject("folder", "browser");
			await monitor.updateProjectState(project);
			expect(monitor.getDiagnosticSnapshot().projects[0]?.connectedClientCount).toBe(0);
		} finally {
			monitor.close();
		}
	});

	it("refreshes home metadata independently across connected projects", async () => {
		const onMetadataUpdated = vi.fn();
		const monitor = createProjectMetadataMonitor({
			onMetadataUpdated,
		});

		await monitor.connectProject({
			projectId: "project-a",
			projectPath: "/repo-a",
			board: createBoard([{ taskId: "task-a", columnId: "in_progress" }]),
		});
		await monitor.connectProject({
			projectId: "project-b",
			projectPath: "/repo-b",
			board: createBoard([{ taskId: "task-b", columnId: "review" }]),
		});

		onMetadataUpdated.mockClear();
		const blockedRefresh = createDeferred<CachedHomeGitMetadata>();
		let blockedProjectPath: string | null = null;
		let blockedHomeGit: CachedHomeGitMetadata | null = null;
		loaderMocks.loadHomeGitMetadata.mockImplementation(
			async (projectPath: string, currentHomeGit: CachedHomeGitMetadata) => {
				if (projectPath === "/repo-a") {
					blockedProjectPath = projectPath;
					blockedHomeGit = currentHomeGit;
					return await blockedRefresh.promise;
				}
				return createHomeMetadata(projectPath, "home-/repo-b-refresh", currentHomeGit);
			},
		);

		monitor.requestHomeRefresh("project-a");
		monitor.requestHomeRefresh("project-b");
		await vi.waitFor(() => {
			expect(blockedProjectPath).toBe("/repo-a");
			expect(blockedHomeGit).not.toBeNull();
			expect(onMetadataUpdated).toHaveBeenCalledWith(
				"project-b",
				expect.objectContaining({
					homeGitSummary: expect.objectContaining({ currentBranch: "home-/repo-b-refresh" }),
				}),
			);
		});

		if (!blockedProjectPath || !blockedHomeGit) {
			throw new Error("Expected the blocked home refresh to be captured.");
		}
		blockedRefresh.resolve(createHomeMetadata(blockedProjectPath, "home-/repo-a-refresh", blockedHomeGit));
		await vi.waitFor(() => {
			expect(onMetadataUpdated).toHaveBeenCalledWith(
				"project-a",
				expect.objectContaining({
					homeGitSummary: expect.objectContaining({ currentBranch: "home-/repo-a-refresh" }),
				}),
			);
		});
		monitor.close();
	});

	it("keeps focused task polling more responsive than background polling", async () => {
		vi.useFakeTimers();

		const probeCounts = new Map<string, number>();
		loaderMocks.loadTaskWorktreeMetadata.mockImplementation(
			async (_projectPath: string, task: TrackedTaskWorktree) => {
				const nextCount = (probeCounts.get(task.taskId) ?? 0) + 1;
				probeCounts.set(task.taskId, nextCount);
				return createTaskMetadata(task, { changedFiles: nextCount });
			},
		);

		const monitor = createProjectMetadataMonitor({
			onMetadataUpdated: vi.fn(),
		});

		await monitor.connectProject({
			projectId: "project-1",
			projectPath: "/repo-1",
			board: createBoard([
				{ taskId: "task-1", columnId: "in_progress" },
				{ taskId: "task-2", columnId: "review" },
			]),
			clientId: "client-1",
		});

		monitor.setFocusedTask("project-1", "task-1");
		await vi.waitFor(() => {
			expect(probeCounts.get("task-1")).toBe(2);
		});
		probeCounts.clear();

		await vi.advanceTimersByTimeAsync(10_100);
		expect(probeCounts.get("task-1")).toBe(2);
		expect(probeCounts.get("task-2") ?? 0).toBe(0);

		await vi.advanceTimersByTimeAsync(10_000);
		expect(probeCounts.get("task-2")).toBe(1);

		monitor.close();
	});

	it("does not run the focused-task polling timer when no task is focused", async () => {
		vi.useFakeTimers();

		const refreshedTasks: string[] = [];
		loaderMocks.loadTaskWorktreeMetadata.mockImplementation(
			async (_projectPath: string, task: TrackedTaskWorktree) => {
				refreshedTasks.push(task.taskId);
				return createTaskMetadata(task);
			},
		);
		workdirMocks.runGit.mockResolvedValue({ ok: false, stdout: "", stderr: "", exitCode: 1 });

		const monitor = createProjectMetadataMonitor({
			onMetadataUpdated: vi.fn(),
		});

		await monitor.connectProject({
			projectId: "project-1",
			projectPath: "/repo-1",
			board: createBoard([{ taskId: "task-1", columnId: "in_progress" }]),
		});

		refreshedTasks.length = 0;
		await vi.advanceTimersByTimeAsync(4_100);
		expect(refreshedTasks).toEqual([]);

		monitor.setFocusedTask("project-1", "task-1");
		await vi.waitFor(() => {
			expect(refreshedTasks).toEqual(["task-1"]);
		});

		monitor.close();
	});

	it("groups shared-checkout background task refreshes by physical project path", async () => {
		vi.useFakeTimers();

		const monitor = createProjectMetadataMonitor({
			onMetadataUpdated: vi.fn(),
		});

		const snapshot = await monitor.connectProject({
			projectId: "project-1",
			projectPath: "/repo-1",
			board: createBoard([
				{
					taskId: "task-1",
					columnId: "in_progress",
					workingDirectory: null,
					useWorktree: false,
				},
				{
					taskId: "task-2",
					columnId: "review",
					workingDirectory: "/repo-1",
					useWorktree: false,
				},
			]),
		});

		expect(snapshot.taskWorktrees).toEqual([
			expect.objectContaining({ taskId: "task-1", path: "/repo-1", baseRef: "main" }),
			expect.objectContaining({ taskId: "task-2", path: "/repo-1", baseRef: "main" }),
		]);

		loaderMocks.loadTaskWorktreeMetadataBatch.mockClear();
		await vi.advanceTimersByTimeAsync(20_000);

		expect(loaderMocks.loadTaskWorktreeMetadataBatch).toHaveBeenCalledTimes(1);
		const group = loaderMocks.loadTaskWorktreeMetadataBatch.mock.calls[0]?.[0] as
			| ResolvedTaskWorktreeMetadataInput[]
			| undefined;
		expect(group).toBeDefined();
		if (!group) {
			throw new Error("Expected one shared checkout metadata group.");
		}
		expect(group.map((input: ResolvedTaskWorktreeMetadataInput) => input.task.taskId)).toEqual(["task-1", "task-2"]);
		expect(new Set(group.map((input: ResolvedTaskWorktreeMetadataInput) => input.pathInfo.normalizedPath))).toEqual(
			new Set(["/repo-1"]),
		);

		monitor.close();
	});

	it("does not collapse isolated task refreshes with different worktree paths", async () => {
		const monitor = createProjectMetadataMonitor({
			onMetadataUpdated: vi.fn(),
		});

		await monitor.connectProject({
			projectId: "project-1",
			projectPath: "/repo-1",
			board: createBoard([
				{ taskId: "task-1", columnId: "in_progress", workingDirectory: "/worktrees/task-1" },
				{ taskId: "task-2", columnId: "review", workingDirectory: "/worktrees/task-2" },
			]),
		});

		expect(loaderMocks.loadTaskWorktreeMetadataBatch).toHaveBeenCalledTimes(2);
		const loadedGroups = loaderMocks.loadTaskWorktreeMetadataBatch.mock.calls.map(([group]) =>
			group.map((input: ResolvedTaskWorktreeMetadataInput) => input.pathInfo.normalizedPath),
		);
		expect(loadedGroups).toEqual(expect.arrayContaining([["/worktrees/task-1"], ["/worktrees/task-2"]]));

		monitor.close();
	});

	it("lets a targeted task refresh win when background polling resolves first", async () => {
		vi.useFakeTimers();

		const onMetadataUpdated = vi.fn();
		const monitor = createProjectMetadataMonitor({
			onMetadataUpdated,
		});

		await monitor.connectProject({
			projectId: "project-1",
			projectPath: "/repo-1",
			board: createBoard([{ taskId: "task-1", columnId: "in_progress" }]),
		});

		onMetadataUpdated.mockClear();
		const backgroundRefresh = createDeferred<LoadedTaskWorktreeMetadata[]>();
		const targetedRefresh = createDeferred<CachedTaskWorktreeMetadata>();
		let sawBackgroundRefresh = false;
		let sawTargetedRefresh = false;
		const task = {
			taskId: "task-1",
			baseRef: "main",
			workingDirectory: "/worktrees/task-1",
		};

		loaderMocks.loadTaskWorktreeMetadataBatch.mockImplementationOnce(
			async (inputs: ResolvedTaskWorktreeMetadataInput[]) => {
				sawBackgroundRefresh = inputs.some((input) => input.task.taskId === "task-1");
				return await backgroundRefresh.promise;
			},
		);
		loaderMocks.loadTaskWorktreeMetadata.mockImplementation(
			async (_path: string, refreshedTask: TrackedTaskWorktree, current: CachedTaskWorktreeMetadata | null) => {
				if (refreshedTask.taskId === "task-1" && current?.stateToken === null) {
					sawTargetedRefresh = true;
					return await targetedRefresh.promise;
				}
				return createTaskMetadata(refreshedTask);
			},
		);

		await vi.advanceTimersByTimeAsync(20_000);
		await vi.waitFor(() => {
			expect(sawBackgroundRefresh).toBe(true);
		});

		monitor.requestTaskRefresh("project-1", "task-1");
		await vi.waitFor(() => {
			expect(sawTargetedRefresh).toBe(true);
		});

		backgroundRefresh.resolve([
			{
				taskId: "task-1",
				probeSucceeded: true,
				metadata: createTaskMetadata(task, {
					branch: "feature/task-1-background",
					changedFiles: 1,
				}),
			},
		]);
		await vi.waitFor(() => {
			expect(onMetadataUpdated).toHaveBeenCalledWith(
				"project-1",
				expect.objectContaining({
					taskWorktrees: [
						expect.objectContaining({
							taskId: "task-1",
							branch: "feature/task-1-background",
							changedFiles: 1,
						}),
					],
				}),
			);
		});

		targetedRefresh.resolve(
			createTaskMetadata(task, {
				branch: "feature/task-1-targeted",
				changedFiles: 9,
			}),
		);
		await vi.waitFor(() => {
			expect(onMetadataUpdated).toHaveBeenLastCalledWith(
				"project-1",
				expect.objectContaining({
					taskWorktrees: [
						expect.objectContaining({
							taskId: "task-1",
							branch: "feature/task-1-targeted",
							changedFiles: 9,
						}),
					],
				}),
			);
		});

		monitor.close();
	});

	it("backs off metadata polling and pauses focused polling while the document is hidden", async () => {
		vi.useFakeTimers();

		const refreshedTasks: string[] = [];
		let homeRefreshCount = 0;
		loaderMocks.loadHomeGitMetadata.mockImplementation(
			async (projectPath: string, currentHomeGit: CachedHomeGitMetadata) => {
				homeRefreshCount += 1;
				return createHomeMetadata(projectPath, `home-${homeRefreshCount}`, currentHomeGit);
			},
		);
		loaderMocks.loadTaskWorktreeMetadata.mockImplementation(
			async (_projectPath: string, task: TrackedTaskWorktree) => {
				refreshedTasks.push(task.taskId);
				return createTaskMetadata(task);
			},
		);
		workdirMocks.runGit.mockResolvedValue({ ok: false, stdout: "", stderr: "", exitCode: 1 });

		const monitor = createProjectMetadataMonitor({
			onMetadataUpdated: vi.fn(),
		});

		await monitor.connectProject({
			projectId: "project-1",
			projectPath: "/repo-1",
			board: createBoard([
				{ taskId: "task-1", columnId: "in_progress" },
				{ taskId: "task-2", columnId: "review" },
			]),
			clientId: "client-1",
		});
		refreshedTasks.length = 0;
		homeRefreshCount = 0;
		monitor.setFocusedTask("project-1", "task-1");
		await vi.waitFor(() => {
			expect(refreshedTasks).toEqual(["task-1"]);
		});

		refreshedTasks.length = 0;
		homeRefreshCount = 0;
		workdirMocks.runGit.mockClear();
		monitor.setDocumentVisible("project-1", "client-1", false);

		await vi.advanceTimersByTimeAsync(59_000);
		expect(refreshedTasks).toEqual([]);
		expect(homeRefreshCount).toBe(0);
		expect(workdirMocks.runGit).not.toHaveBeenCalledWith("/repo-1", ["fetch", "--all", "--prune"], expect.anything());

		await vi.advanceTimersByTimeAsync(1_000);
		expect(refreshedTasks).toEqual(["task-2"]);
		expect(homeRefreshCount).toBe(1);

		monitor.close();
	});

	it("keeps visible polling cadence when another client for the same project is hidden", async () => {
		vi.useFakeTimers();

		const refreshedTasks: string[] = [];
		loaderMocks.loadTaskWorktreeMetadata.mockImplementation(
			async (_projectPath: string, task: TrackedTaskWorktree) => {
				refreshedTasks.push(task.taskId);
				return createTaskMetadata(task);
			},
		);
		workdirMocks.runGit.mockResolvedValue({ ok: false, stdout: "", stderr: "", exitCode: 1 });

		const monitor = createProjectMetadataMonitor({
			onMetadataUpdated: vi.fn(),
		});
		const board = createBoard([
			{ taskId: "task-1", columnId: "in_progress" },
			{ taskId: "task-2", columnId: "review" },
		]);

		await monitor.connectProject({
			projectId: "project-1",
			projectPath: "/repo-1",
			board,
			clientId: "client-a",
		});
		await monitor.connectProject({
			projectId: "project-1",
			projectPath: "/repo-1",
			board,
			clientId: "client-b",
		});
		refreshedTasks.length = 0;
		monitor.setFocusedTask("project-1", "task-1");
		await vi.waitFor(() => {
			expect(refreshedTasks).toEqual(["task-1"]);
		});

		refreshedTasks.length = 0;
		monitor.setDocumentVisible("project-1", "client-b", false);

		await vi.advanceTimersByTimeAsync(10_100);
		expect(refreshedTasks.filter((taskId) => taskId === "task-1")).toHaveLength(2);
		expect(refreshedTasks).not.toContain("task-2");

		monitor.close();
	});

	it("uses hidden client visibility from the connection handshake after reconnect", async () => {
		vi.useFakeTimers();

		const refreshedTasks: string[] = [];
		let homeRefreshCount = 0;
		loaderMocks.loadHomeGitMetadata.mockImplementation(
			async (projectPath: string, currentHomeGit: CachedHomeGitMetadata) => {
				homeRefreshCount += 1;
				return createHomeMetadata(projectPath, `home-${homeRefreshCount}`, currentHomeGit);
			},
		);
		loaderMocks.loadTaskWorktreeMetadata.mockImplementation(
			async (_projectPath: string, task: TrackedTaskWorktree) => {
				refreshedTasks.push(task.taskId);
				return createTaskMetadata(task);
			},
		);
		workdirMocks.runGit.mockResolvedValue({ ok: false, stdout: "", stderr: "", exitCode: 1 });

		const monitor = createProjectMetadataMonitor({
			onMetadataUpdated: vi.fn(),
		});
		const board = createBoard([
			{ taskId: "task-1", columnId: "in_progress" },
			{ taskId: "task-2", columnId: "review" },
		]);

		await monitor.connectProject({
			projectId: "project-1",
			projectPath: "/repo-1",
			board,
			clientId: "client-a",
			isDocumentVisible: false,
		});

		refreshedTasks.length = 0;
		homeRefreshCount = 0;
		monitor.setFocusedTask("project-1", "task-1");
		await vi.waitFor(() => {
			expect(refreshedTasks).toEqual(["task-1"]);
		});

		refreshedTasks.length = 0;
		homeRefreshCount = 0;
		await vi.advanceTimersByTimeAsync(59_000);
		expect(refreshedTasks).toEqual([]);
		expect(homeRefreshCount).toBe(0);

		await vi.advanceTimersByTimeAsync(1_000);
		expect(refreshedTasks).toEqual(["task-2"]);
		expect(homeRefreshCount).toBe(1);

		monitor.close();
	});

	it("limits metadata probes per project while letting another project refresh", async () => {
		const monitor = createProjectMetadataMonitor({
			onMetadataUpdated: vi.fn(),
		});

		await monitor.connectProject({
			projectId: "project-a",
			projectPath: "/repo-a",
			board: createBoard([
				{ taskId: "task-a-1", columnId: "in_progress" },
				{ taskId: "task-a-2", columnId: "in_progress" },
				{ taskId: "task-a-3", columnId: "review" },
			]),
		});
		await monitor.connectProject({
			projectId: "project-b",
			projectPath: "/repo-b",
			board: createBoard([{ taskId: "task-b-1", columnId: "in_progress" }]),
		});

		const blockedProjectARefreshes: Array<{
			task: TrackedTaskWorktree;
			deferred: ReturnType<typeof createDeferred<CachedTaskWorktreeMetadata>>;
		}> = [];
		let activeProjectARefreshes = 0;
		let maxActiveProjectARefreshes = 0;
		let projectBRefreshed = false;
		let blockProjectARefreshes = true;
		loaderMocks.loadTaskWorktreeMetadata.mockImplementation(async (_path: string, task: TrackedTaskWorktree) => {
			if (task.taskId.startsWith("task-b-")) {
				projectBRefreshed = true;
				return createTaskMetadata(task);
			}
			if (!blockProjectARefreshes) {
				return createTaskMetadata(task);
			}
			const blocked = { task, deferred: createDeferred<CachedTaskWorktreeMetadata>() };
			blockedProjectARefreshes.push(blocked);
			activeProjectARefreshes += 1;
			maxActiveProjectARefreshes = Math.max(maxActiveProjectARefreshes, activeProjectARefreshes);
			try {
				return await blocked.deferred.promise;
			} finally {
				activeProjectARefreshes -= 1;
			}
		});

		monitor.requestTaskRefresh("project-a", "task-a-1");
		monitor.requestTaskRefresh("project-a", "task-a-2");
		monitor.requestTaskRefresh("project-a", "task-a-3");
		monitor.requestTaskRefresh("project-b", "task-b-1");

		await vi.waitFor(() => {
			expect(projectBRefreshed).toBe(true);
			expect(maxActiveProjectARefreshes).toBe(2);
		});

		blockProjectARefreshes = false;
		for (const blocked of blockedProjectARefreshes) {
			blocked.deferred.resolve(createTaskMetadata(blocked.task));
		}

		monitor.close();
	});

	it("keeps newer targeted task refresh metadata when a full refresh resolves later", async () => {
		const onMetadataUpdated = vi.fn();
		const monitor = createProjectMetadataMonitor({
			onMetadataUpdated,
		});
		const board = createBoard([{ taskId: "task-1", columnId: "in_progress" }]);

		await monitor.connectProject({
			projectId: "project-1",
			projectPath: "/repo-1",
			board,
		});

		const staleFullRefresh = createDeferred<CachedTaskWorktreeMetadata>();
		let sawBlockedFullRefresh = false;
		loaderMocks.loadTaskWorktreeMetadata.mockImplementation(
			async (_projectPath: string, task: TrackedTaskWorktree, current: CachedTaskWorktreeMetadata | null) => {
				if (task.taskId !== "task-1") {
					return createTaskMetadata(task);
				}
				if (current?.stateToken === null) {
					return createTaskMetadata(task, {
						branch: "feature/task-1-targeted",
						changedFiles: 7,
					});
				}
				sawBlockedFullRefresh = true;
				return await staleFullRefresh.promise;
			},
		);

		onMetadataUpdated.mockClear();
		const fullRefreshPromise = monitor.updateProjectState({
			projectId: "project-1",
			projectPath: "/repo-1",
			board,
		});
		await vi.waitFor(() => {
			expect(sawBlockedFullRefresh).toBe(true);
		});

		monitor.requestTaskRefresh("project-1", "task-1");
		await vi.waitFor(() => {
			expect(onMetadataUpdated).toHaveBeenCalledWith(
				"project-1",
				expect.objectContaining({
					taskWorktrees: [
						expect.objectContaining({
							taskId: "task-1",
							branch: "feature/task-1-targeted",
							changedFiles: 7,
						}),
					],
				}),
			);
		});

		staleFullRefresh.resolve(
			createTaskMetadata(
				{
					taskId: "task-1",
					baseRef: "main",
					workingDirectory: "/worktrees/task-1",
				},
				{
					branch: "feature/task-1-stale",
					changedFiles: 1,
				},
			),
		);
		const finalSnapshot = await fullRefreshPromise;
		expect(finalSnapshot.taskWorktrees).toEqual([
			expect.objectContaining({
				taskId: "task-1",
				branch: "feature/task-1-targeted",
				changedFiles: 7,
			}),
		]);

		monitor.close();
	});

	it("rejects a full refresh's earlier sample when a sibling holds it past a background poll", async () => {
		vi.useFakeTimers();
		const observations: TaskMetadataObservation[] = [];
		const monitor = createProjectMetadataMonitor({
			onMetadataUpdated: vi.fn(),
			onTaskMetadataObserved: (_id, _path, batch) => observations.push(...batch),
		});
		const task = {
			taskId: "task-1",
			columnId: "in_progress",
			branch: "branch/task-1",
			baseRef: "main",
			workingDirectory: "/worktrees/task-1",
			useWorktree: true,
		} as const;
		const sibling = { ...task, taskId: "task-2", branch: "branch/task-2", workingDirectory: "/worktrees/task-2" };
		const input = { projectId: "project-1", projectPath: "/repo-1", board: createBoard([task, sibling]) };
		const blocked = createDeferred<CachedTaskWorktreeMetadata>();
		const siblingStarted = createDeferred<void>();
		const siblingSample = createTaskMetadata(sibling);
		try {
			await monitor.connectProject({ ...input, isDocumentVisible: false });
			const stale = createTaskMetadata(task, { branch: "stale" });
			const fresh = createTaskMetadata(task, { branch: "fresh", changedFiles: 3 });
			loaderMocks.loadTaskWorktreeMetadata
				.mockResolvedValueOnce(stale)
				.mockImplementationOnce(() => {
					siblingStarted.resolve();
					return blocked.promise;
				})
				.mockResolvedValueOnce(fresh)
				.mockResolvedValueOnce(siblingSample);
			const full = monitor.updateProjectState(input);
			await siblingStarted.promise;
			await vi.advanceTimersByTimeAsync(60_000);
			expect(observations.map((item) => item.metadata.branch)).toEqual(["fresh"]);
			blocked.resolve(siblingSample);
			expect((await full).taskWorktrees).toEqual([fresh.data, siblingSample.data]);
			expect(observations).toHaveLength(1);
			expect(observations[0]?.isCurrent()).toBe(true);
		} finally {
			blocked.resolve(siblingSample);
			await monitor.close();
		}
	});

	it("orders samples by task probe start when a full refresh waits for home Git", async () => {
		vi.useFakeTimers();
		const observations: TaskMetadataObservation[] = [];
		const monitor = createProjectMetadataMonitor({
			onMetadataUpdated: vi.fn(),
			onTaskMetadataObserved: (_id, _path, batch) => observations.push(...batch),
		});
		const task = {
			taskId: "task-1",
			columnId: "in_progress",
			branch: "branch/task-1",
			baseRef: "main",
			workingDirectory: "/worktrees/task-1",
			useWorktree: true,
		} as const;
		const input = { projectId: "project-1", projectPath: "/repo-1", board: createBoard([task]) };
		const blocked = createDeferred<CachedHomeGitMetadata>();
		const home = createHomeMetadata(input.projectPath, "main");
		try {
			await monitor.connectProject({ ...input, isDocumentVisible: false });
			loaderMocks.loadHomeGitMetadata.mockReturnValueOnce(blocked.promise);
			loaderMocks.loadTaskWorktreeMetadata
				.mockResolvedValueOnce(createTaskMetadata(task, { branch: "first" }))
				.mockResolvedValueOnce(createTaskMetadata(task, { branch: "last" }));
			const full = monitor.updateProjectState(input);
			await vi.advanceTimersByTimeAsync(60_000);
			expect(observations.map((item) => item.metadata.branch)).toEqual(["first"]);
			blocked.resolve(home);
			expect((await full).taskWorktrees[0]?.branch).toBe("last");
			expect(observations.map((item) => item.isCurrent())).toEqual([false, true]);
		} finally {
			blocked.resolve(home);
			await monitor.close();
		}
	});

	it("reruns a full refresh when tracked tasks change mid-flight", async () => {
		const monitor = createProjectMetadataMonitor({
			onMetadataUpdated: vi.fn(),
		});
		const boardOne = createBoard([{ taskId: "task-1", columnId: "in_progress" }]);
		const boardTwo = createBoard([
			{ taskId: "task-1", columnId: "in_progress" },
			{ taskId: "task-2", columnId: "review" },
		]);

		await monitor.connectProject({
			projectId: "project-1",
			projectPath: "/repo-1",
			board: boardOne,
		});

		const blockedTaskOneRefresh = createDeferred<CachedTaskWorktreeMetadata>();
		let sawBlockedPass = false;
		let taskTwoLoadCount = 0;
		loaderMocks.loadTaskWorktreeMetadata.mockImplementation(
			async (_projectPath: string, task: TrackedTaskWorktree) => {
				if (task.taskId === "task-1" && !sawBlockedPass) {
					sawBlockedPass = true;
					return await blockedTaskOneRefresh.promise;
				}
				if (task.taskId === "task-2") {
					taskTwoLoadCount += 1;
				}
				return createTaskMetadata(task);
			},
		);

		const firstUpdatePromise = monitor.updateProjectState({
			projectId: "project-1",
			projectPath: "/repo-1",
			board: boardOne,
		});
		await vi.waitFor(() => {
			expect(sawBlockedPass).toBe(true);
		});

		const secondUpdatePromise = monitor.updateProjectState({
			projectId: "project-1",
			projectPath: "/repo-1",
			board: boardTwo,
		});

		blockedTaskOneRefresh.resolve(
			createTaskMetadata({
				taskId: "task-1",
				baseRef: "main",
				workingDirectory: "/worktrees/task-1",
			}),
		);

		const firstSnapshot = await firstUpdatePromise;
		const secondSnapshot = await secondUpdatePromise;

		expect(taskTwoLoadCount).toBe(1);
		expect(firstSnapshot.taskWorktrees.map((task) => task.taskId)).toEqual(["task-1", "task-2"]);
		expect(secondSnapshot.taskWorktrees.map((task) => task.taskId)).toEqual(["task-1", "task-2"]);

		monitor.close();
	});

	it("keeps cached Git data display-only after a board branch change until a probe verifies it", async () => {
		vi.useFakeTimers();
		const onTaskMetadataObserved = vi.fn();
		const monitor = createProjectMetadataMonitor({ onMetadataUpdated: vi.fn(), onTaskMetadataObserved });
		const task = {
			taskId: "task-1",
			columnId: "in_progress",
			branch: "A",
			baseRef: "",
			workingDirectory: "/worktrees/task-1",
			useWorktree: true,
		} as const;
		const input = { projectId: "project-1", projectPath: "/repo-1", isDocumentVisible: false };
		const cached = {
			...createTaskMetadata(task, { branch: "A" }),
			baseRefCommit: null,
			originBaseRefCommit: null,
		};
		try {
			loaderMocks.loadTaskWorktreeMetadata.mockResolvedValue(cached);
			await monitor.connectProject({ ...input, board: createBoard([task]) });
			// Exercise the actual projection: failure and a verified token match both reuse the same object.
			loaderMocks.loadTaskWorktreeMetadataBatch.mockImplementation(loadTaskWorktreeMetadataBatch);
			workdirMocks.probeGitWorkdirState.mockRejectedValue(new Error("probe unavailable"));
			const board = createBoard([{ ...task, branch: "B" }]);
			const fallback = await monitor.updateProjectState({ ...input, board });
			expect(fallback.taskWorktrees[0]).toBe(cached.data);
			monitor.setFocusedTask(input.projectId, task.taskId);
			await vi.advanceTimersByTimeAsync(0);
			expect(workdirMocks.probeGitWorkdirState).toHaveBeenCalledTimes(2);
			expect(onTaskMetadataObserved).not.toHaveBeenCalled();
			expect(workdirMocks.resolveBaseRefForBranch).not.toHaveBeenCalled();

			workdirMocks.probeGitWorkdirState.mockResolvedValue({ stateToken: cached.stateToken });
			const verified = await monitor.updateProjectState({ ...input, board });
			expect(verified.taskWorktrees[0]).toBe(cached.data);
			expect(onTaskMetadataObserved).toHaveBeenCalledWith(input.projectId, input.projectPath, [
				expect.objectContaining({ expected: expect.objectContaining({ branch: "B" }), metadata: cached.data }),
			]);
		} finally {
			await monitor.close();
		}
	});

	it("does not assign an isolated checkout from a failed first Git probe", async () => {
		const onTaskMetadataObserved = vi.fn();
		const monitor = createProjectMetadataMonitor({ onMetadataUpdated: vi.fn(), onTaskMetadataObserved });
		loaderMocks.loadTaskWorktreeMetadataBatch.mockImplementation(loadTaskWorktreeMetadataBatch);
		workdirMocks.probeGitWorkdirState.mockRejectedValue(new Error("probe unavailable"));
		try {
			const snapshot = await monitor.connectProject({
				projectId: "project-1",
				projectPath: "/repo-1",
				isDocumentVisible: false,
				board: createBoard([{ taskId: "task-1", columnId: "review", workingDirectory: null, useWorktree: true }]),
			});
			expect(snapshot.taskWorktrees[0]).toMatchObject({ exists: true, branch: null });
			expect(onTaskMetadataObserved).not.toHaveBeenCalled();
		} finally {
			await monitor.close();
		}
	});

	it.each(["A", undefined])("keeps inference on a duplicate targeted probe (board %s)", async (branch) => {
		vi.useFakeTimers();
		const observations: TaskMetadataObservation[] = [];
		const monitor = createProjectMetadataMonitor({
			onMetadataUpdated: vi.fn(),
			onTaskMetadataObserved: (_id, _path, batch) => observations.push(...batch),
		});
		const task = {
			taskId: "task-1",
			columnId: "in_progress",
			branch,
			baseRef: "manual",
			workingDirectory: "/worktrees/task-1",
			useWorktree: true,
		} as const;
		const input = { projectId: "project-1", projectPath: "/repo-1", board: createBoard([task]) };
		const started = createDeferred<void>();
		const inference = createDeferred<string>();
		try {
			loaderMocks.loadTaskWorktreeMetadata.mockResolvedValue(createTaskMetadata(task, { branch: "A" }));
			await monitor.connectProject({ ...input, isDocumentVisible: false });
			expect(workdirMocks.resolveBaseRefForBranch).not.toHaveBeenCalled();
			if (!branch) {
				expect(observations).toHaveLength(1);
				expect(observations[0]?.inferredBaseRef).toBeUndefined();
			}
			observations.length = 0;
			loaderMocks.loadTaskWorktreeMetadata.mockResolvedValue(createTaskMetadata(task, { branch: "B" }));
			workdirMocks.resolveBaseRefForBranch
				.mockImplementationOnce(() => {
					started.resolve();
					return inference.promise;
				})
				.mockResolvedValue("develop");
			const full = monitor.updateProjectState(input);
			await started.promise;
			monitor.requestTaskRefresh(input.projectId, task.taskId);
			await vi.advanceTimersByTimeAsync(0);
			inference.resolve("obsolete");
			await full;
			expect(observations).toMatchObject([{ metadata: { branch: "B" }, inferredBaseRef: "develop" }]);
			expect(observations[0]?.isCurrent()).toBe(true);
		} finally {
			inference.resolve("obsolete");
			await monitor.close();
		}
	});

	it("drains pending branch inference on close without forwarding its late observation", async () => {
		vi.useFakeTimers();
		const onTaskMetadataObserved = vi.fn();
		const monitor = createProjectMetadataMonitor({ onMetadataUpdated: vi.fn(), onTaskMetadataObserved });
		const started = createDeferred<void>();
		const inference = createDeferred<string>();
		workdirMocks.resolveBaseRefForBranch.mockImplementationOnce(() => {
			started.resolve();
			return inference.promise;
		});
		const connecting = monitor.connectProject({
			projectId: "project-1",
			projectPath: "/repo-1",
			isDocumentVisible: false,
			board: createBoard([{ taskId: "task-1", columnId: "in_progress", branch: "old" }]),
		});
		await started.promise;
		const closed = vi.fn();
		const closing = monitor.close().then(closed);
		try {
			await vi.advanceTimersByTimeAsync(0);
			expect(closed).not.toHaveBeenCalled();
		} finally {
			inference.resolve("develop");
			await Promise.all([connecting, closing]);
		}
		expect(closed).toHaveBeenCalledOnce();
		expect(onTaskMetadataObserved).not.toHaveBeenCalled();
	});

	it("contains a scoped config failure and retries inference on the next successful sample", async () => {
		const observations: TaskMetadataObservation[] = [];
		const getProjectDefaultBaseRef = vi
			.fn()
			.mockRejectedValueOnce(new Error("config unavailable"))
			.mockResolvedValue("main");
		const monitor = createProjectMetadataMonitor({
			onMetadataUpdated: vi.fn(),
			onTaskMetadataObserved: (_id, _path, batch) => observations.push(...batch),
			getProjectDefaultBaseRef,
		});
		const input = {
			projectId: "project-1",
			projectPath: "/repo-1",
			board: createBoard([
				{ taskId: "task-1", columnId: "in_progress", branch: "old", baseRef: "manual" },
				{ taskId: "task-2", columnId: "review" },
			]),
		};
		try {
			const snapshot = await monitor.connectProject({ ...input, isDocumentVisible: false });
			expect(snapshot.taskWorktrees[0]?.branch).toBe("branch/task-1");
			expect(getProjectDefaultBaseRef).toHaveBeenCalledWith(input.projectId, input.projectPath);
			expect(workdirMocks.resolveBaseRefForBranch).not.toHaveBeenCalled();
			expect(observations.map((item) => item.expected.taskId)).toEqual(["task-2"]);
			observations.length = 0;
			workdirMocks.resolveBaseRefForBranch.mockResolvedValue("develop");
			await monitor.updateProjectState(input);
			expect(observations[0]).toMatchObject({ metadata: { branch: "branch/task-1" }, inferredBaseRef: "develop" });
		} finally {
			await monitor.close();
		}
	});

	it("routes manual non-focused task refreshes through branch-change handling", async () => {
		const onMetadataUpdated = vi.fn();
		const onTaskMetadataObserved = vi.fn();
		const branchByTaskId = new Map<string, string | null>([
			["task-1", "feature/task-1"],
			["task-2", "feature/task-2-old"],
		]);

		loaderMocks.loadTaskWorktreeMetadata.mockImplementation(
			async (_projectPath: string, task: TrackedTaskWorktree) => {
				return createTaskMetadata(task, {
					branch: branchByTaskId.get(task.taskId) ?? null,
				});
			},
		);
		workdirMocks.resolveBaseRefForBranch.mockResolvedValue("develop");

		const monitor = createProjectMetadataMonitor({
			onMetadataUpdated,
			onTaskMetadataObserved,
			getProjectDefaultBaseRef: () => "main",
		});

		await monitor.connectProject({
			projectId: "project-1",
			projectPath: "/repo-1",
			board: createBoard([
				{ taskId: "task-1", columnId: "in_progress" },
				{ taskId: "task-2", columnId: "review" },
			]),
		});
		monitor.setFocusedTask("project-1", "task-1");

		onMetadataUpdated.mockClear();
		onTaskMetadataObserved.mockClear();
		workdirMocks.resolveBaseRefForBranch.mockClear();
		branchByTaskId.set("task-2", "feature/task-2-new");

		monitor.requestTaskRefresh("project-1", "task-2");
		await vi.waitFor(() => {
			expect(workdirMocks.resolveBaseRefForBranch).toHaveBeenCalledWith(
				"/worktrees/task-2",
				"feature/task-2-new",
				"main",
			);
			expect(onTaskMetadataObserved).toHaveBeenCalledWith("project-1", "/repo-1", [
				expect.objectContaining({
					expected: expect.objectContaining({
						taskId: "task-2",
						taskCreatedAt: 1,
						baseRef: "main",
						workingDirectory: "/worktrees/task-2",
					}),
					inferredBaseRef: "develop",
				}),
			]);
			expect(onMetadataUpdated).toHaveBeenCalledWith(
				"project-1",
				expect.objectContaining({
					taskWorktrees: expect.arrayContaining([
						expect.objectContaining({ taskId: "task-2", branch: "feature/task-2-new" }),
					]),
				}),
			);
		});

		monitor.close();
	});

	it("broadcasts an unresolved base ref when branch-change inference has no answer", async () => {
		const onTaskMetadataObserved = vi.fn();
		let branch = "feature/old";
		loaderMocks.loadTaskWorktreeMetadata.mockImplementation(
			async (_projectPath: string, task: TrackedTaskWorktree) => {
				return createTaskMetadata(task, { branch });
			},
		);
		workdirMocks.resolveBaseRefForBranch.mockResolvedValue(null);

		const monitor = createProjectMetadataMonitor({
			onMetadataUpdated: vi.fn(),
			onTaskMetadataObserved,
			getProjectDefaultBaseRef: () => "main",
		});

		await monitor.connectProject({
			projectId: "project-1",
			projectPath: "/repo-1",
			board: createBoard([{ taskId: "task-1", columnId: "in_progress" }]),
		});

		onTaskMetadataObserved.mockClear();
		branch = "main";
		monitor.requestTaskRefresh("project-1", "task-1");

		await vi.waitFor(() => {
			expect(workdirMocks.resolveBaseRefForBranch).toHaveBeenCalledWith("/worktrees/task-1", "main", "main");
			expect(onTaskMetadataObserved).toHaveBeenCalledWith("project-1", "/repo-1", [
				expect.objectContaining({ inferredBaseRef: "" }),
			]);
		});

		monitor.close();
	});

	it("follows a successful remote fetch with home and focused-task refreshes", async () => {
		vi.useFakeTimers();

		const seenHomeStateTokens: Array<string | null> = [];
		const refreshedTasks: string[] = [];
		loaderMocks.loadHomeGitMetadata.mockImplementation(
			async (projectPath: string, currentHomeGit: CachedHomeGitMetadata) => {
				seenHomeStateTokens.push(currentHomeGit.stateToken);
				return createHomeMetadata(projectPath, `home-${seenHomeStateTokens.length}`, currentHomeGit);
			},
		);
		loaderMocks.loadTaskWorktreeMetadata.mockImplementation(
			async (_projectPath: string, task: TrackedTaskWorktree) => {
				refreshedTasks.push(task.taskId);
				return createTaskMetadata(task);
			},
		);

		const monitor = createProjectMetadataMonitor({
			onMetadataUpdated: vi.fn(),
		});

		await monitor.connectProject({
			projectId: "project-1",
			projectPath: "/repo-1",
			board: createBoard([{ taskId: "task-1", columnId: "in_progress" }]),
		});
		monitor.setFocusedTask("project-1", "task-1");

		seenHomeStateTokens.length = 0;
		refreshedTasks.length = 0;
		workdirMocks.runGit.mockClear();

		await vi.advanceTimersByTimeAsync(120_000);

		expect(workdirMocks.runGit).toHaveBeenCalledWith(
			"/repo-1",
			["fetch", "--all", "--prune"],
			expect.objectContaining({
				env: expect.objectContaining({ GIT_TERMINAL_PROMPT: "0" }),
			}),
		);
		expect(seenHomeStateTokens).toContain(null);
		expect(refreshedTasks).toContain("task-1");

		monitor.close();
	});

	it("reports remote fetch failures through the owning metadata subsystem", async () => {
		workdirMocks.runGit.mockResolvedValue({ ok: false, stdout: "", stderr: "offline", exitCode: 1 });
		const onRemoteFetchCompleted = vi.fn();
		const monitor = createProjectMetadataMonitor({
			onMetadataUpdated: vi.fn(),
			onRemoteFetchCompleted,
		});

		await monitor.connectProject({
			projectId: "project-1",
			projectPath: "/repo-1",
			board: createBoard([]),
		});
		await vi.waitFor(() => {
			expect(onRemoteFetchCompleted).toHaveBeenCalledWith(
				"project-1",
				expect.objectContaining({ succeeded: false, errorClass: "GitCommandFailed" }),
			);
		});
		expect(monitor.getDiagnosticSnapshot().projects[0]?.remoteFetch).toMatchObject({
			lastSucceeded: false,
			lastErrorClass: "GitCommandFailed",
		});

		monitor.close();
	});

	describe("idle grace retention", () => {
		it("serves the retained cache immediately on reconnect, then refreshes in the background", async () => {
			const onMetadataUpdated = vi.fn();
			const monitor = createProjectMetadataMonitor({ onMetadataUpdated });
			let branch = "initial";
			loaderMocks.loadHomeGitMetadata.mockImplementation(
				async (projectPath: string, currentHomeGit: CachedHomeGitMetadata) => {
					return createHomeMetadata(projectPath, branch, currentHomeGit);
				},
			);
			const project = { projectId: "grace", projectPath: "/repo-grace", board: createBoard([]) };
			try {
				await monitor.connectProject({ ...project, clientId: "first" });
				expect(onMetadataUpdated).toHaveBeenCalledWith(
					"grace",
					expect.objectContaining({ homeGitSummary: expect.objectContaining({ currentBranch: "initial" }) }),
				);

				monitor.disconnectProject("grace", "first");
				// Still inside the grace window: the controller is retained idle
				// (polling stopped) instead of being torn down immediately.
				expect(monitor.getDiagnosticSnapshot().projects[0]?.connectedClientCount).toBe(0);

				branch = "updated";
				onMetadataUpdated.mockClear();

				const reconnectSnapshot = await monitor.connectProject({ ...project, clientId: "second" });
				// Delivered immediately from the retained cache — still
				// "initial", not blocked on a fresh probe reflecting "updated".
				expect(reconnectSnapshot.homeGitSummary?.currentBranch).toBe("initial");
				expect(onMetadataUpdated).toHaveBeenCalledWith(
					"grace",
					expect.objectContaining({ homeGitSummary: expect.objectContaining({ currentBranch: "initial" }) }),
				);

				await vi.waitFor(() => {
					expect(onMetadataUpdated).toHaveBeenCalledWith(
						"grace",
						expect.objectContaining({ homeGitSummary: expect.objectContaining({ currentBranch: "updated" }) }),
					);
				});
			} finally {
				monitor.close();
			}
		});

		it("skips a redundant remote fetch on reconnect within the fetch cadence", async () => {
			const monitor = createProjectMetadataMonitor({ onMetadataUpdated: vi.fn() });
			const project = { projectId: "cadence", projectPath: "/repo-cadence", board: createBoard([]) };
			try {
				await monitor.connectProject({ ...project, clientId: "first" });
				expect(workdirMocks.runGit).toHaveBeenCalledTimes(1);

				monitor.disconnectProject("cadence", "first");
				workdirMocks.runGit.mockClear();

				await monitor.connectProject({ ...project, clientId: "second" });
				// Reconnecting immediately after is still well inside the
				// remote-fetch cadence window: no redundant `git fetch`, and the
				// last-fetch time survived the disconnect/reconnect.
				expect(workdirMocks.runGit).not.toHaveBeenCalled();
			} finally {
				monitor.close();
			}
		});

		it("fully retires an idle controller once the grace window elapses without a reconnect", async () => {
			vi.useFakeTimers();
			const monitor = createProjectMetadataMonitor({ onMetadataUpdated: vi.fn() });
			const project = { projectId: "expires", projectPath: "/repo-expires", board: createBoard([]) };
			try {
				await monitor.connectProject({ ...project, clientId: "first" });
				monitor.disconnectProject("expires", "first");
				expect(monitor.getDiagnosticSnapshot().projects[0]?.connectedClientCount).toBe(0);

				await vi.advanceTimersByTimeAsync(PROJECT_METADATA_IDLE_RETIREMENT_GRACE_MS - 1);
				expect(monitor.getDiagnosticSnapshot().projects).not.toEqual([]);

				await vi.advanceTimersByTimeAsync(1);
				expect(monitor.getDiagnosticSnapshot().projects).toEqual([]);
			} finally {
				monitor.close();
			}
		});

		it("purgeProject drops the retained idle cache so a later reconnect probes fresh", async () => {
			const monitor = createProjectMetadataMonitor({ onMetadataUpdated: vi.fn() });
			const project = { projectId: "purge", projectPath: "/repo-purge", board: createBoard([]) };
			try {
				await monitor.connectProject({ ...project, clientId: "first" });
				monitor.disconnectProject("purge", "first");
				expect(monitor.getDiagnosticSnapshot().projects[0]?.connectedClientCount).toBe(0);

				monitor.purgeProject("purge");
				expect(monitor.getDiagnosticSnapshot().projects).toEqual([]);

				loaderMocks.loadHomeGitMetadata.mockClear();
				await monitor.connectProject({ ...project, clientId: "second" });
				// A fresh probe ran because the retained cache (and controller)
				// was purged outright, not merely hidden behind the grace window.
				expect(loaderMocks.loadHomeGitMetadata).toHaveBeenCalled();
			} finally {
				monitor.close();
			}
		});

		it("delivers the cached snapshot once on resume when nothing changed", async () => {
			const onMetadataUpdated = vi.fn();
			const monitor = createProjectMetadataMonitor({ onMetadataUpdated });
			const project = { projectId: "once", projectPath: "/repo-once", board: createBoard([]) };
			try {
				await monitor.connectProject({ ...project, clientId: "first" });
				monitor.disconnectProject("once", "first");
				onMetadataUpdated.mockClear();
				// Unchanged repository: the loader returns the cached home metadata.
				loaderMocks.loadHomeGitMetadata.mockReset();
				loaderMocks.loadHomeGitMetadata.mockImplementation(
					async (_projectPath: string, currentHomeGit: CachedHomeGitMetadata) => currentHomeGit,
				);
				await monitor.connectProject({ ...project, clientId: "second" });
				await vi.waitFor(() => expect(loaderMocks.loadHomeGitMetadata).toHaveBeenCalled());
				await new Promise((resolveWait) => setTimeout(resolveWait, 20));
				expect(onMetadataUpdated).toHaveBeenCalledTimes(1);
			} finally {
				monitor.close();
			}
		});

		it("records refresh requests while idle without running Git, then honors them on resume", async () => {
			const monitor = createProjectMetadataMonitor({ onMetadataUpdated: vi.fn() });
			const board = createBoard([
				{ taskId: "task-1", columnId: "in_progress", workingDirectory: "/worktrees/task-1" },
			]);
			const project = { projectId: "idle", projectPath: "/repo-idle", board };
			try {
				await monitor.connectProject({ ...project, clientId: "first" });
				monitor.disconnectProject("idle", "first");
				loaderMocks.loadHomeGitMetadata.mockClear();
				loaderMocks.loadTaskWorktreeMetadata.mockClear();

				monitor.requestHomeRefresh("idle");
				monitor.requestTaskRefresh("idle", "task-1");
				monitor.setFocusedTask("idle", "task-1");
				await new Promise((resolveWait) => setTimeout(resolveWait, 20));
				expect(loaderMocks.loadHomeGitMetadata).not.toHaveBeenCalled();
				expect(loaderMocks.loadTaskWorktreeMetadata).not.toHaveBeenCalled();

				await monitor.connectProject({ ...project, clientId: "second" });
				await vi.waitFor(() => {
					expect(loaderMocks.loadTaskWorktreeMetadata).toHaveBeenCalled();
					expect(loaderMocks.loadHomeGitMetadata).toHaveBeenCalled();
				});
				expect(monitor.getDiagnosticSnapshot().projects[0]?.focusedTaskId).toBe("task-1");
			} finally {
				monitor.close();
			}
		});

		it("retries a failed remote fetch on reconnect instead of treating it as the cadence", async () => {
			const monitor = createProjectMetadataMonitor({ onMetadataUpdated: vi.fn() });
			const project = { projectId: "failed-fetch", projectPath: "/repo-failed-fetch", board: createBoard([]) };
			workdirMocks.runGit.mockResolvedValueOnce({ ok: false, stdout: "", stderr: "synthetic", exitCode: 1 });
			try {
				await monitor.connectProject({ ...project, clientId: "first" });
				await vi.waitFor(() => expect(workdirMocks.runGit).toHaveBeenCalledTimes(1));
				monitor.disconnectProject("failed-fetch", "first");
				await monitor.connectProject({ ...project, clientId: "second" });
				await vi.waitFor(() => expect(workdirMocks.runGit).toHaveBeenCalledTimes(2));
			} finally {
				monitor.close();
			}
		});

		it("purgeProject is a safe no-op for a project with no retained controller", () => {
			const monitor = createProjectMetadataMonitor({ onMetadataUpdated: vi.fn() });
			expect(() => monitor.purgeProject("never-connected")).not.toThrow();
			monitor.close();
		});
	});
});
