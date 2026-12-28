import { afterEach, describe, expect, it, vi } from "vitest";

import {
	STARTUP_RECOVERY_FIRST_READINESS_TIMEOUT_MS,
	type StartupSessionRecoveryCandidate,
	StartupSessionRecoveryCoordinator,
} from "../../../src/server/startup-session-recovery";
import type {
	PreparedTaskSessionStart,
	TaskSessionStartServiceResult,
} from "../../../src/server/task-session-start-service";
import {
	InMemorySessionSummaryStore,
	type SessionSummaryStore,
	type TerminalSessionManager,
} from "../../../src/terminal";
import type { TaskSessionLaunchReadinessOutcome } from "../../../src/terminal/session-launch-readiness";
import { TaskSessionStartCancelledError } from "../../../src/terminal/session-manager-types";
import { createTestTaskSessionSummary } from "../../utilities/task-session-factory";

interface ManagerHarness {
	manager: TerminalSessionManager;
	store: SessionSummaryStore;
	beginStartupRecovery: ReturnType<typeof vi.fn>;
	isStartupRecoveryCurrent: ReturnType<typeof vi.fn>;
	isTaskSessionLaunchActive: ReturnType<typeof vi.fn>;
	completeStartupRecovery: ReturnType<typeof vi.fn>;
	finalizeStartupRecoveryFailure: ReturnType<typeof vi.fn>;
	waitForTaskSessionLaunch: ReturnType<typeof vi.fn>;
	stopTaskSessionForStartupRecovery: ReturnType<typeof vi.fn>;
	cancel: () => void;
}

function createDeferred(): { promise: Promise<void>; resolve: () => void } {
	let resolvePromise: (() => void) | undefined;
	const promise = new Promise<void>((resolve) => {
		resolvePromise = resolve;
	});
	return {
		promise,
		resolve: () => resolvePromise?.(),
	};
}

function readinessOutcome(
	status: "ready" | "timeout" | "exited" | "identity_mismatch",
	sessionInstanceId: string,
): TaskSessionLaunchReadinessOutcome {
	switch (status) {
		case "ready":
			return { status, sessionInstanceId, observedSessionId: "resume-session-1" };
		case "exited":
			return { status, sessionInstanceId, exitCode: 1 };
		case "identity_mismatch":
			return {
				status,
				sessionInstanceId,
				expectedSessionId: "resume-session-1",
				observedSessionId: "wrong-session",
			};
		case "timeout":
			return { status, sessionInstanceId };
	}
}

