import {
	createTaggedLogger,
	getRuntimeTerminalResourceTaskId,
	isRuntimeManualTerminalTaskId,
	parseRuntimeTaskWorkspaceTerminalId,
	type RuntimeTaskSessionSummary,
} from "../core";
import type { OwnedProcessTreeEvidence } from "../server/owned-process-shutdown";
import type { TaskWorkspacePreviewLaunch } from "../server/task-workspace-preview";
import { stopWorkspaceTrustTimers } from "./claude-workspace-trust";
import type { PtySession } from "./pty-session";
import { clearInterruptRecoveryTimer, type InterruptSignal } from "./session-interrupt-recovery";
import { markTaskSessionLaunchCancelled, markTaskSessionLaunchUserEngaged } from "./session-launch-readiness";
import {
	handleTaskSessionExit,
	hydrateSessionEntries,
	recoverStaleSession,
	type SessionHydrationCorrection,
	spawnShellSession,
	spawnTaskSession,
} from "./session-lifecycle";
import {
	cloneStartShellSessionRequest,
	cloneStartTaskSessionRequest,
	type NativeTaskSessionProcessIdentity,
	type ProcessEntry,
	type StartShellSessionRequest,
	type StartTaskSessionRequest,
	type StopTaskSessionResult,
	TaskSessionStartCancelledError,
	teardownActiveSession,
} from "./session-manager-types";
import type { SessionSummaryStore, SessionTransitionResult } from "./session-summary-store";
import type { SessionTransitionController } from "./session-transition-controller";
import {
	createWorkspaceProcessStop,
	WORKSPACE_PROCESS_STOP_TIMEOUT_MS,
	type WorkspaceProcessStop,
} from "./workspace-process-stop";

const sessionLog = createTaggedLogger("session-lifecycle");

function waitBeforeDeadline<T>(promise: Promise<T>, timeoutMs: number): Promise<T | undefined> {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => resolve(undefined), timeoutMs);
		void promise.then(
			(result) => {
				clearTimeout(timer);
				resolve(result);
			},
			(error: unknown) => {
				clearTimeout(timer);
				reject(error);
			},
		);
	});
}

function isTaskWorkspaceTerminal(taskId: string): boolean {
	return getRuntimeTerminalResourceTaskId(taskId) !== taskId;
}

export interface SessionLifecycleControllerOptions {
	store: SessionSummaryStore;
	entries: Map<string, ProcessEntry>;
	transitions: SessionTransitionController;
	ensureProcessEntry: (taskId: string) => ProcessEntry;
	startTaskSession: (request: StartTaskSessionRequest) => Promise<RuntimeTaskSessionSummary>;
	onTaskOutput: (entry: ProcessEntry, taskId: string, chunk: Buffer) => void;
	onInterruptRecoveryApplied: (
		taskId: string,
		signal: InterruptSignal,
		result: (SessionTransitionResult & { summary: RuntimeTaskSessionSummary }) | null,
		sessionInstanceId: string,
	) => void;
}

export interface TaskSessionStartWithReadinessResult {
	summary: RuntimeTaskSessionSummary;
	sessionInstanceId: string | null;
	startedNewSession: boolean;
}

/**
 * Owns task/shell lifecycle policy around process starts, explicit stops,
 * stale recovery, and shutdown interruption. TerminalSessionManager keeps the
 * registry and transport wiring; this class decides how lifecycle operations
 * mutate that registry and the summary store.
 */
export class SessionLifecycleController {
	private readonly store: SessionSummaryStore;
	private readonly entries: Map<string, ProcessEntry>;
	private readonly transitions: SessionTransitionController;
	private readonly ensureProcessEntry: (taskId: string) => ProcessEntry;
	private readonly startTaskSession: SessionLifecycleControllerOptions["startTaskSession"];
	private readonly onTaskOutput: (entry: ProcessEntry, taskId: string, chunk: Buffer) => void;
	private readonly onInterruptRecoveryApplied: SessionLifecycleControllerOptions["onInterruptRecoveryApplied"];
	private readonly inFlightTaskStarts = new Map<
		string,
		{
			launchOperationId: string | null;
			startupRecoveryToken: string | undefined;
			promise: Promise<TaskSessionStartWithReadinessResult>;
		}
	>();
	private readonly inFlightShellStarts = new Map<
		string,
		{ cancelled: boolean; taskCreatedAt?: number; promise: Promise<RuntimeTaskSessionSummary> }
	>();
	private shuttingDown = false;
	private lifecycleGeneration = 0;

