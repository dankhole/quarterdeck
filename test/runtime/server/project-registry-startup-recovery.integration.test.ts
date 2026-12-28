import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const stateMocks = vi.hoisted(() => ({
	loadProjectContext: vi.fn(async () => null),
	loadProjectState: vi.fn(),
	loadSavedProjectStateById: vi.fn(),
	loadProjectScopeById: vi.fn(),
	updateProjectIndexMetadata: vi.fn(),
	loadProjectBoardSnapshotById: vi.fn(),
	listProjectIndexEntries: vi.fn(async (): Promise<Array<{ projectId: string; repoPath: string }>> => []),
	removeProjectIndexEntry: vi.fn(),
	removeProjectStateFiles: vi.fn(),
}));
const agentMocks = vi.hoisted(() => ({
	resolveAgentCommand: vi.fn(),
}));
const workdirMocks = vi.hoisted(() => ({
	assertTaskWorktreeRegistration: vi.fn(async () => {}),
	pathExists: vi.fn(async () => true),
	resolveTaskCwd: vi.fn(async () => "/tmp/project-worktree"),
}));
const prepareAgentLaunchMock = vi.hoisted(() => vi.fn());
const ptySessionSpawnMock = vi.hoisted(() => vi.fn());
const ownershipMocks = vi.hoisted(() => ({
	listActive: vi.fn(async (): Promise<Array<{ taskId: string; taskCreatedAt: number }>> => []),
	listOwnership: vi.fn(
		async (): Promise<Array<{ taskId: string; state: string; ownerProcess: { processKind: string } | null }>> => [],
	),
}));

vi.mock("../../../src/state", () => ({
	isUnderWorktreesHome: vi.fn(() => false),
	listProjectIndexEntries: stateMocks.listProjectIndexEntries,
	loadProjectBoardById: vi.fn(),
	loadProjectBoardSnapshotById: stateMocks.loadProjectBoardSnapshotById,
	loadProjectContext: stateMocks.loadProjectContext,
	loadProjectScopeById: stateMocks.loadProjectScopeById,
	loadSavedProjectStateById: stateMocks.loadSavedProjectStateById,
	updateProjectIndexMetadata: stateMocks.updateProjectIndexMetadata,
	loadProjectState: stateMocks.loadProjectState,
	removeProjectIndexEntry: stateMocks.removeProjectIndexEntry,
	removeProjectStateFiles: stateMocks.removeProjectStateFiles,
}));

vi.mock("../../../src/state/project-relocation-journal", () => ({
	readProjectRelocationJournal: vi.fn(async () => null),
}));

vi.mock("../../../src/config", () => ({
	DEFAULT_WORKTREE_SYSTEM_PROMPT_TEMPLATE: "",
	resolveAgentCommand: agentMocks.resolveAgentCommand,
	resolveAgentCommandForLaunch: agentMocks.resolveAgentCommand,
	preserveUnavailableRuntimeConfig: vi.fn((_projectId, loaded) => loaded),
	toGlobalRuntimeConfigState: vi.fn((config) => config),
}));

vi.mock("../../../src/workdir", () => ({
	assertTaskWorktreeRegistration: workdirMocks.assertTaskWorktreeRegistration,
	cleanStaleIndexLockForWorktree: vi.fn(async () => undefined),
	pathExists: workdirMocks.pathExists,
	resolveTaskCwd: workdirMocks.resolveTaskCwd,
}));

vi.mock("../../../src/workdir/task-worktree-setup", () => ({
	finishTaskWorktreeSetup: vi.fn(async () => undefined),
}));

vi.mock("../../../src/terminal/agent-session-adapters.js", () => ({
	prepareAgentLaunch: prepareAgentLaunchMock,
}));

vi.mock("../../../src/terminal/pty-session.js", () => ({
	PtySession: {
		spawn: ptySessionSpawnMock,
	},
}));

vi.mock("../../../src/state/project-task-lifecycle-operation-store", () => ({
	ProjectTaskLifecycleOperationStore: class {
		listActive = ownershipMocks.listActive;
	},
}));

vi.mock("../../../src/state/project-execution-ownership-store", () => ({
	ProjectExecutionOwnershipStore: class {
		listOwnership = ownershipMocks.listOwnership;
	},
}));

import type { RuntimeConfigState } from "../../../src/config";
import {
	deriveTaskIndicatorState,
	type RuntimeBoardCard,
	type RuntimeProjectStateResponse,
	runtimeTaskSessionSummarySchema,
} from "../../../src/core";
import type { RuntimeDiagnostics } from "../../../src/diagnostics";
import * as orphanMaintenance from "../../../src/server/project-orphan-maintenance";
import { createProjectRegistry, type ProjectRegistry } from "../../../src/server/project-registry";
import { LEGACY_STARTUP_SEMANTIC_STATE_WARNING, type TerminalSessionManager } from "../../../src/terminal";
import { createTestTaskSessionSummary } from "../../utilities/task-session-factory";

interface MockSpawnRequest {
	onData?: (chunk: Buffer) => void;
	onExit?: (event: { exitCode: number | null; signal?: number }) => void;
}

function createDeferred(): { promise: Promise<void>; resolve: () => void } {
	let resolvePromise: (() => void) | undefined;
	const promise = new Promise<void>((resolve) => {
		resolvePromise = resolve;
	});
	return { promise, resolve: () => resolvePromise?.() };
}

function createRuntimeConfig(): RuntimeConfigState {
	return {
		selectedAgentId: "codex",
		claudeLaunchPermissionMode: "plan",
		worktreeSystemPromptTemplate: "",
	} as RuntimeConfigState;
}

function createProjectState(): RuntimeProjectStateResponse {
	const card: RuntimeBoardCard = {
		id: "task-1",
		title: "Interrupted task",
		prompt: "Continue the work",
		baseRef: "main",
		agentId: "codex",
		useWorktree: true,
		workingDirectory: "/tmp/project-worktree",
		createdAt: 1,
		updatedAt: 1,
	};
	return {
		repoPath: "/tmp/project",
		statePath: "/tmp/state",
		git: {
			currentBranch: "main",
			defaultBranch: "main",
			branches: ["main"],
		},
		board: {
			columns: [
				{ id: "in_progress", title: "In Progress", cards: [card] },
				{ id: "review", title: "Review", cards: [] },
				{ id: "trash", title: "Trash", cards: [] },
			],
		},
		sessions: {
			"task-1": runtimeTaskSessionSummarySchema.parse({
				...createTestTaskSessionSummary({ taskId: "task-1" }),
				state: "interrupted",
				reviewReason: "interrupted",
				agentId: "codex",
				resumeSessionId: "session-1",
			}),
		},
		revision: 1,
	};
}

