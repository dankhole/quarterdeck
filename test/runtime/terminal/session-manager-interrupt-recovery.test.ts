import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const prepareAgentLaunchMock = vi.hoisted(() => vi.fn());
const ptySessionSpawnMock = vi.hoisted(() => vi.fn());
const probeSessionLaunchPathsMock = vi.hoisted(() => vi.fn());

vi.mock("../../../src/terminal/session-launch-path-probe.js", () => ({
	probeSessionLaunchPaths: probeSessionLaunchPathsMock,
}));

vi.mock("../../../src/terminal/agent-session-adapters.js", () => ({
	prepareAgentLaunch: prepareAgentLaunchMock,
}));

vi.mock("../../../src/terminal/pty-session.js", () => ({
	PtySession: {
		spawn: ptySessionSpawnMock,
	},
}));

import {
	type RuntimeHookIngestRequest,
	type RuntimeTaskSessionSummary,
	runtimeTaskSessionSummarySchema,
} from "../../../src/core";
import type { RuntimeDiagnostics } from "../../../src/diagnostics";
import { createHookDeliveryIdGenerator } from "../../../src/hook-delivery-order";
import { InMemorySessionSummaryStore, reduceSessionTransition, TerminalSessionManager } from "../../../src/terminal";
import { createClaudeOutputTransitionHooks } from "../../../src/terminal/claude-turn-interruption";
import { createHooksApi } from "../../../src/trpc";
import { createTestProviderHookRequest, createTestTaskSessionSummary } from "../../utilities/task-session-factory";
import { createTempDir } from "../../utilities/temp-dir";