	constructor(options: SessionLifecycleControllerOptions) {
		this.store = options.store;
		this.entries = options.entries;
		this.transitions = options.transitions;
		this.ensureProcessEntry = options.ensureProcessEntry;
		this.startTaskSession = options.startTaskSession;
		this.onTaskOutput = options.onTaskOutput;
		this.onInterruptRecoveryApplied = options.onInterruptRecoveryApplied;
	}

	hydrateFromRecord(record: Record<string, RuntimeTaskSessionSummary>): SessionHydrationCorrection[] {
		this.store.hydrateFromRecord(record);
		return hydrateSessionEntries(record, {
			updateStore: (id, patch) => this.store.update(id, patch),
			ensureProcessEntry: (taskId) => this.ensureProcessEntry(taskId),
		});
	}

	getTaskSessionProcessIdentity(taskId: string): NativeTaskSessionProcessIdentity | null {
		const active = this.entries.get(taskId)?.active;
		if (!active) return null;
		return {
			pid: active.session.pid,
			sessionInstanceId: active.sessionInstanceId,
			launchOperationId: active.launchOperationId,
			agentId: active.agentId,
			binary: active.launchBinary,
			profileEnvironment: { ...active.launchProfileEnvironment },
			...(active.codexQuotaLaunchContext ? { codexQuotaLaunchContext: active.codexQuotaLaunchContext } : {}),
		};
	}

	getTaskWorkspacePreviewLaunch(
		taskId: string,
		sessionInstanceId: string,
	): TaskWorkspacePreviewLaunch | null | undefined {
		const entry = this.entries.get(taskId);
		const active = entry?.active;
		if (
			this.shuttingDown ||
			entry?.suppressAutoRestartOnExit ||
			active?.sessionInstanceId !== sessionInstanceId ||
			active.session.wasInterrupted()
		)
			return undefined;
		return active.workspacePreview ? { ...active.workspacePreview } : null;
	}

	listTaskWorkspaceTerminalIds(taskId: string): string[] {
		return [...new Set([...this.entries.keys(), ...this.inFlightShellStarts.keys()])].filter(
			(id) => parseRuntimeTaskWorkspaceTerminalId(id)?.taskId === taskId,
		);
	}

	hasPendingShellStart(taskId: string): boolean {
		return this.inFlightShellStarts.has(taskId);
	}

	matchesWorkspaceGeneration(taskId: string, taskCreatedAt: number): boolean {
		const pending = this.inFlightShellStarts.get(taskId);
		return (pending ? pending.taskCreatedAt : this.store.getSummary(taskId)?.taskCreatedAt) === taskCreatedAt;
	}

	getRetainedProcessTreeEvidence(): OwnedProcessTreeEvidence[] {
		return [...this.entries.values()].flatMap((entry) => {
			const evidence = entry.workspaceProcessStop?.getEvidence();
			return evidence ? [evidence] : [];
		});
	}

	forgetStoppedWorkspaceTerminal(taskId: string): void {
		const entry = this.entries.get(taskId);
		if (entry?.active || entry?.workspaceProcessStop || this.inFlightShellStarts.has(taskId)) {
			throw new Error("A workspace terminal is still active.");
		}
		if (entry) teardownActiveSession(entry);
		this.entries.delete(taskId);
		this.store.removeEntry(taskId);
	}

	async startTaskSessionWithReadiness(request: StartTaskSessionRequest): Promise<TaskSessionStartWithReadinessResult> {
		if (isRuntimeManualTerminalTaskId(request.taskId)) {
			throw new Error("A shell session already owns this terminal identity. Choose a non-terminal task ID.");
		}
		if (this.shuttingDown) {
			throw new TaskSessionStartCancelledError();
		}
		if (
			this.inFlightShellStarts.has(request.taskId) ||
			this.entries.get(request.taskId)?.restartRequest?.kind === "shell"
		) {
			throw new Error("A shell session already owns this terminal identity.");
		}
		const launchOperationId = request.launchOperationId?.trim() || null;
		const startupRecoveryToken = request.startupRecoveryToken?.trim() || undefined;
		const inFlight = this.inFlightTaskStarts.get(request.taskId);
		if (inFlight) {
			// Sharing an operation ID (including no ID) does not transfer retry ownership.
			if (
				inFlight.launchOperationId !== launchOperationId ||
				inFlight.startupRecoveryToken !== startupRecoveryToken
			) {
				throw new Error("A different task session launch is already in progress.");
			}
			return await inFlight.promise;
		}

		const promise = this.startTaskSessionOnce({
			...request,
			launchOperationId: launchOperationId ?? undefined,
			startupRecoveryToken,
		});
		this.inFlightTaskStarts.set(request.taskId, { launchOperationId, startupRecoveryToken, promise });
		try {
			return await promise;
		} finally {
			if (this.inFlightTaskStarts.get(request.taskId)?.promise === promise) {
				this.inFlightTaskStarts.delete(request.taskId);
			}
		}
	}

