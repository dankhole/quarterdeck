import { beforeEach, describe, expect, it, vi } from "vitest";

const prepareAgentLaunchMock = vi.hoisted(() => vi.fn());
const ptySessionSpawnMock = vi.hoisted(() => vi.fn());

vi.mock("../../../src/terminal/agent-session-adapters.js", () => ({
	prepareAgentLaunch: prepareAgentLaunchMock,
}));

vi.mock("../../../src/terminal/pty-session.js", () => ({
	PtySession: {
		spawn: ptySessionSpawnMock,
	},
}));

import { InMemorySessionSummaryStore, TerminalSessionManager } from "../../../src/terminal";
import { createTestProviderHookRequest } from "../../utilities/task-session-factory";

interface MockSpawnRequest {
	onData?: (chunk: Buffer) => void;
	onExit?: (event: { exitCode: number | null; signal?: number }) => void;
}

function createDeferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
	let resolvePromise: ((value: T) => void) | null = null;
	const promise = new Promise<T>((resolve) => {
		resolvePromise = resolve;
	});
	if (!resolvePromise) {
		throw new Error("Deferred promise resolver was not initialized.");
	}
	return { promise, resolve: resolvePromise };
}

function createMockPtySession(pid: number, request: MockSpawnRequest, options?: { exitOnStop?: boolean }) {
	let interrupted = false;
	return {
		pid,
		matchesOwnedProcessRoot: (candidate: number, identity: string) => candidate === pid && identity === "original",
		write: vi.fn(),
		resize: vi.fn(),
		pause: vi.fn(),
		resume: vi.fn(),
		stop: vi.fn((stopOptions?: { interrupted?: boolean }) => {
			if (stopOptions?.interrupted) {
				interrupted = true;
			}
			if (options?.exitOnStop) {
				request.onExit?.({ exitCode: null });
			}
		}),
		wasInterrupted: vi.fn(() => interrupted),
		triggerData: (chunk: string | Buffer) => {
			request.onData?.(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8"));
		},
		triggerExit: (exitCode: number | null) => {
			request.onExit?.({ exitCode });
		},
	};
}

function applyCurrentProviderHook(
	manager: TerminalSessionManager,
	event: "activity" | "to_review" | "to_in_progress",
	options: { hookEventName?: string; metadata?: Record<string, string> } = {},
): void {
	const summary = manager.store.getSummary("task-1");
	if (!summary) throw new Error("Expected task session summary.");
	manager.applyProviderHook(
		"task-1",
		createTestProviderHookRequest(summary, event, {
			hookEventName: options.hookEventName,
			metadata: options.metadata,
		}),
	);
}

describe("markInterruptedAndStopAll", () => {
	beforeEach(() => {
		prepareAgentLaunchMock.mockReset();
		ptySessionSpawnMock.mockReset();
		prepareAgentLaunchMock.mockImplementation(async (input: { args: string[]; binary?: string }) => ({
			binary: input.binary,
			args: [...input.args],
			env: {},
		}));
	});

	it("marks all active sessions as interrupted and stops them", async () => {
		let sessionCounter = 0;
		const spawnedSessions: Array<ReturnType<typeof createMockPtySession>> = [];
		ptySessionSpawnMock.mockImplementation((request: MockSpawnRequest) => {
			sessionCounter++;
			const session = createMockPtySession(sessionCounter * 111, request);
			spawnedSessions.push(session);
			return session;
		});

		const manager = new TerminalSessionManager(new InMemorySessionSummaryStore());

		await manager.startTaskSession({
			taskId: "task-1",
			agentId: "claude",
			binary: "claude",
			args: [],
			cwd: "/tmp/task-1",
			prompt: "Fix the bug",
		});

		await manager.startTaskSession({
			taskId: "task-2",
			agentId: "claude",
			binary: "claude",
			args: [],
			cwd: "/tmp/task-2",
			prompt: "Add tests",
		});

		expect(spawnedSessions).toHaveLength(2);

		manager.markInterruptedAndStopAll();

		const summary1 = manager.store.getSummary("task-1");
		const summary2 = manager.store.getSummary("task-2");

		expect(summary1?.state).toBe("awaiting_review");
		expect(summary2?.state).toBe("awaiting_review");
		expect(summary1?.reviewReason).toBe("interrupted");
		expect(summary2?.reviewReason).toBe("interrupted");

		expect(spawnedSessions[0]?.stop).toHaveBeenCalledWith({ interrupted: true });
		expect(spawnedSessions[1]?.stop).toHaveBeenCalledWith({ interrupted: true });
	});

	it("returns array of interrupted summaries", async () => {
		let sessionCounter = 0;
		const spawnedSessions: Array<ReturnType<typeof createMockPtySession>> = [];
		ptySessionSpawnMock.mockImplementation((request: MockSpawnRequest) => {
			sessionCounter++;
			const session = createMockPtySession(sessionCounter * 111, request);
			spawnedSessions.push(session);
			return session;
		});

		const manager = new TerminalSessionManager(new InMemorySessionSummaryStore());

		await manager.startTaskSession({
			taskId: "task-1",
			agentId: "claude",
			binary: "claude",
			args: [],
			cwd: "/tmp/task-1",
			prompt: "Fix the bug",
		});

		await manager.startTaskSession({
			taskId: "task-2",
			agentId: "claude",
			binary: "claude",
			args: [],
			cwd: "/tmp/task-2",
			prompt: "Add tests",
		});

		const results = manager.markInterruptedAndStopAll();

		expect(results).toHaveLength(2);
		expect(results.every((summary) => summary.state === "awaiting_review")).toBe(true);
		expect(results.every((summary) => summary.reviewReason === "interrupted")).toBe(true);
	});

	it("preserves completed review semantics while making its chat recoverable", async () => {
		let spawned: ReturnType<typeof createMockPtySession> | null = null;
		ptySessionSpawnMock.mockImplementation((request: MockSpawnRequest) => {
			spawned = createMockPtySession(111, request);
			return spawned;
		});
		const manager = new TerminalSessionManager(new InMemorySessionSummaryStore());
		await manager.startTaskSession({
			taskId: "task-1",
			agentId: "codex",
			binary: "codex",
			args: [],
			cwd: "/tmp/task-1",
			prompt: "Fix the bug",
		});
		applyCurrentProviderHook(manager, "to_review", {
			metadata: { finalMessage: "Implemented and verified." },
		});

		const [summary] = manager.markInterruptedAndStopAll();

		expect(spawned).not.toBeNull();
		expect(summary).toMatchObject({
			state: "awaiting_review",
			reviewReason: "hook",
			pid: null,
			startupRecoveryRequired: true,
			latestHookActivity: {
				hookEventName: "Stop",
				finalMessage: "Implemented and verified.",
			},
		});
	});

	it.each(["unconfirmed", "interrupted"] as const)(
		"keeps the exact resume handoff for a live %s chat through shutdown",
		async (reviewReason) => {
			let session: ReturnType<typeof createMockPtySession> | undefined;
			ptySessionSpawnMock.mockImplementation((request: MockSpawnRequest) => {
				session = createMockPtySession(111, request);
				return session;
			});
			const manager = new TerminalSessionManager(new InMemorySessionSummaryStore());
			await manager.startTaskSession({
				taskId: "task-1",
				agentId: "codex",
				binary: "codex",
				args: [],
				cwd: "/tmp/task-1",
				prompt: "synthetic task",
			});
			applyCurrentProviderHook(manager, "activity", {
				hookEventName: "SessionStart",
				metadata: { sessionId: "exact-resume" },
			});
			manager.store.update("task-1", { state: "awaiting_review", reviewReason });
			manager.markInterruptedAndStopAll({ signalProcesses: false });
			expect(manager.getOwnedProcessRootPids()).toEqual([111]);
			const [verifier] = manager.getOwnedProcessRootVerifiers();
			expect(verifier.pid).toBe(111);
			expect(verifier.matches("original")).toBe(true);
			expect(verifier.matches("recycled")).toBe(false);
			manager.markInterruptedAndStopAll({ signalProcesses: false });
			expect(session?.stop).toHaveBeenCalledWith({ interrupted: true, signalProcess: false });
			expect(manager.store.getSummary("task-1")).toMatchObject({
				state: "awaiting_review",
				reviewReason: "interrupted",
				pid: null,
				resumeSessionId: "exact-resume",
				startupRecoveryRequired: true,
			});
			session?.triggerExit(1);
			await manager.waitForShutdownQuiescence();
			expect(ptySessionSpawnMock).toHaveBeenCalledOnce();
			expect(manager.store.getSummary("task-1")).toMatchObject({
				state: "awaiting_review",
				reviewReason: "interrupted",
				pid: null,
				resumeSessionId: "exact-resume",
				startupRecoveryRequired: true,
			});
		},
	);

	it("does not turn a previously stopped PTY awaiting exit into an open chat at shutdown", async () => {
		let session: ReturnType<typeof createMockPtySession> | undefined;
		ptySessionSpawnMock.mockImplementation((request: MockSpawnRequest) => {
			session = createMockPtySession(111, request);
			return session;
		});
		const manager = new TerminalSessionManager(new InMemorySessionSummaryStore());
		await manager.startTaskSession({
			taskId: "task-1",
			agentId: "codex",
			binary: "codex",
			args: [],
			cwd: "/tmp/task-1",
			prompt: "",
			resumeConversation: true,
			resumeSessionId: "exact-resume",
			awaitReview: true,
		});
		manager.stopTaskSession("task-1");
		manager.markInterruptedAndStopAll({ signalProcesses: false });
		session?.triggerExit(1);
		expect(manager.store.getSummary("task-1")).toMatchObject({
			reviewReason: "interrupted",
			pid: null,
			resumeSessionId: "exact-resume",
			startupRecoveryRequired: false,
		});
	});

	it("suppresses a synchronous shutdown exit before it can restart and erase the captured session id", async () => {
		const spawnedSessions: Array<ReturnType<typeof createMockPtySession>> = [];
		ptySessionSpawnMock.mockImplementation((request: MockSpawnRequest) => {
			const session = createMockPtySession(111 + spawnedSessions.length, request, { exitOnStop: true });
			spawnedSessions.push(session);
			return session;
		});

		const manager = new TerminalSessionManager(new InMemorySessionSummaryStore());
		manager.attach("task-1", {
			onState: vi.fn(),
			onOutput: vi.fn(),
			onExit: vi.fn(),
		});
		await manager.startTaskSession({
			taskId: "task-1",
			agentId: "codex",
			binary: "codex",
			args: [],
			cwd: "/tmp/task-1",
			prompt: "Fix the bug",
		});
		applyCurrentProviderHook(manager, "activity", {
			hookEventName: "SessionStart",
			metadata: { sessionId: "codex-session-1" },
		});

		expect(manager.store.getSummary("task-1")?.resumeSessionId).toBe("codex-session-1");

		const [interrupted] = manager.markInterruptedAndStopAll();
		await Promise.resolve();

		expect(ptySessionSpawnMock).toHaveBeenCalledTimes(1);
		expect(spawnedSessions).toHaveLength(1);
		expect(interrupted).toMatchObject({
			taskId: "task-1",
			state: "awaiting_review",
			reviewReason: "interrupted",
			pid: null,
			resumeSessionId: "codex-session-1",
			startupRecoveryRequired: true,
		});
		expect(manager.store.getSummary("task-1")).toMatchObject({
			state: "awaiting_review",
			reviewReason: "interrupted",
			pid: null,
			resumeSessionId: "codex-session-1",
			startupRecoveryRequired: true,
		});
	});

	it("cancels an auto-restart awaiting launch preparation and waits for it before shutdown persistence", async () => {
		const delayedPreparation = createDeferred<{ binary: string; args: string[]; env: Record<string, string> }>();
		prepareAgentLaunchMock
			.mockResolvedValueOnce({ binary: "codex", args: [], env: {} })
			.mockImplementationOnce(async () => await delayedPreparation.promise);
		const spawnedSessions: Array<ReturnType<typeof createMockPtySession>> = [];
		ptySessionSpawnMock.mockImplementation((request: MockSpawnRequest) => {
			const session = createMockPtySession(111 + spawnedSessions.length, request);
			spawnedSessions.push(session);
			return session;
		});

		const manager = new TerminalSessionManager(new InMemorySessionSummaryStore());
		manager.attach("task-1", {
			onState: vi.fn(),
			onOutput: vi.fn(),
			onExit: vi.fn(),
		});
		await manager.startTaskSession({
			taskId: "task-1",
			agentId: "codex",
			binary: "codex",
			args: [],
			cwd: "/tmp/task-1",
			prompt: "Fix the bug",
		});
		applyCurrentProviderHook(manager, "activity", {
			hookEventName: "SessionStart",
			metadata: { sessionId: "codex-session-1" },
		});
		applyCurrentProviderHook(manager, "to_in_progress", {
			hookEventName: "UserPromptSubmit",
			metadata: { sessionId: "codex-session-1" },
		});

		spawnedSessions[0]?.triggerExit(1);
		await vi.waitFor(() => expect(prepareAgentLaunchMock).toHaveBeenCalledTimes(2));

		const [interrupted] = manager.markInterruptedAndStopAll();
		const quiescence = manager.waitForShutdownQuiescence();
		delayedPreparation.resolve({ binary: "codex", args: ["resume", "codex-session-1"], env: {} });
		await quiescence;

		expect(ptySessionSpawnMock).toHaveBeenCalledTimes(1);
		expect(spawnedSessions).toHaveLength(1);
		expect(interrupted).toMatchObject({
			taskId: "task-1",
			state: "awaiting_review",
			reviewReason: "interrupted",
			pid: null,
			resumeSessionId: "codex-session-1",
			startupRecoveryRequired: true,
		});
		expect(manager.store.getSummary("task-1")).toMatchObject(interrupted ?? {});
	});

	it("skips entries with no active process", async () => {
		let sessionCounter = 0;
		const spawnedSessions: Array<ReturnType<typeof createMockPtySession>> = [];
		ptySessionSpawnMock.mockImplementation((request: MockSpawnRequest) => {
			sessionCounter++;
			const session = createMockPtySession(sessionCounter * 111, request);
			spawnedSessions.push(session);
			return session;
		});

		const manager = new TerminalSessionManager(new InMemorySessionSummaryStore());

		await manager.startTaskSession({
			taskId: "task-1",
			agentId: "claude",
			binary: "claude",
			args: [],
			cwd: "/tmp/task-1",
			prompt: "Fix the bug",
		});

		await manager.startTaskSession({
			taskId: "task-2",
			agentId: "claude",
			binary: "claude",
			args: [],
			cwd: "/tmp/task-2",
			prompt: "Add tests",
		});

		// Let task-1 exit naturally before the shutdown call
		spawnedSessions[0]?.triggerExit(0);

		const results = manager.markInterruptedAndStopAll();

		// Only task-2 should have been stopped — task-1 already exited
		expect(spawnedSessions[0]?.stop).not.toHaveBeenCalled();
		expect(spawnedSessions[1]?.stop).toHaveBeenCalledWith({ interrupted: true });

		// Only task-2 should be in the returned interrupted summaries
		expect(results).toHaveLength(1);
		expect(results[0]?.taskId).toBe("task-2");
		expect(results[0]?.state).toBe("awaiting_review");
		expect(results[0]?.reviewReason).toBe("interrupted");
	});

	it("returns empty array when no active sessions", () => {
		const manager = new TerminalSessionManager(new InMemorySessionSummaryStore());

		const results = manager.markInterruptedAndStopAll();

		expect(results).toEqual([]);
	});
});

describe("task session spawn failure", () => {
	beforeEach(() => {
		prepareAgentLaunchMock.mockReset();
		ptySessionSpawnMock.mockReset();
		prepareAgentLaunchMock.mockImplementation(async (input: { args: string[]; binary?: string }) => ({
			binary: input.binary,
			args: [...input.args],
			env: {},
		}));
	});

	it("sets Review/Error when PtySession.spawn throws", async () => {
		ptySessionSpawnMock.mockImplementation(() => {
			throw new Error("spawn ENOENT");
		});

		const manager = new TerminalSessionManager(new InMemorySessionSummaryStore());

		await expect(
			manager.startTaskSession({
				taskId: "task-1",
				agentId: "claude",
				binary: "claude",
				args: [],
				cwd: "/tmp/task-1",
				prompt: "Fix the bug",
			}),
		).rejects.toThrow("Failed to launch");

		const summary = manager.store.getSummary("task-1");
		expect(summary?.state).toBe("awaiting_review");
		expect(summary?.reviewReason).toBe("error");
		expect(summary?.pid).toBeNull();
		expect(summary?.sessionInstanceId).toBeNull();
		expect(manager.hasPendingTaskSessionLaunch("task-1")).toBe(false);
	});

	it("blocks another launch and workspace cleanup until a failed handoff PTY exits", async () => {
		const failedPty = {} as MockSpawnRequest;
		const spawned = createMockPtySession(111, failedPty);
		const registerManagedProcessOwnership = vi.fn(async () => {
			throw new Error("Could not query Windows process creation identities.");
		});
		ptySessionSpawnMock.mockImplementationOnce((request: MockSpawnRequest) => {
			Object.assign(failedPty, request);
			return { ...spawned, registerManagedProcessOwnership };
		});
		const manager = new TerminalSessionManager(new InMemorySessionSummaryStore());
		const request = {
			taskId: "task-1",
			agentId: "claude" as const,
			binary: "claude",
			args: [],
			cwd: "/tmp/task-1",
			prompt: "Fix the bug",
		};

		await expect(manager.startTaskSession(request)).rejects.toThrow(
			"Could not query Windows process creation identities",
		);
		expect(registerManagedProcessOwnership).toHaveBeenCalledOnce();
		expect(spawned.stop).toHaveBeenCalledWith({ interrupted: true });
		expect(manager.store.getSummary("task-1")).toMatchObject({
			state: "awaiting_review",
			reviewReason: "error",
			pid: null,
			sessionInstanceId: null,
		});
		expect(manager.hasPendingTaskSessionLaunch("task-1")).toBe(true);
		await expect(manager.startTaskSession(request)).rejects.toThrow("has not exited");
		await expect(manager.stopTaskSessionAndWaitForExit("task-1")).resolves.toMatchObject({ didExit: false });
		expect(ptySessionSpawnMock).toHaveBeenCalledOnce();

		spawned.triggerExit(null);
		expect(manager.hasPendingTaskSessionLaunch("task-1")).toBe(false);
		ptySessionSpawnMock.mockImplementationOnce((request: MockSpawnRequest) => createMockPtySession(222, request));
		await expect(manager.startTaskSession(request)).resolves.toMatchObject({ pid: 222 });
	});

	it("rejects stale stop evidence even after the replacement PTY has already exited", async () => {
		const manager = new TerminalSessionManager(new InMemorySessionSummaryStore());
		manager.store.ensureEntry("task-1");
		manager.store.update("task-1", {
			state: "awaiting_review",
			reviewReason: "exit",
			sessionInstanceId: "replacement",
			pid: null,
		});
		await expect(manager.stopTaskSessionAndWaitForExit("task-1", 100, "earlier")).resolves.toMatchObject({
			outcome: "failed",
			didExit: false,
			requestedSessionInstanceId: "earlier",
		});
		await expect(manager.stopTaskSessionAndWaitForExit("task-1", 100, "replacement")).resolves.toMatchObject({
			outcome: "not_running",
			didExit: true,
		});
	});

	it("keeps a stopped chat resumable after a failed replacement without a provider ID", async () => {
		const manager = new TerminalSessionManager(new InMemorySessionSummaryStore());
		manager.store.ensureEntry("task-1");
		manager.store.update("task-1", {
			taskCreatedAt: 1,
			state: "awaiting_review",
			reviewReason: "exit",
			startedAt: 2,
			launchOperationId: "original",
			resumeSessionId: null,
		});
		ptySessionSpawnMock.mockImplementationOnce(() => {
			throw new Error("spawn ENOENT");
		});
		await expect(
			manager.startTaskSession({
				taskId: "task-1",
				taskCreatedAt: 1,
				agentId: "claude",
				binary: "claude",
				args: [],
				cwd: "/tmp/task-1",
				prompt: "",
				resumeConversation: true,
				launchOperationId: "failed-resume",
			}),
		).rejects.toThrow("Failed to launch");
		expect(manager.store.getSummary("task-1")).toMatchObject({
			startedAt: 2,
			launchOperationId: "original",
			reviewReason: "error",
			pid: null,
		});
	});

	it("does not relabel old chat history on a fresh launch for a replacement card", async () => {
		const manager = new TerminalSessionManager(new InMemorySessionSummaryStore());
		manager.store.ensureEntry("task-1");
		manager.store.update("task-1", {
			taskCreatedAt: 1,
			state: "awaiting_review",
			reviewReason: "exit",
			startedAt: 10,
			completedResponses: [{ text: "Removed task reply", capturedAt: 12, sessionIndex: 1 }],
		});
		ptySessionSpawnMock.mockImplementationOnce((request: MockSpawnRequest) => createMockPtySession(111, request));
		await expect(
			manager.startTaskSession({
				taskId: "task-1",
				taskCreatedAt: 2,
				agentId: "claude",
				binary: "claude",
				args: [],
				cwd: "/tmp/task-1",
				prompt: "Replacement task",
				launchOperationId: "new-start",
			}),
		).resolves.toMatchObject({ completedResponses: [], taskCreatedAt: 2, launchOperationId: "new-start" });
	});

	it("stops an explicit exact resume whose first identity mismatched during process registration", async () => {
		const manager = new TerminalSessionManager(new InMemorySessionSummaryStore());
		manager.store.ensureEntry("task-1");
		const spawned = createMockPtySession(111, {});
		ptySessionSpawnMock.mockReturnValue({
			...spawned,
			registerManagedProcessOwnership: async (sessionInstanceId: string) => {
				expect(manager.observeTaskSessionLaunchHook("task-1", { sessionInstanceId, sessionId: "other" })).toBe(
					false,
				);
				expect(spawned.stop).not.toHaveBeenCalled();
			},
		});
		const summary = await manager.startTaskSession({
			taskId: "task-1",
			agentId: "pi",
			binary: "pi",
			args: [],
			cwd: "/tmp/task-1",
			prompt: "",
			resumeConversation: true,
			resumeSessionId: "saved-chat",
		});
		expect(spawned.stop).toHaveBeenCalledExactlyOnceWith({ interrupted: true });
		expect(summary).toMatchObject({
			reviewReason: "error",
			resumeSessionId: null,
			warningMessage: expect.stringContaining("Pi"),
		});
	});

	it("reports a mismatched explicit resume even when it exits during process registration", async () => {
		const manager = new TerminalSessionManager(new InMemorySessionSummaryStore());
		manager.store.ensureEntry("task-1");
		const stop = vi.fn();
		ptySessionSpawnMock.mockImplementation((request: MockSpawnRequest) => ({
			...createMockPtySession(111, request),
			stop,
			registerManagedProcessOwnership: async (sessionInstanceId: string) => {
				expect(manager.observeTaskSessionLaunchHook("task-1", { sessionInstanceId, sessionId: "other" })).toBe(
					false,
				);
				request.onExit?.({ exitCode: 0 });
			},
		}));
		const summary = await manager.startTaskSession({
			taskId: "task-1",
			agentId: "pi",
			binary: "pi",
			args: [],
			cwd: "/tmp/task-1",
			prompt: "",
			resumeConversation: true,
			resumeSessionId: "saved-chat",
			resumeSemanticState: {
				state: "awaiting_review",
				reviewReason: "hook",
				lastHookAt: 1,
				latestHookActivity: null,
			},
		});
		expect(summary).toMatchObject({
			pid: null,
			exitCode: 0,
			reviewReason: "error",
			resumeSessionId: null,
			warningMessage: expect.stringContaining("stored Pi session"),
		});
		expect(stop).not.toHaveBeenCalled();
		manager.recoverStaleSession("task-1");
		expect(manager.hasPendingTaskSessionLaunch("task-1")).toBe(false);
		expect(ptySessionSpawnMock).toHaveBeenCalledOnce();
	});

	it.each([undefined, "same-operation"])(
		"rejects an explicit start joining startup registration with operation %s",
		async (launchOperationId) => {
			const manager = new TerminalSessionManager(new InMemorySessionSummaryStore());
			const registration = createDeferred<void>();
			const entered = createDeferred<void>();
			ptySessionSpawnMock.mockImplementation((request: MockSpawnRequest) => ({
				...createMockPtySession(111, request),
				registerManagedProcessOwnership: async () => {
					entered.resolve();
					await registration.promise;
					request.onExit?.({ exitCode: 1 });
				},
			}));
			const request = {
				taskId: "task-1",
				launchOperationId,
				agentId: "pi" as const,
				binary: "pi",
				args: [],
				cwd: "/tmp/task-1",
				prompt: "",
				resumeConversation: true,
				resumeSessionId: "saved-chat",
			};
			manager.beginStartupRecovery("task-1", "token");
			manager.store.update("task-1", { startupRecoveryRequired: true });
			const first = manager.startTaskSessionWithReadiness({ ...request, startupRecoveryToken: "token" });
			await entered.promise;
			const explicit = manager.startTaskSession(request);
			registration.resolve();
			await expect(explicit).rejects.toThrow("A different task session launch is already in progress.");
			const started = await first;
			await expect(
				manager.waitForTaskSessionLaunch("task-1", started.sessionInstanceId ?? "", 100),
			).resolves.toMatchObject({ status: "exited", exitCode: 1 });
			expect(manager.isStartupRecoveryCurrent("task-1", "token")).toBe(true);
			expect(manager.store.getSummary("task-1")).toMatchObject({
				pid: null,
				startupRecoveryRequired: true,
				resumeSessionId: "saved-chat",
			});
			expect(ptySessionSpawnMock).toHaveBeenCalledOnce();
		},
	);

	it("defers the initial state hook until process ownership handoff completes", async () => {
		const ownership = createDeferred<void>();
		const spawned = createMockPtySession(111, {});
		const registerManagedProcessOwnership = vi.fn(async () => await ownership.promise);
		ptySessionSpawnMock.mockReturnValue({ ...spawned, registerManagedProcessOwnership });
		const manager = new TerminalSessionManager(new InMemorySessionSummaryStore());
		manager.store.ensureEntry("task-1");
		manager.store.update("task-1", { state: "idle", agentId: "claude" });
		const start = manager.startTaskSession({
			taskId: "task-1",
			agentId: "codex",
			binary: "codex",
			args: [],
			cwd: "/tmp/task-1",
			prompt: "Fix the bug",
		});

		await vi.waitFor(() => expect(registerManagedProcessOwnership).toHaveBeenCalledOnce());
		const launchInput = prepareAgentLaunchMock.mock.calls[0]?.[0] as { hookSessionInstanceId?: string } | undefined;
		const sessionInstanceId = launchInput?.hookSessionInstanceId;
		expect(sessionInstanceId).toEqual(expect.any(String));
		if (!sessionInstanceId) throw new Error("Expected a launch-scoped hook session identity.");
		const hook = {
			taskId: "task-1",
			projectId: "project-1",
			event: "to_in_progress" as const,
			metadata: {
				source: "codex",
				hookEventName: "UserPromptSubmit",
				sessionInstanceId,
				turnId: "turn-1",
			},
		};

		expect(manager.shouldDeferProviderHookUntilLaunchHandoff("task-1", hook)).toBe(true);
		expect(
			manager.shouldDeferProviderHookUntilLaunchHandoff("task-1", {
				...hook,
				metadata: { ...hook.metadata, sessionInstanceId: "stale-process" },
			}),
		).toBe(false);

		ownership.resolve(undefined);
		await expect(start).resolves.toMatchObject({ state: "running", reviewReason: null, nativeWorkEvidence: null });
		expect(manager.shouldDeferProviderHookUntilLaunchHandoff("task-1", hook)).toBe(false);
		expect(manager.applyProviderHook("task-1", hook)?.summary).toMatchObject({
			state: "running",
			reviewReason: null,
			nativeWorkEvidence: {
				sessionInstanceId,
				hookEventName: "UserPromptSubmit",
			},
		});
	});

	it("does not mislabel an unclassified ENOENT as a missing agent command", async () => {
		ptySessionSpawnMock.mockImplementation(() => {
			throw new Error("spawn ENOENT");
		});

		const manager = new TerminalSessionManager(new InMemorySessionSummaryStore());

		await expect(
			manager.startTaskSession({
				taskId: "task-1",
				agentId: "claude",
				binary: "claude",
				args: [],
				cwd: "/tmp/task-1",
				prompt: "Fix the bug",
			}),
		).rejects.toThrow("Error: spawn ENOENT");
	});

	it("calls launch cleanup on spawn failure", async () => {
		const cleanupMock = vi.fn(async () => {});
		prepareAgentLaunchMock.mockResolvedValue({
			binary: "claude",
			args: [],
			env: {},
			cleanup: cleanupMock,
		});

		ptySessionSpawnMock.mockImplementation(() => {
			throw new Error("some error");
		});

		const manager = new TerminalSessionManager(new InMemorySessionSummaryStore());

		await expect(
			manager.startTaskSession({
				taskId: "task-1",
				agentId: "claude",
				binary: "claude",
				args: [],
				cwd: "/tmp/task-1",
				prompt: "Fix the bug",
			}),
		).rejects.toThrow("Failed to launch");

		// cleanup is fire-and-forget async — flush microtask queue
		await Promise.resolve();
		expect(cleanupMock).toHaveBeenCalled();
	});

	it("sets agentId in failed state", async () => {
		ptySessionSpawnMock.mockImplementation(() => {
			throw new Error("some error");
		});

		const manager = new TerminalSessionManager(new InMemorySessionSummaryStore());

		await expect(
			manager.startTaskSession({
				taskId: "task-1",
				agentId: "codex",
				binary: "codex",
				args: [],
				cwd: "/tmp/task-1",
				prompt: "Fix the bug",
			}),
		).rejects.toThrow("Failed to launch");

		const summary = manager.store.getSummary("task-1");
		expect(summary?.agentId).toBe("codex");
	});
});