function createManagerHarness(
	outcomes: Array<"ready" | "timeout" | "exited" | "identity_mismatch">,
	stopResults: Array<"stopped" | "inactive" | "superseded" | "timeout"> = ["stopped"],
	activeResults: boolean[] = [true, true],
): ManagerHarness {
	const store = new InMemorySessionSummaryStore();
	store.hydrateFromRecord({
		"task-1": createTestTaskSessionSummary({
			taskId: "task-1",
			state: "awaiting_review",
			reviewReason: "interrupted",
			agentId: "codex",
			resumeSessionId: "resume-session-1",
		}),
	});
	let token: string | null = null;
	const beginStartupRecovery = vi.fn((_taskId: string, nextToken: string) => {
		if (token && token !== nextToken) {
			return false;
		}
		token = nextToken;
		return true;
	});
	const isStartupRecoveryCurrent = vi.fn((_taskId: string, expectedToken: string) => token === expectedToken);
	const isTaskSessionLaunchActive = vi.fn(() => activeResults.shift() ?? true);
	const releaseStartupRecovery = (_taskId: string, expectedToken: string) => {
		if (token !== expectedToken) return false;
		token = null;
		return true;
	};
	const completeStartupRecovery = vi.fn(releaseStartupRecovery);
	const finalizeStartupRecoveryFailure = vi.fn(
		(
			taskId: string,
			expectedToken: string,
			options: {
				processStillRunning: boolean;
				warningMessage: string;
				fallbackReviewState: StartupSessionRecoveryCandidate["fallbackReviewState"];
			},
		) => {
			if (token !== expectedToken) {
				return null;
			}
			return store.update(taskId, {
				state: "awaiting_review",
				reviewReason: options.fallbackReviewState?.reviewReason ?? "error",
				...(options.processStillRunning ? {} : { pid: null }),
				lastHookAt: options.fallbackReviewState?.lastHookAt ?? null,
				latestHookActivity: options.fallbackReviewState?.latestHookActivity ?? null,
				startupRecoveryRequired: false,
				warningMessage: options.warningMessage,
			});
		},
	);
	const waitForTaskSessionLaunch = vi.fn(
		async (_taskId: string, sessionInstanceId: string): Promise<TaskSessionLaunchReadinessOutcome> => {
			const status = outcomes.shift() ?? "ready";
			return readinessOutcome(status, sessionInstanceId);
		},
	);
	const stopTaskSessionForStartupRecovery = vi.fn(async () => stopResults.shift() ?? "stopped");
	const manager = {
		store,
		releaseStartupRecovery,
		beginStartupRecovery,
		isStartupRecoveryCurrent,
		isTaskSessionLaunchActive,
		completeStartupRecovery,
		finalizeStartupRecoveryFailure,
		waitForTaskSessionLaunch,
		stopTaskSessionForStartupRecovery,
	} as unknown as TerminalSessionManager;
	return {
		manager,
		store,
		beginStartupRecovery,
		isStartupRecoveryCurrent,
		isTaskSessionLaunchActive,
		completeStartupRecovery,
		finalizeStartupRecoveryFailure,
		waitForTaskSessionLaunch,
		stopTaskSessionForStartupRecovery,
		cancel: () => {
			token = null;
		},
	};
}

function createCandidate(harness: ManagerHarness, taskId = "task-1"): StartupSessionRecoveryCandidate {
	return {
		scope: { projectId: "project-1", projectPath: "/tmp/project-1" },
		taskCreatedAt: 1,
		manager: harness.manager,
		originalResumeSessionId: "resume-session-1",
		semanticState: {
			state: "awaiting_review",
			reviewReason: "attention",
			lastHookAt: null,
			latestHookActivity: null,
		},
		semanticStateUncertain: false,
		fallbackReviewState: null,
		request: {
			taskId,
			prompt: "",
			baseRef: "main",
			resumeConversation: true,
			awaitReview: true,
			useWorktree: true,
		},
	};
}

function createPrepared(
	candidate: StartupSessionRecoveryCandidate,
	startupRecoveryToken = "recovery-token",
): PreparedTaskSessionStart {
	return {
		terminalManager: candidate.manager,
		request: {
			taskId: candidate.request.taskId,
			agentId: "codex",
			binary: "codex",
			args: [],
			cwd: "/tmp/project-1-worktree",
			prompt: "",
			resumeConversation: true,
			resumeSessionId: candidate.originalResumeSessionId ?? undefined,
			awaitReview: true,
			startupRecoveryToken,
		},
		taskCwd: "/tmp/project-1-worktree",
		resumeContextWarning: null,
		resumeSessionWarning: null,
	};
}

function createStartedResult(
	prepared: PreparedTaskSessionStart,
	sessionInstanceId: string,
): TaskSessionStartServiceResult {
	const summary =
		prepared.terminalManager.store.update(prepared.request.taskId, {
			state: "running",
			reviewReason: null,
			pid: Number(sessionInstanceId.replace(/\D/g, "")) || 1,
		}) ?? prepared.terminalManager.store.ensureEntry(prepared.request.taskId);
	return {
		summary,
		terminalManager: prepared.terminalManager,
		taskCwd: prepared.taskCwd,
		sessionInstanceId,
		startedNewSession: true,
	};
}