	/** Accepted user intent or confirmed recovery consumes the handoff. Shutdown only releases its token. */
	acknowledgeStartupRecovery(
		taskId: string,
		summary = this.store.getSummary(taskId),
	): RuntimeTaskSessionSummary | null {
		const entry = this.entries.get(taskId);
		if (entry) entry.pendingStartupRecoveryToken = null;
		return summary?.startupRecoveryRequired ? this.store.update(taskId, { startupRecoveryRequired: false }) : summary;
	}

	/** Engagement ends the readiness wait but leaves exact conversation admission live. */
	engageTaskSession(entry: ProcessEntry, summary: RuntimeTaskSessionSummary | null): RuntimeTaskSessionSummary | null {
		markTaskSessionLaunchUserEngaged(entry.launchMonitor);
		return this.acknowledgeStartupRecovery(entry.taskId, summary);
	}

	private async startTaskSessionOnce(request: StartTaskSessionRequest): Promise<TaskSessionStartWithReadinessResult> {
		const lifecycleGeneration = this.lifecycleGeneration;
		const entry = this.ensureProcessEntry(request.taskId);
		if (entry.pendingSessionStart) {
			throw new Error("The previous task launch has not exited yet. Wait a moment and try again.");
		}
		if (request.startupRecoveryShutdown?.aborted) throw new TaskSessionStartCancelledError();
		const { startupRecoveryToken } = request;
		if (startupRecoveryToken && entry.pendingStartupRecoveryToken !== startupRecoveryToken) {
			throw new Error("Startup recovery was cancelled before the task session could start.");
		}
		const currentSummary = this.store.getSummary(request.taskId);
		sessionLog.debug("startTaskSession called", {
			taskId: request.taskId,
			agentId: request.agentId,
			hasLaunchPath: Boolean(request.cwd),
			resumeConversation: request.resumeConversation ?? false,
			hasResumeSessionId: Boolean(request.resumeSessionId),
			awaitReview: request.awaitReview ?? false,
			entryActive: Boolean(entry.active),
			entrySuppressAutoRestart: Boolean(entry.suppressAutoRestartOnExit),
			entryPendingStart: Boolean(entry.pendingSessionStart),
			pendingExitResolverCount: entry.pendingExitResolvers.length,
			currentState: currentSummary?.state ?? null,
			currentReviewReason: currentSummary?.reviewReason ?? null,
			currentPid: currentSummary?.pid ?? null,
			currentHasResumeSessionId: Boolean(currentSummary?.resumeSessionId),
			launchOperationId: request.launchOperationId ?? null,
			currentLaunchOperationId: currentSummary?.launchOperationId ?? null,
		});
		if (
			entry.active &&
			(entry.suppressAutoRestartOnExit || entry.launchMonitor?.identityOutcome?.status === "identity_mismatch")
		) {
			sessionLog.warn("task session start requested while previous session is still exiting", {
				taskId: request.taskId,
				agentId: request.agentId,
				currentState: currentSummary?.state ?? null,
				currentReviewReason: currentSummary?.reviewReason ?? null,
				currentPid: currentSummary?.pid ?? entry.active.session.pid,
				resumeConversation: request.resumeConversation ?? false,
				awaitReview: request.awaitReview ?? false,
			});
			throw new Error("Task session is still shutting down. Wait a moment and try again.");
		}
		if (
			entry.active &&
			currentSummary &&
			(currentSummary.state === "running" || currentSummary.state === "awaiting_review")
		) {
			if (request.launchOperationId && entry.active.launchOperationId !== request.launchOperationId) {
				throw new Error("A different task session is already active.");
			}
			sessionLog.debug("startTaskSession short-circuit — existing active session reused", {
				taskId: request.taskId,
				currentState: currentSummary.state,
				currentPid: currentSummary.pid,
			});
			// Reuse transfers recovery ownership, not the PTY's exact identity fence
			// or its original launch configuration. Only replacement retires those.
			const sessionInstanceId = entry.active.sessionInstanceId;
			const summary = startupRecoveryToken ? currentSummary : this.engageTaskSession(entry, currentSummary);
			return {
				summary: summary ?? currentSummary,
				sessionInstanceId,
				startedNewSession: false,
			};
		}

		if (!startupRecoveryToken) this.acknowledgeStartupRecovery(request.taskId, currentSummary);
		const restartRequest = cloneStartTaskSessionRequest(request);
		restartRequest.startupRecoveryToken = undefined;
		restartRequest.startupRecoveryShutdown = undefined;
		restartRequest.resumeSemanticState = undefined;
		restartRequest.startupRecoverySemanticStateUncertain = undefined;
		restartRequest.startupRecoveryWarningMessage = undefined;
		entry.restartRequest = { kind: "task", request: restartRequest };
		teardownActiveSession(entry);

		const spawned = await spawnTaskSession(entry, request, {
			getSummary: (id) => this.store.getSummary(id),
			updateStore: (id, patch) => this.store.update(id, patch),
			ensureEntry: (id) => this.store.ensureEntry(id),
			onOutput: (e, taskId, chunk) => this.onTaskOutput(e, taskId, chunk),
			onExit: (req, event, session) => this.handleTaskSessionExit(req, event, session),
			isLaunchAllowed: () =>
				!this.shuttingDown &&
				this.lifecycleGeneration === lifecycleGeneration &&
				!request.startupRecoveryShutdown?.aborted &&
				(!startupRecoveryToken || entry.pendingStartupRecoveryToken === startupRecoveryToken),
		});
		this.transitions.trackInitialWorkConfirmation(entry, spawned.sessionInstanceId);
		return {
			summary: this.store.getSummary(request.taskId) ?? spawned.summary,
			sessionInstanceId: spawned.sessionInstanceId,
			startedNewSession: true,
		};
	}