interface MockSpawnRequest {
	onData?: (chunk: Buffer) => void;
	onExit?: (event: { exitCode: number | null; signal?: number }) => void;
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

function createSummary(overrides: Partial<RuntimeTaskSessionSummary> = {}): RuntimeTaskSessionSummary {
	return createTestTaskSessionSummary({
		state: "running",
		agentId: "claude",
		sessionLaunchPath: "/tmp/worktree",
		pid: 1234,
		startedAt: Date.now(),
		updatedAt: Date.now(),
		lastOutputAt: Date.now(),
		...overrides,
	});
}

function applyCurrentProviderHook(
	manager: TerminalSessionManager,
	event: "to_review" | "to_in_progress",
	options: NonNullable<Parameters<typeof createTestProviderHookRequest>[2]> = {},
) {
	const summary = manager.store.getSummary("task-1");
	if (!summary) throw new Error("Expected task session summary.");
	return manager.applyProviderHook("task-1", createTestProviderHookRequest(summary, event, options));
}

async function startConfirmedTaskSession(
	manager: TerminalSessionManager,
	request: Parameters<TerminalSessionManager["startTaskSession"]>[0],
): Promise<void> {
	await manager.startTaskSession(request);
	const result = applyCurrentProviderHook(manager, "to_in_progress");
	if (result?.summary.state !== "running") {
		throw new Error("Expected the current provider hook to confirm Running.");
	}
}

describe("TerminalSessionManager interrupt recovery", () => {
	beforeEach(() => {
		vi.useFakeTimers();
		prepareAgentLaunchMock.mockReset();
		ptySessionSpawnMock.mockReset();
		probeSessionLaunchPathsMock.mockReset();
		probeSessionLaunchPathsMock.mockImplementation(
			async (paths: string[]) => new Map(paths.map((path) => [path, true])),
		);
		prepareAgentLaunchMock.mockImplementation(async (input: { args: string[]; binary?: string }) => ({
			binary: input.binary,
			args: [...input.args],
			env: {},
		}));
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it.each(["claude", "codex"] as const)(
		"keeps %s local cancellation durable across schema/disk hydration and API replay",
		async (agentId) => {
			setupMockPtySpawn();
			const temp = createTempDir("quarterdeck-local-interrupt-");
			try {
				const manager = new TerminalSessionManager(new InMemorySessionSummaryStore());
				await manager.startTaskSession({
					taskId: "task-1",
					agentId,
					binary: agentId,
					args: [],
					cwd: "/tmp/task-1",
					prompt: "Synthetic task",
				});
				const sessionInstanceId = manager.store.getSummary("task-1")?.sessionInstanceId;
				const apiFor = (current: TerminalSessionManager) =>
					createHooksApi({
						projects: { getProjectPathById: () => "/tmp/repo" },
						terminals: {
							getTerminalManagerForProject: () => current,
							ensureTerminalManagerForProject: async () => current,
						},
					});
				const nextId = createHookDeliveryIdGenerator();
				const request = (
					name: string,
					event: RuntimeHookIngestRequest["event"],
					launch = sessionInstanceId,
				): RuntimeHookIngestRequest => ({
					taskId: "task-1",
					projectId: "project-1",
					event,
					metadata: {
						source: agentId,
						sessionInstanceId: launch,
						sessionId: "main-session",
						hookEventName: name,
						...(agentId === "claude" ? { promptId: "prompt" } : { turnId: "turn" }),
						...(name === "PermissionRequest" ? { toolName: "Bash" } : {}),
						...(name === "Stop" ? { finalMessage: "Current provider completion" } : {}),
					},
					delivery: { id: nextId(), occurredAt: Date.now() },
				});
				await apiFor(manager).ingest(request("UserPromptSubmit", "to_in_progress"));
				vi.advanceTimersByTime(100);
				manager.writeInput("task-1", Buffer.from([0x03]));
				const persisted = runtimeTaskSessionSummarySchema.parse(manager.store.getSummary("task-1"));
				expect(persisted.localForegroundInterrupt).toMatchObject({
					sessionInstanceId,
					provider: agentId,
					awaitingNativeStart: true,
				});
				const path = join(temp.path, "sessions.json");
				await writeFile(path, JSON.stringify(persisted));
				const restored = runtimeTaskSessionSummarySchema.parse(JSON.parse(await readFile(path, "utf8")));
				const recovered = new TerminalSessionManager(new InMemorySessionSummaryStore());
				recovered.hydrateFromRecord({ "task-1": restored });
				const beforeReplay = recovered.store.getSummary("task-1");
				vi.advanceTimersByTime(1);
				const delayedPermission = request("PermissionRequest", "to_review");
				// The raw controller path cannot bypass the same durable local fence.
				expect(recovered.applyProviderHook("task-1", delayedPermission)?.changed).toBe(false);
				await apiFor(recovered).ingest(delayedPermission);
				expect(recovered.store.getSummary("task-1")).toEqual(beforeReplay);
				expect(recovered.store.getSummary("task-1")?.outstandingInteraction).toBeNull();
				vi.advanceTimersByTime(1);
				await apiFor(recovered).ingest(request("Stop", "to_review"));
				expect(recovered.store.getSummary("task-1")).toMatchObject({
					state: "awaiting_review",
					reviewReason: "hook",
					pid: null,
					startupRecoveryRequired: false,
					completedResponses: [{ text: "Current provider completion" }],
				});
				await recovered.startTaskSession({
					taskId: "task-1",
					agentId,
					binary: agentId,
					args: [],
					cwd: "/tmp/task-1",
					prompt: "Synthetic replacement",
				});
				const replacementId = recovered.store.getSummary("task-1")?.sessionInstanceId;
				expect(replacementId).not.toBe(sessionInstanceId);
				expect(recovered.store.getSummary("task-1")?.localForegroundInterrupt).toBeNull();
				await apiFor(recovered).ingest(delayedPermission);
				expect(recovered.store.getSummary("task-1")?.outstandingInteraction).toBeNull();
				vi.advanceTimersByTime(1);
				await apiFor(recovered).ingest(request("UserPromptSubmit", "to_in_progress", replacementId));
				expect(recovered.store.getSummary("task-1")?.state).toBe("running");
			} finally {
				await temp.cleanupAsync();
			}
		},
	);

	it.each(["claude", "codex"] as const)(
		"keeps the first current %s terminal completion admissible after local Ctrl-C",
		async (agentId) => {
			setupMockPtySpawn();
			const manager = new TerminalSessionManager(new InMemorySessionSummaryStore());
			await manager.startTaskSession({
				taskId: "task-1",
				agentId,
				binary: agentId,
				args: [],
				cwd: "/tmp/task-1",
				prompt: "Synthetic task",
			});
			const sessionInstanceId = manager.store.getSummary("task-1")?.sessionInstanceId;
			const api = createHooksApi({
				projects: { getProjectPathById: () => "/tmp/repo" },
				terminals: {
					getTerminalManagerForProject: () => manager,
					ensureTerminalManagerForProject: async () => manager,
				},
			});
			const ingest = (completion: boolean) =>
				api.ingest({
					taskId: "task-1",
					projectId: "project-1",
					event: completion ? "to_review" : "to_in_progress",
					metadata: {
						source: agentId,
						sessionInstanceId,
						sessionId: "main-session",
						...(agentId === "claude" ? { promptId: "prompt" } : { turnId: "turn" }),
						hookEventName: completion ? "Stop" : "UserPromptSubmit",
						...(completion ? { finalMessage: "Provider-owned completion" } : {}),
					},
					delivery: { id: `00000000-0000-4000-8000-00000000000${completion ? "2" : "1"}`, occurredAt: Date.now() },
				});
			await ingest(false);
			vi.advanceTimersByTime(100);
			manager.writeInput("task-1", Buffer.from([0x03]));
			vi.advanceTimersByTime(1);
			await ingest(true);
			expect(manager.store.getSummary("task-1")).toMatchObject({
				state: "awaiting_review",
				reviewReason: "hook",
				completedResponses: [{ text: "Provider-owned completion" }],
			});
			expect(manager.getDiagnosticSnapshot().sessions[0]?.suppressAutoRestartOnExit).toBe(false);
		},
	);

	it.each(["AgentSettled", "Interrupt"] as const)(
		"keeps Pi running through local input until its native %s hook",
		async (hookEventName) => {
			const spawned = setupMockPtySpawn();
			const manager = new TerminalSessionManager(new InMemorySessionSummaryStore());
			await manager.startTaskSession({
				taskId: "task-1",
				agentId: "pi",
				binary: "pi",
				args: [],
				cwd: "/tmp/task-1",
				prompt: "Synthetic task",
			});
			const metadata = { sessionId: "main-session", turnId: "turn" };
			const running = applyCurrentProviderHook(manager, "to_in_progress", {
				hookEventName: "AgentStart",
				metadata,
			})?.summary;
			expect(running).toMatchObject({ state: "running", nativeWorkEvidence: { provider: "pi" } });

			const clear = Buffer.from([0x03]);
			vi.advanceTimersByTime(100);
			manager.writeInput("task-1", clear);
			expect(spawned[0]?.write).toHaveBeenLastCalledWith(clear);
			expect(manager.store.getSummary("task-1")).toMatchObject({
				state: "running",
				nativeWorkEvidence: running?.nativeWorkEvidence,
			});
			expect(manager.store.getSummary("task-1")?.localForegroundInterrupt ?? null).toBeNull();
			expect(manager.getDiagnosticSnapshot().sessions[0]?.suppressAutoRestartOnExit).toBe(false);

			if (hookEventName === "Interrupt") {
				const escapeKey = Buffer.from([0x1b]);
				manager.writeInput("task-1", escapeKey);
				expect(spawned[0]?.write).toHaveBeenLastCalledWith(escapeKey);
				expect(manager.store.getSummary("task-1")?.state).toBe("running");
			}
			vi.advanceTimersByTime(5_001);
			expect(manager.store.getSummary("task-1")?.state).toBe("running");
			const result = applyCurrentProviderHook(manager, "to_review", { hookEventName, metadata });
			expect(result?.summary).toMatchObject({
				state: "awaiting_review",
				reviewReason: hookEventName === "Interrupt" ? "interrupted" : "hook",
			});
		},
	);

	it("retains Pi's settled reply when an ordered next run starts in the same millisecond through ingest", async () => {
		setupMockPtySpawn();
		const manager = new TerminalSessionManager(new InMemorySessionSummaryStore());
		await manager.startTaskSession({
			taskId: "task-1",
			agentId: "pi",
			binary: "pi",
			args: [],
			cwd: "/tmp/task-1",
			prompt: "Synthetic task",
		});
		const sessionInstanceId = manager.store.getSummary("task-1")?.sessionInstanceId;
		const api = createHooksApi({
			projects: { getProjectPathById: () => "/tmp/repo" },
			terminals: {
				getTerminalManagerForProject: () => manager,
				ensureTerminalManagerForProject: async () => manager,
			},
		});
		const nextId = createHookDeliveryIdGenerator();
		const occurredAt = Date.now();
		const ingest = (turnId: string, hookEventName: "AgentStart" | "AgentSettled") =>
			api.ingest({
				taskId: "task-1",
				projectId: "project-1",
				event: hookEventName === "AgentStart" ? "to_in_progress" : "to_review",
				metadata: {
					source: "pi",
					sessionInstanceId,
					sessionId: "pi-session",
					turnId,
					hookEventName,
					...(hookEventName === "AgentSettled" ? { finalMessage: "Completed run A" } : {}),
				},
				delivery: { id: nextId(), occurredAt },
			} satisfies RuntimeHookIngestRequest);
		await ingest("run-a", "AgentStart");
		await ingest("run-a", "AgentSettled");
		expect(manager.store.getSummary("task-1")?.completedResponses).toMatchObject([{ text: "Completed run A" }]);
		await ingest("run-b", "AgentStart");
		expect(manager.store.getSummary("task-1")).toMatchObject({
			state: "running",
			nativeWorkEvidence: { turnId: "run-b" },
			completedResponses: [{ text: "Completed run A" }],
		});
	});

	it("retains the interrupt fence through API ingest after timer expiry and restarts after a new-turn PreToolUse", async () => {
		const processes = setupMockPtySpawn();
		const manager = new TerminalSessionManager(new InMemorySessionSummaryStore());
		manager.attach("task-1", { onState: vi.fn(), onOutput: vi.fn() });
		await manager.startTaskSession({
			taskId: "task-1",
			agentId: "codex",
			binary: "codex",
			args: [],
			cwd: "/tmp/task-1",
			prompt: "Synthetic task",
		});
		const sessionInstanceId = manager.store.getSummary("task-1")?.sessionInstanceId;
		const api = createHooksApi({
			projects: { getProjectPathById: () => "/tmp/repo" },
			terminals: {
				getTerminalManagerForProject: () => manager,
				ensureTerminalManagerForProject: async () => manager,
			},
		});
		const startedAt = Date.now();
		const ingest = async (
			index: number,
			event: "activity" | "to_review" | "to_in_progress",
			hookEventName: string,
			occurredAt: number,
			turnId = "main-turn",
		) =>
			api.ingest({
				taskId: "task-1",
				projectId: "project-1",
				event,
				metadata: {
					source: "codex",
					sessionInstanceId,
					sessionId: "main-session",
					turnId,
					hookEventName,
					...(hookEventName === "Stop" ? { finalMessage: "STALE RESULT" } : { toolUseId: "tool-1" }),
				},
				delivery: { id: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`, occurredAt },
			});
		await ingest(1, "to_in_progress", "UserPromptSubmit", startedAt);
		vi.advanceTimersByTime(100);
		manager.writeInput("task-1", Buffer.from([0x03]));
		vi.advanceTimersByTime(5001);
		await ingest(2, "activity", "PreToolUse", startedAt + 50);
		await ingest(3, "to_review", "Stop", startedAt + 60);
		expect(manager.store.getSummary("task-1")).toMatchObject({
			state: "awaiting_review",
			reviewReason: "interrupted",
			completedResponses: [],
		});
		// A later subprocess timestamp cannot revive the interrupted identity.
		await ingest(4, "activity", "PreToolUse", Date.now());
		expect(manager.store.getSummary("task-1")?.reviewReason).toBe("interrupted");
		await ingest(5, "activity", "PreToolUse", Date.now() + 1, "next-turn");
		expect(manager.store.getSummary("task-1")?.state).toBe("running");
		processes[0]?.triggerExit(1);
		await vi.advanceTimersByTimeAsync(100);
		expect(ptySessionSpawnMock).toHaveBeenCalledTimes(2);
		expect(prepareAgentLaunchMock.mock.calls[1]?.[0]).toMatchObject({ resumeSessionId: "main-session" });
	});

	it.each([0, 130])(
		"preserves Ctrl-C as Interrupted when the process exits before recovery (code %i)",
		async (exitCode) => {
			const spawnedSessions = setupMockPtySpawn();

			const manager = new TerminalSessionManager(new InMemorySessionSummaryStore());
			manager.attach("task-1", {
				onState: vi.fn(),
				onOutput: vi.fn(),
				onExit: vi.fn(),
			});

			await startConfirmedTaskSession(manager, {
				taskId: "task-1",
				agentId: "claude",
				binary: "claude",
				args: [],
				cwd: "/tmp/task-1",
				prompt: "Fix the bug",
			});

			expect(ptySessionSpawnMock).toHaveBeenCalledTimes(1);

			// User sends Ctrl+C
			manager.writeInput("task-1", Buffer.from([0x03]));

			// Agent exits after receiving SIGINT
			spawnedSessions[0]?.triggerExit(exitCode);
			await vi.advanceTimersByTimeAsync(100);

			// Should NOT have auto-restarted
			expect(ptySessionSpawnMock).toHaveBeenCalledTimes(1);
			expect(manager.store.getSummary("task-1")?.state).toBe("awaiting_review");
			expect(manager.store.getSummary("task-1")?.reviewReason).toBe("interrupted");
		},
	);

	it("transitions to interrupted Review after Ctrl+C if agent stays running with no output", async () => {
		setupMockPtySpawn();

		const onState = vi.fn();
		const manager = new TerminalSessionManager(new InMemorySessionSummaryStore());
		manager.attach("task-1", { onState, onOutput: vi.fn() });

		await startConfirmedTaskSession(manager, {
			taskId: "task-1",
			agentId: "claude",
			binary: "claude",
			args: [],
			cwd: "/tmp/task-1",
			prompt: "Fix the bug",
		});

		expect(manager.store.getSummary("task-1")?.state).toBe("running");

		// User sends Ctrl+C — agent doesn't exit
		manager.writeInput("task-1", Buffer.from([0x03]));

		const summary = manager.store.getSummary("task-1");
		expect(summary?.state).toBe("awaiting_review");
		expect(summary?.reviewReason).toBe("interrupted");
	});

	it.each(["claude", "codex", "pi"] as const)(
		"forwards Escape without interrupting a running %s task or fencing its completion",
		async (agentId) => {
			const spawnedSessions = setupMockPtySpawn();
			const manager = new TerminalSessionManager(new InMemorySessionSummaryStore());
			await startConfirmedTaskSession(manager, {
				taskId: "task-1",
				agentId,
				binary: agentId,
				args: [],
				cwd: "/tmp/task-1",
				prompt: "Fix the bug",
			});
			const beforeEscape = manager.store.getSummary("task-1");
			const completionOccurredAt = Date.now();
			await vi.advanceTimersByTimeAsync(100);

			manager.writeInput("task-1", Buffer.from([0x1b]));

			expect(spawnedSessions[0]?.write).toHaveBeenLastCalledWith(Buffer.from([0x1b]));
			expect(manager.store.getSummary("task-1")).toEqual(beforeEscape);
			expect(manager.getDiagnosticSnapshot().sessions[0]?.suppressAutoRestartOnExit).toBe(false);
			await vi.advanceTimersByTimeAsync(6_000);
			expect(manager.store.getSummary("task-1")).toEqual(beforeEscape);

			// Escape must not reject a completion already in flight.
			applyCurrentProviderHook(manager, "to_review", { occurredAt: completionOccurredAt });
			expect(manager.store.getSummary("task-1")).toMatchObject({
				state: "awaiting_review",
				reviewReason: "hook",
			});
		},
	);

	describe("Claude rendered Escape interruption", () => {
		const RULE = "─".repeat(60);
		const CLEAR = "\u001b[2J\u001b[H";
		const INTERRUPTED_FRAME = [
			"> Fix the bug",
			"",
			"⏺ Bash(npm test)",
			"  ⎿  Interrupted · What should Claude do instead?",
			"",
			RULE,
			"❯ ",
			RULE,
		].join("\r\n");
		const WORKING_FRAME = ["> Fix the bug", "", "✻ Working… (esc to interrupt)", "", RULE, "❯ ", RULE].join("\r\n");

		async function startClaudeWithRenderedDetection() {
			prepareAgentLaunchMock.mockImplementation(
				async (input: { args: string[]; binary?: string; hookSessionInstanceId?: string }) => ({
					binary: input.binary,
					args: [...input.args],
					env: {},
					...createClaudeOutputTransitionHooks(input.hookSessionInstanceId),
				}),
			);
			const spawnedSessions = setupMockPtySpawn();
			const manager = new TerminalSessionManager(new InMemorySessionSummaryStore());
			const statesSeenInOnOutput: Array<string | undefined> = [];
			manager.attach("task-1", {
				onState: vi.fn(),
				onOutput: () => statesSeenInOnOutput.push(manager.store.getSummary("task-1")?.state),
			});
			await manager.startTaskSession({
				taskId: "task-1",
				agentId: "claude",
				binary: "claude",
				args: [],
				cwd: "/tmp/task-1",
				prompt: "Fix the bug",
			});
			const sessionInstanceId = manager.store.getSummary("task-1")?.sessionInstanceId ?? undefined;
			const api = createHooksApi({
				projects: { getProjectPathById: () => "/tmp/repo" },
				terminals: {
					getTerminalManagerForProject: () => manager,
					ensureTerminalManagerForProject: async () => manager,
				},
			});
			let deliveryCount = 0;
			const hook = async (
				event: "to_in_progress" | "to_review",
				hookEventName: string,
				metadata: { promptId?: string; toolUseId?: string; toolName?: string },
				occurredAt = Date.now(),
			) => {
				deliveryCount += 1;
				await api.ingest({
					taskId: "task-1",
					projectId: "project-1",
					event,
					metadata: { source: "claude", hookEventName, sessionInstanceId, sessionId: "claude-1", ...metadata },
					delivery: {
						id: `00000000-0000-4000-8000-${String(900 + deliveryCount).padStart(12, "0")}`,
						occurredAt,
					},
				});
			};
			const render = async (frame: string) => {
				spawnedSessions[0]?.triggerData(`${CLEAR}${frame}`);
				await vi.advanceTimersByTimeAsync(200);
			};
			return { manager, spawnedSessions, hook, render, statesSeenInOnOutput };
		}

		it("moves Running to interrupted Review only after Escape and Claude's rendered result", async () => {
			const { manager, spawnedSessions, hook, render, statesSeenInOnOutput } =
				await startClaudeWithRenderedDetection();
			await hook("to_in_progress", "UserPromptSubmit", { promptId: "prompt-1" });
			const preEscapeHookAt = Date.now();
			expect(manager.store.getSummary("task-1")?.state).toBe("running");

			// Without Escape, even a matching frame is not inspected.
			await render(INTERRUPTED_FRAME);
			expect(manager.store.getSummary("task-1")?.state).toBe("running");
			await render(WORKING_FRAME);

			await vi.advanceTimersByTimeAsync(100);
			manager.writeInput("task-1", Buffer.from([0x1b]));
			expect(spawnedSessions[0]?.write).toHaveBeenLastCalledWith(Buffer.from([0x1b]));
			expect(manager.store.getSummary("task-1")?.state).toBe("running");

			statesSeenInOnOutput.length = 0;
			await render(INTERRUPTED_FRAME);
			expect(manager.store.getSummary("task-1")).toMatchObject({
				state: "awaiting_review",
				reviewReason: "interrupted",
				nativeWorkEvidence: null,
			});
			// The transition is applied before the frame reaches listeners.
			expect(statesSeenInOnOutput).toEqual(["awaiting_review"]);

			// Delayed hooks from before the result, and the interrupted prompt's own
			// tool failure, cannot revive Running.
			await hook("to_in_progress", "PreToolUse", { promptId: "prompt-1", toolUseId: "tool-1" }, preEscapeHookAt);
			await hook(
				"to_in_progress",
				"PostToolUseFailure",
				{ promptId: "prompt-1", toolUseId: "tool-2" },
				Date.now() + 5,
			);
			expect(manager.store.getSummary("task-1")).toMatchObject({
				state: "awaiting_review",
				reviewReason: "interrupted",
			});

			// A newer prompt resumes, and a stale redraw of the old result stays inert.
			await hook("to_in_progress", "UserPromptSubmit", { promptId: "prompt-2" }, Date.now() + 10);
			expect(manager.store.getSummary("task-1")?.state).toBe("running");
			await render(INTERRUPTED_FRAME);
			expect(manager.store.getSummary("task-1")?.state).toBe("running");
		});

		it("fences the interrupted turn when Claude hooks carry no prompt identity", async () => {
			const { manager, hook, render } = await startClaudeWithRenderedDetection();
			await hook("to_in_progress", "UserPromptSubmit", {});
			await hook("to_in_progress", "PreToolUse", { toolUseId: "tool-1", toolName: "Bash" });
			manager.writeInput("task-1", Buffer.from([0x1b]));
			await render(INTERRUPTED_FRAME);
			expect(manager.store.getSummary("task-1")?.reviewReason).toBe("interrupted");

			// Stamped after detection, the interrupted tool's own completion and any
			// identity-free work cannot revive Running.
			await hook("to_in_progress", "PostToolUseFailure", { toolUseId: "tool-1" }, Date.now() + 5);
			await hook("to_in_progress", "PostToolUse", { toolUseId: "tool-2" }, Date.now() + 6);
			expect(manager.store.getSummary("task-1")).toMatchObject({
				state: "awaiting_review",
				reviewReason: "interrupted",
			});

			await hook("to_in_progress", "UserPromptSubmit", {}, Date.now() + 10);
			expect(manager.store.getSummary("task-1")?.state).toBe("running");
		});

		it.each([
			{ name: "with prompt ids", first: { promptId: "prompt-1" }, next: { promptId: "prompt-2" } },
			{ name: "without prompt ids", first: {}, next: {} },
		])("ignores an interruption superseded by a type-ahead prompt $name", async ({ first, next }) => {
			const { manager, hook, render } = await startClaudeWithRenderedDetection();
			await hook("to_in_progress", "UserPromptSubmit", first);
			manager.writeInput("task-1", Buffer.from([0x1b]));
			await hook("to_in_progress", "UserPromptSubmit", next, Date.now() + 5);
			expect(manager.store.getSummary("task-1")?.state).toBe("running");

			await render(INTERRUPTED_FRAME);
			expect(manager.store.getSummary("task-1")?.state).toBe("running");
			await hook("to_in_progress", "PostToolUse", { ...next, toolUseId: "tool-3" }, Date.now() + 10);
			expect(manager.store.getSummary("task-1")?.state).toBe("running");
		});

		it("lets a later completion converge an interrupted result to ordinary Review", async () => {
			const { manager, hook, render } = await startClaudeWithRenderedDetection();
			await hook("to_in_progress", "UserPromptSubmit", { promptId: "prompt-1" });
			manager.writeInput("task-1", Buffer.from([0x1b]));
			await render(INTERRUPTED_FRAME);
			expect(manager.store.getSummary("task-1")?.reviewReason).toBe("interrupted");

			await hook("to_in_progress", "UserPromptSubmit", { promptId: "prompt-2" }, Date.now() + 10);
			await hook("to_review", "Stop", { promptId: "prompt-2" }, Date.now() + 20);
			expect(manager.store.getSummary("task-1")).toMatchObject({ state: "awaiting_review", reviewReason: "hook" });
		});

		it("retires a foreground Claude permission rejected with Escape", async () => {
			const { manager, hook, render } = await startClaudeWithRenderedDetection();
			await hook("to_in_progress", "UserPromptSubmit", { promptId: "prompt-1" });
			await hook("to_in_progress", "PreToolUse", { promptId: "prompt-1", toolUseId: "tool-1", toolName: "Bash" });
			await hook("to_in_progress", "PermissionRequest", { promptId: "prompt-1", toolName: "Bash" }, Date.now() + 1);
			expect(manager.store.getSummary("task-1")?.outstandingInteraction).toMatchObject({
				kind: "permission",
				status: "waiting",
			});

			manager.writeInput("task-1", Buffer.from([0x1b]));
			expect(manager.store.getSummary("task-1")?.outstandingInteraction?.status).toBe("response_submitted");
			await render(INTERRUPTED_FRAME);
			expect(manager.store.getSummary("task-1")).toMatchObject({
				state: "awaiting_review",
				reviewReason: "interrupted",
				outstandingInteraction: null,
			});
		});
	});

	it("returns a live interrupted review to running on the next confirmed provider hook", async () => {
		const spawnedSessions = setupMockPtySpawn();

		const manager = new TerminalSessionManager(new InMemorySessionSummaryStore());
		await startConfirmedTaskSession(manager, {
			taskId: "task-1",
			agentId: "codex",
			binary: "codex",
			args: [],
			cwd: "/tmp/task-1",
			prompt: "Fix the bug",
		});

		manager.writeInput("task-1", Buffer.from([0x03]));
		await vi.advanceTimersByTimeAsync(5_000);
		expect(manager.store.getSummary("task-1")).toMatchObject({
			state: "awaiting_review",
			reviewReason: "interrupted",
		});
		expect(manager.getDiagnosticSnapshot().sessions[0]).toMatchObject({
			exiting: false,
			suppressAutoRestartOnExit: true,
		});

		manager.writeInput("task-1", Buffer.from("Continue working"));
		manager.writeInput("task-1", Buffer.from([0x0d]));
		expect(manager.store.getSummary("task-1")).toMatchObject({
			state: "awaiting_review",
			reviewReason: "interrupted",
		});
		applyCurrentProviderHook(manager, "to_in_progress", {
			occurredAt: Date.now() + 1,
			metadata: { turnId: "next-turn", toolUseId: "next-tool" },
		});

		expect(manager.store.getSummary("task-1")).toMatchObject({ state: "running", reviewReason: null });
		expect(manager.getDiagnosticSnapshot().sessions[0]?.suppressAutoRestartOnExit).toBe(false);
		expect(spawnedSessions[0]?.write).toHaveBeenLastCalledWith(Buffer.from([0x0d]));
	});

	it("cancels pending interrupt recovery when a new turn is confirmed before the timeout", async () => {
		setupMockPtySpawn();
		const manager = new TerminalSessionManager(new InMemorySessionSummaryStore());
		await startConfirmedTaskSession(manager, {
			taskId: "task-1",
			agentId: "codex",
			binary: "codex",
			args: [],
			cwd: "/tmp/task-1",
			prompt: "Fix the bug",
		});

		manager.writeInput("task-1", Buffer.from([0x03]));
		await vi.advanceTimersByTimeAsync(1_000);
		manager.writeInput("task-1", Buffer.from([0x0d]));
		applyCurrentProviderHook(manager, "to_in_progress", {
			occurredAt: Date.now() + 1,
			metadata: { turnId: "next-turn", toolUseId: "next-tool" },
		});
		await vi.advanceTimersByTimeAsync(5_000);

		expect(manager.store.getSummary("task-1")).toMatchObject({ state: "running", reviewReason: null });
		expect(manager.getDiagnosticSnapshot().sessions[0]).toMatchObject({
			exiting: false,
			suppressAutoRestartOnExit: false,
		});
	});

	it("does not let a hook queued before the interrupt cancel recovery", async () => {
		setupMockPtySpawn();
		const manager = new TerminalSessionManager(new InMemorySessionSummaryStore());
		await startConfirmedTaskSession(manager, {
			taskId: "task-1",
			agentId: "codex",
			binary: "codex",
			args: [],
			cwd: "/tmp/task-1",
			prompt: "Fix the bug",
		});
		const sessionInstanceId = manager.store.getSummary("task-1")?.sessionInstanceId;
		if (!sessionInstanceId) {
			throw new Error("Expected an active session instance.");
		}
		const beforeInterrupt = Date.now() - 1;

		manager.writeInput("task-1", Buffer.from([0x03]));
		const result = applyCurrentProviderHook(manager, "to_in_progress", { occurredAt: beforeInterrupt });
		expect(result?.changed).toBe(false);
		await vi.advanceTimersByTimeAsync(5_000);

		expect(manager.store.getSummary("task-1")).toMatchObject({
			state: "awaiting_review",
			reviewReason: "interrupted",
		});
	});

	it("rejects input after an explicit PTY stop has begun", async () => {
		const spawnedSessions = setupMockPtySpawn();

		const manager = new TerminalSessionManager(new InMemorySessionSummaryStore());
		await startConfirmedTaskSession(manager, {
			taskId: "task-1",
			agentId: "codex",
			binary: "codex",
			args: [],
			cwd: "/tmp/task-1",
			prompt: "Fix the bug",
		});
		const session = spawnedSessions[0];
		expect(session).toBeDefined();
		if (!session) return;
		session.wasInterrupted.mockReturnValue(true);

		expect(manager.writeInput("task-1", Buffer.from([0x0d]))).toBeNull();
		expect(session.write).not.toHaveBeenCalled();
	});

	it("records the interrupt source and resulting semantic state", async () => {
		setupMockPtySpawn();
		const recordEvent = vi.fn();
		const manager = new TerminalSessionManager(new InMemorySessionSummaryStore(), {
			projectId: "project-1",
			diagnostics: { recordEvent } as unknown as RuntimeDiagnostics,
		});

		await startConfirmedTaskSession(manager, {
			taskId: "task-1",
			agentId: "claude",
			binary: "claude",
			args: [],
			cwd: "/tmp/task-1",
			prompt: "Fix the bug",
		});

		manager.writeInput("task-1", Buffer.from([0x03]));
		expect(recordEvent).toHaveBeenCalledWith(
			"session.interrupt_recovery_scheduled",
			{ signal: "ctrl_c", delayMs: 5_000 },
			expect.objectContaining({ projectId: "project-1", taskId: "task-1" }),
			expect.objectContaining({ essential: true }),
		);

		await vi.advanceTimersByTimeAsync(5_000);
		expect(recordEvent).toHaveBeenCalledWith(
			"session.interrupt_recovery_applied",
			{
				signal: "ctrl_c",
				changed: true,
				nextState: "awaiting_review",
				nextReviewReason: "interrupted",
			},
			expect.objectContaining({ projectId: "project-1", taskId: "task-1" }),
			expect.objectContaining({ essential: true }),
		);
	});

	it("does not trigger interrupt recovery for ANSI escape sequences", async () => {
		setupMockPtySpawn();

		const manager = new TerminalSessionManager(new InMemorySessionSummaryStore());
		manager.attach("task-1", { onState: vi.fn(), onOutput: vi.fn() });

		await startConfirmedTaskSession(manager, {
			taskId: "task-1",
			agentId: "claude",
			binary: "claude",
			args: [],
			cwd: "/tmp/task-1",
			prompt: "Fix the bug",
		});

		// Arrow up key: ESC [ A (3 bytes starting with 0x1B)
		manager.writeInput("task-1", Buffer.from([0x1b, 0x5b, 0x41]));

		// Wait past the recovery timeout
		await vi.advanceTimersByTimeAsync(6_000);

		// Cursor movement must preserve Running.
		expect(manager.store.getSummary("task-1")?.state).toBe("running");
	});

	it("still transitions to awaiting_review even if agent produces output after Ctrl+C", async () => {
		const spawnedSessions = setupMockPtySpawn();

		const manager = new TerminalSessionManager(new InMemorySessionSummaryStore());
		manager.attach("task-1", { onState: vi.fn(), onOutput: vi.fn() });

		await startConfirmedTaskSession(manager, {
			taskId: "task-1",
			agentId: "claude",
			binary: "claude",
			args: [],
			cwd: "/tmp/task-1",
			prompt: "Fix the bug",
		});

		// User sends Ctrl+C
		manager.writeInput("task-1", Buffer.from([0x03]));

		// Agent produces output after the interrupt (e.g. Claude redraws prompt)
		await vi.advanceTimersByTimeAsync(2_000);
		spawnedSessions[0]?.triggerData("Prompt redraw...\n");

		// Wait past the recovery timeout
		await vi.advanceTimersByTimeAsync(4_000);

		// Should transition regardless — output alone doesn't cancel recovery.
		// If the agent is genuinely still working, its next hook will move it back.
		const summary = manager.store.getSummary("task-1");
		expect(summary?.state).toBe("awaiting_review");
		expect(summary?.reviewReason).toBe("interrupted");
	});

	it("does not trigger interrupt recovery for large pasted buffers containing 0x03", async () => {
		setupMockPtySpawn();

		const manager = new TerminalSessionManager(new InMemorySessionSummaryStore());
		manager.attach("task-1", { onState: vi.fn(), onOutput: vi.fn() });

		await startConfirmedTaskSession(manager, {
			taskId: "task-1",
			agentId: "claude",
			binary: "claude",
			args: [],
			cwd: "/tmp/task-1",
			prompt: "Fix the bug",
		});

		// Simulate pasting a larger buffer that happens to contain 0x03
		const pastedData = Buffer.from("some pasted text\x03with embedded ctrl-c byte");
		manager.writeInput("task-1", pastedData);

		// Wait past the recovery timeout
		await vi.advanceTimersByTimeAsync(6_000);

		// Should still be running — large buffer should not trigger interrupt detection
		expect(manager.store.getSummary("task-1")?.state).toBe("running");
	});

	it("marks crash-recovered running sessions as interrupted during hydration", () => {
		const manager = new TerminalSessionManager(new InMemorySessionSummaryStore());
		// Hydrate with a session that claims to be running with a PID that doesn't exist
		manager.hydrateFromRecord({
			"task-1": createSummary({
				state: "running",
				pid: 999_999_999, // PID that doesn't exist
			}),
		});

		// Hydration detects the stale running state and marks as interrupted.
		// recoverStaleSession is a no-op since it's no longer in an active state.
		const summary = manager.store.getSummary("task-1");
		expect(summary?.state).toBe("awaiting_review");
		expect(summary?.reviewReason).toBe("interrupted");
		expect(summary?.pid).toBeNull();

		const recovered = manager.recoverStaleSession("task-1");
		expect(recovered?.state).toBe("awaiting_review");
	});

	it("watchdog recovers a live session whose process died without an exit event", async () => {
		// Use a PID that doesn't exist so isProcessAlive returns false.
		const DEAD_PID = 999_999_999;
		ptySessionSpawnMock.mockImplementation((request: MockSpawnRequest) => createMockPtySession(DEAD_PID, request));

		const onState = vi.fn();
		const onExit = vi.fn();
		const manager = new TerminalSessionManager(new InMemorySessionSummaryStore());
		manager.attach("task-1", { onState, onOutput: vi.fn(), onExit });

		await startConfirmedTaskSession(manager, {
			taskId: "task-1",
			agentId: "claude",
			binary: "claude",
			args: [],
			cwd: "/tmp/task-1",
			prompt: "Fix the bug",
		});

		expect(manager.store.getSummary("task-1")?.state).toBe("running");
		expect(manager.store.getSummary("task-1")?.pid).toBe(DEAD_PID);

		// Start reconciliation and advance past one check interval (10s)
		manager.startReconciliation();
		await vi.advanceTimersByTimeAsync(10_000);

		// The reconciliation sweep should have recovered the card
		const recovered = manager.store.getSummary("task-1");
		expect(recovered?.state).toBe("awaiting_review");
		expect(recovered?.reviewReason).toBe("error");
		expect(onExit).toHaveBeenCalledWith(null);

		manager.stopReconciliation();
	});
});

describe("session-state-machine interrupt.recovery event", () => {
	it("transitions from running to interrupted Review", () => {
		const summary = createSummary({ state: "running", reviewReason: null });
		const result = reduceSessionTransition(summary, { type: "interrupt.recovery" });

		expect(result.changed).toBe(true);
		expect(result.patch.state).toBe("awaiting_review");
		expect(result.patch.reviewReason).toBe("interrupted");
		expect(result.clearAttentionBuffer).toBe(true);
	});

	it("is a no-op when not in running state", () => {
		const summary = createSummary({ state: "awaiting_review", reviewReason: "hook" });
		const result = reduceSessionTransition(summary, { type: "interrupt.recovery" });

		expect(result.changed).toBe(false);
	});
});

describe("recoverStaleSession with launched sessions", () => {
	beforeEach(() => {
		vi.useFakeTimers();
		prepareAgentLaunchMock.mockReset();
		ptySessionSpawnMock.mockReset();
		probeSessionLaunchPathsMock.mockReset();
		probeSessionLaunchPathsMock.mockImplementation(
			async (paths: string[]) => new Map(paths.map((path) => [path, true])),
		);
		prepareAgentLaunchMock.mockImplementation(async (input: { args: string[]; binary?: string }) => ({
			binary: input.binary,
			args: [...input.args],
			env: {},
		}));
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it("does not restart when process exits after agent already handed off via hook", async () => {
		const spawnedSessions = setupMockPtySpawn();

		const manager = new TerminalSessionManager(new InMemorySessionSummaryStore());
		// No listeners attached — simulates user not viewing this task
		await startConfirmedTaskSession(manager, {
			taskId: "task-1",
			agentId: "claude",
			binary: "claude",
			args: [],
			cwd: "/tmp/task-1",
			prompt: "Fix the bug",
		});

		// Agent completes work and sends to_review hook, then process exits
		// (code 1 is typical Claude Code shutdown noise — not a crash).
		applyCurrentProviderHook(manager, "to_review");
		spawnedSessions[0]?.triggerExit(1);

		// Review reason should be preserved as "hook", not overwritten to "error"
		expect(manager.store.getSummary("task-1")?.state).toBe("awaiting_review");
		expect(manager.store.getSummary("task-1")?.reviewReason).toBe("hook");

		// Viewer connects — recoverStaleSession should NOT restart since
		// the agent already completed its work
		const recovered = manager.recoverStaleSession("task-1");
		expect(recovered?.state).toBe("awaiting_review");
		expect(recovered?.reviewReason).toBe("hook");
		expect(spawnedSessions).toHaveLength(1);
	});

	it("preserves hook review reason on clean exit (code 0)", async () => {
		const spawnedSessions = setupMockPtySpawn();

		const manager = new TerminalSessionManager(new InMemorySessionSummaryStore());
		await startConfirmedTaskSession(manager, {
			taskId: "task-1",
			agentId: "claude",
			binary: "claude",
			args: [],
			cwd: "/tmp/task-1",
			prompt: "Fix the bug",
		});

		// Transition to review, then process exits cleanly
		applyCurrentProviderHook(manager, "to_review");
		spawnedSessions[0]?.triggerExit(0);

		// Reason stays "hook" — process dying after handoff doesn't change the reason
		expect(manager.store.getSummary("task-1")?.reviewReason).toBe("hook");

		// Viewer connects — should NOT restart
		const recovered = manager.recoverStaleSession("task-1");
		expect(recovered?.state).toBe("awaiting_review");
		expect(recovered?.reviewReason).toBe("hook");
		expect(spawnedSessions).toHaveLength(1);
	});

	it("hydrates awaiting_review entries with stale process ownership without changing review meaning", () => {
		const manager = new TerminalSessionManager(new InMemorySessionSummaryStore());
		manager.hydrateFromRecord({
			"task-1": createSummary({
				state: "awaiting_review",
				reviewReason: "hook",
			}),
		});

		// A hook review with a persisted PID still owned an interactive chat when
		// the previous runtime ended. Recovery eligibility is process state; the
		// review reason remains authoritative user-facing meaning.
		const summary = manager.store.getSummary("task-1");
		expect(summary?.state).toBe("awaiting_review");
		expect(summary?.reviewReason).toBe("hook");
		expect(summary?.pid).toBeNull();
		expect(summary?.startupRecoveryRequired).toBe(true);
	});

	it("keeps a hydrated recovery candidate in review when a viewer connects before startup recovery", () => {
		const manager = new TerminalSessionManager(new InMemorySessionSummaryStore());
		manager.hydrateFromRecord({
			"task-1": createSummary({
				state: "awaiting_review",
				reviewReason: "hook",
			}),
		});

		// A viewer attachment must not change semantic state or launch a competing
		// recovery outside the startup coordinator.
		const recovered = manager.recoverStaleSession("task-1");
		expect(recovered?.state).toBe("awaiting_review");
		expect(recovered?.reviewReason).toBe("hook");
		expect(recovered?.startupRecoveryRequired).toBe(true);
	});

	it("hydrated awaiting_review entries with non-terminal review reasons are marked interrupted", () => {
		const manager = new TerminalSessionManager(new InMemorySessionSummaryStore());
		manager.hydrateFromRecord({
			"task-1": createSummary({
				state: "awaiting_review",
				reviewReason: null,
			}),
		});

		// Missing review reasons indicate the session was mid-restart.
		// Mark as interrupted so resumeInterruptedSessions can restart them.
		const summary = manager.store.getSummary("task-1");
		expect(summary?.state).toBe("awaiting_review");
		expect(summary?.reviewReason).toBe("interrupted");
	});

	it("hydrated awaiting_review interrupted entries preserve explicit stop state", () => {
		const manager = new TerminalSessionManager(new InMemorySessionSummaryStore());
		manager.hydrateFromRecord({
			"task-1": createSummary({
				state: "awaiting_review",
				reviewReason: "interrupted",
			}),
		});

		const summary = manager.store.getSummary("task-1");
		expect(summary?.state).toBe("awaiting_review");
		expect(summary?.reviewReason).toBe("interrupted");
	});
});
