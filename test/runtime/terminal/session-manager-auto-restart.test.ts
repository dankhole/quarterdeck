import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	RESUME_EXITED_BEFORE_INTERACTIVE_SESSION_WARNING,
	STORED_CLAUDE_RESUME_FAILED_WARNING,
	STORED_CODEX_RESUME_FAILED_WARNING,
	STORED_PI_RESUME_FAILED_WARNING,
} from "../../../src/terminal/resume-failure";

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

import {
	InMemorySessionSummaryStore,
	LEGACY_STARTUP_SEMANTIC_STATE_WARNING,
	TerminalSessionManager,
} from "../../../src/terminal";
import { createTestProviderHookRequest } from "../../utilities/task-session-factory";

interface MockSpawnRequest {
	onData?: (chunk: Buffer) => void;
	onExit?: (event: { exitCode: number | null; signal?: number }) => void;
}

function createMockPtySession(pid: number, request: MockSpawnRequest) {
	let interrupted = false;
	return {
		pid,
		write: vi.fn(),
		resize: vi.fn(),
		pause: vi.fn(),
		resume: vi.fn(),
		stop: vi.fn((options?: { interrupted?: boolean }) => {
			if (options?.interrupted) {
				interrupted = true;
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

describe("TerminalSessionManager auto-restart", () => {
	beforeEach(() => {
		prepareAgentLaunchMock.mockReset();
		ptySessionSpawnMock.mockReset();
		prepareAgentLaunchMock.mockImplementation(async (input: { args: string[]; binary?: string }) => ({
			binary: input.binary,
			args: [...input.args],
			env: {},
		}));
	});

	it("restarts an attached agent session after it exits", async () => {
		const spawnedSessions: Array<ReturnType<typeof createMockPtySession>> = [];
		ptySessionSpawnMock.mockImplementation((request: MockSpawnRequest) => {
			const session = createMockPtySession(spawnedSessions.length === 0 ? 111 : 222, request);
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
			agentId: "claude",
			binary: "claude",
			args: [],
			cwd: "/tmp/task-1",
			prompt: "Fix the bug",
			claudeLaunchPermissionMode: "acceptEdits",
			env: { CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN: "0" },
		});

		expect(ptySessionSpawnMock).toHaveBeenCalledTimes(1);
		applyCurrentProviderHook(manager, "activity", {
			hookEventName: "SessionStart",
			metadata: { sessionId: "claude-session-1" },
		});
		applyCurrentProviderHook(manager, "to_in_progress", {
			hookEventName: "UserPromptSubmit",
			metadata: { sessionId: "claude-session-1" },
		});
		spawnedSessions[0]?.triggerExit(130);

		await vi.waitFor(() => {
			expect(ptySessionSpawnMock).toHaveBeenCalledTimes(2);
		});
		// Process replacement is not resumed-work evidence. The provider must
		// prove whether the interrupted turn continued or completed.
		expect(manager.store.getSummary("task-1")).toMatchObject({
			state: "awaiting_review",
			reviewReason: "interrupted",
		});
		expect(manager.store.getSummary("task-1")?.pid).toBe(222);
		expect(prepareAgentLaunchMock).toHaveBeenNthCalledWith(
			2,
			expect.objectContaining({
				claudeLaunchPermissionMode: "acceptEdits",
			}),
		);

		applyCurrentProviderHook(manager, "to_review", { hookEventName: "Stop" });
		expect(manager.store.getSummary("task-1")).toMatchObject({
			state: "awaiting_review",
			reviewReason: "hook",
		});
	});

	it("rebinds a preserved interaction to the replacement process identity", async () => {
		const spawnedSessions: Array<ReturnType<typeof createMockPtySession>> = [];
		ptySessionSpawnMock.mockImplementation((request: MockSpawnRequest) => {
			const session = createMockPtySession(111, request);
			spawnedSessions.push(session);
			return session;
		});
		const manager = new TerminalSessionManager(new InMemorySessionSummaryStore());

		const summary = await manager.startTaskSession({
			taskId: "task-1",
			agentId: "claude",
			binary: "claude",
			args: [],
			cwd: "/tmp/task-1",
			prompt: "",
			resumeConversation: true,
			resumeSessionId: "claude-session-1",
			awaitReview: true,
			resumeSemanticState: {
				state: "awaiting_review",
				reviewReason: "attention",
				lastHookAt: 100,
				latestHookActivity: null,
				outstandingInteraction: {
					provider: "claude",
					kind: "question",
					status: "response_submitted",
					requestEventName: "PreToolUse",
					openedAt: 90,
					updatedAt: 100,
					responseSubmittedAt: 100,
					responseKind: "submit",
					sessionInstanceId: "old-process",
					providerSessionId: "claude-session-1",
					turnId: null,
					promptId: "prompt-1",
					toolUseId: "question-1",
					elicitationId: null,
					providerAgentId: null,
					toolName: "AskUserQuestion",
				},
			},
		});

		expect(spawnedSessions).toHaveLength(1);
		expect(summary.outstandingInteraction).toMatchObject({
			status: "response_submitted",
			sessionInstanceId: summary.sessionInstanceId,
			providerSessionId: "claude-session-1",
		});
		expect(summary.outstandingInteraction?.sessionInstanceId).not.toBe("old-process");
	});

	it("does not restore a cleared legacy uncertainty warning during a later automatic restart", async () => {
		const spawnedSessions: Array<ReturnType<typeof createMockPtySession>> = [];
		ptySessionSpawnMock.mockImplementation((request: MockSpawnRequest) => {
			const session = createMockPtySession(111 + spawnedSessions.length, request);
			spawnedSessions.push(session);
			return session;
		});

		const manager = new TerminalSessionManager(new InMemorySessionSummaryStore());
		manager.attach("task-1", { onState: vi.fn(), onOutput: vi.fn(), onExit: vi.fn() });
		const recoveryToken = "legacy-recovery-token";
		manager.beginStartupRecovery("task-1", recoveryToken);
		await manager.startTaskSessionWithReadiness({
			taskId: "task-1",
			agentId: "codex",
			binary: "codex",
			args: [],
			cwd: "/tmp/task-1",
			prompt: "",
			resumeConversation: true,
			resumeSessionId: "codex-session-1",
			awaitReview: true,
			startupRecoveryToken: recoveryToken,
			resumeSemanticState: {
				state: "awaiting_review",
				reviewReason: "interrupted",
				lastHookAt: null,
				latestHookActivity: null,
			},
			startupRecoverySemanticStateUncertain: true,
			startupRecoveryWarningMessage: LEGACY_STARTUP_SEMANTIC_STATE_WARNING,
		});
		manager.completeStartupRecovery("task-1", recoveryToken);

		applyCurrentProviderHook(manager, "to_in_progress");
		expect(manager.store.getSummary("task-1")).toMatchObject({
			state: "running",
			startupRecoverySemanticStateUncertain: false,
			warningMessage: null,
		});

		spawnedSessions[0]?.triggerExit(1);
		await vi.waitFor(() => expect(spawnedSessions).toHaveLength(2));
		expect(manager.store.getSummary("task-1")?.warningMessage).toBeNull();
	});

	it("does not restart when the agent already transitioned to review before exit", async () => {
		const spawnedSessions: Array<ReturnType<typeof createMockPtySession>> = [];
		ptySessionSpawnMock.mockImplementation((request: MockSpawnRequest) => {
			const session = createMockPtySession(111, request);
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
			agentId: "claude",
			binary: "claude",
			args: [],
			cwd: "/tmp/task-1",
			prompt: "Fix the bug",
		});

		// Agent sends to_review hook — transitions to awaiting_review before exit.
		// This is the normal lifecycle: agent finishes work, sends hook, then exits.
		applyCurrentProviderHook(manager, "to_review");
		expect(manager.store.getSummary("task-1")?.state).toBe("awaiting_review");

		// Process exits (code 1 — typical Claude Code shutdown noise)
		spawnedSessions[0]?.triggerExit(1);
		await Promise.resolve();
		await Promise.resolve();

		// Should NOT restart — the agent was done, not crashing
		expect(ptySessionSpawnMock).toHaveBeenCalledTimes(1);
		expect(manager.store.getSummary("task-1")?.state).toBe("awaiting_review");
	});

	it("does not restart when the agent exits cleanly from review (exit code 0)", async () => {
		const spawnedSessions: Array<ReturnType<typeof createMockPtySession>> = [];
		ptySessionSpawnMock.mockImplementation((request: MockSpawnRequest) => {
			const session = createMockPtySession(111, request);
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
			agentId: "claude",
			binary: "claude",
			args: [],
			cwd: "/tmp/task-1",
			prompt: "Fix the bug",
		});

		// Agent sends to_review hook, then exits cleanly
		applyCurrentProviderHook(manager, "to_review");
		spawnedSessions[0]?.triggerExit(0);
		await Promise.resolve();
		await Promise.resolve();

		expect(ptySessionSpawnMock).toHaveBeenCalledTimes(1);
		expect(manager.store.getSummary("task-1")?.state).toBe("awaiting_review");
	});

	it("does not restart an attached agent session after an explicit stop", async () => {
		const spawnedSessions: Array<ReturnType<typeof createMockPtySession>> = [];
		ptySessionSpawnMock.mockImplementation((request: MockSpawnRequest) => {
			const session = createMockPtySession(111, request);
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

		manager.stopTaskSession("task-1");
		spawnedSessions[0]?.triggerExit(0);
		await Promise.resolve();
		await Promise.resolve();

		expect(ptySessionSpawnMock).toHaveBeenCalledTimes(1);
		expect(manager.store.getSummary("task-1")?.state).toBe("awaiting_review");
		expect(manager.store.getSummary("task-1")?.reviewReason).toBe("interrupted");
		expect(manager.store.getSummary("task-1")?.pid).toBeNull();
	});

	it("does not run resume-failure fallback after explicitly stopping a resumed review session", async () => {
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
			prompt: "",
			resumeConversation: true,
			resumeSessionId: "codex-session-1",
			awaitReview: true,
		});

		expect(manager.store.getSummary("task-1")?.resumeSessionId).toBe("codex-session-1");

		manager.stopTaskSession("task-1");
		spawnedSessions[0]?.triggerExit(0);
		await Promise.resolve();
		await Promise.resolve();

		expect(ptySessionSpawnMock).toHaveBeenCalledTimes(1);
		expect(manager.store.getSummary("task-1")?.state).toBe("awaiting_review");
		expect(manager.store.getSummary("task-1")?.reviewReason).toBe("interrupted");
		expect(manager.store.getSummary("task-1")?.pid).toBeNull();
		expect(manager.store.getSummary("task-1")?.resumeSessionId).toBe("codex-session-1");
	});

	it("clears a bad stored Codex session id after a non-zero startup resume failure", async () => {
		const spawnedSessions: Array<ReturnType<typeof createMockPtySession>> = [];
		const onOutput = vi.fn();
		const onState = vi.fn();
		ptySessionSpawnMock.mockImplementation((request: MockSpawnRequest) => {
			const session = createMockPtySession(111 + spawnedSessions.length, request);
			spawnedSessions.push(session);
			return session;
		});

		const manager = new TerminalSessionManager(new InMemorySessionSummaryStore());
		manager.attach("task-1", {
			onState,
			onOutput,
			onExit: vi.fn(),
		});

		await manager.startTaskSession({
			taskId: "task-1",
			agentId: "codex",
			binary: "codex",
			args: [],
			cwd: "/tmp/task-1",
			prompt: "",
			resumeConversation: true,
			resumeSessionId: "codex-session-1",
			awaitReview: true,
		});

		spawnedSessions[0]?.triggerData("No session found\n");
		spawnedSessions[0]?.triggerExit(1);
		await Promise.resolve();
		await Promise.resolve();

		expect(ptySessionSpawnMock).toHaveBeenCalledTimes(1);
		const summary = manager.store.getSummary("task-1");
		expect(summary?.state).toBe("awaiting_review");
		expect(summary?.reviewReason).toBe("error");
		expect(summary?.pid).toBeNull();
		expect(summary?.exitCode).toBe(1);
		expect(summary?.resumeSessionId).toBeNull();
		expect(summary?.warningMessage).toBe(STORED_CODEX_RESUME_FAILED_WARNING);

		const outputText = Buffer.concat(onOutput.mock.calls.map(([chunk]) => chunk as Buffer)).toString("utf8");
		expect(outputText).toContain("No session found");
		expect(outputText).toContain("Could not resume the stored Codex session");
		expect(onState).toHaveBeenCalledWith(
			expect.objectContaining({
				reviewReason: "error",
				resumeSessionId: null,
				warningMessage: STORED_CODEX_RESUME_FAILED_WARNING,
			}),
		);
		const restore = await manager.getRestoreSnapshot("task-1");
		expect(restore?.snapshot).toContain("No session found");
		expect(restore?.snapshot).toContain("Could not resume the stored Codex session");
	});

	it("clears a bad stored Claude session id after a non-zero startup resume failure", async () => {
		const spawnedSessions: Array<ReturnType<typeof createMockPtySession>> = [];
		const onOutput = vi.fn();
		ptySessionSpawnMock.mockImplementation((request: MockSpawnRequest) => {
			const session = createMockPtySession(111 + spawnedSessions.length, request);
			spawnedSessions.push(session);
			return session;
		});

		const manager = new TerminalSessionManager(new InMemorySessionSummaryStore());
		manager.attach("task-1", {
			onState: vi.fn(),
			onOutput,
			onExit: vi.fn(),
		});

		await manager.startTaskSession({
			taskId: "task-1",
			agentId: "claude",
			binary: "claude",
			args: [],
			cwd: "/tmp/task-1",
			prompt: "",
			resumeConversation: true,
			resumeSessionId: "claude-session-1",
			awaitReview: true,
		});

		spawnedSessions[0]?.triggerData("No Claude session found\n");
		spawnedSessions[0]?.triggerExit(1);
		await Promise.resolve();
		await Promise.resolve();

		const summary = manager.store.getSummary("task-1");
		expect(summary?.state).toBe("awaiting_review");
		expect(summary?.reviewReason).toBe("error");
		expect(summary?.resumeSessionId).toBeNull();
		expect(summary?.warningMessage).toBe(STORED_CLAUDE_RESUME_FAILED_WARNING);

		const outputText = Buffer.concat(onOutput.mock.calls.map(([chunk]) => chunk as Buffer)).toString("utf8");
		expect(outputText).toContain("No Claude session found");
		expect(outputText).toContain("Could not resume the stored Claude session");
	});

	it("does not relabel a confirmed resumed session as a startup failure when an input wait later crashes", async () => {
		const spawnedSessions: Array<ReturnType<typeof createMockPtySession>> = [];
		ptySessionSpawnMock.mockImplementation((request: MockSpawnRequest) => {
			const session = createMockPtySession(111 + spawnedSessions.length, request);
			spawnedSessions.push(session);
			return session;
		});
		const manager = new TerminalSessionManager(new InMemorySessionSummaryStore());

		const started = await manager.startTaskSession({
			taskId: "task-1",
			agentId: "claude",
			binary: "claude",
			args: [],
			cwd: "/tmp/task-1",
			prompt: "",
			resumeConversation: true,
			resumeSessionId: "claude-session-1",
			awaitReview: true,
		});
		const sessionInstanceId = started.sessionInstanceId as string;
		manager.recordHookReceived("task-1");
		expect(
			manager.observeTaskSessionLaunchHook("task-1", {
				source: "claude",
				hookEventName: "SessionStart",
				sessionInstanceId,
				sessionId: "claude-session-1",
			}),
		).toBe(true);
		manager.applyProviderHook("task-1", {
			taskId: "task-1",
			projectId: "project-1",
			event: "activity",
			metadata: {
				source: "claude",
				hookEventName: "PreToolUse",
				toolName: "AskUserQuestion",
				toolUseId: "question-1",
				promptId: "prompt-1",
				sessionInstanceId,
				sessionId: "claude-session-1",
			},
			delivery: {
				id: "00000000-0000-4000-8000-000000000701",
				occurredAt: 100,
			},
		});

		spawnedSessions[0]?.triggerExit(1);
		await Promise.resolve();
		await Promise.resolve();

		expect(manager.store.getSummary("task-1")).toMatchObject({
			state: "awaiting_review",
			reviewReason: "error",
			resumeSessionId: "claude-session-1",
			outstandingInteraction: { status: "resolution_unknown", toolUseId: "question-1" },
		});
		expect(manager.store.getSummary("task-1")?.warningMessage).toContain("input request was unresolved");
	});

	it.each([
		{ agentId: "codex", label: "Codex", warning: STORED_CODEX_RESUME_FAILED_WARNING },
		{ agentId: "claude", label: "Claude", warning: STORED_CLAUDE_RESUME_FAILED_WARNING },
		{ agentId: "pi", label: "Pi", warning: STORED_PI_RESUME_FAILED_WARNING },
	] as const)(
		"surfaces a failed $label stored-id resume from completed Review without relaunching",
		async ({ agentId, warning }) => {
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
				agentId,
				binary: agentId,
				args: [],
				cwd: "/tmp/task-1",
				prompt: "",
				resumeConversation: true,
				resumeSessionId: `${agentId}-session-1`,
				awaitReview: true,
				resumeSemanticState: {
					state: "awaiting_review",
					reviewReason: "hook",
					lastHookAt: 100,
					latestHookActivity: null,
					outstandingInteraction: null,
				},
			});

			expect(manager.store.getSummary("task-1")?.reviewReason).toBe("hook");
			spawnedSessions[0]?.triggerExit(1);
			await Promise.resolve();
			await Promise.resolve();

			expect(manager.store.getSummary("task-1")?.warningMessage).toBe(warning);
			// Keep a usable-looking id (as a legacy persisted summary would) so only
			// the resume-failure classification can refuse the reconnect restart.
			manager.store.update("task-1", { resumeSessionId: `${agentId}-session-1` });

			manager.recoverStaleSession("task-1");
			await Promise.resolve();
			await Promise.resolve();

			expect(ptySessionSpawnMock).toHaveBeenCalledTimes(1);
			expect(prepareAgentLaunchMock).toHaveBeenCalledTimes(1);
			expect(manager.store.getSummary("task-1")?.state).toBe("awaiting_review");
			expect(manager.store.getSummary("task-1")?.reviewReason).toBe("error");
		},
	);

	it("does not reconnect-auto-restart a resume that exited cleanly before its interactive session", async () => {
		const spawnedSessions: Array<ReturnType<typeof createMockPtySession>> = [];
		ptySessionSpawnMock.mockImplementation((request: MockSpawnRequest) => {
			const session = createMockPtySession(111 + spawnedSessions.length, request);
			spawnedSessions.push(session);
			return session;
		});

		const manager = new TerminalSessionManager(new InMemorySessionSummaryStore());
		manager.attach("task-1", { onState: vi.fn(), onOutput: vi.fn(), onExit: vi.fn() });
		await manager.startTaskSession({
			taskId: "task-1",
			agentId: "claude",
			binary: "claude",
			args: [],
			cwd: "/tmp/task-1",
			prompt: "",
			resumeConversation: true,
			resumeSessionId: "claude-session-1",
			awaitReview: true,
		});

		spawnedSessions[0]?.triggerExit(0);
		await Promise.resolve();
		await Promise.resolve();
		expect(manager.store.getSummary("task-1")).toMatchObject({
			state: "awaiting_review",
			reviewReason: "error",
			resumeSessionId: "claude-session-1",
			warningMessage: RESUME_EXITED_BEFORE_INTERACTIVE_SESSION_WARNING,
		});

		manager.recoverStaleSession("task-1");
		await Promise.resolve();
		await Promise.resolve();

		expect(ptySessionSpawnMock).toHaveBeenCalledTimes(1);
		expect(manager.store.getSummary("task-1")).toMatchObject({ state: "awaiting_review", reviewReason: "error" });
	});

	it("surfaces a Pi replacement that spawns and then fails its exact targeted resume", async () => {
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
			agentId: "pi",
			binary: "pi",
			args: [],
			cwd: "/tmp/task-1",
			prompt: "start",
			resumeConversation: false,
		});
		manager.store.update("task-1", { resumeSessionId: "pi-session-1" });
		applyCurrentProviderHook(manager, "to_in_progress", {
			hookEventName: "AgentStart",
			metadata: { sessionId: "pi-session-1", turnId: "run-1" },
		});
		expect(manager.store.getSummary("task-1")?.state).toBe("running");

		spawnedSessions[0]?.triggerExit(1);
		await vi.waitFor(() => expect(spawnedSessions).toHaveLength(2));
		expect(prepareAgentLaunchMock).toHaveBeenNthCalledWith(
			2,
			expect.objectContaining({
				prompt: "",
				images: undefined,
				resumeConversation: true,
				resumeSessionId: "pi-session-1",
			}),
		);
		spawnedSessions[1]?.triggerExit(78);

		await vi.waitFor(() => {
			expect(manager.store.getSummary("task-1")).toMatchObject({
				state: "awaiting_review",
				reviewReason: "error",
				resumeSessionId: null,
				warningMessage: STORED_PI_RESUME_FAILED_WARNING,
			});
		});
		expect(ptySessionSpawnMock).toHaveBeenCalledTimes(2);
	});

	it("stops a non-startup Pi resume that reports a different session identity", async () => {
		const spawnedSessions: Array<ReturnType<typeof createMockPtySession>> = [];
		ptySessionSpawnMock.mockImplementation((request: MockSpawnRequest) => {
			const session = createMockPtySession(111, request);
			spawnedSessions.push(session);
			return session;
		});

		const onOutput = vi.fn();
		const manager = new TerminalSessionManager(new InMemorySessionSummaryStore());
		manager.attach("task-1", { onState: vi.fn(), onOutput, onExit: vi.fn() });
		const summary = await manager.startTaskSession({
			taskId: "task-1",
			agentId: "pi",
			binary: "pi",
			args: [],
			cwd: "/tmp/task-1",
			prompt: "",
			resumeConversation: true,
			resumeSessionId: "expected-session",
			awaitReview: true,
		});

		expect(
			manager.observeTaskSessionLaunchHook("task-1", {
				sessionInstanceId: summary.sessionInstanceId ?? undefined,
				sessionId: "wrong-session",
			}),
		).toBe(false);
		expect(spawnedSessions[0]?.stop).toHaveBeenCalledWith({ interrupted: true });
		expect(manager.store.getSummary("task-1")).toMatchObject({
			state: "awaiting_review",
			reviewReason: "error",
			resumeSessionId: null,
			warningMessage: STORED_PI_RESUME_FAILED_WARNING,
		});
		expect(onOutput).toHaveBeenCalledWith(expect.any(Buffer), {
			streamId: expect.any(String),
			sequence: expect.any(Number),
		});
	});

	it("does not reconnect-auto-restart after bounded startup recovery is exhausted", async () => {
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
		const recoveryToken = "recovery-token";
		manager.beginStartupRecovery("task-1", recoveryToken);
		await manager.startTaskSessionWithReadiness({
			taskId: "task-1",
			agentId: "codex",
			binary: "codex",
			args: [],
			cwd: "/tmp/task-1",
			prompt: "",
			resumeConversation: true,
			resumeSessionId: "codex-session-1",
			awaitReview: true,
			startupRecoveryToken: recoveryToken,
		});

		manager.finalizeStartupRecoveryFailure("task-1", recoveryToken, {
			processStillRunning: true,
			warningMessage: "Recovery remains unconfirmed.",
			fallbackReviewState: null,
		});
		spawnedSessions[0]?.triggerExit(1);
		await Promise.resolve();
		await Promise.resolve();

		manager.recoverStaleSession("task-1");
		await Promise.resolve();
		await Promise.resolve();

		expect(ptySessionSpawnMock).toHaveBeenCalledTimes(1);
		expect(manager.isStartupRecoveryCurrent("task-1", recoveryToken)).toBe(false);
		expect(manager.store.getSummary("task-1")).toMatchObject({
			state: "awaiting_review",
			reviewReason: "error",
			pid: null,
		});

		await manager.startTaskSession({
			taskId: "task-1",
			agentId: "codex",
			binary: "codex",
			args: [],
			cwd: "/tmp/task-1",
			prompt: "",
			resumeConversation: true,
			awaitReview: true,
		});
		expect(ptySessionSpawnMock).toHaveBeenCalledTimes(2);
	});

	it("does not reconnect-auto-restart between bounded startup recovery attempts", async () => {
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
		const recoveryToken = "recovery-token";
		manager.beginStartupRecovery("task-1", recoveryToken);
		manager.store.update("task-1", { startupRecoveryRequired: true });
		await manager.startTaskSessionWithReadiness({
			taskId: "task-1",
			agentId: "codex",
			binary: "codex",
			args: [],
			cwd: "/tmp/task-1",
			prompt: "",
			resumeConversation: true,
			resumeSessionId: "codex-session-1",
			awaitReview: true,
			startupRecoveryToken: recoveryToken,
		});
		spawnedSessions[0]?.triggerExit(1);
		await Promise.resolve();
		await Promise.resolve();

		manager.recoverStaleSession("task-1");
		await Promise.resolve();
		await Promise.resolve();

		expect(ptySessionSpawnMock).toHaveBeenCalledTimes(1);
		expect(manager.isStartupRecoveryCurrent("task-1", recoveryToken)).toBe(true);
		expect(manager.store.getSummary("task-1")).toMatchObject({
			pid: null,
			startupRecoveryRequired: true,
			resumeSessionId: "codex-session-1",
		});
	});

	it("does not replay a prompt after a clean targeted resume exits before readiness", async () => {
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
			prompt: "",
			resumeConversation: true,
			resumeSessionId: "codex-session-1",
			awaitReview: true,
		});

		spawnedSessions[0]?.triggerExit(0);

		await vi.waitFor(() => expect(manager.store.getSummary("task-1")?.reviewReason).toBe("error"));
		expect(ptySessionSpawnMock).toHaveBeenCalledTimes(1);
		expect(manager.store.getSummary("task-1")?.state).toBe("awaiting_review");
		expect(manager.store.getSummary("task-1")?.pid).toBeNull();
		expect(manager.store.getSummary("task-1")?.resumeSessionId).toBe("codex-session-1");
		expect(manager.store.getSummary("task-1")?.warningMessage).toContain("no replacement prompt was replayed");
	});

	it("lets bounded startup recovery own a clean resume exit without a fresh-prompt fallback", async () => {
		const spawnedSessions: Array<ReturnType<typeof createMockPtySession>> = [];
		ptySessionSpawnMock.mockImplementation((request: MockSpawnRequest) => {
			const session = createMockPtySession(111 + spawnedSessions.length, request);
			spawnedSessions.push(session);
			return session;
		});

		const manager = new TerminalSessionManager(new InMemorySessionSummaryStore());
		const recoveryToken = "recovery-token";
		manager.beginStartupRecovery("task-1", recoveryToken);
		const started = await manager.startTaskSessionWithReadiness({
			taskId: "task-1",
			agentId: "codex",
			binary: "codex",
			args: [],
			cwd: "/tmp/task-1",
			prompt: "",
			resumeConversation: true,
			resumeSessionId: "codex-session-1",
			awaitReview: true,
			startupRecoveryToken: recoveryToken,
		});
		const readiness = manager.waitForTaskSessionLaunch("task-1", started.sessionInstanceId ?? "", 1_000);

		spawnedSessions[0]?.triggerExit(0);
		await Promise.resolve();
		await Promise.resolve();

		expect(ptySessionSpawnMock).toHaveBeenCalledTimes(1);
		await expect(readiness).resolves.toEqual({
			status: "exited",
			sessionInstanceId: started.sessionInstanceId,
			exitCode: 0,
		});
	});

	it("does not race generic crash restart during startup readiness stabilization", async () => {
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
		const recoveryToken = "recovery-token";
		manager.beginStartupRecovery("task-1", recoveryToken);
		const started = await manager.startTaskSessionWithReadiness({
			taskId: "task-1",
			agentId: "codex",
			binary: "codex",
			args: [],
			cwd: "/tmp/task-1",
			prompt: "",
			resumeConversation: true,
			resumeSessionId: "codex-session-1",
			awaitReview: true,
			startupRecoveryToken: recoveryToken,
		});
		manager.recordHookReceived("task-1");
		manager.observeTaskSessionLaunchHook("task-1", {
			sessionInstanceId: started.sessionInstanceId,
			sessionId: "codex-session-1",
		});
		manager.store.update("task-1", { state: "running", reviewReason: null });

		spawnedSessions[0]?.triggerExit(1);
		await Promise.resolve();
		await Promise.resolve();

		expect(ptySessionSpawnMock).toHaveBeenCalledTimes(1);
	});

	describe("auto-restart error handling and rate limiting", () => {
		beforeEach(() => {
			vi.useFakeTimers();
		});

		afterEach(() => {
			vi.useRealTimers();
		});

		it("broadcasts error output to listeners when auto-restart spawn fails", async () => {
			let launchCount = 0;
			prepareAgentLaunchMock.mockImplementation(async (input: { args: string[]; binary?: string }) => {
				launchCount++;
				if (launchCount > 1) {
					throw new Error("Agent binary not found");
				}
				return {
					binary: input.binary,
					args: [...input.args],
					env: {},
				};
			});

			const spawnedSessions: Array<ReturnType<typeof createMockPtySession>> = [];
			ptySessionSpawnMock.mockImplementation((request: MockSpawnRequest) => {
				const session = createMockPtySession(111, request);
				spawnedSessions.push(session);
				return session;
			});

			const onOutput = vi.fn();
			const onState = vi.fn();
			const manager = new TerminalSessionManager(new InMemorySessionSummaryStore());
			manager.attach("task-1", { onState, onOutput, onExit: vi.fn() });

			await manager.startTaskSession({
				taskId: "task-1",
				agentId: "claude",
				binary: "claude",
				args: [],
				cwd: "/tmp/task-1",
				prompt: "Fix the bug",
			});
			applyCurrentProviderHook(manager, "activity", {
				hookEventName: "SessionStart",
				metadata: { sessionId: "claude-session-1" },
			});
			applyCurrentProviderHook(manager, "to_in_progress", {
				hookEventName: "UserPromptSubmit",
				metadata: { sessionId: "claude-session-1" },
			});

			// Exit triggers auto-restart, which will fail on prepareAgentLaunch
			spawnedSessions[0]?.triggerExit(130);

			await vi.waitFor(() => {
				const outputCalls = onOutput.mock.calls;
				const errorOutput = outputCalls.find((call) => {
					const buf = call[0] as Buffer;
					return buf.toString().includes("[quarterdeck]");
				});
				expect(errorOutput).toBeDefined();
			});

			// Verify the error message content
			const outputCalls = onOutput.mock.calls;
			const errorOutput = outputCalls.find((call) => {
				const buf = call[0] as Buffer;
				return buf.toString().includes("Agent binary not found");
			});
			expect(errorOutput).toBeDefined();

			// Verify store has warning message
			const summary = manager.store.getSummary("task-1");
			expect(summary?.warningMessage).toContain("Agent binary not found");

			// Verify state was broadcast to listener
			expect(onState).toHaveBeenCalledWith(
				expect.objectContaining({
					warningMessage: expect.stringContaining("Agent binary not found"),
				}),
			);
		});

		it("stops auto-restarting after 3 rapid exits within the rate window", async () => {
			const spawnedSessions: Array<ReturnType<typeof createMockPtySession>> = [];
			ptySessionSpawnMock.mockImplementation((request: MockSpawnRequest) => {
				const session = createMockPtySession(100 + spawnedSessions.length, request);
				spawnedSessions.push(session);
				return session;
			});

			const manager = new TerminalSessionManager(new InMemorySessionSummaryStore());
			manager.attach("task-1", { onState: vi.fn(), onOutput: vi.fn(), onExit: vi.fn() });

			await manager.startTaskSession({
				taskId: "task-1",
				agentId: "claude",
				binary: "claude",
				args: [],
				cwd: "/tmp/task-1",
				prompt: "Fix the bug",
			});
			applyCurrentProviderHook(manager, "activity", {
				hookEventName: "SessionStart",
				metadata: { sessionId: "claude-session-1" },
			});
			applyCurrentProviderHook(manager, "to_in_progress", {
				hookEventName: "UserPromptSubmit",
				metadata: { sessionId: "claude-session-1" },
			});

			// Each restarted session starts in awaiting_review (awaitReview=true).
			// Transition back to running via hook before each exit so auto-restart
			// recognizes it as a crash (pre-exit state must be "running").
			// 1st exit -> auto-restart #1
			spawnedSessions[0]?.triggerExit(1);
			await vi.waitFor(() => expect(spawnedSessions).toHaveLength(2));

			// 2nd exit -> auto-restart #2
			applyCurrentProviderHook(manager, "to_in_progress");
			spawnedSessions[1]?.triggerExit(1);
			await vi.waitFor(() => expect(spawnedSessions).toHaveLength(3));

			// 3rd exit -> auto-restart #3
			applyCurrentProviderHook(manager, "to_in_progress");
			spawnedSessions[2]?.triggerExit(1);
			await vi.waitFor(() => expect(spawnedSessions).toHaveLength(4));

			// 4th exit -> rate limited, no more restarts
			applyCurrentProviderHook(manager, "to_in_progress");
			spawnedSessions[3]?.triggerExit(1);
			await vi.advanceTimersByTimeAsync(100);
			expect(spawnedSessions).toHaveLength(4); // No 5th spawn
		});
	});
});