	async startShellSession(request: StartShellSessionRequest): Promise<RuntimeTaskSessionSummary> {
		if (this.shuttingDown) throw new TaskSessionStartCancelledError();
		const existing = this.inFlightShellStarts.get(request.taskId);
		if (existing) {
			if (existing.taskCreatedAt !== request.taskCreatedAt) throw new Error("The task terminal generation changed.");
			return await existing.promise;
		}

		const frozenRequest = cloneStartShellSessionRequest(request);
		const generation = this.lifecycleGeneration;
		// Own the launch before spawning or awaiting process-custody registration.
		const start: { cancelled: boolean; taskCreatedAt?: number; promise: Promise<RuntimeTaskSessionSummary> } = {
			cancelled: false,
			taskCreatedAt: frozenRequest.taskCreatedAt,
			promise: Promise.resolve().then(() =>
				this.startShellSessionOnce(
					frozenRequest,
					() => !start.cancelled && !this.shuttingDown && this.lifecycleGeneration === generation,
				),
			),
		};
		this.inFlightShellStarts.set(request.taskId, start);
		try {
			return await start.promise;
		} finally {
			if (this.inFlightShellStarts.get(request.taskId) === start) this.inFlightShellStarts.delete(request.taskId);
		}
	}

	private async startShellSessionOnce(
		request: StartShellSessionRequest,
		isLaunchAllowed: () => boolean,
	): Promise<RuntimeTaskSessionSummary> {
		if (!isLaunchAllowed()) throw new TaskSessionStartCancelledError();
		const entry = this.ensureProcessEntry(request.taskId);
		if (entry.restartRequest?.kind === "task" || this.inFlightTaskStarts.has(request.taskId)) {
			throw new Error("An agent session already owns this terminal identity.");
		}
		const currentSummary = this.store.getSummary(request.taskId);
		const workspace = parseRuntimeTaskWorkspaceTerminalId(request.taskId);
		const command = workspace?.kind === "command";
		if (command && request.expectedExitedSessionInstanceId) {
			throw new Error("Saved commands do not restart automatically.");
		}
		if (
			request.taskCreatedAt !== undefined &&
			(entry.active || request.expectedExitedSessionInstanceId) &&
			currentSummary?.taskCreatedAt !== request.taskCreatedAt
		) {
			throw new Error("The task terminal generation changed.");
		}
		if (
			request.expectedExitedSessionInstanceId &&
			(entry.active ||
				entry.restartRequest?.kind !== "shell" ||
				entry.suppressAutoRestartOnExit ||
				currentSummary?.sessionInstanceId !== request.expectedExitedSessionInstanceId ||
				currentSummary.pid !== null ||
				currentSummary.state !== "idle" ||
				currentSummary.reviewReason !== null ||
				currentSummary.exitCode === 0)
		) {
			return currentSummary ?? this.store.ensureEntry(request.taskId);
		}
		if (entry.workspaceProcessStop || (entry.active && entry.suppressAutoRestartOnExit)) {
			throw new Error("Shell session is still shutting down. Stop it again before starting another one.");
		}
		if (entry.active && currentSummary?.state === "running") return currentSummary;
		if (entry.active && isTaskWorkspaceTerminal(request.taskId)) {
			throw new Error("The previous workspace terminal has not exited. Stop it before starting another one.");
		}

		// Keep shell classification for cleanup and reconciliation, but never retain
		// a one-shot command line or its private preview token as restart intent.
		entry.restartRequest = {
			kind: "shell",
			request: command
				? { taskId: request.taskId, cwd: request.cwd, binary: request.binary }
				: { ...request, expectedExitedSessionInstanceId: undefined },
		};
		entry.suppressAutoRestartOnExit = false;
		teardownActiveSession(entry);
		entry.pendingSessionStart = true;
		entry.pendingSessionStartSince = Date.now();
		try {
			return await spawnShellSession(entry, request, {
				updateStore: (id, patch) => this.store.update(id, patch),
				ensureEntry: (id) => this.store.ensureEntry(id),
				isLaunchAllowed,
			});
		} finally {
			entry.pendingSessionStart = false;
			entry.pendingSessionStartSince = null;
		}
	}