function createCoordinator(
	launch: (prepared: PreparedTaskSessionStart) => Promise<TaskSessionStartServiceResult>,
	options: {
		waitForPrerequisite?: () => Promise<void>;
		prepare?: (
			candidate: StartupSessionRecoveryCandidate,
			options: {
				startupRecoveryToken: string;
				resumeSessionIdOverride: string | null;
				startupRecoverySemanticState: StartupSessionRecoveryCandidate["semanticState"];
				startupRecoverySemanticStateUncertain: boolean;
			},
		) => Promise<PreparedTaskSessionStart>;
	} = {},
): StartupSessionRecoveryCoordinator {
	return new StartupSessionRecoveryCoordinator({
		waitForPrerequisite: options.waitForPrerequisite,
		prepare:
			options.prepare ??
			(async (candidate, prepareOptions) => createPrepared(candidate, prepareOptions.startupRecoveryToken)),
		launch,
		firstReadinessTimeoutMs: 1,
		retryReadinessTimeoutMs: 1,
		stabilityMs: 0,
		retryDelayMs: 0,
		launchSpacingMs: 0,
		stopTimeoutMs: 1,
	});
}

afterEach(() => {
	vi.restoreAllMocks();
	vi.useRealTimers();
});

describe("StartupSessionRecoveryCoordinator", () => {
	it("waits for startup cleanup and serializes launches without blocking later tasks on readiness", async () => {
		const prerequisite = createDeferred();
		const first = createManagerHarness(["ready"]);
		const second = createManagerHarness(["ready"]);
		const firstLaunch = createDeferred();
		const firstReadiness = createDeferred();
		first.waitForTaskSessionLaunch.mockImplementation(
			async (_taskId: string, sessionInstanceId: string): Promise<TaskSessionLaunchReadinessOutcome> => {
				await firstReadiness.promise;
				return readinessOutcome("ready", sessionInstanceId);
			},
		);
		second.store.hydrateFromRecord({
			"task-2": createTestTaskSessionSummary({
				taskId: "task-2",
				state: "awaiting_review",
				reviewReason: "interrupted",
			}),
		});
		const starts: string[] = [];
		let activeLaunches = 0;
		let maximumActiveLaunches = 0;
		const coordinator = createCoordinator(
			async (candidate) => {
				activeLaunches += 1;
				maximumActiveLaunches = Math.max(maximumActiveLaunches, activeLaunches);
				starts.push(candidate.request.taskId);
				if (candidate.request.taskId === "task-1") {
					await firstLaunch.promise;
				}
				const result = createStartedResult(candidate, `launch-${starts.length}`);
				activeLaunches -= 1;
				return result;
			},
			{ waitForPrerequisite: async () => await prerequisite.promise },
		);

		const firstRecovery = coordinator.enqueue(createCandidate(first));
		const secondRecovery = coordinator.enqueue(createCandidate(second, "task-2"));
		await Promise.resolve();
		expect(starts).toEqual([]);

		prerequisite.resolve();
		await vi.waitFor(() => expect(starts).toEqual(["task-1"]));
		firstLaunch.resolve();
		await vi.waitFor(() => expect(starts).toEqual(["task-1", "task-2"]));
		expect(maximumActiveLaunches).toBe(1);
		firstReadiness.resolve();
		await expect(firstRecovery).resolves.toMatchObject({ status: "ready", attempts: 1 });
		await expect(secondRecovery).resolves.toMatchObject({ status: "ready", attempts: 1 });
	});

	it("attempts each task at most once per terminal-manager lifetime", async () => {
		const harness = createManagerHarness(["ready"]);
		const launchTask = vi.fn(async (prepared: PreparedTaskSessionStart) => createStartedResult(prepared, "launch-1"));
		const coordinator = createCoordinator(launchTask);
		const candidate = createCandidate(harness);

		await expect(coordinator.enqueue(candidate)).resolves.toMatchObject({ status: "ready" });
		await expect(coordinator.enqueue(candidate)).resolves.toEqual({
			status: "duplicate",
			attempts: 0,
			taskId: "task-1",
		});
		expect(launchTask).toHaveBeenCalledTimes(1);
	});

	it("does not block the initial shutdown snapshot on provider readiness or stop a late mismatch", async () => {
		const harness = createManagerHarness([]);
		const readiness = createDeferred();
		harness.waitForTaskSessionLaunch.mockImplementation(async () => {
			await readiness.promise;
			return readinessOutcome("identity_mismatch", "launch-1");
		});
		const coordinator = createCoordinator(async (prepared) => createStartedResult(prepared, "launch-1"));
		const recovery = coordinator.enqueue(createCandidate(harness));
		await vi.waitFor(() => expect(harness.waitForTaskSessionLaunch).toHaveBeenCalledOnce());
		coordinator.close();
		await coordinator.waitForLaunches();
		readiness.resolve();
		await expect(recovery).resolves.toMatchObject({ status: "cancelled" });
		expect(harness.stopTaskSessionForStartupRecovery).not.toHaveBeenCalled();
		expect(harness.completeStartupRecovery).not.toHaveBeenCalled();
	});

	it("does not count a queued recovery cancelled before its launch slot opens", async () => {
		const first = createManagerHarness(["ready"]);
		const second = createManagerHarness(["ready"]);
		const firstLaunch = createDeferred();
		const preparedTaskIds: string[] = [];
		const starts: string[] = [];
		const prepare = vi.fn(
			async (
				candidate: StartupSessionRecoveryCandidate,
				options: { startupRecoveryToken: string },
			): Promise<PreparedTaskSessionStart> => {
				preparedTaskIds.push(candidate.request.taskId);
				return createPrepared(candidate, options.startupRecoveryToken);
			},
		);
		const coordinator = createCoordinator(
			async (prepared) => {
				starts.push(prepared.request.taskId);
				if (prepared.request.taskId === "task-1") {
					await firstLaunch.promise;
				}
				return createStartedResult(prepared, `launch-${starts.length}`);
			},
			{ prepare },
		);

		const firstRecovery = coordinator.enqueue(createCandidate(first));
		await vi.waitFor(() => expect(starts).toEqual(["task-1"]));
		const secondRecovery = coordinator.enqueue(createCandidate(second, "task-2"));
		await vi.waitFor(() => expect(preparedTaskIds).toEqual(["task-1", "task-2"]));
		await Promise.resolve();
		second.cancel();
		firstLaunch.resolve();

		await expect(firstRecovery).resolves.toMatchObject({ status: "ready", attempts: 1 });
		await expect(secondRecovery).resolves.toEqual({ status: "cancelled", attempts: 0, taskId: "task-2" });
		expect(starts).toEqual(["task-1"]);
	});

	it("keeps a live hookless resume instead of destroying and replaying it", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const harness = createManagerHarness(["timeout"]);
		let launch = 0;
		const prepare = vi.fn(
			async (
				candidate: StartupSessionRecoveryCandidate,
				options: {
					startupRecoveryToken: string;
					resumeSessionIdOverride: string | null;
					startupRecoverySemanticState: StartupSessionRecoveryCandidate["semanticState"];
					startupRecoverySemanticStateUncertain: boolean;
				},
			) => {
				expect(options.resumeSessionIdOverride).toBe("resume-session-1");
				expect(options.startupRecoverySemanticState).toEqual({
					state: "awaiting_review",
					reviewReason: "hook",
					lastHookAt: 123,
					latestHookActivity: null,
				});
				return createPrepared(candidate, options.startupRecoveryToken);
			},
		);
		const launchTask = vi.fn(async (prepared: PreparedTaskSessionStart) => {
			launch += 1;
			return createStartedResult(prepared, `launch-${launch}`);
		});
		const coordinator = createCoordinator(launchTask, { prepare });
		const candidate = createCandidate(harness);
		candidate.semanticState = {
			state: "awaiting_review",
			reviewReason: "hook",
			lastHookAt: 123,
			latestHookActivity: null,
		};

		await expect(coordinator.enqueue(candidate)).resolves.toEqual({
			status: "unconfirmed",
			attempts: 1,
			taskId: "task-1",
			reason: "timeout",
			sessionInstanceId: "launch-1",
		});
		expect(warn).not.toHaveBeenCalled();
		expect(prepare).toHaveBeenCalledTimes(1);
		expect(launchTask).toHaveBeenCalledTimes(1);
		expect(harness.stopTaskSessionForStartupRecovery).not.toHaveBeenCalled();
		expect(harness.store.getSummary("task-1")).toMatchObject({
			state: "awaiting_review",
			reviewReason: "unconfirmed",
			pid: 1,
		});
	});

	it("prepares once and does not retry deterministic setup failures", async () => {
		const harness = createManagerHarness([]);
		const prepare = vi.fn(async (): Promise<PreparedTaskSessionStart> => {
			throw new Error("worktree could not be recreated");
		});
		const launchTask = vi.fn(async (): Promise<TaskSessionStartServiceResult> => {
			throw new Error("launch should not run");
		});
		const coordinator = createCoordinator(launchTask, { prepare });

		await expect(coordinator.enqueue(createCandidate(harness))).resolves.toEqual({
			status: "exhausted",
			attempts: 0,
			taskId: "task-1",
			reason: "preparation_failed",
		});
		expect(prepare).toHaveBeenCalledTimes(1);
		expect(launchTask).not.toHaveBeenCalled();
		expect(harness.store.getSummary("task-1")?.warningMessage).toContain("worktree could not be recreated");
	});

	it("allows a slow first startup to become ready without restarting it", async () => {
		vi.useFakeTimers();
		const harness = createManagerHarness([]);
		harness.waitForTaskSessionLaunch.mockImplementation(
			async (_taskId: string, sessionInstanceId: string, timeoutMs: number) => {
				expect(timeoutMs).toBe(STARTUP_RECOVERY_FIRST_READINESS_TIMEOUT_MS);
				await new Promise((resolve) => setTimeout(resolve, 20_000));
				return readinessOutcome("ready", sessionInstanceId);
			},
		);
		const prepare = vi.fn(
			async (candidate: StartupSessionRecoveryCandidate, options: { startupRecoveryToken: string }) =>
				createPrepared(candidate, options.startupRecoveryToken),
		);
		const launchTask = vi.fn(async (prepared: PreparedTaskSessionStart) => createStartedResult(prepared, "launch-1"));
		const coordinator = new StartupSessionRecoveryCoordinator({
			prepare,
			launch: launchTask,
			stabilityMs: 0,
			retryDelayMs: 0,
			launchSpacingMs: 0,
			stopTimeoutMs: 1,
		});

		const recovery = coordinator.enqueue(createCandidate(harness));
		await vi.advanceTimersByTimeAsync(0);
		expect(launchTask).toHaveBeenCalledTimes(1);

		await vi.advanceTimersByTimeAsync(20_000);
		await expect(recovery).resolves.toMatchObject({ status: "ready", attempts: 1 });
		expect(prepare).toHaveBeenCalledTimes(1);
		expect(launchTask).toHaveBeenCalledTimes(1);
		expect(harness.stopTaskSessionForStartupRecovery).not.toHaveBeenCalled();
	});

	it("retries when a hook arrives but the PTY exits during readiness stabilization", async () => {
		const harness = createManagerHarness(["ready", "ready"], ["stopped"], [false, true]);
		let launch = 0;
		const launchTask = vi.fn(async (prepared: PreparedTaskSessionStart) => {
			launch += 1;
			return createStartedResult(prepared, `launch-${launch}`);
		});
		const coordinator = createCoordinator(launchTask);

		await expect(coordinator.enqueue(createCandidate(harness))).resolves.toEqual({
			status: "ready",
			attempts: 2,
			taskId: "task-1",
		});
		expect(launchTask).toHaveBeenCalledTimes(2);
		expect(harness.stopTaskSessionForStartupRecovery).not.toHaveBeenCalled();
	});

	it("retries a launch that disappeared at the deadline but preserves a live unconfirmed retry", async () => {
		const harness = createManagerHarness(["timeout", "timeout"], ["inactive"], [false, true]);
		let launch = 0;
		const launchTask = vi.fn(async (candidate: PreparedTaskSessionStart) => {
			launch += 1;
			return createStartedResult(candidate, `launch-${launch}`);
		});
		const coordinator = createCoordinator(launchTask);

		await expect(coordinator.enqueue(createCandidate(harness))).resolves.toEqual({
			status: "unconfirmed",
			attempts: 2,
			taskId: "task-1",
			reason: "timeout",
			sessionInstanceId: "launch-2",
		});
		expect(harness.stopTaskSessionForStartupRecovery).toHaveBeenCalledTimes(1);
		const summary = harness.store.getSummary("task-1");
		expect(summary?.state).toBe("awaiting_review");
		expect(summary?.reviewReason).toBe("unconfirmed");
		expect(summary?.pid).toBe(2);
		expect(summary?.warningMessage).toBeNull();
	});

	it("retains the exact target even when both automatic attempts exit non-zero", async () => {
		const harness = createManagerHarness(["exited", "exited"], ["stopped"], [false]);
		let launch = 0;
		const launchTask = vi.fn(async (candidate: PreparedTaskSessionStart) => {
			launch += 1;
			return createStartedResult(candidate, `launch-${launch}`);
		});
		const coordinator = createCoordinator(launchTask);

		await expect(coordinator.enqueue(createCandidate(harness))).resolves.toMatchObject({
			status: "exhausted",
			attempts: 2,
			reason: "exited",
		});
		expect(harness.store.getSummary("task-1")).toMatchObject({
			state: "awaiting_review",
			reviewReason: "error",
			pid: null,
			resumeSessionId: "resume-session-1",
			startupRecoveryRequired: false,
			warningMessage: expect.stringContaining("exited before the chat initialized"),
		});
		expect(launchTask.mock.calls[0]?.[0]).toBe(launchTask.mock.calls[1]?.[0]);
	});

	it("stops both mismatched PTYs before exhaustion without adopting the wrong conversation or launching a third", async () => {
		const harness = createManagerHarness(["identity_mismatch", "identity_mismatch"], ["stopped", "stopped"], [false]);
		const events: string[] = [];
		harness.stopTaskSessionForStartupRecovery.mockImplementation(
			async (_taskId: string, sessionInstanceId: string) => {
				events.push(`stop:${sessionInstanceId}`);
				return "stopped";
			},
		);
		let launches = 0;
		const launch = vi.fn(async (prepared: PreparedTaskSessionStart) => {
			launches += 1;
			const id = `launch-${launches}`;
			events.push(`start:${id}`);
			return createStartedResult(prepared, id);
		});
		await expect(createCoordinator(launch).enqueue(createCandidate(harness))).resolves.toEqual({
			status: "exhausted",
			taskId: "task-1",
			attempts: 2,
			reason: "identity_mismatch",
		});
		expect(events).toEqual(["start:launch-1", "stop:launch-1", "start:launch-2", "stop:launch-2"]);
		const token = harness.beginStartupRecovery.mock.calls[0]?.[1];
		for (const [index, [prepared]] of launch.mock.calls.entries()) {
			expect(prepared.request).toMatchObject({
				resumeSessionId: "resume-session-1",
				prompt: "",
				startupRecoveryToken: token,
			});
			expect(harness.stopTaskSessionForStartupRecovery).toHaveBeenNthCalledWith(
				index + 1,
				"task-1",
				`launch-${index + 1}`,
				token,
				1,
			);
		}
		expect(harness.finalizeStartupRecoveryFailure).toHaveBeenCalledOnce();
		expect(harness.store.getSummary("task-1")).toMatchObject({
			reviewReason: "error",
			pid: null,
			resumeSessionId: "resume-session-1",
			startupRecoveryRequired: false,
		});
	});

	it("does not discard the exact target on a failed spawn after an earlier non-zero exit", async () => {
		const harness = createManagerHarness(["exited"], [], [false]);
		const launch = vi
			.fn<(prepared: PreparedTaskSessionStart) => Promise<TaskSessionStartServiceResult>>()
			.mockImplementationOnce(async (prepared) => createStartedResult(prepared, "launch-1"))
			.mockRejectedValueOnce(new Error("spawn refused"));
		await expect(createCoordinator(launch).enqueue(createCandidate(harness))).resolves.toMatchObject({
			status: "exhausted",
			attempts: 2,
			reason: "launch_failed",
		});
		expect(harness.store.getSummary("task-1")?.resumeSessionId).toBe("resume-session-1");
	});

	it("releases a cancelled launch admission without retrying or acknowledging the handoff", async () => {
		const harness = createManagerHarness([]);
		const launch = vi.fn(async () => {
			throw new TaskSessionStartCancelledError();
		});
		await expect(createCoordinator(launch).enqueue(createCandidate(harness))).resolves.toMatchObject({
			status: "cancelled",
			attempts: 1,
		});
		expect(launch).toHaveBeenCalledOnce();
		expect(harness.completeStartupRecovery).not.toHaveBeenCalled();
		expect(harness.finalizeStartupRecoveryFailure).not.toHaveBeenCalled();
		expect(harness.manager.beginStartupRecovery("task-1", "new-token")).toBe(true);
	});

	it("does not launch another process when the failed PTY cannot stop safely", async () => {
		const harness = createManagerHarness(["timeout"], ["timeout"], [false]);
		const launchTask = vi.fn(async (prepared: PreparedTaskSessionStart) => createStartedResult(prepared, "launch-1"));
		const coordinator = createCoordinator(launchTask);

		await expect(coordinator.enqueue(createCandidate(harness))).resolves.toEqual({
			status: "exhausted",
			attempts: 1,
			taskId: "task-1",
			reason: "stop_timeout",
		});
		expect(launchTask).toHaveBeenCalledTimes(1);
		expect(harness.store.getSummary("task-1")?.warningMessage).toContain("did not start another copy");
	});

	it("cancels a queued recovery when an explicit action clears its token", async () => {
		const prerequisite = createDeferred();
		const harness = createManagerHarness(["ready"]);
		const launchTask = vi.fn(async (prepared: PreparedTaskSessionStart) => createStartedResult(prepared, "launch-1"));
		const coordinator = createCoordinator(launchTask, {
			waitForPrerequisite: async () => await prerequisite.promise,
		});

		const recovery = coordinator.enqueue(createCandidate(harness));
		harness.cancel();
		prerequisite.resolve();

		await expect(recovery).resolves.toEqual({ status: "cancelled", attempts: 0, taskId: "task-1" });
		expect(launchTask).not.toHaveBeenCalled();
	});

	it("caps launch failures at two attempts and surfaces a manual recovery warning", async () => {
		const harness = createManagerHarness([]);
		harness.store.update("task-1", {
			state: "awaiting_review",
			reviewReason: "attention",
			pid: 9_999,
		});
		const launchTask = vi.fn(async (): Promise<TaskSessionStartServiceResult> => {
			throw new Error("spawn failed");
		});
		const coordinator = createCoordinator(launchTask);

		await expect(coordinator.enqueue(createCandidate(harness))).resolves.toEqual({
			status: "exhausted",
			attempts: 2,
			taskId: "task-1",
			reason: "launch_failed",
		});
		expect(launchTask).toHaveBeenCalledTimes(2);
		expect(harness.store.getSummary("task-1")).toMatchObject({
			state: "awaiting_review",
			reviewReason: "error",
			pid: null,
			warningMessage: expect.stringContaining("Use Restart"),
		});
	});
});
