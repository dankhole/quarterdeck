import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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

import { buildCodexHooksConfig } from "../../../src/codex-hooks";
import { normalizeHookMetadata } from "../../../src/commands/hook-metadata";
import type { RuntimeHookIngestRequest } from "../../../src/core";
import {
	activityEntryTiming,
	deriveTaskIndicatorState,
	didEnterTaskReviewReady,
	getTaskReviewCompletion,
	runtimeTaskSessionSummarySchema,
} from "../../../src/core";
import { buildQuarterdeckHookCommandLine } from "../../../src/core/quarterdeck-command";
import { createPersistedHookTransition } from "../../../src/hook-transition-outbox";
import { StartupSessionRecoveryCoordinator } from "../../../src/server/startup-session-recovery";
import { launchPreparedTaskSession } from "../../../src/server/task-session-start-service";
import { deriveTaskNotificationState, isNewTaskNotification } from "../../../src/shared/task-notification-policy";
import {
	deriveStartupRecoveryPolicy,
	InMemorySessionSummaryStore,
	TerminalSessionManager,
} from "../../../src/terminal";
import { createCodexApprovalPromptDetector } from "../../../src/terminal/codex-approval-prompt";
import { createCodexTurnInterruptionDetector } from "../../../src/terminal/codex-turn-interruption";
import { canApplyCodexRenderedTurnInterruption } from "../../../src/terminal/session-state-machine";
import { createHooksApi } from "../../../src/trpc";
import {
	createTestTaskOutstandingInteraction,
	createTestTaskSessionSummary,
} from "../../utilities/task-session-factory";

interface MockSpawnRequest {
	onData?: (chunk: Buffer) => void;
	onExit?: (event: { exitCode: number | null; signal?: number }) => void;
}