	recoverStaleSession(taskId: string): RuntimeTaskSessionSummary | null {
		return recoverStaleSession(taskId, {
			getEntry: (id) => this.entries.get(id),
			getSummary: (id) => this.store.getSummary(id),
			recoverStaleSession: (id) => this.store.recoverStaleSession(id),
			startTaskSession: (request) => this.startTaskSession(request),
			updateStore: (id, patch) => this.store.update(id, patch),
			applyTransitionEvent: (entry, event) => this.transitions.applyTransitionEvent(entry, event),
		});
	}

	failTargetedResumeIdentity(
		taskId: string,
		sessionInstanceId: string,
		warningMessage: string,
	): RuntimeTaskSessionSummary | null {
		const entry = this.entries.get(taskId);
		if (!entry?.active || entry.active.sessionInstanceId !== sessionInstanceId) {
			return this.store.getSummary(taskId);
		}

		// A replacement process that opened another provider conversation cannot
		// remain writable. Preserve the typed recovery error, discard automatic
		// restart ownership, and stop only the exact launch that reported the
		// mismatched identity.
		markTaskSessionLaunchCancelled(entry.launchMonitor);
		entry.restartRequest = null;
		entry.suppressAutoRestartOnExit = true;
		const result = this.transitions.applyTransitionEvent(entry, {
			type: "resume.failed",
			clearResumeSessionId: true,
			warningMessage,
		});
		// Exit owns launch-resource cleanup: Pi may still be reading its prompt
		// file when a stop is requested, especially on Windows.
		stopWorkspaceTrustTimers(entry.active);
		clearInterruptRecoveryTimer(entry.active);
		entry.active.session.stop({ interrupted: true });
		return result?.summary ?? this.store.getSummary(taskId);
	}

	stopTaskSession(taskId: string, options?: { preserveStartupRecovery?: boolean }): RuntimeTaskSessionSummary | null {
		const summary = this.requestStop(taskId, options);
		const entry = this.entries.get(taskId);
		if (entry?.workspaceProcessStop) {
			void this.stopWorkspaceProcesses(entry, entry.workspaceProcessStop, WORKSPACE_PROCESS_STOP_TIMEOUT_MS);
		}
		return summary;
	}