describe("project registry startup recovery integration", () => {
	let registry: ProjectRegistry | null = null;
	let manager: TerminalSessionManager | null = null;

	beforeEach(() => {
		stateMocks.loadProjectContext.mockClear();
		stateMocks.loadProjectScopeById.mockReset();
		stateMocks.loadProjectScopeById.mockImplementation(async (projectId: string) => {
			const entries = (await stateMocks.listProjectIndexEntries.getMockImplementation()?.()) ?? [];
			return entries.find((entry) => entry.projectId === projectId) ?? { projectId, repoPath: "/tmp/project" };
		});
		stateMocks.updateProjectIndexMetadata.mockReset();
		stateMocks.updateProjectIndexMetadata.mockResolvedValue({});
		stateMocks.loadSavedProjectStateById.mockReset();
		stateMocks.loadSavedProjectStateById.mockResolvedValue(createProjectState());
		stateMocks.loadProjectState.mockReset();
		stateMocks.loadProjectState.mockResolvedValue(createProjectState());
		stateMocks.loadProjectBoardSnapshotById.mockReset();
		stateMocks.loadProjectBoardSnapshotById.mockResolvedValue({
			board: createProjectState().board,
			revision: 1,
		});
		stateMocks.listProjectIndexEntries.mockReset();
		stateMocks.listProjectIndexEntries.mockResolvedValue([]);
		stateMocks.removeProjectIndexEntry.mockReset();
		stateMocks.removeProjectStateFiles.mockReset();
		agentMocks.resolveAgentCommand.mockReset();
		agentMocks.resolveAgentCommand.mockResolvedValue({
			agentId: "codex",
			label: "OpenAI Codex",
			command: "codex",
			binary: "codex",
			args: ["--model", "test"],
		});
		workdirMocks.assertTaskWorktreeRegistration.mockClear();
		workdirMocks.pathExists.mockClear();
		workdirMocks.resolveTaskCwd.mockClear();
		prepareAgentLaunchMock.mockReset();
		prepareAgentLaunchMock.mockImplementation(async (input: { args: string[]; binary?: string }) => ({
			binary: input.binary,
			args: [...input.args],
			env: {},
		}));
		ptySessionSpawnMock.mockReset();
		ptySessionSpawnMock.mockImplementation((_request: MockSpawnRequest) => ({
			pid: 1234,
			write: vi.fn(),
			resize: vi.fn(),
			pause: vi.fn(),
			resume: vi.fn(),
			stop: vi.fn(),
			wasInterrupted: vi.fn(() => false),
		}));
		ownershipMocks.listActive.mockReset();
		ownershipMocks.listOwnership.mockReset();
		ownershipMocks.listOwnership.mockResolvedValue([]);
		registry = null;
		manager = null;
	});

	afterEach(() => {
		registry?.stopMaintenance();
		manager?.stopReconciliation();
		manager?.markInterruptedAndStopAll();
		vi.restoreAllMocks();
	});

	it("does not probe or register the launch directory when native desktop startup opts out", async () => {
		const config = createRuntimeConfig();
		const probeGitRepository = vi.fn(async () => "repository" as const);
		registry = await createProjectRegistry({
			cwd: "/synthetic/home",
			registerCwdProject: false,
			loadGlobalRuntimeConfig: async () => config,
			loadRuntimeConfig: async () => config,
			probeGitRepository,
			pathIsDirectory: async () => true,
		});
		expect(probeGitRepository).not.toHaveBeenCalled();
		expect(stateMocks.loadProjectContext).not.toHaveBeenCalled();
		expect(registry.getActiveProjectId()).toBeNull();
	});

	it("observes managers created outside mobile and detaches on relocation and removal", async () => {
		const config = createRuntimeConfig();
		registry = await createProjectRegistry({
			cwd: "/synthetic/home",
			registerCwdProject: false,
			loadGlobalRuntimeConfig: async () => config,
			loadRuntimeConfig: async () => config,
			probeGitRepository: async () => "repository",
			pathIsDirectory: async () => true,
		});
		const listener = vi.fn();
		const unsubscribe = registry.subscribeToTerminalManagerChanges(listener);
		const old = await registry.ensureTerminalManagerForProject("project-1", "/tmp/project");
		expect(listener).toHaveBeenCalledWith("project-1", old);
		await registry.rebindProjectLocation("project-1", "/tmp/project");
		const rebound = registry.getTerminalManagerForProject("project-1");
		expect(rebound).not.toBeNull();
		expect(rebound).not.toBe(old);
		expect(listener.mock.calls).toEqual([
			["project-1", old],
			["project-1", null],
			["project-1", rebound],
		]);
		old.stopReconciliation();
		manager = rebound;
		registry.disposeProject("project-1", { stopTerminalSessions: false });
		expect(listener).toHaveBeenLastCalledWith("project-1", null);
		unsubscribe();
		await registry.ensureTerminalManagerForProject("project-1", "/tmp/project");
		expect(listener).toHaveBeenCalledTimes(4);
		registry.disposeProject("project-1", { stopTerminalSessions: false });
	});

	it("stops and drains local maintenance when diagnostic setup fails before the registry returns", async () => {
		const config = createRuntimeConfig();
		stateMocks.listProjectIndexEntries.mockResolvedValue([
			{ projectId: "project-1", repoPath: "/synthetic/project" },
		]);
		const timer = {
			start: vi.fn(),
			stop: vi.fn(),
			runNow: vi.fn(async () => undefined),
			waitForIdle: vi.fn(async () => undefined),
		};
		vi.spyOn(orphanMaintenance, "createProjectOrphanMaintenanceTimer").mockReturnValue(timer);
		const dispose = vi.fn();
		const failure = new Error("Diagnostic provider failed");
		const registerSnapshotProvider = vi
			.fn()
			.mockReturnValueOnce(dispose)
			.mockImplementationOnce(() => {
				throw failure;
			});
		await expect(
			createProjectRegistry({
				cwd: "/synthetic/home",
				loadGlobalRuntimeConfig: async () => config,
				loadRuntimeConfig: async () => config,
				probeGitRepository: async () => "not_repository",
				pathIsDirectory: async () => true,
				diagnostics: { registerSnapshotProvider } as unknown as RuntimeDiagnostics,
			}),
		).rejects.toBe(failure);
		expect(timer.start).toHaveBeenCalledOnce();
		expect(timer.stop).toHaveBeenCalledOnce();
		expect(timer.waitForIdle).toHaveBeenCalledOnce();
		expect(dispose).toHaveBeenCalledOnce();
	});

	it("fails manager hydration instead of replacing unreadable durable sessions with an empty store", async () => {
		const config = createRuntimeConfig();
		registry = await createProjectRegistry({
			cwd: "/tmp/runtime",
			loadGlobalRuntimeConfig: async () => config,
			loadRuntimeConfig: async () => config,
			probeGitRepository: async (projectPath) => (projectPath !== "/tmp/runtime" ? "repository" : "not_repository"),
			pathIsDirectory: async () => true,
			onTerminalManagerReady: (_projectId, readyManager) => {
				manager = readyManager;
			},
		});
		stateMocks.loadProjectState.mockRejectedValueOnce(new Error("sessions.json is unreadable"));

		await expect(registry.ensureTerminalManagerForProject("project-1", "/tmp/project")).rejects.toThrow(
			"sessions.json is unreadable",
		);
		expect(manager).toBeNull();
		expect(registry.getTerminalManagerForProject("project-1")).toBeNull();
	});

	it("fails project summary reads instead of fabricating zero task counts", async () => {
		const config = createRuntimeConfig();
		registry = await createProjectRegistry({
			cwd: "/tmp/runtime",
			loadGlobalRuntimeConfig: async () => config,
			loadRuntimeConfig: async () => config,
			probeGitRepository: async (projectPath) => (projectPath !== "/tmp/runtime" ? "repository" : "not_repository"),
			pathIsDirectory: async () => true,
		});
		stateMocks.loadProjectBoardSnapshotById.mockRejectedValueOnce(new Error("board.json is unreadable"));

		await expect(registry.buildProjectSummary("project-1", "/tmp/project")).rejects.toThrow(
			"board.json is unreadable",
		);
	});

	it("isolates unreadable session hydration without aborting runtime startup", async () => {
		stateMocks.listProjectIndexEntries.mockResolvedValue([{ projectId: "project-1", repoPath: "/tmp/project" }]);
		stateMocks.loadProjectState.mockRejectedValue(new Error("sessions.json is unreadable"));
		const config = createRuntimeConfig();
		registry = await createProjectRegistry({
			cwd: "/tmp/runtime",
			loadGlobalRuntimeConfig: async () => config,
			loadRuntimeConfig: async () => config,
			probeGitRepository: async (projectPath) => (projectPath !== "/tmp/runtime" ? "repository" : "not_repository"),
			pathIsDirectory: async () => true,
			onTerminalManagerReady: (_projectId, readyManager) => {
				manager = readyManager;
			},
		});
		const beforeRecovery = vi.fn(async () => ({ blockAllRecovery: false, blockedTasks: [] }));

		await expect(registry.initializeIndexedProjectsForStartup({ beforeRecovery })).resolves.toBe(0);
		expect(beforeRecovery).toHaveBeenCalledTimes(1);
		expect(manager).toBeNull();
		expect(registry.getTerminalManagerForProject("project-1")).toBeNull();
		await expect(registry.ensureTerminalManagerForProject("project-1", "/tmp/project")).rejects.toThrow(
			"sessions.json is unreadable",
		);
	});

	it("hydrates an interrupted card, waits for cleanup, prepares once, and launches the stored conversation", async () => {
		const startupCleanup = createDeferred();
		const config = createRuntimeConfig();
		registry = await createProjectRegistry({
			cwd: "/tmp/runtime",
			loadGlobalRuntimeConfig: async () => config,
			loadRuntimeConfig: async () => config,
			probeGitRepository: async (projectPath) => (projectPath !== "/tmp/runtime" ? "repository" : "not_repository"),
			pathIsDirectory: async () => true,
			waitForStartupAgentCleanup: async () => await startupCleanup.promise,
			onTerminalManagerReady: (_projectId, readyManager) => {
				manager = readyManager;
			},
		});

		const recovery = registry.resumeInterruptedSessions("project-1", "/tmp/project");
		await vi.waitFor(() => expect(manager).not.toBeNull());
		expect(prepareAgentLaunchMock).not.toHaveBeenCalled();
		expect(ptySessionSpawnMock).not.toHaveBeenCalled();

		startupCleanup.resolve();
		await vi.waitFor(() => expect(prepareAgentLaunchMock).toHaveBeenCalledTimes(1));
		const launchInput = prepareAgentLaunchMock.mock.calls[0]?.[0] as {
			hookSessionInstanceId: string;
			resumeSessionId?: string;
			cwd: string;
			agentId: string;
		};
		expect(launchInput).toMatchObject({
			resumeSessionId: "session-1",
			cwd: "/tmp/project-worktree",
			agentId: "codex",
		});

		manager?.recordHookReceived("task-1");
		expect(
			manager?.observeTaskSessionLaunchHook("task-1", {
				sessionInstanceId: launchInput.hookSessionInstanceId,
				sessionId: "session-1",
			}),
		).toBe(true);

		await expect(recovery).resolves.toBe(1);
		expect(ptySessionSpawnMock).toHaveBeenCalledTimes(1);
		expect(agentMocks.resolveAgentCommand).toHaveBeenCalledTimes(1);
		expect(workdirMocks.pathExists).toHaveBeenCalledTimes(1);
		expect(workdirMocks.assertTaskWorktreeRegistration).toHaveBeenCalledWith("/tmp/project-worktree");
		expect(workdirMocks.resolveTaskCwd).not.toHaveBeenCalled();
		expect(stateMocks.loadProjectState).toHaveBeenCalledTimes(3);
		expect(manager?.store.getSummary("task-1")).toMatchObject({
			state: "awaiting_review",
			reviewReason: "interrupted",
			pid: 1234,
			startupRecoveryRequired: false,
			startupRecoverySemanticStateUncertain: true,
			warningMessage: LEGACY_STARTUP_SEMANTIC_STATE_WARNING,
		});
	});

	async function queueRecoveryBehindCleanup() {
		const cleanup = createDeferred();
		const config = createRuntimeConfig();
		registry = await createProjectRegistry({
			cwd: "/tmp/runtime",
			loadGlobalRuntimeConfig: async () => config,
			loadRuntimeConfig: async () => config,
			probeGitRepository: async (path) => (path === "/tmp/project" ? "repository" : "not_repository"),
			pathIsDirectory: async () => true,
			waitForStartupAgentCleanup: () => cleanup.promise,
		});
		manager = await registry.ensureTerminalManagerForProject("project-1", "/tmp/project");
		const recovery = registry.resumeInterruptedSessions("project-1", "/tmp/project");
		await vi.waitFor(() => expect(manager?.hasPendingTaskSessionLaunch("task-1")).toBe(true));
		return { cleanup, recovery, queuedManager: manager, queuedRegistry: registry };
	}

	it.each(["agent resolution", "adapter preparation"])(
		"drains %s on shutdown without spawning or consuming the saved handoff",
		async (stage) => {
			const gate = createDeferred();
			const prepare = stage === "agent resolution" ? agentMocks.resolveAgentCommand : prepareAgentLaunchMock;
			prepare.mockImplementationOnce(async () => {
				await gate.promise;
				return { agentId: "codex", binary: "codex", args: [], env: {} };
			});
			const { cleanup, recovery, queuedManager, queuedRegistry } = await queueRecoveryBehindCleanup();
			const original = queuedManager.store.getSummary("task-1");
			cleanup.resolve();
			await vi.waitFor(() => expect(prepare).toHaveBeenCalledOnce());
			queuedRegistry.stopMaintenance();
			const snapshot = vi.fn();
			const drained = queuedRegistry.waitForMaintenance?.().then(snapshot);
			await new Promise<void>((resolve) => setImmediate(resolve));
			expect(snapshot).not.toHaveBeenCalled();
			gate.resolve();
			await drained;
			expect(snapshot).toHaveBeenCalledOnce();
			await recovery;
			expect(ptySessionSpawnMock).not.toHaveBeenCalled();
			expect(queuedManager.hasPendingOwnedProcessLaunches()).toBe(false);
			expect(queuedManager.store.getSummary("task-1")).toEqual(original);
		},
	);

	it.each(["registered", "registration failed", "exited early"])(
		"drains a shutdown racing a native launch (%s) and keeps custody until exact exit",
		async (outcome) => {
			const pidReady = createDeferred();
			const registration = createDeferred();
			const disposeLaunch = vi.fn(async () => {});
			prepareAgentLaunchMock.mockResolvedValueOnce({ args: [], env: {}, cleanup: disposeLaunch });
			const native = {
				pid: 0,
				wasInterrupted: () => false,
				stop: vi.fn(),
				matchesOwnedProcessRoot: (pid: number, identity: string) => pid === 4321 && identity === "original",
				registerManagedProcessOwnership: vi.fn(async () => {
					await pidReady.promise;
					native.pid = 4321;
					await registration.promise;
					if (outcome === "registration failed") throw new Error("registration failed");
				}),
			};
			ptySessionSpawnMock.mockReturnValueOnce(native);
			const { cleanup, recovery, queuedManager, queuedRegistry } = await queueRecoveryBehindCleanup();
			const original = queuedManager.store.getSummary("task-1");
			cleanup.resolve();
			await vi.waitFor(() => expect(native.registerManagedProcessOwnership).toHaveBeenCalledOnce());
			const launch: MockSpawnRequest = ptySessionSpawnMock.mock.calls[0][0];
			queuedRegistry.stopMaintenance();
			const snapshot = vi.fn(() => queuedManager.getOwnedProcessRootPids());
			const drained = queuedRegistry.waitForMaintenance?.().then(snapshot);
			await new Promise<void>((resolve) => setImmediate(resolve));
			expect(snapshot).not.toHaveBeenCalled();
			expect(queuedManager.hasPendingOwnedProcessLaunches()).toBe(true);
			pidReady.resolve();
			await new Promise<void>((resolve) => setImmediate(resolve));
			expect(snapshot).not.toHaveBeenCalled();
			if (outcome === "exited early") launch.onExit?.({ exitCode: 1 });
			registration.resolve();
			await expect(drained).resolves.toEqual(outcome === "exited early" ? [] : [4321]);
			await recovery;
			expect(native.stop).not.toHaveBeenCalled();
			expect(queuedManager.hasPendingOwnedProcessLaunches()).toBe(outcome === "registration failed");
			expect(queuedManager.store.getSummary("task-1")).toEqual(original);
			if (outcome !== "exited early") {
				const [verifier] = queuedManager.getOwnedProcessRootVerifiers();
				expect(verifier?.matches("original")).toBe(true);
				expect(verifier?.matches("reused")).toBe(false);
				queuedManager.markInterruptedAndStopAll({ signalProcesses: false });
				expect(native.stop).toHaveBeenCalledExactlyOnceWith({ interrupted: true, signalProcess: false });
				expect(queuedManager.getOwnedProcessRootPids()).toEqual([4321]);
				expect(queuedManager.hasPendingTaskSessionLaunch("task-1")).toBe(true);
				expect(disposeLaunch).not.toHaveBeenCalled();
				launch.onExit?.({ exitCode: null });
			}
			expect(queuedManager.getOwnedProcessRootPids()).toEqual([]);
			expect(queuedManager.hasPendingTaskSessionLaunch("task-1")).toBe(false);
			expect(queuedManager.store.getSummary("task-1")).toEqual(original);
			expect(disposeLaunch).toHaveBeenCalledOnce();
		},
	);

	it("exhausts two nonzero automatic exits without clearing or substituting the saved conversation", async () => {
		ptySessionSpawnMock.mockImplementation((request: MockSpawnRequest) => {
			queueMicrotask(() => request.onExit?.({ exitCode: 1 }));
			return { pid: 1234, wasInterrupted: () => false, stop: vi.fn() };
		});
		const { cleanup, recovery, queuedManager } = await queueRecoveryBehindCleanup();
		cleanup.resolve();
		await recovery;
		expect(prepareAgentLaunchMock).toHaveBeenCalledTimes(2);
		for (const [request] of prepareAgentLaunchMock.mock.calls) {
			expect(request).toMatchObject({ agentId: "codex", prompt: "", resumeSessionId: "session-1" });
		}
		expect(queuedManager.store.getSummary("task-1")).toMatchObject({
			state: "awaiting_review",
			reviewReason: "error",
			pid: null,
			startupRecoveryRequired: false,
			resumeSessionId: "session-1",
		});
	});

	it("honors a processless stop during cleanup and does not restore the legacy handoff on rehydration", async () => {
		const { cleanup, recovery, queuedManager } = await queueRecoveryBehindCleanup();
		const stopped = await queuedManager.stopTaskSessionAndWaitForExit("task-1");
		cleanup.resolve();
		expect(stopped.outcome).toBe("not_running");
		expect(queuedManager.hasPendingTaskSessionLaunch("task-1")).toBe(false);
		await recovery;
		expect(prepareAgentLaunchMock).not.toHaveBeenCalled();
		if (!stopped.summary) throw new Error("Expected a stopped chat summary.");
		queuedManager.hydrateFromRecord({ "task-1": stopped.summary });
		expect(queuedManager.store.getSummary("task-1")).toMatchObject({
			reviewReason: "interrupted",
			startupRecoveryRequired: false,
			resumeSessionId: "session-1",
		});
	});

	it.each(["trash", "replacement"])("rejects a stale startup selection after %s", async (change) => {
		const state = createProjectState();
		stateMocks.loadProjectState.mockResolvedValue(state);
		const { cleanup, recovery } = await queueRecoveryBehindCleanup();
		const [card] = state.board.columns[0].cards;
		if (change === "trash") {
			state.board.columns[0].cards = [];
			state.board.columns[2].cards = [card];
		} else {
			state.board.columns[0].cards = [{ ...card, createdAt: card.createdAt + 1 }];
		}
		cleanup.resolve();
		await recovery;
		expect(workdirMocks.pathExists).not.toHaveBeenCalled();
		expect(prepareAgentLaunchMock).not.toHaveBeenCalled();
		expect(ptySessionSpawnMock).not.toHaveBeenCalled();
	});

	it("leaves a restored Review card with an unfinished workspace operation to lifecycle recovery", async () => {
		const state = createProjectState();
		state.board.columns[1].cards = state.board.columns[0].cards;
		state.board.columns[0].cards = [];
		stateMocks.loadProjectState.mockResolvedValue(state);
		ownershipMocks.listActive.mockResolvedValue([{ taskId: "task-1", taskCreatedAt: 1 }]);
		const config = createRuntimeConfig();
		registry = await createProjectRegistry({
			cwd: "/tmp/runtime",
			loadGlobalRuntimeConfig: async () => config,
			loadRuntimeConfig: async () => config,
			probeGitRepository: async (path) => (path !== "/tmp/runtime" ? "repository" : "not_repository"),
			pathIsDirectory: async () => true,
		});
		await expect(registry.resumeInterruptedSessions("project-1", "/tmp/project")).resolves.toBe(0);
		expect(ownershipMocks.listActive).toHaveBeenCalledWith({ projectId: "project-1", projectPath: "/tmp/project" });
		expect(prepareAgentLaunchMock).not.toHaveBeenCalled();
		expect(ptySessionSpawnMock).not.toHaveBeenCalled();
	});

	it("never routes a persisted Claude SDK owner through native PTY startup recovery", async () => {
		ownershipMocks.listOwnership.mockResolvedValue([
			{
				taskId: "task-1",
				state: "native_tui",
				ownerProcess: { processKind: "stdio_agent_sdk" },
			},
		]);
		const config = createRuntimeConfig();
		registry = await createProjectRegistry({
			cwd: "/tmp/runtime",
			loadGlobalRuntimeConfig: async () => config,
			loadRuntimeConfig: async () => config,
			probeGitRepository: async (projectPath) => (projectPath !== "/tmp/runtime" ? "repository" : "not_repository"),
			pathIsDirectory: async () => true,
			onTerminalManagerReady: (_projectId, readyManager) => {
				manager = readyManager;
			},
		});

		await expect(registry.resumeInterruptedSessions("project-1", "/tmp/project")).resolves.toBe(0);
		expect(prepareAgentLaunchMock).not.toHaveBeenCalled();
		expect(ptySessionSpawnMock).not.toHaveBeenCalled();
	});

	it("reopens the same chat after a replayed Interrupt but waits for new work evidence", async () => {
		const staleState = createProjectState();
		staleState.sessions["task-1"] = createTestTaskSessionSummary({
			taskId: "task-1",
			state: "running",
			reviewReason: null,
			agentId: "codex",
			pid: 98_765,
			sessionInstanceId: "previous-launch",
			resumeSessionId: "session-1",
		});
		stateMocks.loadProjectState.mockResolvedValue(staleState);

		const config = createRuntimeConfig();
		registry = await createProjectRegistry({
			cwd: "/tmp/runtime",
			loadGlobalRuntimeConfig: async () => config,
			loadRuntimeConfig: async () => config,
			probeGitRepository: async (projectPath) => (projectPath !== "/tmp/runtime" ? "repository" : "not_repository"),
			pathIsDirectory: async () => true,
			onTerminalManagerReady: (_projectId, readyManager) => {
				manager = readyManager;
			},
		});

		const hydrated = await registry.ensureTerminalManagerForProject("project-1", "/tmp/project");
		const replay = hydrated.applyProviderHook("task-1", {
			taskId: "task-1",
			projectId: "project-1",
			event: "to_review",
			metadata: {
				source: "codex",
				hookEventName: "Interrupt",
				sessionInstanceId: "previous-launch",
				sessionId: "session-1",
				turnId: "previous-turn",
			},
			delivery: { id: "00000000-0000-4000-8000-000000000900", occurredAt: Date.now() },
		});
		expect(replay).toMatchObject({ changed: true, hookMetadataMode: "identity_only" });

		const recovery = registry.resumeInterruptedSessions("project-1", "/tmp/project");
		await vi.waitFor(() => expect(prepareAgentLaunchMock).toHaveBeenCalledTimes(1));
		const launchInput = prepareAgentLaunchMock.mock.calls[0]?.[0] as {
			hookSessionInstanceId: string;
			resumeSessionId: string;
		};
		expect(launchInput.resumeSessionId).toBe("session-1");
		manager?.recordHookReceived("task-1");
		manager?.observeTaskSessionLaunchHook("task-1", {
			sessionInstanceId: launchInput.hookSessionInstanceId,
			sessionId: "session-1",
		});

		await expect(recovery).resolves.toBe(1);
		expect(manager?.store.getSummary("task-1")).toMatchObject({
			state: "awaiting_review",
			reviewReason: "interrupted",
			pid: 1234,
			startupRecoveryRequired: false,
			startupRecoverySemanticStateUncertain: false,
		});

		manager?.applyProviderHook("task-1", {
			taskId: "task-1",
			projectId: "project-1",
			event: "to_in_progress",
			metadata: {
				source: "codex",
				hookEventName: "PostToolUse",
				sessionInstanceId: launchInput.hookSessionInstanceId,
				turnId: "turn-1",
				toolUseId: "tool-1",
			},
			delivery: {
				id: "00000000-0000-4000-8000-000000000901",
				occurredAt: Date.now(),
			},
		});
		expect(manager?.store.getSummary("task-1")).toMatchObject({ state: "running", reviewReason: null });
	});

	it.each([true, false])("reopens Pi after a replayed StopFailure only with a prior handoff (%s)", async (open) => {
		const state = createProjectState();
		state.sessions["task-1"] = createTestTaskSessionSummary({
			state: "awaiting_review",
			reviewReason: "interrupted",
			agentId: "pi",
			resumeSessionId: "saved-pi-chat",
			sessionInstanceId: "previous-launch",
			startupRecoveryRequired: open,
		});
		stateMocks.loadProjectState.mockResolvedValue(state);
		agentMocks.resolveAgentCommand.mockResolvedValue({ agentId: "pi", binary: "pi", args: [] });
		const config = createRuntimeConfig();
		registry = await createProjectRegistry({
			cwd: "/tmp/runtime",
			loadGlobalRuntimeConfig: async () => config,
			loadRuntimeConfig: async () => config,
			probeGitRepository: async (path) => (path === "/tmp/project" ? "repository" : "not_repository"),
			pathIsDirectory: async () => true,
		});
		manager = await registry.ensureTerminalManagerForProject("project-1", "/tmp/project");
		manager.applyProviderHook("task-1", {
			taskId: "task-1",
			projectId: "project-1",
			event: "to_review",
			metadata: {
				source: "pi",
				hookEventName: "StopFailure",
				sessionInstanceId: "previous-launch",
				sessionId: "saved-pi-chat",
				turnId: "previous-turn",
			},
			delivery: { id: "00000000-0000-4000-8000-000000000902", occurredAt: Date.now() },
		});
		expect(manager.store.getSummary("task-1")).toMatchObject({
			reviewReason: "error",
			startupRecoveryRequired: open,
			pid: null,
		});
		const recovery = registry.resumeInterruptedSessions("project-1", "/tmp/project");
		if (!open) {
			await expect(recovery).resolves.toBe(0);
			expect(ptySessionSpawnMock).not.toHaveBeenCalled();
			return;
		}
		await vi.waitFor(() => expect(ptySessionSpawnMock).toHaveBeenCalledOnce());
		const launch = prepareAgentLaunchMock.mock.calls[0][0];
		expect(launch).toMatchObject({ agentId: "pi", prompt: "", resumeSessionId: "saved-pi-chat" });
		manager.observeTaskSessionLaunchHook("task-1", {
			sessionInstanceId: launch.hookSessionInstanceId,
			sessionId: "saved-pi-chat",
		});
		await expect(recovery).resolves.toBe(1);
		expect(manager.store.getSummary("task-1")).toMatchObject({
			reviewReason: "error",
			startupRecoveryRequired: false,
			pid: 1234,
			resumeSessionId: "saved-pi-chat",
		});
	});

	it("does not relaunch unproven legacy attention and clears its stale recovery handoff", async () => {
		const staleState = createProjectState();
		const inProgressColumn = staleState.board.columns.find((column) => column.id === "in_progress");
		const reviewColumn = staleState.board.columns.find((column) => column.id === "review");
		const [card] = inProgressColumn?.cards ?? [];
		if (!inProgressColumn || !reviewColumn || !card) {
			throw new Error("Expected the startup recovery fixture to contain work columns and a task card.");
		}
		inProgressColumn.cards = [];
		reviewColumn.cards = [card];
		staleState.sessions["task-1"] = createTestTaskSessionSummary({
			taskId: "task-1",
			state: "awaiting_review",
			reviewReason: "attention",
			agentId: "codex",
			pid: null,
			resumeSessionId: "session-1",
			startupRecoveryRequired: true,
			latestHookActivity: null,
		});
		stateMocks.loadProjectState.mockResolvedValue(staleState);

		const config = createRuntimeConfig();
		registry = await createProjectRegistry({
			cwd: "/tmp/runtime",
			loadGlobalRuntimeConfig: async () => config,
			loadRuntimeConfig: async () => config,
			probeGitRepository: async (projectPath) => (projectPath !== "/tmp/runtime" ? "repository" : "not_repository"),
			pathIsDirectory: async () => true,
			onTerminalManagerReady: (_projectId, readyManager) => {
				manager = readyManager;
			},
		});

		await expect(registry.resumeInterruptedSessions("project-1", "/tmp/project")).resolves.toBe(0);
		expect(prepareAgentLaunchMock).not.toHaveBeenCalled();
		expect(ptySessionSpawnMock).not.toHaveBeenCalled();
		expect(manager?.store.getSummary("task-1")).toMatchObject({
			state: "awaiting_review",
			reviewReason: "attention",
			pid: null,
			startupRecoveryRequired: false,
		});
	});

	it("holds an interrupted task when a persisted provider hook is still deferred", async () => {
		const config = createRuntimeConfig();
		registry = await createProjectRegistry({
			cwd: "/tmp/runtime",
			loadGlobalRuntimeConfig: async () => config,
			loadRuntimeConfig: async () => config,
			probeGitRepository: async (projectPath) => (projectPath !== "/tmp/runtime" ? "repository" : "not_repository"),
			pathIsDirectory: async () => true,
			onTerminalManagerReady: (_projectId, readyManager) => {
				manager = readyManager;
			},
		});

		await expect(
			registry.resumeInterruptedSessions("project-1", "/tmp/project", {
				recoveryBarrier: {
					blockAllRecovery: false,
					blockedTasks: [{ projectId: "project-1", taskId: "task-1" }],
				},
			}),
		).resolves.toBe(0);

		expect(prepareAgentLaunchMock).not.toHaveBeenCalled();
		expect(ptySessionSpawnMock).not.toHaveBeenCalled();
		expect(manager?.store.getSummary("task-1")).toMatchObject({
			state: "awaiting_review",
			reviewReason: "interrupted",
			pid: null,
			startupRecoveryRequired: true,
		});

		await expect(
			registry.releaseDeferredStartupRecoveries([{ projectId: "project-1", taskId: "task-1" }]),
		).resolves.toBe(0);
		expect(prepareAgentLaunchMock).not.toHaveBeenCalled();

		stateMocks.loadProjectState.mockRejectedValueOnce(new Error("transient board read failure"));
		await expect(registry.releaseDeferredStartupRecoveries([])).resolves.toBe(1);
		expect(prepareAgentLaunchMock).not.toHaveBeenCalled();

		const released = registry.releaseDeferredStartupRecoveries([]);
		await vi.waitFor(() => expect(prepareAgentLaunchMock).toHaveBeenCalledTimes(1));
		const launchInput = prepareAgentLaunchMock.mock.calls[0]?.[0] as {
			hookSessionInstanceId: string;
		};
		manager?.recordHookReceived("task-1");
		manager?.observeTaskSessionLaunchHook("task-1", {
			sessionInstanceId: launchInput.hookSessionInstanceId,
			sessionId: "session-1",
		});
		await expect(released).resolves.toBe(0);
		expect(ptySessionSpawnMock).toHaveBeenCalledTimes(1);
	});

	it("passes the startup provider-hook barrier into automatic recovery", async () => {
		stateMocks.listProjectIndexEntries.mockResolvedValue([{ projectId: "project-1", repoPath: "/tmp/project" }]);
		const config = createRuntimeConfig();
		registry = await createProjectRegistry({
			cwd: "/tmp/runtime",
			loadGlobalRuntimeConfig: async () => config,
			loadRuntimeConfig: async () => config,
			probeGitRepository: async () => "repository",
			pathIsDirectory: async () => true,
			onTerminalManagerReady: (_projectId, readyManager) => {
				manager = readyManager;
			},
		});
		const beforeRecovery = vi.fn(async () => ({
			blockAllRecovery: false,
			blockedTasks: [{ projectId: "project-1", taskId: "task-1" }],
		}));

		await expect(registry.initializeIndexedProjectsForStartup({ beforeRecovery })).resolves.toBe(1);
		await vi.waitFor(() => expect(stateMocks.loadProjectState).toHaveBeenCalledTimes(2));

		expect(beforeRecovery).toHaveBeenCalledTimes(1);
		expect(prepareAgentLaunchMock).not.toHaveBeenCalled();
		expect(manager?.store.getSummary("task-1")).toMatchObject({
			state: "awaiting_review",
			startupRecoveryRequired: true,
		});
	});

	it("reopens a processless Review chat in an inactive project without a browser selecting it", async () => {
		const startupCleanup = createDeferred();
		const projectEntries = [
			{ projectId: "project-1", repoPath: "/tmp/project-1" },
			{ projectId: "project-2", repoPath: "/tmp/project-2" },
		];
		stateMocks.listProjectIndexEntries.mockResolvedValue(projectEntries);
		const secondaryState = createProjectState();
		secondaryState.repoPath = "/tmp/project-2";
		const [savedCard] = secondaryState.board.columns[0].cards;
		secondaryState.board.columns[0].cards = [];
		secondaryState.board.columns[1].cards = [savedCard, { ...savedCard, id: "never-started" }];
		secondaryState.board.columns[2].cards = [{ ...savedCard, id: "trashed" }];
		secondaryState.sessions["task-1"] = createTestTaskSessionSummary({
			taskId: "task-1",
			agentId: "codex",
			state: "awaiting_review",
			reviewReason: "hook",
			pid: null,
			resumeSessionId: "session-1",
		});
		secondaryState.sessions.trashed = { ...secondaryState.sessions["task-1"], taskId: "trashed" };
		stateMocks.loadProjectState.mockImplementation(async (projectPath: string) => {
			if (projectPath === "/tmp/project-2") {
				return secondaryState;
			}
			const primaryState = createProjectState();
			primaryState.repoPath = "/tmp/project-1";
			primaryState.board.columns[0].cards = [];
			primaryState.sessions = {};
			return primaryState;
		});
		const managers = new Map<string, TerminalSessionManager>();
		const config = createRuntimeConfig();
		registry = await createProjectRegistry({
			cwd: "/tmp/runtime",
			loadGlobalRuntimeConfig: async () => config,
			loadRuntimeConfig: async () => config,
			probeGitRepository: async (projectPath) => (projectPath !== "/tmp/runtime" ? "repository" : "not_repository"),
			pathIsDirectory: async () => true,
			waitForStartupAgentCleanup: async () => await startupCleanup.promise,
			onTerminalManagerReady: (projectId, readyManager) => {
				managers.set(projectId, readyManager);
			},
		});

		await expect(registry.initializeIndexedProjectsForStartup()).resolves.toBe(2);
		expect(Array.from(managers.keys()).sort()).toEqual(["project-1", "project-2"]);
		expect(registry.listManagedProjects()).toHaveLength(2);
		expect(prepareAgentLaunchMock).not.toHaveBeenCalled();

		startupCleanup.resolve();
		await vi.waitFor(() => expect(prepareAgentLaunchMock).toHaveBeenCalledTimes(1));
		const launchInput = prepareAgentLaunchMock.mock.calls[0]?.[0] as {
			hookSessionInstanceId: string;
			prompt: string;
			resumeConversation: boolean;
			resumeSessionId: string;
		};
		expect(launchInput.resumeConversation).toBe(true);
		expect(launchInput.resumeSessionId).toBe("session-1");
		expect(launchInput.prompt).toBe("");
		const secondaryManager = managers.get("project-2");
		secondaryManager?.recordHookReceived("task-1");
		secondaryManager?.observeTaskSessionLaunchHook("task-1", {
			sessionInstanceId: launchInput.hookSessionInstanceId,
			sessionId: "session-1",
		});
		await vi.waitFor(() =>
			expect(secondaryManager?.store.getSummary("task-1")).toMatchObject({
				pid: 1234,
				state: "awaiting_review",
				reviewReason: "hook",
				resumeSessionId: "session-1",
			}),
		);
		expect(ptySessionSpawnMock).toHaveBeenCalledTimes(1);

		await expect(registry.initializeIndexedProjectsForStartup()).resolves.toBe(2);
		expect(stateMocks.listProjectIndexEntries).toHaveBeenCalledTimes(2);
	});

	it("keeps unavailable selected projects and saved state through startup and client reconciliation", async () => {
		const projectEntries = [
			{ projectId: "offline-project", repoPath: "/tmp/offline-project" },
			{ projectId: "available-project", repoPath: "/tmp/available-project" },
		];
		stateMocks.listProjectIndexEntries.mockResolvedValue(projectEntries);
		const availableState = createProjectState();
		availableState.repoPath = "/tmp/available-project";
		availableState.board.columns[0] = { id: "in_progress", title: "In Progress", cards: [] };
		availableState.sessions = {};
		stateMocks.loadProjectState.mockResolvedValue(availableState);
		const saved = createProjectState();
		saved.repoPath = "/tmp/offline-project";
		stateMocks.loadSavedProjectStateById.mockResolvedValue(saved);
		const config = createRuntimeConfig();
		const recordEvent = vi.fn();
		const diagnostics = {
			recordEvent,
			registerSnapshotProvider: vi.fn(() => () => {}),
		} as unknown as RuntimeDiagnostics;
		registry = await createProjectRegistry({
			cwd: "/tmp/runtime",
			loadGlobalRuntimeConfig: async () => config,
			loadRuntimeConfig: async () => config,
			probeGitRepository: async (projectPath) =>
				projectPath === "/tmp/available-project" ? "repository" : "not_repository",
			pathIsDirectory: async (projectPath) => projectPath !== "/tmp/offline-project",
			diagnostics,
		});

		await expect(registry.initializeIndexedProjectsForStartup()).resolves.toBe(1);
		expect(recordEvent).toHaveBeenCalledWith(
			"project.startup_availability_failed",
			{ reason: "missing", folderOnly: false, indeterminate: false },
			{ projectId: "offline-project" },
			{ level: "warn", essential: true },
		);
		expect(registry.getActiveProjectId()).toBe("offline-project");
		await expect(registry.resolveProjectForStream("offline-project")).resolves.toMatchObject({
			projectId: "offline-project",
			projectPath: "/tmp/offline-project",
		});
		const snapshot = await registry.buildProjectStateSnapshot("offline-project");
		expect(snapshot.availability).toEqual({ status: "unavailable", reason: "missing" });
		expect(snapshot.board).toEqual(saved.board);
		expect(snapshot.sessions["task-1"]?.resumeSessionId).toBe("session-1");
		expect(registry.getTerminalManagerForProject("offline-project")).toBeNull();
		await expect(registry.resumeInterruptedSessions("offline-project", "/tmp/offline-project")).resolves.toBe(0);
		expect(stateMocks.loadProjectState).not.toHaveBeenCalledWith("/tmp/offline-project", expect.anything());
		expect(stateMocks.removeProjectIndexEntry).not.toHaveBeenCalled();
		expect(stateMocks.removeProjectStateFiles).not.toHaveBeenCalled();
		expect(ptySessionSpawnMock).not.toHaveBeenCalled();
	});

	it("seeds carry-forward evidence from a definitive startup verdict so a later indeterminate probe reuses it", async () => {
		const projectEntries = [{ projectId: "available-project", repoPath: "/tmp/available-project" }];
		stateMocks.listProjectIndexEntries.mockResolvedValue(projectEntries);
		stateMocks.loadProjectState.mockResolvedValue(createProjectState());
		const config = createRuntimeConfig();
		let probeResult: "repository" | "indeterminate" = "repository";
		registry = await createProjectRegistry({
			cwd: "/tmp/runtime",
			loadGlobalRuntimeConfig: async () => config,
			loadRuntimeConfig: async () => config,
			probeGitRepository: async () => probeResult,
			pathIsDirectory: async () => true,
		});

		await expect(registry.initializeIndexedProjectsForStartup()).resolves.toBe(1);
		stateMocks.updateProjectIndexMetadata.mockClear();

		// The startup verdict was seeded as carry-forward evidence. A later probe
		// that only manages to be indeterminate (e.g. runtime load) must reuse it
		// rather than conservatively reporting unavailable, and must not touch
		// index metadata to do so.
		probeResult = "indeterminate";
		await expect(registry.checkProjectAvailability("available-project")).resolves.toEqual({ status: "available" });
		expect(stateMocks.updateProjectIndexMetadata).not.toHaveBeenCalled();
	});

	it("does not let startup seeding overwrite evidence already observed before it ran", async () => {
		const projectEntries = [{ projectId: "available-project", repoPath: "/tmp/available-project" }];
		stateMocks.listProjectIndexEntries.mockResolvedValue(projectEntries);
		stateMocks.loadProjectState.mockResolvedValue(createProjectState());
		const config = createRuntimeConfig();
		let probeResult: "repository" | "not_repository" | "indeterminate" = "repository";
		registry = await createProjectRegistry({
			cwd: "/tmp/runtime",
			loadGlobalRuntimeConfig: async () => config,
			loadRuntimeConfig: async () => config,
			probeGitRepository: async () => probeResult,
			pathIsDirectory: async () => true,
		});

		// A concurrent caller (e.g. a client request racing startup) already
		// recorded fresh evidence for this project before startup's own seeding
		// write reaches the front of this project's serialized queue.
		await expect(registry.checkProjectAvailability("available-project")).resolves.toEqual({ status: "available" });

		// Startup's own probe disagrees, but seeding must only ever write when no
		// entry exists yet — it must not clobber evidence another caller already
		// recorded inside the same per-project queue.
		probeResult = "not_repository";
		await registry.initializeIndexedProjectsForStartup();

		// If seeding had overwritten the stored entry with startup's "not a
		// repository" verdict, this indeterminate probe would carry forward
		// `unavailable` instead of the evidence recorded above.
		probeResult = "indeterminate";
		await expect(registry.checkProjectAvailability("available-project")).resolves.toEqual({ status: "available" });
	});

	it("spends one Git probe per project across startup validation, selection, and the recovery gate", async () => {
		const projectEntries = [
			{ projectId: "project-a", repoPath: "/tmp/project-a" },
			{ projectId: "project-b", repoPath: "/tmp/project-b" },
		];
		stateMocks.listProjectIndexEntries.mockResolvedValue(projectEntries);
		const state = createProjectState();
		state.sessions = {};
		stateMocks.loadProjectState.mockResolvedValue(state);
		const config = createRuntimeConfig();
		const probeGitRepository = vi.fn(async (_path: string) => "repository" as const);
		registry = await createProjectRegistry({
			cwd: "/tmp/runtime",
			registerCwdProject: false,
			loadGlobalRuntimeConfig: async () => config,
			loadRuntimeConfig: async () => config,
			probeGitRepository,
			pathIsDirectory: async () => true,
		});

		await expect(registry.initializeIndexedProjectsForStartup()).resolves.toBe(2);
		for (const project of projectEntries) {
			await registry.resumeInterruptedSessions(project.projectId, project.repoPath);
		}
		const probedPaths = probeGitRepository.mock.calls.map(([path]) => path).filter((path) => path !== "/tmp/runtime");
		expect(probedPaths.sort()).toEqual(["/tmp/project-a", "/tmp/project-b"]);
	});

	it("orders availability changes independently of board revisions and keeps the display name", async () => {
		const scope = {
			projectId: "project-1",
			repoPath: "/tmp/offline-naming-test",
			displayName: "My project",
			metadataRevision: 10,
		};
		stateMocks.loadProjectScopeById.mockImplementation(async () => ({ ...scope }));
		stateMocks.updateProjectIndexMetadata.mockImplementation(async () => {
			scope.metadataRevision += 1;
			return { ...scope };
		});
		let available = false;
		const config = createRuntimeConfig();
		registry = await createProjectRegistry({
			cwd: "/tmp/runtime",
			loadGlobalRuntimeConfig: async () => config,
			loadRuntimeConfig: async () => config,
			probeGitRepository: async (path) => (path !== "/tmp/runtime" ? "repository" : "not_repository"),
			pathIsDirectory: async () => available,
		});
		const missing = await registry.buildProjectSummary(scope.projectId, scope.repoPath);
		expect(missing).toMatchObject({
			name: "My project",
			displayName: "My project",
			metadataRevision: 11,
			boardRevision: 1,
			availability: { status: "unavailable", reason: "missing" },
		});
		await registry.checkProjectAvailability(scope.projectId);
		expect(stateMocks.updateProjectIndexMetadata).toHaveBeenCalledTimes(1);
		available = true;
		const restored = await registry.buildProjectSummary(scope.projectId, scope.repoPath);
		expect(restored).toMatchObject({
			id: scope.projectId,
			name: "My project",
			metadataRevision: 12,
			boardRevision: 1,
			availability: { status: "available" },
		});
		expect(registry.getTerminalManagerForProject(scope.projectId)).toBeNull();
	});

	it("rebinds remembered paths and rejects a launch through the former terminal manager", async () => {
		const scope = { projectId: "project-1", repoPath: "/tmp/project", metadataRevision: 1 };
		stateMocks.loadProjectScopeById.mockImplementation(async () => ({ ...scope }));
		const config = createRuntimeConfig();
		registry = await createProjectRegistry({
			cwd: "/tmp/runtime",
			loadGlobalRuntimeConfig: async () => config,
			loadRuntimeConfig: async () => config,
			probeGitRepository: async (path) => (path !== "/tmp/runtime" ? "repository" : "not_repository"),
			pathIsDirectory: async () => true,
		});
		await registry.setActiveProject(scope.projectId);
		const previousManager = registry.getTerminalManagerForProject(scope.projectId);
		if (!previousManager) throw new Error("Expected original manager");
		scope.repoPath = "/tmp/relocated-project";
		await registry.rebindProjectLocation(scope.projectId, scope.repoPath);
		expect(registry.getProjectPathById(scope.projectId)).toBe(scope.repoPath);
		expect(registry.getActiveProjectPath()).toBe(scope.repoPath);
		expect(registry.getTerminalManagerForProject(scope.projectId)).not.toBe(previousManager);
		await expect(
			previousManager.startShellSession({ taskId: "shell", cwd: "/tmp/project", binary: "/bin/sh" }),
		).rejects.toThrow("unavailable or has moved");
		expect(ptySessionSpawnMock).not.toHaveBeenCalled();
	});

	it.each([
		{
			label: "failed turn with an open chat",
			reviewReason: "error" as const,
			warningMessage: "The last turn failed.",
			latestHookActivity: null,
			expectedIndicator: { reviewReady: false, needsInput: false, failure: true },
		},
		{
			label: "ordinary review",
			reviewReason: "hook" as const,
			latestHookActivity: null,
			expectedIndicator: { reviewReady: true, needsInput: false },
		},
		{
			label: "genuine permission wait",
			reviewReason: "hook" as const,
			latestHookActivity: {
				hookEventName: "PermissionRequest",
				activityText: "Waiting for approval",
				toolName: null,
				toolInputSummary: null,
				finalMessage: null,
				notificationType: "permission_prompt",
				source: "codex",
			},
			expectedIndicator: { reviewReady: false, needsInput: true },
		},
	])(
		"recovers a persisted $label chat without changing its semantic state",
		async ({ latestHookActivity, expectedIndicator, reviewReason, warningMessage = null }) => {
			const staleState = createProjectState();
			const inProgressColumn = staleState.board.columns.find((column) => column.id === "in_progress");
			const reviewColumn = staleState.board.columns.find((column) => column.id === "review");
			const [card] = inProgressColumn?.cards ?? [];
			if (!inProgressColumn || !reviewColumn || !card) {
				throw new Error("Expected the startup recovery fixture to contain work columns and a task card.");
			}
			inProgressColumn.cards = [];
			reviewColumn.cards = [card];
			staleState.sessions["task-1"] = createTestTaskSessionSummary({
				taskId: "task-1",
				state: "awaiting_review",
				reviewReason,
				warningMessage,
				agentId: "codex",
				pid: 98_765,
				resumeSessionId: "session-1",
				lastHookAt: 321,
				latestHookActivity,
			});
			stateMocks.loadProjectState.mockResolvedValue(staleState);

			const config = createRuntimeConfig();
			registry = await createProjectRegistry({
				cwd: "/tmp/runtime",
				loadGlobalRuntimeConfig: async () => config,
				loadRuntimeConfig: async () => config,
				probeGitRepository: async (projectPath) =>
					projectPath !== "/tmp/runtime" ? "repository" : "not_repository",
				pathIsDirectory: async () => true,
				onTerminalManagerReady: (_projectId, readyManager) => {
					manager = readyManager;
				},
			});

			const recovery = registry.resumeInterruptedSessions("project-1", "/tmp/project");
			await vi.waitFor(() => expect(prepareAgentLaunchMock).toHaveBeenCalledTimes(1));
			const launchInput = prepareAgentLaunchMock.mock.calls[0]?.[0] as {
				hookSessionInstanceId: string;
				resumeSessionId?: string;
			};
			expect(launchInput.resumeSessionId).toBe("session-1");
			manager?.recordHookReceived("task-1");
			manager?.observeTaskSessionLaunchHook("task-1", {
				sessionInstanceId: launchInput.hookSessionInstanceId,
				sessionId: "session-1",
			});

			await expect(recovery).resolves.toBe(1);
			expect(ptySessionSpawnMock).toHaveBeenCalledTimes(1);
			const restored = manager?.store.getSummary("task-1") ?? null;
			if (!restored) {
				throw new Error("Expected startup recovery to retain the restored task summary.");
			}
			expect(restored).toMatchObject({
				state: "awaiting_review",
				reviewReason,
				warningMessage,
				pid: 1234,
			});
			expect(restored.lastHookAt).toBe(321);
			expect(restored.latestHookActivity).toEqual(latestHookActivity);
			expect(deriveTaskIndicatorState(restored)).toMatchObject(expectedIndicator);
		},
	);

	it("keeps completed work in Review when its historical chat cannot be restored", async () => {
		const staleState = createProjectState();
		const inProgressColumn = staleState.board.columns.find((column) => column.id === "in_progress");
		const reviewColumn = staleState.board.columns.find((column) => column.id === "review");
		const [card] = inProgressColumn?.cards ?? [];
		if (!inProgressColumn || !reviewColumn || !card) {
			throw new Error("Expected the startup recovery fixture to contain work columns and a task card.");
		}
		inProgressColumn.cards = [];
		reviewColumn.cards = [card];
		staleState.sessions["task-1"] = createTestTaskSessionSummary({
			taskId: "task-1",
			state: "awaiting_review",
			reviewReason: "hook",
			agentId: "codex",
			pid: 98_765,
			resumeSessionId: "session-1",
			lastHookAt: 321,
			latestHookActivity: {
				hookEventName: "Stop",
				finalMessage: "Implemented and verified.",
			},
		});
		stateMocks.loadProjectState.mockResolvedValue(staleState);
		prepareAgentLaunchMock.mockRejectedValue(new Error("stored conversation unavailable"));

		const config = createRuntimeConfig();
		registry = await createProjectRegistry({
			cwd: "/tmp/runtime",
			loadGlobalRuntimeConfig: async () => config,
			loadRuntimeConfig: async () => config,
			probeGitRepository: async (projectPath) => (projectPath !== "/tmp/runtime" ? "repository" : "not_repository"),
			pathIsDirectory: async () => true,
			onTerminalManagerReady: (_projectId, readyManager) => {
				manager = readyManager;
			},
		});

		await expect(registry.resumeInterruptedSessions("project-1", "/tmp/project")).resolves.toBe(1);
		const restored = manager?.store.getSummary("task-1") ?? null;
		if (!restored) {
			throw new Error("Expected the failed recovery to retain the task summary.");
		}
		expect(restored).toMatchObject({
			state: "awaiting_review",
			reviewReason: "hook",
			pid: null,
			lastHookAt: 321,
			startupRecoveryRequired: false,
			resumeSessionId: "session-1",
			warningMessage: expect.stringContaining("Use Restart"),
			latestHookActivity: {
				hookEventName: "Stop",
				finalMessage: "Implemented and verified.",
			},
		});
		expect(deriveTaskIndicatorState(restored)).toMatchObject({
			reviewReady: true,
			needsInput: false,
			failure: false,
		});
	});
});