function createMockPtySession(pid: number, request: MockSpawnRequest) {
	return {
		pid,
		write: vi.fn(),
		resize: vi.fn(),
		pause: vi.fn(),
		resume: vi.fn(),
		stop: vi.fn(),
		wasInterrupted: vi.fn(() => false),
		triggerData: (chunk: string | Buffer) => {
			request.onData?.(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8"));
		},
		triggerExit: (exitCode: number | null) => {
			request.onExit?.({ exitCode });
		},
	};
}

function setupMockPtySpawn() {
	const spawnedSessions: Array<ReturnType<typeof createMockPtySession>> = [];
	ptySessionSpawnMock.mockImplementation((request: MockSpawnRequest) => {
		const session = createMockPtySession(spawnedSessions.length === 0 ? 111 : 222, request);
		spawnedSessions.push(session);
		return session;
	});
	return spawnedSessions;
}

function createDeferred<T>(): {
	promise: Promise<T>;
	resolve: (value: T) => void;
} {
	let resolvePromise: ((value: T) => void) | undefined;
	const promise = new Promise<T>((resolve) => {
		resolvePromise = resolve;
	});
	if (!resolvePromise) {
		throw new Error("Deferred promise resolver was not initialized.");
	}
	return { promise, resolve: resolvePromise };
}

async function startMismatchRecovery(reviewReason: "attention" | "error" = "attention") {
	const sessions = setupMockPtySpawn();
	const manager = new TerminalSessionManager(new InMemorySessionSummaryStore());
	const saved = createTestTaskSessionSummary({
		taskId: "task-1",
		agentId: "claude",
		state: "awaiting_review",
		reviewReason,
		resumeSessionId: "saved-chat",
		startupRecoveryRequired: true,
		outstandingInteraction:
			reviewReason === "attention"
				? createTestTaskOutstandingInteraction({ providerSessionId: "saved-chat" })
				: null,
	});
	manager.hydrateFromRecord({ "task-1": saved });
	const policy = deriveStartupRecoveryPolicy(saved);
	if (!policy.required) throw new Error("Expected a recoverable chat.");
	const coordinator = new StartupSessionRecoveryCoordinator({
		prepare: async (candidate, options) => ({
			terminalManager: manager,
			request: {
				taskId: candidate.request.taskId,
				agentId: "claude",
				binary: "claude",
				args: [],
				cwd: "/tmp/task-1",
				prompt: "",
				resumeConversation: true,
				resumeSessionId: options.resumeSessionIdOverride ?? undefined,
				resumeSemanticState: options.startupRecoverySemanticState,
				startupRecoveryToken: options.startupRecoveryToken,
			},
			taskCwd: "/tmp/task-1",
			resumeContextWarning: null,
			resumeSessionWarning: null,
		}),
		launch: launchPreparedTaskSession,
		stopTimeoutMs: 100,
		retryDelayMs: 1_000,
		launchSpacingMs: 0,
	});
	const recovery = coordinator.enqueue({
		...policy,
		manager,
		request: {
			taskId: "task-1",
			prompt: "",
			resumeConversation: true,
			awaitReview: true,
			baseRef: "main",
			useWorktree: false,
		},
		taskCreatedAt: 1,
		scope: { projectId: "project-1", projectPath: "/tmp/task-1" },
		originalResumeSessionId: "saved-chat",
	});
	await vi.advanceTimersByTimeAsync(0);
	const session = sessions[0];
	const sessionInstanceId = manager.getTaskSessionProcessIdentity("task-1")?.sessionInstanceId;
	if (!session || !sessionInstanceId) throw new Error("Expected a recovery PTY.");
	session.stop.mockImplementation(() => session.wasInterrupted.mockReturnValue(true));
	const mismatch = () => manager.observeTaskSessionLaunchHook("task-1", { sessionInstanceId, sessionId: "other" });
	return { manager, session, sessionInstanceId, recovery, mismatch };
}

describe("TerminalSessionManager ordering invariants", () => {
	it.each(["exited process", "restarted runtime"] as const)(
		"replays an Interrupt emitted before exit to resolve a permission after %s",
		async (replayContext) => {
			const sessions = setupMockPtySpawn();
			let manager = new TerminalSessionManager(new InMemorySessionSummaryStore());
			await manager.startTaskSession({
				taskId: "delayed-interrupt",
				agentId: "codex",
				codexApprovalsReviewer: "user",
				binary: "codex",
				args: [],
				cwd: "/tmp/delayed-interrupt",
				prompt: "Synthetic delayed interruption",
			});
			const sessionInstanceId = manager.store.getSummary("delayed-interrupt")?.sessionInstanceId;
			const persistSessionState = vi.fn(async () => undefined);
			const api = createHooksApi({
				projects: { getProjectPathById: () => "/tmp/repo" },
				terminals: {
					getTerminalManagerForProject: () => manager,
					ensureTerminalManagerForProject: async () => manager,
				},
				persistSessionState,
			});
			let sequence = 0;
			const ingest = (hookEventName: string, occurredAt: number) =>
				api.ingest({
					taskId: "delayed-interrupt",
					projectId: "project-1",
					event: hookEventName === "UserPromptSubmit" ? "to_in_progress" : "to_review",
					metadata: {
						source: "codex",
						hookEventName,
						sessionInstanceId,
						sessionId: "main-session",
						turnId: "turn-1",
						toolName: "Bash",
					},
					delivery: {
						id: `00000000-0000-4000-8000-${String(++sequence).padStart(12, "0")}`,
						occurredAt,
					},
				});
			vi.advanceTimersByTime(10);
			await ingest("UserPromptSubmit", Date.now());
			vi.advanceTimersByTime(10);
			await ingest("PermissionRequest", Date.now());
			vi.advanceTimersByTime(10);
			const interruptOccurredAt = Date.now();
			vi.advanceTimersByTime(10);
			sessions[0]?.triggerExit(1);
			const exited = manager.store.getSummary("delayed-interrupt");
			if (!exited) throw new Error("Missing exited task summary");
			expect(exited).toMatchObject({
				reviewReason: "error",
				pid: null,
				outstandingInteraction: { status: "resolution_unknown" },
			});
			expect(exited.outstandingInteraction?.updatedAt).toBeGreaterThan(interruptOccurredAt);
			if (replayContext === "restarted runtime") {
				manager = new TerminalSessionManager(new InMemorySessionSummaryStore());
				manager.hydrateFromRecord({ "delayed-interrupt": runtimeTaskSessionSummarySchema.parse(exited) });
			}
			await expect(ingest("Interrupt", interruptOccurredAt)).resolves.toEqual({ ok: true });
			const interrupted = manager.store.getSummary("delayed-interrupt");
			expect(interrupted).toMatchObject({
				state: "awaiting_review",
				reviewReason: "interrupted",
				pid: null,
				outstandingInteraction: null,
				startupRecoveryRequired: false,
				warningMessage: null,
				resumeSessionId: "main-session",
			});
			expect(interrupted?.recentProviderHookOrderObservations.at(-1)?.hookEventName).toBe("Interrupt");
			expect(persistSessionState).toHaveBeenLastCalledWith("project-1");
		},
	);

	it("retains exact resume identity when Interrupt arrives before older startup and work hooks", async () => {
		setupMockPtySpawn();
		const manager = new TerminalSessionManager(new InMemorySessionSummaryStore());
		await manager.startTaskSession({
			taskId: "first-interrupt",
			agentId: "codex",
			binary: "codex",
			args: [],
			cwd: "/tmp/first-interrupt",
			prompt: "Synthetic first interruption",
		});
		const initial = manager.store.getSummary("first-interrupt");
		expect(initial?.resumeSessionId).toBeNull();
		const api = createHooksApi({
			projects: { getProjectPathById: () => "/tmp/repo" },
			terminals: {
				getTerminalManagerForProject: () => manager,
				ensureTerminalManagerForProject: async () => manager,
			},
		});
		const startedAt = Date.now();
		vi.advanceTimersByTime(30);
		for (const [index, hookEventName] of ["Interrupt", "SessionStart", "UserPromptSubmit"].entries()) {
			await expect(
				api.ingest({
					taskId: "first-interrupt",
					projectId: "project-1",
					event:
						hookEventName === "Interrupt"
							? "to_review"
							: hookEventName === "SessionStart"
								? "activity"
								: "to_in_progress",
					metadata: {
						source: "codex",
						hookEventName,
						sessionInstanceId: initial?.sessionInstanceId,
						sessionId: "exact-session",
						turnId: hookEventName === "SessionStart" ? null : "turn-1",
						transcriptPath: "/synthetic/exact-session.jsonl",
						finalMessage: hookEventName === "Interrupt" ? "Partial output" : null,
					},
					delivery: {
						id: `00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
						occurredAt: startedAt + (hookEventName === "Interrupt" ? 30 : index * 10),
					},
				}),
			).resolves.toEqual({ ok: true });
			expect(manager.store.getSummary("first-interrupt")).toMatchObject({
				state: "awaiting_review",
				reviewReason: "interrupted",
				resumeSessionId: "exact-session",
				latestHookActivity: null,
			});
		}
		expect(
			manager.store
				.getSummary("first-interrupt")
				?.recentProviderHookOrderObservations.map((event) => event.hookEventName),
		).toEqual(["Interrupt"]);
	});

	it.each(["running", "waiting", "response_submitted", "rendered"] as const)(
		"ingests native Interrupt from %s without completion side effects or same-turn revival",
		async (phase) => {
			const sessions = setupMockPtySpawn();
			const manager = new TerminalSessionManager(new InMemorySessionSummaryStore());
			await manager.startTaskSession({
				taskId: "interrupt-task",
				agentId: "codex",
				binary: "codex",
				args: [],
				cwd: "/tmp/interrupt-task",
				prompt: "Synthetic interruption",
			});
			const sessionInstanceId = manager.store.getSummary("interrupt-task")?.sessionInstanceId;
			const persistSessionState = vi.fn(async () => undefined);
			const api = createHooksApi({
				projects: { getProjectPathById: () => "/tmp/repo" },
				terminals: {
					getTerminalManagerForProject: () => manager,
					ensureTerminalManagerForProject: async () => manager,
				},
				persistSessionState,
			});
			let sequence = 0;
			const ingest = async (hookEventName: string, turnId = "turn-1") => {
				vi.advanceTimersByTime(10);
				const event = ["Interrupt", "Stop", "PermissionRequest"].includes(hookEventName)
					? ("to_review" as const)
					: ("to_in_progress" as const);
				return api.ingest({
					taskId: "interrupt-task",
					projectId: "project-1",
					event,
					metadata: normalizeHookMetadata(
						event,
						{
							hook_event_name: hookEventName,
							turn_id: turnId,
							tool_name: "Bash",
							tool_use_id: "tool-1",
							...(hookEventName === "Interrupt"
								? { last_assistant_message: "Partial output, not a completion" }
								: {}),
						},
						{ source: "codex", sessionInstanceId, sessionId: "main-session" },
					),
					delivery: {
						id: `00000000-0000-4000-8000-${String(++sequence).padStart(12, "0")}`,
						occurredAt: Date.now(),
					},
				});
			};
			await ingest("UserPromptSubmit");
			if (phase === "rendered") {
				manager.store.applySessionEvent("interrupt-task", {
					type: "agent.permission-prompt",
					occurredAt: Date.now(),
				});
			} else if (phase !== "running") {
				await ingest("PermissionRequest");
				if (phase === "response_submitted") manager.writeInput("interrupt-task", Buffer.from("y"));
			}
			await expect(ingest("Interrupt")).resolves.toEqual({ ok: true });
			const interrupted = manager.store.getSummary("interrupt-task");
			if (!interrupted) throw new Error("Missing interrupted task summary");
			expect(interrupted).toMatchObject({
				state: "awaiting_review",
				reviewReason: "interrupted",
				outstandingInteraction: null,
				nativeWorkEvidence: null,
				latestHookActivity: null,
			});
			expect(deriveTaskIndicatorState(interrupted)).toMatchObject({
				notification: null,
				reviewReady: false,
				needsInput: false,
			});
			expect(persistSessionState).toHaveBeenCalled();
			expect(interrupted?.recentProviderHookOrderObservations.at(-1)?.hookEventName).toBe("Interrupt");
			for (const event of ["PermissionRequest", "PostToolUse", "Stop"]) {
				await ingest(event);
				expect(manager.store.getSummary("interrupt-task")?.reviewReason).toBe("interrupted");
			}
			await ingest("UserPromptSubmit", "turn-2");
			expect(manager.store.getSummary("interrupt-task")?.state).toBe("running");
			await ingest("Interrupt");
			expect(manager.store.getSummary("interrupt-task")?.state).toBe("running");
			await ingest("Interrupt", "turn-2");
			sessions[0]?.triggerExit(0);
			expect(manager.store.getSummary("interrupt-task")).toMatchObject({
				state: "awaiting_review",
				reviewReason: "interrupted",
				pid: null,
			});
		},
	);

	beforeEach(() => {
		vi.useFakeTimers();
		prepareAgentLaunchMock.mockReset();
		ptySessionSpawnMock.mockReset();
		prepareAgentLaunchMock.mockImplementation(async (input: { args: string[]; binary?: string }) => ({
			binary: input.binary,
			args: [...input.args],
			env: {},
		}));
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it("ingests Pi worker counts as current-launch activity without creating foreground work", async () => {
		const sessions = setupMockPtySpawn();
		const manager = new TerminalSessionManager(new InMemorySessionSummaryStore());
		await manager.startTaskSession({
			taskId: "count-task",
			agentId: "pi",
			binary: "pi",
			args: [],
			cwd: "/tmp/count-task",
			prompt: "Synthetic task",
		});
		const sessionInstanceId = manager.store.getSummary("count-task")?.sessionInstanceId;
		const api = createHooksApi({
			projects: { getProjectPathById: () => "/tmp/repo" },
			terminals: {
				getTerminalManagerForProject: () => manager,
				ensureTerminalManagerForProject: async () => manager,
			},
		});
		let sequence = 0;
		const ingest = async (
			event: "activity" | "to_in_progress",
			hookEventName: string,
			count?: number,
			instance = sessionInstanceId,
		) => {
			vi.advanceTimersByTime(1);
			await api.ingest({
				taskId: "count-task",
				projectId: "project-1",
				event,
				metadata: {
					source: "pi",
					hookEventName,
					sessionId: "pi-session",
					sessionInstanceId: instance,
					turnId: hookEventName === "AgentStart" ? "run-1" : null,
					...(count === undefined ? {} : { backgroundSubagentCount: count }),
				},
				delivery: { id: `00000000-0000-4000-8000-${String(++sequence).padStart(12, "0")}`, occurredAt: Date.now() },
			});
		};
		await ingest("activity", "BackgroundSubagentCount", 1);
		expect(manager.store.getSummary("count-task")?.backgroundSubagentCount).toBeNull();
		await ingest("to_in_progress", "AgentStart");
		await ingest("activity", "BackgroundSubagentCount", 2);
		expect(manager.store.getSummary("count-task")).toMatchObject({ state: "running", backgroundSubagentCount: 2 });
		await ingest("activity", "BackgroundSubagentCount", 0);
		expect(manager.store.getSummary("count-task")).toMatchObject({ state: "running", backgroundSubagentCount: null });
		await ingest("activity", "BackgroundSubagentCount", 2, "previous-launch");
		expect(manager.store.getSummary("count-task")?.backgroundSubagentCount).toBeNull();
		await ingest("activity", "BackgroundSubagentCount", 1);
		sessions[0]?.triggerExit(0);
		expect(manager.store.getSummary("count-task")?.backgroundSubagentCount).toBeNull();
	});

	it.each(["pi", "codex", "claude"] as const)(
		"selects the bundled Windows console only for Pi (%s)",
		async (agentId) => {
			setupMockPtySpawn();
			const manager = new TerminalSessionManager(new InMemorySessionSummaryStore());
			await manager.startTaskSession({
				taskId: "console-backend",
				agentId,
				binary: agentId,
				args: [],
				cwd: "/tmp/test",
				prompt: "",
			});
			expect(ptySessionSpawnMock).toHaveBeenCalledExactlyOnceWith(
				expect.objectContaining({ useBundledConpty: process.platform === "win32" && agentId === "pi" }),
			);
		},
	);

	it.each([undefined, "inherit", "auto_review", "dangerously_bypass", "user"] as const)(
		"requires a rendered human approval unless the Codex launch selects user (reviewer: %s)",
		async (codexApprovalsReviewer) => {
			setupMockPtySpawn();
			const manager = new TerminalSessionManager(new InMemorySessionSummaryStore());
			const taskId = "reviewer-routing";
			await manager.startTaskSession({
				taskId,
				agentId: "codex",
				binary: "codex",
				args: [],
				cwd: "/tmp/reviewer-routing",
				prompt: "Synthetic reviewer routing",
				codexApprovalsReviewer,
			});
			const sessionInstanceId = manager.store.getSummary(taskId)?.sessionInstanceId;
			const api = createHooksApi({
				projects: { getProjectPathById: () => "/tmp/repo" },
				terminals: {
					getTerminalManagerForProject: () => manager,
					ensureTerminalManagerForProject: async () => manager,
				},
			});
			const startedAt = Date.now();
			let sequence = 0;
			const ingest = (hookEventName: string) =>
				api.ingest({
					taskId,
					projectId: "project-1",
					event:
						hookEventName === "PermissionRequest"
							? "to_review"
							: hookEventName === "PreToolUse"
								? "activity"
								: "to_in_progress",
					metadata: {
						source: "codex",
						hookEventName,
						sessionInstanceId,
						sessionId: "main",
						turnId: "turn-1",
						toolUseId: hookEventName === "PermissionRequest" ? undefined : "tool-1",
						toolName: "Bash",
						activityText: hookEventName === "PermissionRequest" ? "Waiting for approval" : "Using Bash",
					},
					delivery: {
						id: `00000000-0000-4000-8000-${String(++sequence).padStart(12, "0")}`,
						occurredAt: startedAt + sequence,
					},
				});
			await ingest("PreToolUse");
			const working = manager.store.getSummary(taskId);
			expect(working?.nativeWorkEvidence).not.toBeNull();
			await ingest("PermissionRequest");
			const requested = manager.store.getSummary(taskId);
			if (!requested) throw new Error("Missing reviewer routing summary.");
			if (codexApprovalsReviewer === "user") {
				expect(requested).toMatchObject({
					state: "awaiting_review",
					outstandingInteraction: { status: "waiting", toolUseId: "tool-1" },
					latestHookActivity: { activityText: "Waiting for approval" },
				});
			} else {
				expect(requested).toMatchObject({ state: "running", reviewReason: null, outstandingInteraction: null });
				expect(requested?.nativeWorkEvidence).toEqual(working?.nativeWorkEvidence);
				expect(requested?.latestHookActivity).toEqual(working?.latestHookActivity);
				expect(deriveTaskIndicatorState(requested).needsInput).toBe(false);
			}
			expect(requested?.recentProviderHookOrderObservations.at(-1)?.hookEventName).toBe("PermissionRequest");
			await ingest("PostToolUse");
			expect(manager.store.getSummary(taskId)).toMatchObject({
				state: "running",
				outstandingInteraction: null,
				latestHookActivity: { hookEventName: "PostToolUse" },
			});
		},
	);

	it("assigns an isolated hook identity to every spawned task process", async () => {
		setupMockPtySpawn();
		const manager = new TerminalSessionManager(new InMemorySessionSummaryStore());

		for (const taskId of ["task-1", "task-2"]) {
			await manager.startTaskSession({
				taskId,
				agentId: "codex",
				binary: "codex",
				args: [],
				cwd: `/tmp/${taskId}`,
				prompt: "Fix the bug",
			});
		}

		const firstInstanceId = prepareAgentLaunchMock.mock.calls[0]?.[0].hookSessionInstanceId as string;
		const secondInstanceId = prepareAgentLaunchMock.mock.calls[1]?.[0].hookSessionInstanceId as string;
		expect(firstInstanceId).toEqual(expect.any(String));
		expect(secondInstanceId).toEqual(expect.any(String));
		expect(firstInstanceId).not.toBe(secondInstanceId);
		expect(
			manager.evaluateHookEventOrder("task-1", {
				taskId: "task-1",
				projectId: "project-1",
				event: "to_review",
				metadata: {
					source: "codex",
					hookEventName: "Stop",
					sessionInstanceId: secondInstanceId,
					turnId: "turn-1",
				},
				delivery: {
					id: "00000000-0000-4000-8000-000000000001",
					occurredAt: 100,
				},
			}),
		).toEqual({ accepted: false, reason: "stale_session" });
	});

	it("retains the exact launched binary and profile for ownership handoff", async () => {
		setupMockPtySpawn();
		prepareAgentLaunchMock.mockResolvedValueOnce({
			binary: "/synthetic/bin/codex",
			args: ["resume", "session-1"],
			env: { CODEX_HOME: "/synthetic/codex-home" },
		});
		const manager = new TerminalSessionManager(new InMemorySessionSummaryStore());

		await manager.startTaskSession({
			taskId: "task-owned",
			launchOperationId: "launch-owned",
			agentId: "codex",
			binary: "codex",
			args: [],
			cwd: "/tmp/task-owned",
			prompt: "",
		});

		expect(manager.getTaskSessionProcessIdentity("task-owned")).toMatchObject({
			pid: 111,
			launchOperationId: "launch-owned",
			agentId: "codex",
			binary: "/synthetic/bin/codex",
			profileEnvironment: { CODEX_HOME: "/synthetic/codex-home" },
		});
	});

	it("does not publish Running when a task PTY exits during spawn handoff", async () => {
		ptySessionSpawnMock.mockImplementation((request: MockSpawnRequest) => {
			const session = createMockPtySession(111, request);
			request.onExit?.({ exitCode: 1 });
			return session;
		});
		const manager = new TerminalSessionManager(new InMemorySessionSummaryStore());

		const summary = await manager.startTaskSession({
			taskId: "task-immediate-exit",
			agentId: "codex",
			binary: "codex",
			args: [],
			cwd: "/tmp/task-immediate-exit",
			prompt: "Fix the bug",
		});

		expect(summary).toMatchObject({
			state: "awaiting_review",
			reviewReason: "error",
			exitCode: 1,
			pid: null,
		});
		expect(manager.store.getSummary("task-immediate-exit")).toMatchObject({
			state: "awaiting_review",
			reviewReason: "error",
			exitCode: 1,
			pid: null,
		});
	});

	it("does not publish Running when a shell PTY exits during spawn handoff", async () => {
		ptySessionSpawnMock.mockImplementation((request: MockSpawnRequest) => {
			const session = createMockPtySession(111, request);
			request.onExit?.({ exitCode: 0 });
			return session;
		});
		const manager = new TerminalSessionManager(new InMemorySessionSummaryStore());

		const summary = await manager.startShellSession({
			taskId: "shell-immediate-exit",
			binary: "zsh",
			args: [],
			cwd: "/tmp",
		});

		expect(summary).toMatchObject({ state: "idle", reviewReason: null, exitCode: 0, pid: null });
		expect(manager.store.getSummary("shell-immediate-exit")).toMatchObject({
			state: "idle",
			reviewReason: null,
			exitCode: 0,
			pid: null,
		});
	});

	it.each(["claude", "codex", "pi"] as const)(
		"binds textless %s settlements to the exact clean exit, before and after cold hydration",
		async (provider) => {
			const sessions = setupMockPtySpawn();
			let manager = new TerminalSessionManager(new InMemorySessionSummaryStore());
			const taskId = "delayed-settlement";
			const persistSessionState = vi.fn(async () => undefined);
			const api = createHooksApi({
				projects: { getProjectPathById: () => "/tmp/repo" },
				terminals: {
					getTerminalManagerForProject: () => manager,
					ensureTerminalManagerForProject: async () => manager,
				},
				persistSessionState,
				awaitSessionStateDurable: async () => undefined,
			});
			const snapshot = () => runtimeTaskSessionSummarySchema.parse(manager.store.getSummary(taskId));
			let sequence = 0;
			const request = (hookEventName: string, turnId: string): RuntimeHookIngestRequest => {
				vi.advanceTimersByTime(1);
				return {
					projectId: "project-1",
					taskId,
					event: hookEventName === "Stop" || hookEventName === "AgentSettled" ? "to_review" : "to_in_progress",
					metadata: {
						source: provider,
						hookEventName,
						sessionInstanceId: snapshot().sessionInstanceId,
						sessionId: "chat",
						...(provider === "claude" ? { promptId: turnId } : { turnId }),
					},
					delivery: {
						id: `00000000-0000-4000-8000-${String(++sequence).padStart(12, "0")}`,
						occurredAt: Date.now(),
					},
				};
			};
			const start = provider === "pi" ? "AgentStart" : "UserPromptSubmit";
			const stop = provider === "pi" ? "AgentSettled" : "Stop";
			const run = async (index: number, hydrate: boolean) => {
				await manager.startTaskSession({
					taskId,
					agentId: provider,
					binary: provider,
					args: [],
					cwd: "/tmp/repo",
					prompt: "Test",
				});
				await api.ingest(request(start, "previous"));
				await api.ingest(request(stop, "previous"));
				const previous = snapshot();
				expect(getTaskReviewCompletion(previous)).toBeDefined();
				await api.ingest(request(start, "current"));
				const pending = provider === "pi" && hydrate;
				if (pending) {
					await api.ingest({ ...request("AgentSettledBackgroundPending", "current"), event: "activity" });
				}
				const running = snapshot();
				const delayed = request(stop, "current");
				vi.advanceTimersByTime(1);
				sessions[index]?.triggerExit(0);
				const exited = snapshot();
				expect(exited).toMatchObject({ reviewReason: "exit", pid: null, exitCode: 0 });
				expect(getTaskReviewCompletion(exited)).toBeUndefined();
				expect(didEnterTaskReviewReady(running, exited)).toBe(true);
				// A batched notification stream may have skipped the intervening Running update.
				expect(
					isNewTaskNotification(deriveTaskNotificationState(previous), deriveTaskNotificationState(exited)),
				).toBe(true);
				if (hydrate) {
					manager = new TerminalSessionManager(new InMemorySessionSummaryStore());
					manager.hydrateFromRecord({ [taskId]: exited });
				}
				persistSessionState.mockClear();
				await expect(api.ingest(delayed)).resolves.toEqual({ ok: true });
				const settled = snapshot();
				expect(settled).toMatchObject({ reviewReason: "exit", pid: null, exitCode: 0, completedResponses: [] });
				const completion = getTaskReviewCompletion(settled);
				expect(completion).toBeDefined();
				expect(completion?.id).not.toBe(previous.foregroundCompletion?.id);
				if (pending) {
					expect(completion?.id).toBe(running.foregroundCompletion?.id);
					expect(completion?.completedAt).toBe(running.foregroundCompletion?.completedAt);
				}
				expect(activityEntryTiming("review", settled, 0).reviewMarker).toBe(`completion:${completion?.id}`);
				expect(didEnterTaskReviewReady(exited, settled)).toBe(false);
				expect(
					isNewTaskNotification(deriveTaskNotificationState(exited), deriveTaskNotificationState(settled)),
				).toBe(false);
				await api.ingest(delayed);
				expect(snapshot().foregroundCompletion).toEqual(completion);
				expect(persistSessionState).toHaveBeenCalledOnce();
				return settled;
			};
			const first = await run(0, false);
			const second = await run(1, true);
			expect(activityEntryTiming("review", second, 0).reviewMarker).not.toBe(
				activityEntryTiming("review", first, 0).reviewMarker,
			);
			expect(isNewTaskNotification(deriveTaskNotificationState(first), deriveTaskNotificationState(second))).toBe(
				true,
			);
		},
	);

	it("classifies an exact delayed input hook after natural PTY exit as outcome unknown", async () => {
		const spawnedSessions = setupMockPtySpawn();
		const manager = new TerminalSessionManager(new InMemorySessionSummaryStore());
		await manager.startTaskSession({
			taskId: "task-late-input",
			agentId: "claude",
			binary: "claude",
			args: [],
			cwd: "/tmp/task-late-input",
			prompt: "Fix the bug",
		});
		const sessionInstanceId = manager.store.getSummary("task-late-input")?.sessionInstanceId;
		if (!sessionInstanceId) throw new Error("Expected a session instance id.");
		spawnedSessions[0]?.triggerExit(0);
		const occurredAt = Date.now();
		const api = createHooksApi({
			projects: { getProjectPathById: () => "/tmp/repo" },
			terminals: {
				getTerminalManagerForProject: () => manager,
				ensureTerminalManagerForProject: async () => manager,
			},
		});

		await expect(
			api.ingest({
				taskId: "task-late-input",
				projectId: "project-1",
				event: "to_review",
				metadata: {
					source: "claude",
					hookEventName: "PermissionRequest",
					sessionInstanceId,
					promptId: "prompt-1",
					toolName: "Bash",
				},
				delivery: {
					id: "00000000-0000-4000-8000-000000000090",
					occurredAt,
				},
			}),
		).resolves.toEqual({ ok: true });

		expect(manager.store.getSummary("task-late-input")).toMatchObject({
			state: "awaiting_review",
			reviewReason: "error",
			pid: null,
			startupRecoveryRequired: false,
			outstandingInteraction: {
				provider: "claude",
				status: "resolution_unknown",
				promptId: "prompt-1",
			},
		});
	});

	it("never lets delayed work evidence after natural PTY exit claim Running", async () => {
		const spawnedSessions = setupMockPtySpawn();
		const manager = new TerminalSessionManager(new InMemorySessionSummaryStore());
		await manager.startTaskSession({
			taskId: "task-late-work",
			agentId: "codex",
			binary: "codex",
			args: [],
			cwd: "/tmp/task-late-work",
			prompt: "Fix the bug",
		});
		const sessionInstanceId = manager.store.getSummary("task-late-work")?.sessionInstanceId;
		if (!sessionInstanceId) throw new Error("Expected a session instance id.");
		spawnedSessions[0]?.triggerExit(0);
		const api = createHooksApi({
			projects: { getProjectPathById: () => "/tmp/repo" },
			terminals: {
				getTerminalManagerForProject: () => manager,
				ensureTerminalManagerForProject: async () => manager,
			},
		});

		await api.ingest({
			taskId: "task-late-work",
			projectId: "project-1",
			event: "to_in_progress",
			metadata: {
				source: "codex",
				hookEventName: "PostToolUse",
				sessionInstanceId,
				turnId: "turn-1",
				toolUseId: "tool-1",
				toolName: "Bash",
			},
			delivery: {
				id: "00000000-0000-4000-8000-000000000091",
				occurredAt: Date.now(),
			},
		});

		expect(manager.store.getSummary("task-late-work")).toMatchObject({
			state: "awaiting_review",
			reviewReason: "exit",
			pid: null,
		});
	});

	it.each(
		[
			{ completion: "Stop", includeTurnId: true },
			{ completion: "Stop", includeTurnId: false },
			{ completion: "StopFailure", includeTurnId: true },
			{ completion: "StopFailure", includeTurnId: false },
		].flatMap((entry) => [false, true].map((permissionPending) => ({ ...entry, permissionPending }))),
	)(
		"converges current $completion (turn identity: $includeTurnId, permission pending: $permissionPending) after stale completion and parallel deliveries",
		async ({ completion, includeTurnId, permissionPending }) => {
			setupMockPtySpawn();
			const manager = new TerminalSessionManager(new InMemorySessionSummaryStore());
			await manager.startTaskSession({
				taskId: "completion-matrix",
				agentId: "codex",
				codexApprovalsReviewer: "user",
				binary: "codex",
				args: [],
				cwd: "/tmp/completion-matrix",
				prompt: "Synthetic completion test",
			});
			const sessionInstanceId = manager.store.getSummary("completion-matrix")?.sessionInstanceId;
			const api = createHooksApi({
				projects: { getProjectPathById: () => "/tmp/repo" },
				terminals: {
					getTerminalManagerForProject: () => manager,
					ensureTerminalManagerForProject: async () => manager,
				},
			});
			const startedAt = Date.now();
			let delivery = 0;
			const ingest = (
				hookEventName: string,
				turnId: string | undefined,
				offset: number,
				sessionId = "main",
				toolUseId?: string,
			) =>
				api.ingest({
					taskId: "completion-matrix",
					projectId: "project-1",
					event:
						hookEventName === "PreToolUse"
							? "activity"
							: hookEventName === "UserPromptSubmit" || hookEventName === "PostToolUse"
								? "to_in_progress"
								: "to_review",
					metadata: {
						source: "codex",
						sessionInstanceId,
						sessionId,
						hookEventName,
						turnId,
						toolUseId,
						toolName: "Bash",
						...(hookEventName.startsWith("Stop")
							? { finalMessage: `${sessionId}-${turnId ?? "root"}-finished` }
							: {}),
					},
					delivery: {
						id: `00000000-0000-4000-8000-${String(++delivery).padStart(12, "0")}`,
						occurredAt: startedAt + offset,
					},
				});
			await ingest("UserPromptSubmit", "old", 1);
			await ingest("UserPromptSubmit", "current", 10);
			await ingest("PreToolUse", "current", 20, "main", "first");
			await ingest("PreToolUse", "current", 21, "main", "second");
			// An old turn's completion is delivered after newer work; its original
			// occurrence time and owner keep it from completing the newer turn.
			await ingest("Stop", "old", 5);
			await ingest("Stop", "side", 25, "side");
			expect(manager.store.getSummary("completion-matrix")).toMatchObject({
				state: "running",
				resumeSessionId: "main",
				completedResponses: [],
			});
			await ingest("PostToolUse", "current", 30, "main", "second");
			if (permissionPending) {
				await ingest("PermissionRequest", "current", 32);
				expect(manager.store.getSummary("completion-matrix")?.outstandingInteraction?.status).toBe("waiting");
			}
			await ingest(completion, includeTurnId ? "current" : undefined, 40);
			expect(manager.store.getSummary("completion-matrix")).toMatchObject({
				state: "awaiting_review",
				reviewReason: completion === "StopFailure" ? "error" : "hook",
				outstandingInteraction: null,
				nativeWorkEvidence: null,
			});
			const completed = manager.store.getSummary("completion-matrix");
			// The other parallel tool and an ephemeral thread finish after the root
			// delivery. Neither may reopen work or overwrite its completion summary.
			await ingest("PostToolUse", "current", 35, "main", "first");
			await ingest("Stop", "side", 50, "side");
			expect(manager.store.getSummary("completion-matrix")?.state).toBe("awaiting_review");
			expect(manager.store.getSummary("completion-matrix")?.completedResponses).toEqual(
				completed?.completedResponses,
			);
		},
	);

	it("accepts parent completion after native subagent payloads pass through normalization and ingest", async () => {
		setupMockPtySpawn();
		const manager = new TerminalSessionManager(new InMemorySessionSummaryStore());
		await manager.startTaskSession({
			taskId: "native-child",
			agentId: "codex",
			binary: "codex",
			args: [],
			cwd: "/tmp/native-child",
			prompt: "Synthetic parent",
		});
		const sessionInstanceId = manager.store.getSummary("native-child")?.sessionInstanceId;
		const api = createHooksApi({
			projects: { getProjectPathById: () => "/tmp/repo" },
			terminals: {
				getTerminalManagerForProject: () => manager,
				ensureTerminalManagerForProject: async () => manager,
			},
		});
		let delivery = 0;
		const ingest = (event: "activity" | "to_in_progress" | "to_review", hook_event_name: string, child = false) =>
			api.ingest({
				taskId: "native-child",
				projectId: "project-1",
				event,
				metadata: normalizeHookMetadata(
					event,
					{
						hook_event_name,
						session_id: child ? "child-session" : "parent-session",
						turn_id: child ? "child-turn" : "parent-turn",
						tool_use_id: "synthetic-tool",
						tool_name: "Bash",
						...(child ? { agent_id: "child-agent", agent_type: "default" } : {}),
					},
					// The CLI resolves session identity before metadata normalization.
					{ source: "codex", sessionInstanceId, sessionId: child ? "child-session" : "parent-session" },
				),
				delivery: {
					id: `00000000-0000-4000-8000-${String(++delivery).padStart(12, "0")}`,
					occurredAt: Date.now() + delivery,
				},
			});
		await ingest("to_in_progress", "UserPromptSubmit");
		await ingest("activity", "PreToolUse");
		for (const [event, name] of [
			["to_in_progress", "UserPromptSubmit"],
			["activity", "PreToolUse"],
			["to_review", "PermissionRequest"],
			["to_in_progress", "PostToolUse"],
		] as const) {
			await ingest(event, name, true);
			expect(manager.store.getSummary("native-child")).toMatchObject({
				state: "running",
				resumeSessionId: "parent-session",
				outstandingInteraction: null,
			});
		}
		await ingest("to_in_progress", "PostToolUse");
		await ingest("to_review", "Stop");
		expect(manager.store.getSummary("native-child")).toMatchObject({
			state: "awaiting_review",
			reviewReason: "hook",
			resumeSessionId: "parent-session",
			nativeWorkEvidence: null,
		});
	});

	it("preserves main Codex state and resume identity throughout a side conversation", async () => {
		setupMockPtySpawn();
		const manager = new TerminalSessionManager(new InMemorySessionSummaryStore());
		await manager.startTaskSession({
			taskId: "task-btw",
			agentId: "codex",
			binary: "codex",
			args: [],
			cwd: "/tmp/task-btw",
			prompt: "Synthetic task",
		});
		const sessionInstanceId = manager.store.getSummary("task-btw")?.sessionInstanceId;
		const api = createHooksApi({
			projects: { getProjectPathById: () => "/tmp/repo" },
			terminals: {
				getTerminalManagerForProject: () => manager,
				ensureTerminalManagerForProject: async () => manager,
			},
		});
		const sequence = [
			{ event: "to_in_progress", hookEventName: "UserPromptSubmit", turnId: "main", state: "running" },
			{ event: "to_in_progress", hookEventName: "UserPromptSubmit", turnId: "side", state: "running" },
			{ event: "activity", hookEventName: "SessionStart", turnId: "side", state: "running" },
			{ event: "to_review", hookEventName: "PermissionRequest", turnId: "side", state: "running" },
			{ event: "to_review", hookEventName: "Stop", turnId: "side", state: "running" },
			{ event: "activity", hookEventName: "PreToolUse", turnId: "main", state: "running" },
			{ event: "to_review", hookEventName: "Stop", turnId: "main", state: "awaiting_review" },
		] as const;
		for (const [index, step] of sequence.entries()) {
			expect(
				await api.ingest({
					taskId: "task-btw",
					projectId: "project-1",
					event: step.event,
					metadata: {
						source: "codex",
						sessionInstanceId,
						hookEventName: step.hookEventName,
						turnId: step.turnId,
						sessionId: `${step.turnId}-session`,
						...(step.turnId === "side" ? { finalMessage: "SIDE ONLY" } : {}),
						...(step.hookEventName === "PreToolUse" ? { toolUseId: "fresh-tool" } : {}),
					},
					delivery: {
						id: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
						occurredAt: Date.now() + index + 1,
					},
				}),
			).toEqual({ ok: true });
			expect(manager.store.getSummary("task-btw")).toMatchObject({
				state: step.state,
				resumeSessionId: "main-session",
				outstandingInteraction: null,
			});
			expect(manager.store.getSummary("task-btw")?.completedResponses).toEqual([]);
		}
		const persisted = runtimeTaskSessionSummarySchema.parse(
			JSON.parse(JSON.stringify(manager.store.getSummary("task-btw"))),
		);
		const restored = new TerminalSessionManager(new InMemorySessionSummaryStore());
		restored.hydrateFromRecord({ "task-btw": persisted });
		expect(
			restored.evaluateHookEventOrder("task-btw", {
				taskId: "task-btw",
				projectId: "project-1",
				event: "to_review",
				metadata: {
					source: "codex",
					sessionInstanceId,
					sessionId: "side-session",
					turnId: "side",
					hookEventName: "Stop",
				},
				delivery: { id: "00000000-0000-4000-8000-000000000099", occurredAt: Date.now() + 100 },
			}),
		).toEqual({ accepted: false, reason: "non_foreground_session" });
	});

	it("keeps main-thread permission identity when side-thread work and completion interleave", async () => {
		setupMockPtySpawn();
		const manager = new TerminalSessionManager(new InMemorySessionSummaryStore());
		await manager.startTaskSession({
			taskId: "task-main-wait",
			agentId: "codex",
			codexApprovalsReviewer: "user",
			binary: "codex",
			args: [],
			cwd: "/tmp/task-main-wait",
			prompt: "Synthetic task",
		});
		const sessionInstanceId = manager.store.getSummary("task-main-wait")?.sessionInstanceId;
		const api = createHooksApi({
			projects: { getProjectPathById: () => "/tmp/repo" },
			terminals: {
				getTerminalManagerForProject: () => manager,
				ensureTerminalManagerForProject: async () => manager,
			},
		});
		let sequence = 0;
		const ingest = (
			sessionId: string,
			event: "activity" | "to_in_progress" | "to_review",
			hookEventName: string,
			toolUseId?: string,
		) => {
			sequence += 1;
			return api.ingest({
				taskId: "task-main-wait",
				projectId: "project-1",
				event,
				metadata: {
					source: "codex",
					sessionInstanceId,
					sessionId,
					hookEventName,
					turnId: `${sessionId}-turn`,
					toolName: "Bash",
					toolUseId,
				},
				delivery: {
					id: `00000000-0000-4000-8000-${String(sequence).padStart(12, "0")}`,
					occurredAt: Date.now() + sequence,
				},
			});
		};
		await ingest("main", "activity", "PreToolUse", "main-tool");
		await ingest("main", "to_review", "PermissionRequest");
		const wait = manager.store.getSummary("task-main-wait")?.outstandingInteraction;
		expect(wait).toMatchObject({ status: "waiting", providerSessionId: "main", toolUseId: "main-tool" });
		for (const hookEventName of ["SessionStart", "UserPromptSubmit", "PermissionRequest", "PostToolUse", "Stop"]) {
			await ingest("side", "to_review", hookEventName, "main-tool");
			expect(manager.store.getSummary("task-main-wait")).toMatchObject({
				state: "awaiting_review",
				resumeSessionId: "main",
				outstandingInteraction: wait,
			});
		}
		await ingest("main", "to_in_progress", "PostToolUse", "main-tool");
		expect(manager.store.getSummary("task-main-wait")).toMatchObject({
			state: "running",
			outstandingInteraction: null,
		});
	});

	it("admits configured Codex clear navigation after completion before accepting new foreground work", async () => {
		setupMockPtySpawn();
		const manager = new TerminalSessionManager(new InMemorySessionSummaryStore());
		await manager.startTaskSession({
			taskId: "task-clear",
			agentId: "codex",
			binary: "codex",
			args: [],
			cwd: "/tmp/task-clear",
			prompt: "Synthetic task",
		});
		const sessionInstanceId = manager.store.getSummary("task-clear")?.sessionInstanceId;
		const api = createHooksApi({
			projects: { getProjectPathById: () => "/tmp/repo" },
			terminals: {
				getTerminalManagerForProject: () => manager,
				ensureTerminalManagerForProject: async () => manager,
			},
		});
		let sequence = 0;
		const ingest = (
			sessionId: string,
			event: "activity" | "to_in_progress" | "to_review",
			hookEventName: string,
			sessionStartSource?: "clear" | "fork",
		) =>
			api.ingest({
				taskId: "task-clear",
				projectId: "project-1",
				event,
				metadata: normalizeHookMetadata(
					event,
					{
						hook_event_name: hookEventName,
						source: sessionStartSource,
						turn_id: hookEventName === "SessionStart" ? undefined : `${sessionId}-turn`,
						transcript_path: null,
					},
					{ source: "codex", sessionInstanceId, sessionId },
				),
				delivery: {
					id: `00000000-0000-4000-8000-${String(++sequence).padStart(12, "0")}`,
					occurredAt: Date.now() + sequence,
				},
			});
		await ingest("original", "to_in_progress", "UserPromptSubmit");
		await ingest("original", "to_review", "Stop");
		expect(manager.store.getSummary("task-clear")).toMatchObject({
			state: "awaiting_review",
			reviewReason: "hook",
			resumeSessionId: "original",
		});

		// Model the provider's dispatch using the actual launch configuration:
		// /new emits SessionStart with source=clear, which must reach ingest.
		for (const group of buildCodexHooksConfig().SessionStart) {
			if (group.matcher && group.matcher !== "*" && !new RegExp(group.matcher).test("clear")) continue;
			for (const command of group.hooks) {
				expect(command.command).toBe(
					buildQuarterdeckHookCommandLine(["hooks", "ingest", "--event", "activity", "--source", "codex"]),
				);
				await ingest("replacement", "activity", "SessionStart", "clear");
			}
		}
		expect(manager.store.getSummary("task-clear")).toMatchObject({
			state: "awaiting_review",
			reviewReason: "unconfirmed",
			resumeSessionId: "replacement",
			nativeWorkEvidence: null,
			outstandingInteraction: null,
		});
		await ingest("replacement", "to_in_progress", "UserPromptSubmit");
		expect(manager.store.getSummary("task-clear")).toMatchObject({
			state: "running",
			resumeSessionId: "replacement",
		});
		for (const sessionId of ["original", "side"]) {
			if (sessionId === "side") await ingest(sessionId, "activity", "SessionStart", "fork");
			await ingest(sessionId, "to_in_progress", "UserPromptSubmit");
			await ingest(sessionId, "to_review", "Stop");
			expect(manager.store.getSummary("task-clear")).toMatchObject({
				state: "running",
				resumeSessionId: "replacement",
				outstandingInteraction: null,
			});
		}
		await ingest("replacement", "to_review", "Stop");
		expect(manager.store.getSummary("task-clear")).toMatchObject({
			state: "awaiting_review",
			reviewReason: "hook",
			resumeSessionId: "replacement",
		});
	});

	it.each(["native source", "legacy transcript"] as const)(
		"replays %s Codex navigation while a previous session is waiting",
		async (navigationEvidence) => {
			setupMockPtySpawn();
			const manager = new TerminalSessionManager(new InMemorySessionSummaryStore());
			await manager.startTaskSession({
				taskId: "task-main-wait",
				agentId: "codex",
				codexApprovalsReviewer: "user",
				binary: "codex",
				args: [],
				cwd: "/tmp/task-main-wait",
				prompt: "Synthetic task",
			});
			const sessionInstanceId = manager.store.getSummary("task-main-wait")?.sessionInstanceId;
			const api = createHooksApi({
				projects: { getProjectPathById: () => "/tmp/repo" },
				terminals: {
					getTerminalManagerForProject: () => manager,
					ensureTerminalManagerForProject: async () => manager,
				},
			});
			let sequence = 0;
			const ingest = (
				sessionId: string,
				event: "activity" | "to_in_progress" | "to_review",
				hookEventName: string,
				toolUseId?: string,
				transcriptPath?: string,
			) => {
				sequence += 1;
				const request: RuntimeHookIngestRequest = {
					taskId: "task-main-wait",
					projectId: "project-1",
					event,
					metadata: {
						source: "codex",
						sessionInstanceId,
						sessionId,
						hookEventName,
						turnId: `${sessionId}-turn`,
						toolName: "Bash",
						toolUseId,
						transcriptPath,
						...(hookEventName === "SessionStart" && navigationEvidence === "native source"
							? { sessionStartSource: "resume" }
							: undefined),
					},
					delivery: {
						id: `00000000-0000-4000-8000-${String(sequence).padStart(12, "0")}`,
						occurredAt: Date.now() + sequence,
					},
				};
				const replay = hookEventName === "SessionStart" ? createPersistedHookTransition(request) : null;
				if (hookEventName === "SessionStart") {
					expect(replay).not.toBeNull();
					expect(replay?.request.metadata?.transcriptPath).toBeUndefined();
				}
				return api.ingest(replay?.request ?? request);
			};
			await ingest("main", "activity", "PreToolUse", "main-tool");
			await ingest("main", "to_review", "PermissionRequest");
			const wait = manager.store.getSummary("task-main-wait")?.outstandingInteraction;
			expect(wait).toMatchObject({ status: "waiting", providerSessionId: "main", toolUseId: "main-tool" });
			await ingest(
				"replacement",
				"activity",
				"SessionStart",
				undefined,
				navigationEvidence === "legacy transcript" ? "/tmp/replacement.jsonl" : undefined,
			);
			expect(manager.store.getSummary("task-main-wait")).toMatchObject({
				state: "awaiting_review",
				reviewReason: "unconfirmed",
				resumeSessionId: "replacement",
				outstandingInteraction: null,
			});
			await ingest("main", "to_review", "PermissionRequest", "main-tool");
			expect(manager.store.getSummary("task-main-wait")?.outstandingInteraction).toBeNull();
			await ingest("replacement", "to_in_progress", "UserPromptSubmit");
			expect(manager.store.getSummary("task-main-wait")?.state).toBe("running");
			await ingest("replacement", "activity", "PreToolUse", "new-tool");
			await ingest("replacement", "to_review", "PermissionRequest");
			expect(manager.store.getSummary("task-main-wait")?.outstandingInteraction).toMatchObject({
				providerSessionId: "replacement",
				toolUseId: "new-tool",
			});
			await ingest("replacement", "to_in_progress", "PostToolUse", "new-tool");
			await ingest("replacement", "to_review", "Stop");
			expect(manager.store.getSummary("task-main-wait")).toMatchObject({
				state: "awaiting_review",
				reviewReason: "hook",
				outstandingInteraction: null,
			});
		},
	);

	it("ingests the real Claude PreToolUse → PermissionRequest → response → PostToolUse sequence", async () => {
		setupMockPtySpawn();
		const manager = new TerminalSessionManager(new InMemorySessionSummaryStore());
		await manager.startTaskSession({
			taskId: "task-claude",
			agentId: "claude",
			binary: "claude",
			args: [],
			cwd: "/tmp/task-claude",
			prompt: "Fix the bug",
		});
		const sessionInstanceId = manager.store.getSummary("task-claude")?.sessionInstanceId as string;
		const api = createHooksApi({
			projects: { getProjectPathById: () => "/tmp/repo" },
			terminals: {
				getTerminalManagerForProject: () => manager,
				ensureTerminalManagerForProject: async () => manager,
			},
		});
		let lastOccurredAt = Date.now();
		const ingest = async (
			index: number,
			event: "activity" | "to_review" | "to_in_progress",
			metadata: Record<string, string>,
		) => {
			const occurredAt = Math.max(Date.now(), lastOccurredAt + 1);
			lastOccurredAt = occurredAt;
			return await api.ingest({
				taskId: "task-claude",
				projectId: "project-1",
				event,
				metadata: { source: "claude", sessionInstanceId, promptId: "prompt-1", ...metadata },
				delivery: {
					id: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
					occurredAt,
				},
			});
		};

		expect(
			await ingest(1, "activity", {
				hookEventName: "PreToolUse",
				toolName: "Bash",
				toolUseId: "tool-1",
			}),
		).toEqual({ ok: true });
		expect(
			await ingest(2, "to_review", {
				hookEventName: "PermissionRequest",
				toolName: "Bash",
			}),
		).toEqual({ ok: true });
		expect(manager.store.getSummary("task-claude")?.outstandingInteraction).toMatchObject({
			status: "waiting",
			toolUseId: "tool-1",
			promptId: "prompt-1",
		});

		manager.writeInput("task-claude", Buffer.from("yes\n"), { explicitUserSubmission: true });
		expect(manager.store.getSummary("task-claude")?.outstandingInteraction?.status).toBe("response_submitted");
		expect(manager.store.getSummary("task-claude")?.state).toBe("awaiting_review");

		expect(
			await ingest(3, "to_in_progress", {
				hookEventName: "PostToolUse",
				toolName: "Bash",
				toolUseId: "tool-1",
			}),
		).toEqual({ ok: true });
		expect(manager.store.getSummary("task-claude")).toMatchObject({
			state: "running",
			reviewReason: null,
			outstandingInteraction: null,
		});
	});

	it("coalesces duplicate lifecycle launches and rejects a different launch for the same task", async () => {
		const launchGate = createDeferred<void>();
		prepareAgentLaunchMock.mockImplementation(async (input: { args: string[]; binary?: string }) => {
			await launchGate.promise;
			return {
				binary: input.binary,
				args: [...input.args],
				env: {},
			};
		});
		setupMockPtySpawn();
		const manager = new TerminalSessionManager(new InMemorySessionSummaryStore());
		const request = {
			taskId: "task-lifecycle-launch",
			launchOperationId: "launch-operation-a",
			agentId: "codex" as const,
			binary: "codex",
			args: [],
			cwd: "/tmp/task-lifecycle-launch",
			prompt: "Fix the bug",
		};

		const first = manager.startTaskSession(request);
		const duplicate = manager.startTaskSession(request);
		await expect(manager.startTaskSession({ ...request, launchOperationId: "launch-operation-b" })).rejects.toThrow(
			"A different task session launch is already in progress.",
		);
		launchGate.resolve();
		const [firstSummary, duplicateSummary] = await Promise.all([first, duplicate]);

		expect(firstSummary).toEqual(duplicateSummary);
		expect(firstSummary.launchOperationId).toBe("launch-operation-a");
		expect(firstSummary.sessionInstanceId).toEqual(expect.any(String));
		expect(prepareAgentLaunchMock).toHaveBeenCalledOnce();
		expect(ptySessionSpawnMock).toHaveBeenCalledOnce();
	});

	it("rejects a stop for a replaced session instance without touching the active PTY", async () => {
		const spawnedSessions = setupMockPtySpawn();
		const manager = new TerminalSessionManager(new InMemorySessionSummaryStore());
		const summary = await manager.startTaskSession({
			taskId: "task-stale-stop",
			launchOperationId: "launch-operation",
			agentId: "codex",
			binary: "codex",
			args: [],
			cwd: "/tmp/task-stale-stop",
			prompt: "Fix the bug",
		});

		const before = manager.store.update("task-stale-stop", { startupRecoveryRequired: true });
		const update = vi.spyOn(manager.store, "update");
		const result = await manager.stopTaskSessionAndWaitForExit("task-stale-stop", 1_000, "replaced-session-instance");

		expect(result).toMatchObject({
			didExit: false,
			outcome: "failed",
			requestedSessionInstanceId: "replaced-session-instance",
		});
		expect(result.error).toContain("replaced");
		expect(summary.sessionInstanceId).not.toBe("replaced-session-instance");
		expect(spawnedSessions[0]?.stop).not.toHaveBeenCalled();
		expect(update).not.toHaveBeenCalled();
		expect(manager.store.getSummary("task-stale-stop")).toEqual(before);
	});

	it("only clears a processless replacement's recovery flag for an admitted stop", async () => {
		const store = new InMemorySessionSummaryStore();
		const manager = new TerminalSessionManager(store);
		store.ensureEntry("task-1");
		const before = store.update("task-1", { sessionInstanceId: "replacement", startupRecoveryRequired: true });
		await expect(manager.stopTaskSessionAndWaitForExit("task-1", 1_000, "obsolete")).resolves.toMatchObject({
			didExit: false,
			outcome: "failed",
		});
		expect(store.getSummary("task-1")).toEqual(before);
		await expect(manager.stopTaskSessionAndWaitForExit("task-1", 1_000, "replacement")).resolves.toMatchObject({
			didExit: true,
			outcome: "not_running",
			summary: { startupRecoveryRequired: false },
		});
	});

	it("reports a clean exit only after the exact stopped PTY exits", async () => {
		const spawnedSessions = setupMockPtySpawn();
		const manager = new TerminalSessionManager(new InMemorySessionSummaryStore());
		const summary = await manager.startTaskSession({
			taskId: "task-clean-stop",
			launchOperationId: "launch-operation",
			agentId: "codex",
			binary: "codex",
			args: [],
			cwd: "/tmp/task-clean-stop",
			prompt: "Fix the bug",
		});
		if (!summary.sessionInstanceId) {
			throw new Error("Expected a session instance id.");
		}

		manager.store.update("task-clean-stop", { startupRecoveryRequired: true });
		const stopped = manager.stopTaskSessionAndWaitForExit("task-clean-stop", 1_000, summary.sessionInstanceId);
		expect(manager.store.getSummary("task-clean-stop")?.startupRecoveryRequired).toBe(false);
		expect(spawnedSessions[0]?.stop).toHaveBeenCalledOnce();
		spawnedSessions[0]?.triggerExit(0);

		await expect(stopped).resolves.toMatchObject({
			didExit: true,
			outcome: "exited",
			requestedSessionInstanceId: summary.sessionInstanceId,
		});
	});

	it("confirms startup readiness only from the spawned conversation identity", async () => {
		setupMockPtySpawn();
		const manager = new TerminalSessionManager(new InMemorySessionSummaryStore());
		const recoveryToken = "recovery-token";
		expect(manager.beginStartupRecovery("task-1", recoveryToken)).toBe(true);

		const started = await manager.startTaskSessionWithReadiness({
			taskId: "task-1",
			agentId: "codex",
			binary: "codex",
			args: [],
			cwd: "/tmp/task-1",
			prompt: "",
			resumeConversation: true,
			resumeSessionId: "session-1",
			startupRecoveryToken: recoveryToken,
		});
		expect(started.sessionInstanceId).toEqual(expect.any(String));
		const waiting = manager.waitForTaskSessionLaunch("task-1", started.sessionInstanceId ?? "", 1_000);

		manager.recordHookReceived("task-1");
		manager.observeTaskSessionLaunchHook("task-1", {
			sessionInstanceId: started.sessionInstanceId,
			sessionId: "session-1",
		});

		await expect(waiting).resolves.toEqual({
			status: "ready",
			sessionInstanceId: started.sessionInstanceId,
			observedSessionId: "session-1",
		});
	});

	it("rejects hooks that report a different targeted startup conversation", async () => {
		setupMockPtySpawn();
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
			resumeSessionId: "expected-session",
			startupRecoveryToken: recoveryToken,
		});
		const waiting = manager.waitForTaskSessionLaunch("task-1", started.sessionInstanceId ?? "", 1_000);

		manager.recordHookReceived("task-1");
		expect(
			manager.observeTaskSessionLaunchHook("task-1", {
				sessionInstanceId: started.sessionInstanceId,
				sessionId: "wrong-session",
			}),
		).toBe(false);
		await expect(waiting).resolves.toMatchObject({
			status: "identity_mismatch",
			expectedSessionId: "expected-session",
			observedSessionId: "wrong-session",
		});
	});

	it("keeps exact identity admission when an explicit start reuses the recovering PTY", async () => {
		const sessions = setupMockPtySpawn();
		const manager = new TerminalSessionManager(new InMemorySessionSummaryStore());
		const request = {
			taskId: "task-1",
			agentId: "pi" as const,
			binary: "pi",
			args: [],
			cwd: "/tmp/task-1",
			prompt: "",
			resumeConversation: true,
			resumeSessionId: "saved-chat",
		};
		manager.beginStartupRecovery(request.taskId, "token");
		const started = await manager.startTaskSessionWithReadiness({ ...request, startupRecoveryToken: "token" });
		manager.store.update(request.taskId, { startupRecoveryRequired: true });
		const waiting = manager.waitForTaskSessionLaunch(request.taskId, started.sessionInstanceId ?? "", 1_000);
		await expect(manager.startTaskSessionWithReadiness(request)).resolves.toMatchObject({
			startedNewSession: false,
			sessionInstanceId: started.sessionInstanceId,
			summary: { startupRecoveryRequired: false },
		});
		expect(manager.isStartupRecoveryCurrent(request.taskId, "token")).toBe(false);
		expect(
			manager.observeTaskSessionLaunchHook(request.taskId, {
				sessionInstanceId: started.sessionInstanceId,
				sessionId: "forked-chat",
			}),
		).toBe(false);
		await expect(waiting).resolves.toMatchObject({ status: "user_engaged" });
		expect(sessions[0]?.stop).toHaveBeenCalledExactlyOnceWith({ interrupted: true });
		expect(ptySessionSpawnMock).toHaveBeenCalledOnce();
	});

	it.each(["engaged mismatch", "coordinator stop timeout"] as const)(
		"retains the unresolved interaction and warning when exit follows %s",
		async (scenario) => {
			const { manager, session, recovery, mismatch } = await startMismatchRecovery();
			const engaged = scenario === "engaged mismatch";
			if (engaged) manager.writeInput("task-1", Buffer.from("\r"));
			expect(mismatch()).toBe(false);
			await vi.advanceTimersByTimeAsync(100);
			await expect(recovery).resolves.toMatchObject(
				engaged ? { status: "user_engaged" } : { status: "exhausted", reason: "stop_timeout" },
			);
			expect(session.stop).toHaveBeenCalledExactlyOnceWith({ interrupted: true });
			const failed = manager.store.getSummary("task-1");
			expect(failed).toMatchObject({
				pid: 111,
				reviewReason: "error",
				outstandingInteraction: { status: "resolution_unknown", providerSessionId: "saved-chat" },
				resumeSessionId: engaged ? null : "saved-chat",
				startupRecoveryRequired: false,
				warningMessage: expect.stringContaining(engaged ? "Claude" : "could not stop"),
			});
			session.triggerExit(0);
			expect(manager.store.getSummary("task-1")).toMatchObject({
				pid: null,
				exitCode: 0,
				reviewReason: "error",
				outstandingInteraction: failed?.outstandingInteraction,
				warningMessage: failed?.warningMessage,
				resumeSessionId: failed?.resumeSessionId,
			});
			manager.recoverStaleSession("task-1");
			await vi.advanceTimersByTimeAsync(2_000);
			expect(ptySessionSpawnMock).toHaveBeenCalledOnce();
		},
	);

	it.each(["attention", "error"] as const)(
		"retains %s for the coordinator's mismatch stop, but honors explicit Stop between attempts",
		async (reason) => {
			const { manager, session, sessionInstanceId, recovery, mismatch } = await startMismatchRecovery(reason);
			expect(mismatch()).toBe(false);
			expect(manager.writeInput("task-1", Buffer.from("continue\r"))).toBeNull();
			expect(session.write).not.toHaveBeenCalled();
			await vi.advanceTimersByTimeAsync(0);
			expect(session.stop).toHaveBeenCalledExactlyOnceWith({ interrupted: true });
			session.triggerExit(0);
			await vi.advanceTimersByTimeAsync(0);
			expect(manager.hasPendingTaskSessionLaunch("task-1")).toBe(true);
			expect(manager.store.getSummary("task-1")).toMatchObject({
				pid: null,
				reviewReason: reason,
				resumeSessionId: "saved-chat",
				startupRecoveryRequired: true,
				outstandingInteraction:
					reason === "attention" ? { status: "waiting", providerSessionId: "saved-chat" } : null,
			});
			const stopped = await manager.stopTaskSessionAndWaitForExit("task-1", 100, sessionInstanceId);
			expect(stopped).toMatchObject({
				outcome: "not_running",
				summary: {
					reviewReason: reason === "attention" ? "interrupted" : "error",
					outstandingInteraction: null,
					startupRecoveryRequired: false,
					resumeSessionId: "saved-chat",
				},
			});
			if (!stopped.summary) throw new Error("Missing stopped summary");
			const reopened = new TerminalSessionManager(new InMemorySessionSummaryStore());
			reopened.hydrateFromRecord({ "task-1": stopped.summary });
			const hydrated = reopened.store.getSummary("task-1");
			if (!hydrated) throw new Error("Missing hydrated summary");
			expect(deriveStartupRecoveryPolicy(hydrated).required).toBe(false);
			manager.recoverStaleSession("task-1");
			await vi.advanceTimersByTimeAsync(2_000);
			await expect(recovery).resolves.toMatchObject({ status: "cancelled", attempts: 1 });
			expect(ptySessionSpawnMock).toHaveBeenCalledOnce();
		},
	);

	it("cancels startup retry ownership when the user submits input", async () => {
		setupMockPtySpawn();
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
			startupRecoveryToken: recoveryToken,
		});
		const waiting = manager.waitForTaskSessionLaunch("task-1", started.sessionInstanceId ?? "", 1_000);

		manager.writeInput("task-1", Buffer.from("continue\r"));

		await expect(waiting).resolves.toEqual({
			status: "user_engaged",
			sessionInstanceId: started.sessionInstanceId,
		});
		expect(manager.isStartupRecoveryCurrent("task-1", recoveryToken)).toBe(false);
	});

	it.each(["pi", "codex", "claude"] as const)(
		"rejects a %s exact-resume identity mismatch after startup input without adopting its source or restarting",
		async (agentId) => {
			const sessions = setupMockPtySpawn();
			const manager = new TerminalSessionManager(new InMemorySessionSummaryStore());
			manager.attach("task-1", { onState: vi.fn(), onOutput: vi.fn(), onExit: vi.fn() });
			const recoveryToken = "recovery-token";
			manager.beginStartupRecovery("task-1", recoveryToken);
			const started = await manager.startTaskSessionWithReadiness({
				taskId: "task-1",
				agentId,
				binary: agentId,
				args: [],
				cwd: "/tmp/task-1",
				prompt: "",
				resumeConversation: true,
				resumeSessionId: "expected-session",
				startupRecoveryToken: recoveryToken,
			});
			const waiting = manager.waitForTaskSessionLaunch("task-1", started.sessionInstanceId ?? "", 1_000);
			manager.writeInput("task-1", Buffer.from("\u001b[B\r"));
			await expect(waiting).resolves.toMatchObject({ status: "user_engaged" });
			expect(manager.isStartupRecoveryCurrent("task-1", recoveryToken)).toBe(false);

			const recordProviderHookHint = vi.fn();
			const applyProviderHook = vi.spyOn(manager, "applyProviderHook");
			const api = createHooksApi({
				projects: { getProjectPathById: () => "/tmp/repo" },
				terminals: {
					getTerminalManagerForProject: () => manager,
					ensureTerminalManagerForProject: async () => manager,
				},
				conversationSourceHints: { recordProviderHookHint },
			});
			await expect(
				api.ingest({
					taskId: "task-1",
					projectId: "project-1",
					event: "activity",
					metadata: {
						source: agentId,
						hookEventName: agentId === "pi" ? "session_meta" : "SessionStart",
						sessionInstanceId: started.sessionInstanceId,
						sessionId: "forked-session",
						transcriptPath: "/synthetic/forked-session.jsonl",
					},
				}),
			).resolves.toEqual({ ok: true });
			expect(recordProviderHookHint).not.toHaveBeenCalled();
			expect(applyProviderHook).not.toHaveBeenCalled();
			expect(sessions[0]?.stop).toHaveBeenCalledExactlyOnceWith({ interrupted: true });
			expect(manager.store.getSummary("task-1")).toMatchObject({
				state: "awaiting_review",
				reviewReason: "error",
				resumeSessionId: null,
				warningMessage: expect.any(String),
			});

			sessions[0]?.triggerExit(0);
			manager.attach("task-1", { onState: vi.fn(), onOutput: vi.fn(), onExit: vi.fn() });
			await vi.advanceTimersByTimeAsync(2_000);
			expect(ptySessionSpawnMock).toHaveBeenCalledOnce();
			expect(manager.isStartupRecoveryCurrent("task-1", recoveryToken)).toBe(false);
			expect(manager.store.getSummary("task-1")).toMatchObject({
				state: "awaiting_review",
				reviewReason: "error",
				resumeSessionId: null,
				pid: null,
			});
		},
	);

	it.each(["pi", "codex", "claude"] as const)(
		"preserves a stopped %s exact resume when a mismatched hook follows startup input before PTY exit",
		async (agentId) => {
			const sessions = setupMockPtySpawn();
			const manager = new TerminalSessionManager(new InMemorySessionSummaryStore());
			const recoveryToken = "recovery-token";
			manager.beginStartupRecovery("task-1", recoveryToken);
			const started = await manager.startTaskSessionWithReadiness({
				taskId: "task-1",
				agentId,
				binary: agentId,
				args: [],
				cwd: "/tmp/task-1",
				prompt: "",
				resumeConversation: true,
				resumeSessionId: "expected-session",
				startupRecoveryToken: recoveryToken,
			});
			const session = sessions[0];
			if (!session) throw new Error("Expected a spawned PTY.");
			// Reflect the production PTY's synchronous explicit-stop fence without firing onExit yet.
			session.stop.mockImplementation(() => session.wasInterrupted.mockReturnValue(true));
			manager.writeInput("task-1", Buffer.from("\r"));
			await expect(
				manager.waitForTaskSessionLaunch("task-1", started.sessionInstanceId ?? "", 1_000),
			).resolves.toMatchObject({ status: "user_engaged" });
			manager.stopTaskSession("task-1");
			const stopped = manager.store.getSummary("task-1");
			expect(stopped).toMatchObject({
				state: "awaiting_review",
				reviewReason: "interrupted",
				resumeSessionId: "expected-session",
				pid: 111,
			});
			const recordProviderHookHint = vi.fn();
			const applyProviderHook = vi.spyOn(manager, "applyProviderHook");
			const api = createHooksApi({
				projects: { getProjectPathById: () => "/tmp/repo" },
				terminals: {
					getTerminalManagerForProject: () => manager,
					ensureTerminalManagerForProject: async () => manager,
				},
				conversationSourceHints: { recordProviderHookHint },
			});
			await expect(
				api.ingest({
					taskId: "task-1",
					projectId: "project-1",
					event: "activity",
					metadata: {
						source: agentId,
						hookEventName: agentId === "pi" ? "session_meta" : "SessionStart",
						sessionInstanceId: started.sessionInstanceId,
						sessionId: "forked-session",
						transcriptPath: "/synthetic/forked-session.jsonl",
					},
				}),
			).resolves.toEqual({ ok: true });
			expect(recordProviderHookHint).not.toHaveBeenCalled();
			expect(applyProviderHook).not.toHaveBeenCalled();
			expect(manager.store.getSummary("task-1")).toEqual(stopped);
			expect(session.stop).toHaveBeenCalledExactlyOnceWith({ interrupted: true });
			expect(manager.isStartupRecoveryCurrent("task-1", recoveryToken)).toBe(false);
			session.triggerExit(0);
			await vi.advanceTimersByTimeAsync(2_000);
			expect(ptySessionSpawnMock).toHaveBeenCalledOnce();
			expect(manager.store.getSummary("task-1")).toMatchObject({
				state: "awaiting_review",
				reviewReason: "interrupted",
				resumeSessionId: "expected-session",
				pid: null,
			});
		},
	);

	it.each(["pi", "codex", "claude"] as const)(
		"accepts the matching %s exact-resume identity after startup input cancels retry ownership",
		async (agentId) => {
			const sessions = setupMockPtySpawn();
			const manager = new TerminalSessionManager(new InMemorySessionSummaryStore());
			const recoveryToken = "recovery-token";
			manager.beginStartupRecovery("task-1", recoveryToken);
			const started = await manager.startTaskSessionWithReadiness({
				taskId: "task-1",
				agentId,
				binary: agentId,
				args: [],
				cwd: "/tmp/task-1",
				prompt: "",
				resumeConversation: true,
				resumeSessionId: "expected-session",
				startupRecoveryToken: recoveryToken,
			});
			manager.writeInput("task-1", Buffer.from("\r"));
			const recordProviderHookHint = vi.fn();
			const api = createHooksApi({
				projects: { getProjectPathById: () => "/tmp/repo" },
				terminals: {
					getTerminalManagerForProject: () => manager,
					ensureTerminalManagerForProject: async () => manager,
				},
				conversationSourceHints: { recordProviderHookHint },
			});
			await expect(
				api.ingest({
					taskId: "task-1",
					projectId: "project-1",
					event: "activity",
					metadata: {
						source: agentId,
						hookEventName: agentId === "pi" ? "session_meta" : "SessionStart",
						sessionInstanceId: started.sessionInstanceId,
						sessionId: "expected-session",
						transcriptPath: "/synthetic/expected-session.jsonl",
					},
				}),
			).resolves.toEqual({ ok: true });
			expect(recordProviderHookHint).toHaveBeenCalledOnce();
			expect(manager.store.getSummary("task-1")).toMatchObject({
				resumeSessionId: "expected-session",
				pid: 111,
			});
			expect(manager.store.getSummary("task-1")?.reviewReason).not.toBe("error");
			expect(sessions[0]?.stop).not.toHaveBeenCalled();
			expect(manager.isStartupRecoveryCurrent("task-1", recoveryToken)).toBe(false);
			await expect(
				manager.waitForTaskSessionLaunch("task-1", started.sessionInstanceId ?? "", 1_000),
			).resolves.toMatchObject({ status: "user_engaged" });
		},
	);

	it("does not cancel startup recovery when a processless task cannot receive input", () => {
		const manager = new TerminalSessionManager(new InMemorySessionSummaryStore());
		const recoveryToken = "recovery-token";
		manager.beginStartupRecovery("task-1", recoveryToken);
		manager.store.update("task-1", { startupRecoveryRequired: true });

		expect(manager.writeInput("task-1", Buffer.from([0x0d]))).toBeNull();
		expect(manager.isStartupRecoveryCurrent("task-1", recoveryToken)).toBe(true);
		expect(manager.store.getSummary("task-1")?.startupRecoveryRequired).toBe(true);
	});

	it("cancels queued startup recovery when the manager is disposed", () => {
		const manager = new TerminalSessionManager(new InMemorySessionSummaryStore());
		const recoveryToken = "recovery-token";
		manager.beginStartupRecovery("task-1", recoveryToken);

		manager.markInterruptedAndStopAll();

		expect(manager.isStartupRecoveryCurrent("task-1", recoveryToken)).toBe(false);
	});

	it("routes startup recovery exhaustion through the session transition owner", () => {
		const manager = new TerminalSessionManager(new InMemorySessionSummaryStore());
		manager.store.ensureEntry("task-1");
		manager.store.update("task-1", {
			state: "awaiting_review",
			reviewReason: "error",
			pid: null,
			resumeSessionId: "missing-session",
		});
		const recoveryToken = "recovery-token";
		manager.beginStartupRecovery("task-1", recoveryToken);

		const summary = manager.finalizeStartupRecoveryFailure("task-1", recoveryToken, {
			processStillRunning: false,
			warningMessage: "Recovery failed.",
			fallbackReviewState: null,
		});

		expect(summary).toMatchObject({
			state: "awaiting_review",
			reviewReason: "error",
			pid: null,
			resumeSessionId: "missing-session",
			startupRecoveryRequired: false,
			warningMessage: "Recovery failed.",
		});
	});

	it("launches detached Claude at the requested viewport size", async () => {
		setupMockPtySpawn();
		const manager = new TerminalSessionManager(new InMemorySessionSummaryStore());
		await manager.startTaskSession({
			taskId: "task-fullscreen",
			agentId: "claude",
			binary: "claude",
			args: [],
			cwd: "/tmp/task-fullscreen",
			prompt: "Fullscreen",
			cols: 80,
			rows: 24,
		});
		expect(ptySessionSpawnMock).toHaveBeenCalledWith(expect.objectContaining({ cols: 80, rows: 24 }));
	});

	// ── Gap 1: onData transition-before-broadcast ordering ──────────────

	it("ignores an exit event from a replaced task PTY", async () => {
		const spawnedSessions = setupMockPtySpawn();
		const manager = new TerminalSessionManager(new InMemorySessionSummaryStore());
		const onExit = vi.fn();
		manager.attach("task-1", {
			onExit,
		});

		await manager.startTaskSession({
			taskId: "task-1",
			agentId: "codex",
			binary: "codex",
			args: [],
			cwd: "/tmp/task-1",
			prompt: "Fix the bug",
		});
		expect(manager.store.getSummary("task-1")?.pid).toBe(111);

		// Simulate a stale active process whose summary was already recovered.
		// A replacement start should not let the old exit callback tear down
		// the newly active process.
		manager.store.update("task-1", {
			state: "idle",
			reviewReason: null,
			pid: null,
		});
		await manager.startTaskSession({
			taskId: "task-1",
			agentId: "codex",
			binary: "codex",
			args: [],
			cwd: "/tmp/task-1",
			prompt: "Resume work",
		});
		expect(manager.store.getSummary("task-1")?.pid).toBe(222);

		spawnedSessions[0]?.triggerExit(0);

		expect(manager.store.getSummary("task-1")?.pid).toBe(222);
		expect(manager.store.getSummary("task-1")).toMatchObject({
			state: "running",
			reviewReason: null,
		});
		expect(onExit).not.toHaveBeenCalled();
	});

	it("ignores output from a replaced task PTY", async () => {
		const spawnedSessions = setupMockPtySpawn();
		const manager = new TerminalSessionManager(new InMemorySessionSummaryStore());
		const onOutput = vi.fn();
		manager.attach("task-stale-output", { onOutput });
		const request = {
			taskId: "task-stale-output",
			agentId: "codex" as const,
			binary: "codex",
			args: [],
			cwd: "/tmp/task-stale-output",
			prompt: "Fix the bug",
		};

		await manager.startTaskSession(request);
		manager.store.update(request.taskId, { state: "idle", reviewReason: null, pid: null });
		await manager.startTaskSession({ ...request, prompt: "Resume work" });
		onOutput.mockClear();

		spawnedSessions[0]?.triggerData("stale output");
		expect(onOutput).not.toHaveBeenCalled();
		spawnedSessions[1]?.triggerData("current output");
		expect(onOutput).toHaveBeenCalledOnce();
		expect(onOutput).toHaveBeenCalledWith(Buffer.from("current output"), {
			streamId: expect.any(String),
			sequence: 1,
		});
	});

	it("ignores output and exit callbacks from a replaced shell PTY", async () => {
		const spawnedSessions = setupMockPtySpawn();
		const manager = new TerminalSessionManager(new InMemorySessionSummaryStore());
		const onOutput = vi.fn();
		const onExit = vi.fn();
		manager.attach("shell-stale-callback", { onOutput, onExit });
		const request = {
			taskId: "shell-stale-callback",
			binary: "zsh",
			args: [],
			cwd: "/tmp",
		};

		await manager.startShellSession(request);
		manager.store.update(request.taskId, { state: "idle", reviewReason: null, pid: null });
		await manager.startShellSession(request);
		onOutput.mockClear();

		spawnedSessions[0]?.triggerData("stale shell output");
		spawnedSessions[0]?.triggerExit(0);
		expect(onOutput).not.toHaveBeenCalled();
		expect(onExit).not.toHaveBeenCalled();
		expect(manager.store.getSummary(request.taskId)).toMatchObject({ state: "running", pid: 222 });

		spawnedSessions[1]?.triggerData("current shell output");
		expect(onOutput).toHaveBeenCalledWith(Buffer.from("current shell output"), {
			streamId: expect.any(String),
			sequence: 1,
		});
	});

	describe("onData transition-before-broadcast ordering", () => {
		it.each(["pi", "codex"] as const)("avoids full summary clones during a %s output burst", async (agentId) => {
			const detect = vi.fn(() => null);
			prepareAgentLaunchMock.mockResolvedValue({
				args: [],
				env: {},
				detectOutputTransition: agentId === "codex" ? detect : undefined,
			});
			const sessions = setupMockPtySpawn();
			const store = new InMemorySessionSummaryStore();
			const manager = new TerminalSessionManager(store);
			const onOutput = vi.fn();
			manager.attach("task-1", { onOutput });
			await manager.startTaskSession({
				taskId: "task-1",
				agentId,
				binary: agentId,
				args: [],
				cwd: "/tmp/task-1",
				prompt: "Synthetic output burst",
			});
			const readFull = vi.spyOn(store, "getSummary");
			const readInspection = vi.spyOn(store, "getOutputInspectionSummary");
			for (let i = 0; i < 32; i++) sessions[0]?.triggerData(`line ${i}\r\n`);
			expect(readInspection).toHaveBeenCalledTimes(agentId === "codex" ? 32 : 0);
			await vi.advanceTimersByTimeAsync(10);
			expect(onOutput).toHaveBeenCalledTimes(32);
			expect(readFull).not.toHaveBeenCalled();
			expect(readInspection).toHaveBeenCalledTimes(agentId === "codex" ? 64 : 0);
			expect(detect).toHaveBeenCalledTimes(agentId === "codex" ? 32 : 0);
		});

		it.each([
			{
				result: "interruption",
				message:
					"■ Conversation interrupted - tell the model what to do differently. Something went wrong? Hit `/feedback` to report the issue.",
			},
			{ result: "capacity failure", message: "■ Selected model is at capacity. Please try a different model." },
			{ result: "workspace-requirements failure", message: "■ failed to load workspace requirements" },
		])("keeps a newer provider-confirmed turn Running across historical $result text", async ({ message }) => {
			const detector = createCodexTurnInterruptionDetector();
			prepareAgentLaunchMock.mockImplementation(async (input: { args: string[]; binary?: string }) => ({
				binary: input.binary,
				args: [...input.args],
				env: {},
				detectOutputTransition: detector.detect,
				shouldInspectOutputForTransition: (summary: { state: string }) => summary.state === "running",
			}));
			const spawnedSessions = setupMockPtySpawn();
			const manager = new TerminalSessionManager(new InMemorySessionSummaryStore());
			const statesSeenInOnOutput: Array<string | undefined> = [];
			manager.attach("task-interruption-redraw", {
				onOutput: () => statesSeenInOnOutput.push(manager.store.getSummary("task-interruption-redraw")?.state),
			});

			await manager.startTaskSession({
				taskId: "task-interruption-redraw",
				agentId: "codex",
				binary: "codex",
				args: [],
				cwd: "/tmp/task-interruption-redraw",
				prompt: "Fix the bug",
			});
			const sessionInstanceId = manager.store.getSummary("task-interruption-redraw")?.sessionInstanceId;
			if (!sessionInstanceId) throw new Error("Missing session instance id.");
			manager.applyProviderHook("task-interruption-redraw", {
				taskId: "task-interruption-redraw",
				projectId: "project-1",
				event: "to_in_progress",
				metadata: {
					source: "codex",
					hookEventName: "UserPromptSubmit",
					sessionInstanceId,
					turnId: "turn-1",
				},
				delivery: {
					id: "00000000-0000-4000-8000-000000000600",
					occurredAt: Date.now(),
				},
			});
			expect(manager.store.getSummary("task-interruption-redraw")?.state).toBe("running");

			spawnedSessions[0]?.triggerData(`\u001b[2J\u001b[H${message}\r\n\r\n› Ask Codex to do anything`);
			await vi.advanceTimersByTimeAsync(1);
			expect(manager.store.getSummary("task-interruption-redraw")).toMatchObject({
				state: "awaiting_review",
				reviewReason: "interrupted",
				nativeWorkEvidence: null,
			});
			expect(statesSeenInOnOutput).toEqual(["awaiting_review"]);

			manager.applyProviderHook("task-interruption-redraw", {
				taskId: "task-interruption-redraw",
				projectId: "project-1",
				event: "to_in_progress",
				metadata: {
					source: "codex",
					hookEventName: "UserPromptSubmit",
					sessionInstanceId,
					turnId: "turn-2",
				},
				delivery: {
					id: "00000000-0000-4000-8000-000000000601",
					occurredAt: Date.now() + 1,
				},
			});
			expect(manager.store.getSummary("task-interruption-redraw")?.state).toBe("running");

			spawnedSessions[0]?.triggerData(
				`\u001b[2J\u001b[H${message}\r\n\r\n` +
					"› Ask Codex to do anything\r\n\r\n• Working on the follow-up\r\n" +
					"  └ Read src/terminal/session-state-machine.ts\r\n\r\n" +
					"  Tip: Use /fast to enable our fastest inference with increased plan usage.\r\n\r\n" +
					"› Ask Codex to do anything",
			);
			await vi.advanceTimersByTimeAsync(1);
			expect(manager.store.getSummary("task-interruption-redraw")).toMatchObject({
				state: "running",
				reviewReason: null,
			});

			spawnedSessions[0]?.triggerData(`\u001b[2J\u001b[H${message}\r\n\r\n› Ask Codex to do anything`);
			await vi.advanceTimersByTimeAsync(1);
			expect(manager.store.getSummary("task-interruption-redraw")).toMatchObject({
				state: "awaiting_review",
				reviewReason: "interrupted",
			});
		});

		it.each(["waiting", "response_submitted"] as const)(
			"retires a %s Codex approval when the interrupted result has a composer tip",
			async (status) => {
				const detector = createCodexTurnInterruptionDetector();
				prepareAgentLaunchMock.mockImplementation(async (input: { args: string[]; binary?: string }) => ({
					binary: input.binary,
					args: [...input.args],
					env: {},
					detectOutputTransition: detector.detect,
					shouldInspectOutputForTransition: canApplyCodexRenderedTurnInterruption,
				}));
				const spawnedSessions = setupMockPtySpawn();
				const manager = new TerminalSessionManager(new InMemorySessionSummaryStore());
				manager.attach(`task-interrupted-approval-${status}`, { onOutput: () => undefined });

				await manager.startTaskSession({
					taskId: `task-interrupted-approval-${status}`,
					agentId: "codex",
					binary: "codex",
					args: [],
					cwd: `/tmp/task-interrupted-approval-${status}`,
					prompt: "Fix the bug",
				});
				const taskId = `task-interrupted-approval-${status}`;
				const sessionInstanceId = manager.store.getSummary(taskId)?.sessionInstanceId;
				if (!sessionInstanceId) throw new Error("Missing session instance id.");
				manager.store.update(taskId, {
					state: "awaiting_review",
					reviewReason: "hook",
					outstandingInteraction: createTestTaskOutstandingInteraction({
						provider: "codex",
						kind: "permission",
						status: "waiting",
						providerAgentId: null,
						sessionInstanceId,
					}),
				});
				if (status === "response_submitted") {
					manager.writeInput(taskId, Buffer.from([0x1b]));
					expect(spawnedSessions[0]?.write).toHaveBeenCalledWith(Buffer.from([0x1b]));
					expect(manager.store.getSummary(taskId)?.outstandingInteraction).toMatchObject({
						status: "response_submitted",
						responseKind: "cancel",
					});
				}

				spawnedSessions[0]?.triggerData(
					"\u001b[2J\u001b[H■ Conversation interrupted - tell the model what to do differently. " +
						"Something went wrong? Hit `/feedback` to report the issue.\r\n\r\n" +
						"  Tip: Use /fast to enable our fastest inference with increased plan usage.\r\n\r\n" +
						"› Ask Codex to do anything",
				);
				await vi.advanceTimersByTimeAsync(1);

				expect(manager.store.getSummary(taskId)).toMatchObject({
					state: "awaiting_review",
					reviewReason: "interrupted",
					outstandingInteraction: null,
					latestHookActivity: null,
					nativeWorkEvidence: null,
				});
			},
		);

		it("moves visible Codex approvals before broadcast and resets after a hook-driven return", async () => {
			const detector = createCodexApprovalPromptDetector();
			const resetDetection = vi.fn(detector.reset);
			prepareAgentLaunchMock.mockImplementation(async (input: { args: string[]; binary?: string }) => ({
				binary: input.binary,
				args: [...input.args],
				env: {},
				detectOutputTransition: detector.detect,
				shouldInspectOutputForTransition: (summary: { state: string; reviewReason: string | null }) =>
					summary.state === "running" || summary.reviewReason === "unconfirmed",
				resetOutputTransitionDetection: resetDetection,
			}));

			const spawnedSessions = setupMockPtySpawn();
			const manager = new TerminalSessionManager(new InMemorySessionSummaryStore());
			const statesSeenInOnOutput: Array<string | undefined> = [];
			manager.attach("task-approval", {
				onOutput: () => statesSeenInOnOutput.push(manager.store.getSummary("task-approval")?.state),
			});

			await manager.startTaskSession({
				taskId: "task-approval",
				agentId: "codex",
				binary: "codex",
				args: [],
				cwd: "/tmp/task-approval",
				prompt: "Fix the bug",
				codexApprovalsReviewer: "inherit",
				rows: 10,
			});
			resetDetection.mockClear();
			const permissionRequest = {
				taskId: "task-approval",
				projectId: "project-1",
				event: "to_review" as const,
				metadata: {
					source: "codex",
					hookEventName: "PermissionRequest",
					sessionInstanceId: manager.store.getSummary("task-approval")?.sessionInstanceId,
					turnId: "turn-1",
					toolName: "Bash",
					activityText: "Waiting for approval",
				},
			};
			manager.applyProviderHook("task-approval", permissionRequest);
			expect(manager.store.getSummary("task-approval")).toMatchObject({
				state: "running",
				outstandingInteraction: null,
			});
			const approvalOutput =
				"\u001b[2J\u001b[H\r\n  Would you like to run the following command?\r\n\r\n  $ npm test\r\n\r\n" +
				"› 1. Yes, proceed (y)\r\n  2. No, and tell Codex what to do differently (esc)\r\n\r\n" +
				"  Press enter to confirm or esc to cancel";
			spawnedSessions[0]?.triggerData(approvalOutput);
			await vi.advanceTimersByTimeAsync(1);

			expect(statesSeenInOnOutput).toEqual(["awaiting_review"]);
			expect(manager.store.getSummary("task-approval")).toMatchObject({
				state: "awaiting_review",
				reviewReason: "hook",
				latestHookActivity: {
					notificationType: "permission.asked",
				},
				outstandingInteraction: { requestEventName: "RenderedApprovalOverlay", status: "waiting" },
			});
			expect(resetDetection).not.toHaveBeenCalled();
			const renderedInteraction = manager.store.getSummary("task-approval")?.outstandingInteraction;
			manager.applyProviderHook("task-approval", permissionRequest);
			expect(manager.store.getSummary("task-approval")?.outstandingInteraction).toEqual(renderedInteraction);

			// A parallel PostToolUse cannot clear an untouched identity-free
			// compatibility wait.
			manager.applyProviderHook("task-approval", {
				taskId: "task-approval",
				projectId: "project-1",
				event: "to_in_progress",
				metadata: {
					source: "codex",
					hookEventName: "PostToolUse",
					sessionInstanceId: manager.store.getSummary("task-approval")?.sessionInstanceId,
					turnId: "turn-1",
					toolUseId: "tool-1",
				},
			});
			expect(manager.store.getSummary("task-approval")?.state).toBe("awaiting_review");
			expect(resetDetection).not.toHaveBeenCalled();

			// The rendered overlay's immediate y hotkey records the response, but
			// only later current native activity confirms resumed work and resets
			// the compatibility detector.
			manager.writeInput("task-approval", Buffer.from("y"));
			expect(manager.store.getSummary("task-approval")?.outstandingInteraction?.status).toBe("response_submitted");
			manager.applyProviderHook("task-approval", {
				taskId: "task-approval",
				projectId: "project-1",
				event: "to_in_progress",
				metadata: {
					source: "codex",
					hookEventName: "PostToolUse",
					sessionInstanceId: manager.store.getSummary("task-approval")?.sessionInstanceId,
					turnId: "turn-1",
					toolUseId: "tool-1",
				},
				delivery: {
					id: "00000000-0000-4000-8000-000000000501",
					occurredAt: Date.now() + 1,
				},
			});

			expect(manager.store.getSummary("task-approval")?.state).toBe("running");
			expect(resetDetection).toHaveBeenCalledTimes(1);

			spawnedSessions[0]?.triggerData(approvalOutput);
			await vi.advanceTimersByTimeAsync(1);

			expect(manager.store.getSummary("task-approval")?.state).toBe("awaiting_review");
			expect(statesSeenInOnOutput).toEqual(["awaiting_review", "awaiting_review"]);
		});

		it("listeners see awaiting_review when onData does not trigger a transition", async () => {
			prepareAgentLaunchMock.mockImplementation(async (input: { args: string[]; binary?: string }) => ({
				binary: input.binary,
				args: [...input.args],
				env: {},
				detectOutputTransition: () => null,
			}));

			const spawnedSessions = setupMockPtySpawn();
			const manager = new TerminalSessionManager(new InMemorySessionSummaryStore());

			await manager.startTaskSession({
				taskId: "task-1",
				agentId: "claude",
				binary: "claude",
				args: [],
				cwd: "/tmp/task-1",
				prompt: "Fix the bug",
			});

			const sessionInstanceId = manager.store.getSummary("task-1")?.sessionInstanceId as string;
			manager.applyProviderHook("task-1", {
				taskId: "task-1",
				projectId: "project-1",
				event: "to_review",
				metadata: {
					source: "claude",
					hookEventName: "Stop",
					sessionInstanceId,
					turnId: "turn-1",
				},
			});

			const statesSeenInOnOutput: Array<string | undefined> = [];
			manager.attach("task-1", {
				onOutput: () => {
					statesSeenInOnOutput.push(manager.store.getSummary("task-1")?.state);
				},
			});

			// Send data that does NOT contain the transition trigger
			spawnedSessions[0]?.triggerData("some ordinary output");
			await vi.advanceTimersByTimeAsync(1);

			expect(statesSeenInOnOutput).toHaveLength(1);
			expect(statesSeenInOnOutput[0]).toBe("awaiting_review");
		});
	});

	// ── Provider-confirmed user-response ordering ───────────────────────

	describe("writeInput defers semantic state until provider confirmation", () => {
		it("does not treat a TUI-local Enter action as a resumed agent turn", async () => {
			const spawnedSessions = setupMockPtySpawn();
			const manager = new TerminalSessionManager(new InMemorySessionSummaryStore());

			await manager.startTaskSession({
				taskId: "task-1",
				agentId: "codex",
				binary: "codex",
				args: [],
				cwd: "/tmp/task-1",
				prompt: "Fix the bug",
			});

			const sessionInstanceId = manager.store.getSummary("task-1")?.sessionInstanceId as string;
			manager.applyProviderHook("task-1", {
				taskId: "task-1",
				projectId: "project-1",
				event: "to_review",
				metadata: {
					source: "codex",
					hookEventName: "Stop",
					sessionInstanceId,
					turnId: "turn-1",
				},
			});
			expect(manager.store.getSummary("task-1")?.state).toBe("awaiting_review");

			manager.writeInput("task-1", Buffer.from("/model"));
			manager.writeInput("task-1", Buffer.from([0x0d]));

			expect(manager.store.getSummary("task-1")?.state).toBe("awaiting_review");
			expect(manager.store.getSummary("task-1")?.reviewReason).toBe("hook");
			expect(spawnedSessions[0]?.write).toHaveBeenCalledTimes(2);

			manager.applyProviderHook("task-1", {
				taskId: "task-1",
				projectId: "project-1",
				event: "to_in_progress",
				delivery: {
					id: "00000000-0000-4000-8000-000000000101",
					occurredAt: Date.now(),
				},
				metadata: {
					source: "codex",
					hookEventName: "UserPromptSubmit",
					sessionInstanceId,
					turnId: "turn-2",
				},
			});

			expect(manager.store.getSummary("task-1")?.state).toBe("running");
		});

		it("keeps a Codex approval wait until PostToolUse confirms work resumed", async () => {
			const spawnedSessions = setupMockPtySpawn();
			const manager = new TerminalSessionManager(new InMemorySessionSummaryStore());

			await manager.startTaskSession({
				taskId: "task-1",
				agentId: "codex",
				codexApprovalsReviewer: "user",
				binary: "codex",
				args: [],
				cwd: "/tmp/task-1",
				prompt: "Fix the bug",
			});

			const sessionInstanceId = manager.store.getSummary("task-1")?.sessionInstanceId as string;
			manager.applyProviderHook("task-1", {
				taskId: "task-1",
				projectId: "project-1",
				event: "to_review",
				metadata: {
					hookEventName: "PermissionRequest",
					notificationType: "permission.asked",
					activityText: "Waiting for approval",
					toolName: "Bash",
					toolUseId: "tool-1",
					turnId: "turn-1",
					sessionInstanceId,
					source: "codex",
				},
			});

			manager.writeInput("task-1", Buffer.from([0x1b, 0x5b, 0x42]));
			expect(manager.store.getSummary("task-1")?.state).toBe("awaiting_review");
			expect(manager.store.getSummary("task-1")?.latestHookActivity?.hookEventName).toBe("PermissionRequest");

			manager.writeInput("task-1", Buffer.from("pasted\rtext"));
			expect(manager.store.getSummary("task-1")?.state).toBe("awaiting_review");

			manager.writeInput("task-1", Buffer.from([0x0d]));

			expect(manager.store.getSummary("task-1")?.state).toBe("awaiting_review");
			expect(manager.store.getSummary("task-1")?.latestHookActivity?.hookEventName).toBe("PermissionRequest");
			expect(manager.store.getSummary("task-1")?.outstandingInteraction?.status).toBe("response_submitted");
			expect(spawnedSessions[0]?.write).toHaveBeenCalledTimes(3);

			manager.applyProviderHook("task-1", {
				taskId: "task-1",
				projectId: "project-1",
				event: "to_in_progress",
				delivery: {
					id: "00000000-0000-4000-8000-000000000102",
					occurredAt: Date.now(),
				},
				metadata: {
					source: "codex",
					hookEventName: "PostToolUse",
					sessionInstanceId,
					turnId: "turn-1",
					toolName: "Bash",
					toolUseId: "tool-1",
				},
			});

			expect(manager.store.getSummary("task-1")?.state).toBe("running");
			expect(manager.store.getSummary("task-1")?.latestHookActivity?.hookEventName).toBe("PostToolUse");
		});

		it.each(["y", "1"] as const)(
			"records Codex's immediate %s approval without claiming Running before PostToolUse",
			async (approvalChoice) => {
				const spawnedSessions = setupMockPtySpawn();
				const manager = new TerminalSessionManager(new InMemorySessionSummaryStore());

				await manager.startTaskSession({
					taskId: "task-codex-y",
					agentId: "codex",
					codexApprovalsReviewer: "user",
					binary: "codex",
					args: [],
					cwd: "/tmp/task-codex-y",
					prompt: "Fix the bug",
				});

				const sessionInstanceId = manager.store.getSummary("task-codex-y")?.sessionInstanceId as string;
				const preToolUse = {
					taskId: "task-codex-y",
					projectId: "project-1",
					event: "activity" as const,
					delivery: {
						id: "00000000-0000-4000-8000-000000000103",
						occurredAt: Date.now() - 1,
					},
					metadata: {
						source: "codex",
						hookEventName: "PreToolUse",
						toolName: "Bash",
						toolUseId: "tool-1",
						turnId: "turn-1",
						sessionInstanceId,
					},
				};
				expect(manager.evaluateHookEventOrder("task-codex-y", preToolUse)).toEqual({ accepted: true });
				manager.applyProviderHook("task-codex-y", preToolUse);
				manager.commitHookEventOrder("task-codex-y", preToolUse, true);
				manager.applyProviderHook("task-codex-y", {
					taskId: "task-codex-y",
					projectId: "project-1",
					event: "to_review",
					metadata: {
						source: "codex",
						hookEventName: "PermissionRequest",
						notificationType: "permission.asked",
						activityText: "Waiting for approval",
						toolName: "Bash",
						turnId: "turn-1",
						sessionInstanceId,
					},
				});

				manager.writeInput("task-codex-y", Buffer.from(approvalChoice));

				expect(spawnedSessions[0]?.write).toHaveBeenCalledWith(Buffer.from(approvalChoice));
				expect(manager.store.getSummary("task-codex-y")).toMatchObject({
					state: "awaiting_review",
					reviewReason: "hook",
					outstandingInteraction: {
						provider: "codex",
						kind: "permission",
						status: "response_submitted",
						responseKind: "submit",
					},
				});

				manager.applyProviderHook("task-codex-y", {
					taskId: "task-codex-y",
					projectId: "project-1",
					event: "to_in_progress",
					delivery: {
						id: "00000000-0000-4000-8000-000000000105",
						occurredAt: Date.now() + 1,
					},
					metadata: {
						source: "codex",
						hookEventName: "PostToolUse",
						sessionInstanceId,
						turnId: "turn-1",
						toolName: "Bash",
						toolUseId: "tool-1",
					},
				});

				expect(manager.store.getSummary("task-codex-y")).toMatchObject({
					state: "running",
					reviewReason: null,
					outstandingInteraction: null,
				});
			},
		);

		it("does not treat y as an immediate submission for Claude permissions", async () => {
			setupMockPtySpawn();
			const manager = new TerminalSessionManager(new InMemorySessionSummaryStore());
			await manager.startTaskSession({
				taskId: "task-claude-y",
				agentId: "claude",
				binary: "claude",
				args: [],
				cwd: "/tmp/task-claude-y",
				prompt: "Fix the bug",
			});
			const sessionInstanceId = manager.store.getSummary("task-claude-y")?.sessionInstanceId as string;
			manager.applyProviderHook("task-claude-y", {
				taskId: "task-claude-y",
				projectId: "project-1",
				event: "to_review",
				metadata: {
					source: "claude",
					hookEventName: "PermissionRequest",
					toolName: "Bash",
					promptId: "prompt-1",
					sessionInstanceId,
				},
			});

			manager.writeInput("task-claude-y", Buffer.from("y"));

			expect(manager.store.getSummary("task-claude-y")?.outstandingInteraction?.status).toBe("waiting");
		});

		it("keeps explicit remote submit intent state-neutral until provider confirmation", async () => {
			const spawnedSessions = setupMockPtySpawn();
			const manager = new TerminalSessionManager(new InMemorySessionSummaryStore());

			await manager.startTaskSession({
				taskId: "task-1",
				agentId: "codex",
				codexApprovalsReviewer: "user",
				binary: "codex",
				args: [],
				cwd: "/tmp/task-1",
				prompt: "Fix the bug",
			});
			const sessionInstanceId = manager.store.getSummary("task-1")?.sessionInstanceId as string;
			manager.applyProviderHook("task-1", {
				taskId: "task-1",
				projectId: "project-1",
				event: "to_review",
				metadata: {
					hookEventName: "PermissionRequest",
					notificationType: "permission.asked",
					activityText: "Waiting for approval",
					toolName: "Bash",
					toolUseId: "tool-1",
					turnId: "turn-1",
					sessionInstanceId,
					source: "codex",
				},
			});

			manager.writeInput("task-1", Buffer.from("continue\n"), { explicitUserSubmission: true });

			expect(manager.store.getSummary("task-1")?.state).toBe("awaiting_review");
			expect(manager.store.getSummary("task-1")?.latestHookActivity?.hookEventName).toBe("PermissionRequest");
			expect(manager.store.getSummary("task-1")?.outstandingInteraction?.status).toBe("response_submitted");
			expect(spawnedSessions[0]?.write).toHaveBeenCalledWith(Buffer.from("continue\n"));

			manager.applyProviderHook("task-1", {
				taskId: "task-1",
				projectId: "project-1",
				event: "to_in_progress",
				delivery: {
					id: "00000000-0000-4000-8000-000000000104",
					occurredAt: Date.now(),
				},
				metadata: {
					source: "codex",
					hookEventName: "PostToolUse",
					sessionInstanceId,
					turnId: "turn-1",
					toolName: "Bash",
					toolUseId: "tool-1",
				},
			});
			expect(manager.store.getSummary("task-1")?.state).toBe("running");
		});

		it("keeps a Claude actionable wait until its provider hook confirms resumption", async () => {
			setupMockPtySpawn();
			const manager = new TerminalSessionManager(new InMemorySessionSummaryStore());

			await manager.startTaskSession({
				taskId: "task-claude-input",
				agentId: "claude",
				binary: "claude",
				args: [],
				cwd: "/tmp/task-claude-input",
				prompt: "Fix the bug",
			});
			const sessionInstanceId = manager.store.getSummary("task-claude-input")?.sessionInstanceId as string;
			manager.applyProviderHook("task-claude-input", {
				taskId: "task-claude-input",
				projectId: "project-1",
				event: "activity",
				metadata: {
					hookEventName: "PreToolUse",
					activityText: "Choose an option",
					toolName: "AskUserQuestion",
					toolUseId: "tool-1",
					promptId: "prompt-1",
					sessionInstanceId,
					source: "claude",
				},
			});

			manager.writeInput("task-claude-input", Buffer.from([0x0d]));

			expect(manager.store.getSummary("task-claude-input")?.state).toBe("awaiting_review");
			expect(manager.store.getSummary("task-claude-input")?.latestHookActivity?.hookEventName).toBe("PreToolUse");
			expect(manager.store.getSummary("task-claude-input")?.outstandingInteraction?.status).toBe(
				"response_submitted",
			);

			manager.applyProviderHook("task-claude-input", {
				taskId: "task-claude-input",
				projectId: "project-1",
				event: "to_in_progress",
				delivery: {
					id: "00000000-0000-4000-8000-000000000103",
					occurredAt: Date.now(),
				},
				metadata: {
					source: "claude",
					hookEventName: "PostToolUse",
					sessionInstanceId,
					promptId: "prompt-1",
					toolName: "AskUserQuestion",
					toolUseId: "tool-1",
				},
			});

			expect(manager.store.getSummary("task-claude-input")?.state).toBe("running");
		});

		it("does not let an unrelated Codex Enter suppress a delayed permission observation", async () => {
			setupMockPtySpawn();
			const manager = new TerminalSessionManager(new InMemorySessionSummaryStore());

			await manager.startTaskSession({
				taskId: "task-1",
				agentId: "codex",
				binary: "codex",
				args: [],
				cwd: "/tmp/task-1",
				prompt: "Fix the bug",
			});
			const sessionInstanceId = prepareAgentLaunchMock.mock.calls[0]?.[0].hookSessionInstanceId as string;
			const preToolUse = {
				taskId: "task-1",
				projectId: "project-1",
				event: "activity" as const,
				metadata: {
					source: "codex",
					hookEventName: "PreToolUse",
					sessionInstanceId,
					turnId: "turn-1",
					toolName: "Bash",
				},
				delivery: {
					id: "00000000-0000-4000-8000-000000000001",
					occurredAt: 100,
				},
			};
			expect(manager.evaluateHookEventOrder("task-1", preToolUse)).toEqual({ accepted: true });
			manager.commitHookEventOrder("task-1", preToolUse, true);

			vi.setSystemTime(300);
			manager.writeInput("task-1", Buffer.from([0x0d]));

			expect(
				manager.evaluateHookEventOrder("task-1", {
					taskId: "task-1",
					projectId: "project-1",
					event: "to_review",
					metadata: {
						source: "codex",
						hookEventName: "PermissionRequest",
						sessionInstanceId,
						turnId: "turn-1",
						toolName: "Bash",
					},
					delivery: {
						id: "00000000-0000-4000-8000-000000000002",
						occurredAt: 200,
					},
				}),
			).toEqual({ accepted: true });
		});
	});
});