	private requestStop(
		taskId: string,
		options?: { preserveStartupRecovery?: boolean },
	): RuntimeTaskSessionSummary | null {
		const pendingShellStart = this.inFlightShellStarts.get(taskId);
		if (pendingShellStart) pendingShellStart.cancelled = true;
		const entry = this.entries.get(taskId);
		// Explicit Stop/Trash owns the task even in the processless gap between
		// attempts. A coordinator stop only retires the rejected PTY, not the wait.
		const explicitStop = !options?.preserveStartupRecovery;
		const recovering = Boolean(entry?.pendingStartupRecoveryToken);
		if (explicitStop) {
			if (recovering && entry?.restartRequest?.kind === "task") entry.restartRequest = null;
			this.acknowledgeStartupRecovery(taskId);
		}
		markTaskSessionLaunchCancelled(entry?.launchMonitor ?? null);
		if (entry?.active && entry.workspaceProcessStop) return this.store.getSummary(taskId);
		const stopResult =
			entry && explicitStop && (entry.active || recovering)
				? this.transitions.applyTransitionEvent(entry, { type: "user.stop" })
				: null;
		if (!entry?.active) {
			if (stopResult) return stopResult.summary;
			if (entry?.restartRequest?.kind === "shell") {
				entry.suppressAutoRestartOnExit = true;
				// Prevent legacy viewer recovery without rewriting a recorded workspace result.
				if (!isTaskWorkspaceTerminal(taskId)) {
					return this.store.update(taskId, { state: "awaiting_review", reviewReason: "interrupted" });
				}
			}
			sessionLog.debug("stopTaskSession no-op — no active session", {
				taskId,
				hasEntry: Boolean(entry),
			});
			return this.store.getSummary(taskId);
		}
		sessionLog.debug("stopTaskSession invoked", {
			taskId,
			pid: entry.active.session.pid,
		});
		entry.suppressAutoRestartOnExit = true;
		// Keep launch resources until the exact process actually exits. A signal
		// request is not proof that native startup has stopped reading them.
		stopWorkspaceTrustTimers(entry.active);
		clearInterruptRecoveryTimer(entry.active);
		if (isTaskWorkspaceTerminal(taskId)) {
			this.prepareWorkspaceProcessStop(entry, entry.active);
		} else {
			entry.active.session.stop({ interrupted: true });
		}
		return stopResult?.summary ?? this.store.getSummary(taskId);
	}

	private prepareWorkspaceProcessStop(entry: ProcessEntry, active: NonNullable<ProcessEntry["active"]>): void {
		entry.workspaceProcessStop ??= createWorkspaceProcessStop(active.session, active.sessionInstanceId);
		// node-pty's asynchronous Windows console sweep and POSIX group signals
		// would bypass the process forest and can orphan children before capture.
		active.session.stop({ interrupted: true, signalProcess: false });
	}

	private async stopWorkspaceProcesses(
		entry: ProcessEntry,
		stop: WorkspaceProcessStop,
		timeoutMs: number,
	): Promise<StopTaskSessionResult> {
		const startedAt = Date.now();
		let error: string | undefined;
		let outcome: StopTaskSessionResult["outcome"] = "timed_out";
		try {
			const result = await waitBeforeDeadline(stop.stop(timeoutMs), timeoutMs);
			if (result?.outcome === "exited") {
				// Keep the exact launch fenced until the native callback has also
				// finalized the summary and released its viewer-facing resources.
				const didExit =
					entry.active?.sessionInstanceId !== stop.sessionInstanceId ||
					(await this.waitForActivePtyExit(entry, Math.max(0, timeoutMs - (Date.now() - startedAt))));
				if (didExit) {
					if (entry.workspaceProcessStop === stop) entry.workspaceProcessStop = null;
					outcome = "exited";
				}
			} else if (result) {
				({ outcome, error } = result);
			}
		} catch {
			outcome = "failed";
			error = "Could not confirm that the workspace terminal and its child processes stopped.";
		}
		if (outcome === "timed_out")
			error ??= "The workspace terminal or its child processes did not exit before the timeout.";
		return {
			summary: this.store.getSummary(entry.taskId),
			requestedSessionInstanceId: stop.sessionInstanceId,
			didExit: outcome === "exited",
			outcome,
			...(error ? { error } : {}),
		};
	}

	private async waitForActivePtyExit(entry: ProcessEntry, timeoutMs: number): Promise<boolean> {
		let resolveExit: (() => void) | undefined;
		const exit = new Promise<true>((resolve) => {
			resolveExit = () => resolve(true);
			entry.pendingExitResolvers.push(resolveExit);
		});
		try {
			return (await waitBeforeDeadline(exit, timeoutMs)) === true;
		} finally {
			entry.pendingExitResolvers = entry.pendingExitResolvers.filter((candidate) => candidate !== resolveExit);
		}
	}

	async stopTaskSessionAndWaitForExit(
		taskId: string,
		timeoutMs = isTaskWorkspaceTerminal(taskId) ? WORKSPACE_PROCESS_STOP_TIMEOUT_MS : 3_000,
		requestedSessionInstanceId?: string,
		options?: { preserveStartupRecovery?: boolean },
	): Promise<StopTaskSessionResult> {
		const pendingShellStart = this.inFlightShellStarts.get(taskId);
		if (pendingShellStart) {
			if (
				requestedSessionInstanceId &&
				this.entries.get(taskId)?.active?.sessionInstanceId !== requestedSessionInstanceId
			) {
				return {
					summary: this.store.getSummary(taskId),
					requestedSessionInstanceId,
					didExit: false,
					outcome: "failed",
					error: "The requested session was replaced before it could be stopped.",
				};
			}
			const startedAt = Date.now();
			const settled = await new Promise<boolean>((resolve) => {
				const timer = setTimeout(() => resolve(false), timeoutMs);
				void pendingShellStart.promise.then(
					() => {
						clearTimeout(timer);
						resolve(true);
					},
					() => {
						clearTimeout(timer);
						resolve(true);
					},
				);
			});
			if (!settled) {
				// Only an untargeted stop may cancel a pending legacy shell. Workspace stops
				// must wait for registration so they can account for the whole process tree.
				if (!requestedSessionInstanceId && !isTaskWorkspaceTerminal(taskId)) pendingShellStart.cancelled = true;
				return {
					summary: this.store.getSummary(taskId),
					requestedSessionInstanceId: requestedSessionInstanceId ?? null,
					didExit: false,
					outcome: "timed_out",
					error: "Shell session launch did not settle before the stop timeout.",
				};
			}
			timeoutMs = Math.max(0, timeoutMs - (Date.now() - startedAt));
		}
		const entry = this.entries.get(taskId);
		const workspaceSessionInstanceId =
			entry?.workspaceProcessStop?.sessionInstanceId ?? entry?.active?.sessionInstanceId;
		if (
			entry &&
			workspaceSessionInstanceId &&
			isTaskWorkspaceTerminal(taskId) &&
			(!requestedSessionInstanceId || requestedSessionInstanceId === workspaceSessionInstanceId)
		) {
			this.requestStop(taskId, options);
			if (entry.workspaceProcessStop)
				return await this.stopWorkspaceProcesses(entry, entry.workspaceProcessStop, timeoutMs);
		}
		if (!entry?.active) {
			if (entry?.pendingSessionStart) {
				return {
					summary: this.store.getSummary(taskId),
					requestedSessionInstanceId: requestedSessionInstanceId ?? null,
					didExit: false,
					outcome: "timed_out",
					error: "The task launch has not settled, so its process exit cannot be confirmed.",
				};
			}
			const summary = this.store.getSummary(taskId);
			if (requestedSessionInstanceId && summary?.sessionInstanceId !== requestedSessionInstanceId) {
				return {
					summary,
					requestedSessionInstanceId,
					didExit: false,
					outcome: "failed",
					error: "The requested session was replaced before it could be stopped.",
				};
			}
			sessionLog.debug("stopTaskSessionAndWaitForExit no-op — no active entry", {
				taskId,
				hasEntry: Boolean(entry),
			});
			return {
				// A queued startup resume owns a token even before a PTY exists.
				summary: this.stopTaskSession(taskId, options),
				requestedSessionInstanceId: requestedSessionInstanceId ?? null,
				didExit: true,
				outcome: "not_running",
			};
		}
		if (requestedSessionInstanceId && entry.active.sessionInstanceId !== requestedSessionInstanceId) {
			const message = "The requested task session was replaced before it could be stopped.";
			sessionLog.warn("task session stop rejected for stale session instance", {
				taskId,
				requestedSessionInstanceId,
				activeSessionInstanceId: entry.active.sessionInstanceId,
				currentPid: entry.active.session.pid,
			});
			return {
				summary: this.store.getSummary(taskId),
				requestedSessionInstanceId,
				didExit: false,
				outcome: "failed",
				error: message,
			};
		}
		const stoppedSessionInstanceId = entry.active.sessionInstanceId;
		sessionLog.debug("stopTaskSessionAndWaitForExit starting", {
			taskId,
			timeoutMs,
			existingResolverCount: entry.pendingExitResolvers.length,
			currentPid: entry.active.session.pid,
			sessionInstanceId: stoppedSessionInstanceId,
		});
		const exitConfirmation = this.waitForActivePtyExit(entry, timeoutMs);
		this.stopTaskSession(taskId, options);
		const didExit = await exitConfirmation;
		if (!didExit) {
			const latestSummary = this.store.getSummary(taskId);
			sessionLog.warn("task session did not exit before timeout", {
				taskId,
				timeoutMs,
				currentState: latestSummary?.state ?? null,
				currentReviewReason: latestSummary?.reviewReason ?? null,
				currentPid: latestSummary?.pid ?? null,
			});
		} else {
			sessionLog.debug("stopTaskSessionAndWaitForExit observed clean exit", { taskId });
		}
		return {
			summary: this.store.getSummary(taskId),
			requestedSessionInstanceId: requestedSessionInstanceId ?? stoppedSessionInstanceId,
			didExit,
			outcome: didExit ? "exited" : "timed_out",
			...(didExit ? {} : { error: "Task session did not exit before the timeout." }),
		};
	}

	markInterruptedAndStopAll(options?: { signalProcesses?: boolean }): RuntimeTaskSessionSummary[] {
		this.shuttingDown = true;
		this.lifecycleGeneration += 1;
		// The store preserves durable review semantics while clearing process
		// ownership; the historical method name remains for compatibility with
		// the shutdown coordinator boundary.
		const activeTaskIds: string[] = [];
		const forceInterruptedTaskIds = new Set<string>();
		const stoppingTaskIds = new Set<string>();
		const activeEntries: Array<{
			entry: ProcessEntry;
			active: NonNullable<ProcessEntry["active"]>;
		}> = [];
		for (const entry of this.entries.values()) {
			entry.pendingStartupRecoveryToken = null;
			markTaskSessionLaunchCancelled(entry.launchMonitor);
			if (!entry.active) {
				if (entry.pendingTaskPty) {
					// Cancelled handoffs own a native root but never superseded the saved chat.
					entry.pendingTaskPty.session.stop({
						interrupted: true,
						...(options?.signalProcesses === false ? { signalProcess: false } : {}),
					});
					continue;
				}
				if (entry.workspaceProcessStop) {
					if (options?.signalProcesses !== false) {
						void this.stopWorkspaceProcesses(
							entry,
							entry.workspaceProcessStop,
							WORKSPACE_PROCESS_STOP_TIMEOUT_MS,
						);
					}
					continue; // Preserve the exact exit summary, but keep process evidence for retries.
				}
				if (
					entry.pendingSessionStart ||
					entry.pendingAutoRestart ||
					this.inFlightTaskStarts.has(entry.taskId) ||
					this.inFlightShellStarts.has(entry.taskId)
				) {
					activeTaskIds.push(entry.taskId);
					if (entry.pendingAutoRestart) {
						forceInterruptedTaskIds.add(entry.taskId);
					}
				}
				continue;
			}
			activeTaskIds.push(entry.taskId);
			// A prior explicit stop can still be awaiting its PTY exit callback.
			if (entry.active.session.wasInterrupted()) stoppingTaskIds.add(entry.taskId);
			// Shutdown is a terminal lifecycle boundary. Establish it before
			// signalling the PTY because node-pty may report exit immediately;
			// otherwise the exit path can classify a running task as a crash and
			// launch a replacement process while shutdown persistence is running.
			entry.suppressAutoRestartOnExit = true;
			activeEntries.push({ entry, active: entry.active });
		}

		const interrupted = this.store.markAllInterrupted(activeTaskIds, { forceInterruptedTaskIds, stoppingTaskIds });
		for (const { entry, active } of activeEntries) {
			// A coincident natural exit may already have finalized this exact PTY.
			if (entry.active !== active) {
				continue;
			}
			stopWorkspaceTrustTimers(active);
			clearInterruptRecoveryTimer(active);
			if (options?.signalProcesses !== false && isTaskWorkspaceTerminal(entry.taskId)) {
				this.prepareWorkspaceProcessStop(entry, active);
				if (entry.workspaceProcessStop) {
					void this.stopWorkspaceProcesses(entry, entry.workspaceProcessStop, WORKSPACE_PROCESS_STOP_TIMEOUT_MS);
				}
			} else {
				active.session.stop({
					interrupted: true,
					...(options?.signalProcesses === false ? { signalProcess: false } : {}),
				});
			}
		}
		return interrupted;
	}

	async waitForShutdownQuiescence(): Promise<void> {
		const pending = new Set<Promise<unknown>>();
		for (const start of [...this.inFlightTaskStarts.values(), ...this.inFlightShellStarts.values()]) {
			pending.add(start.promise);
		}
		for (const entry of this.entries.values()) {
			if (entry.pendingAutoRestart) {
				pending.add(entry.pendingAutoRestart);
			}
		}
		await Promise.allSettled(pending);
	}

	private handleTaskSessionExit(
		request: StartTaskSessionRequest,
		event: { exitCode: number | null },
		session: PtySession,
	): void {
		handleTaskSessionExit(request, event, session, {
			getEntry: (id) => this.entries.get(id),
			getSummary: (id) => this.store.getSummary(id),
			updateStore: (id, patch) => this.store.update(id, patch),
			startTaskSession: (nextRequest) => this.startTaskSession(nextRequest),
			applyTransitionEvent: (entry, nextEvent) => this.transitions.applyTransitionEvent(entry, nextEvent),
			onInterruptRecoveryApplied: this.onInterruptRecoveryApplied,
		});
	}
}
