// PTY-backed runtime composition root for task sessions and the project shell
// terminal. It wires process lifecycle, terminal protocol filtering, and
// summary updates for command-driven agents such as Claude Code, Codex, and
// shell sessions.
//
// Responsibility groups are extracted into focused modules:
//   session-manager-types.ts       — shared types, helpers, factories
//   session-lifecycle-controller.ts — task/shell lifecycle policy orchestration
//   session-lifecycle.ts           — task/shell spawn, exit handling, stale recovery primitives
//   session-transition-controller.ts — transition side effects + summary fanout
//   session-output-pipeline.ts     — PTY output processing pipeline
//   session-input-pipeline.ts      — user input routing pipeline
//   session-workspace-trust.ts     — workspace trust auto-confirm
//   session-interrupt-recovery.ts  — interrupt detection and recovery
//   session-auto-restart.ts        — auto-restart after unexpected exit
//   session-reconciliation-sweep.ts — periodic task session/process drift sweep
import { randomUUID } from "node:crypto";

import type {
	DiagnosticCaptureScope,
	RuntimeHookIngestRequest,
	RuntimeHookMetadata,
	RuntimeTaskSessionSummary,
} from "../core";
import {
	getRuntimeDetailTerminalTaskId,
	getRuntimeTerminalResourceTaskId,
	normalizeDiagnosticErrorClass,
	parseRuntimeTaskWorkspaceTerminalId,
} from "../core";
import type { RuntimeDiagnostics } from "../diagnostics";
import {
	commitHookEventOrder,
	correlateClaudePermissionToolUseId,
	correlateCodexPermissionToolUseId,
	createHookEventOrderState,
	createProviderHookOrderObservation,
	evaluateHookEventOrder,
	getSubagentPermissionToolUseCandidates,
	type HookEventOrderDecision,
	restoreHookEventOrderState,
} from "./hook-event-order";
import { getStoredResumeFailedWarning, STORED_CODEX_RESUME_FAILED_WARNING } from "./resume-failure";
import {
	isExplicitUserSubmission,
	isImmediateInteractionSubmission,
	processSessionInput,
} from "./session-input-pipeline";
import { INTERRUPT_RECOVERY_DELAY_MS, type InterruptSignal } from "./session-interrupt-recovery";
import {
	isTaskSessionLaunchEligibleForHandoff,
	markTaskSessionLaunchReady,
	type TaskSessionLaunchReadinessOutcome,
	waitForTaskSessionLaunchReadiness,
} from "./session-launch-readiness";
import { SessionLifecycleController, type TaskSessionStartWithReadinessResult } from "./session-lifecycle-controller";
import {
	createProcessEntry,
	hasLiveOutputListener,
	type NativeTaskSessionProcessIdentity,
	type ProcessEntry,
	type StartShellSessionRequest,
	type StartTaskSessionRequest,
	type StopTaskSessionResult,
	TaskSessionStartCancelledError,
} from "./session-manager-types";
import { disableOutputOscIntercept, processTaskSessionOutput } from "./session-output-pipeline";
import { createReconciliationTimer, type ReconciliationTimer } from "./session-reconciliation-sweep";
import type { StartupRecoveryReviewState } from "./session-startup-recovery-policy";
import type { SessionTransitionEvent, SessionTransitionResult } from "./session-state-machine";
import type { SessionSummaryStore } from "./session-summary-store";
import { SessionTransitionController } from "./session-transition-controller";
import type {
	TerminalSessionInputOptions,
	TerminalSessionListener,
	TerminalSessionService,
} from "./terminal-session-service";

export type { StartShellSessionRequest, StartTaskSessionRequest };

const MAX_ACTIVE_WORKSPACE_TERMINALS_PER_TASK = 16;
const MAX_RETAINED_WORKSPACE_TERMINALS_PER_TASK = 32;

export interface TerminalSessionManagerOptions {
	projectId?: string;
	diagnostics?: RuntimeDiagnostics;
}

export interface TerminalSessionManagerDiagnosticSnapshot {
	projectId: string | null;
	sessions: Array<{
		projectId: string | null;
		taskId: string;
		sessionInstanceId: string | null;
		hasSummary: boolean;
		hasProcessEntry: boolean;
		hasActiveProcess: boolean;
		state: RuntimeTaskSessionSummary["state"];
		reviewReason: RuntimeTaskSessionSummary["reviewReason"];
		agentId: RuntimeTaskSessionSummary["agentId"];
		pid: number | null;
		pidAlive: boolean | null;
		pendingSessionStart: boolean;
		pendingSince: number | null;
		exiting: boolean;
		suppressAutoRestartOnExit: boolean;
		autoRestartCount: number;
		listenerCount: number;
		hookCount: number;
		hookOrderingActive: boolean;
		hasResumeSessionId: boolean;
		startupRecoveryRequired: boolean;
		hasLaunchPath: boolean;
		mirror: ReturnType<NonNullable<ProcessEntry["terminalStateMirror"]>["getDiagnosticSnapshot"]> | null;
	}>;
}

interface ObservedSessionSummary {
	summary: RuntimeTaskSessionSummary;
	sessionInstanceId: string | null;
}

function isProcessAliveForDiagnostics(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return typeof error === "object" && error !== null && "code" in error && error.code === "EPERM";
	}
}

function countSubagentInteractions(summary: RuntimeTaskSessionSummary | null): {
	waiting: number;
	responseSubmitted: number;
} {
	const interactions = summary?.subagentInteractions ?? [];
	return {
		waiting: interactions.filter((interaction) => interaction.status === "waiting").length,
		responseSubmitted: interactions.filter((interaction) => interaction.status === "response_submitted").length,
	};
}

export class TerminalSessionManager implements TerminalSessionService {
	readonly store: SessionSummaryStore;
	private readonly entries = new Map<string, ProcessEntry>();
	private readonly transitions: SessionTransitionController;
	private readonly lifecycle: SessionLifecycleController;
	private readonly reconciliation: ReconciliationTimer;
	private readonly projectId: string | null;
	private readonly diagnostics: RuntimeDiagnostics | null;
	private readonly previousSummaries = new Map<string, ObservedSessionSummary>();
	private runLaunchOperation: <T>(operation: () => Promise<T>) => Promise<T> = (operation) => operation();
	private readonly pendingLaunchAdmissions = new Map<() => void, string>();
	private launchAdmissionClosed = false;
	private projectLaunchSuspensions = 0;

	constructor(store: SessionSummaryStore, options: TerminalSessionManagerOptions = {}) {
		this.store = store;
		this.projectId = options.projectId ?? null;
		this.diagnostics = options.diagnostics ?? null;
		this.transitions = new SessionTransitionController(this.store, this.entries);
		this.store.onChange((summary) => {
			this.observeSummaryChange(summary);
			this.transitions.broadcastSummary(summary);
		});
		this.lifecycle = new SessionLifecycleController({
			store: this.store,
			entries: this.entries,
			transitions: this.transitions,
			ensureProcessEntry: (taskId) => this.ensureProcessEntry(taskId),
			startTaskSession: (request) => this.startTaskSession(request),
			onTaskOutput: (entry, taskId, chunk) => this.handleTaskSessionOutput(entry, taskId, chunk),
			onInterruptRecoveryApplied: (taskId, signal, result, sessionInstanceId) =>
				this.recordInterruptRecoveryApplied(taskId, signal, result, sessionInstanceId),
		});
		this.reconciliation = createReconciliationTimer({
			entries: this.entries,
			store: this.store,
			applyTransitionEvent: (entry, event) => this.transitions.applyTransitionEvent(entry, event),
			recoverMissingLaunchPath: (entry, warningMessage) => {
				if (getRuntimeTerminalResourceTaskId(entry.taskId) === entry.taskId) {
					return this.transitions.recoverMissingLaunchPath(entry, warningMessage);
				}
				this.lifecycle.stopTaskSession(entry.taskId);
				return this.store.update(entry.taskId, { warningMessage });
			},
		});
	}

	hydrateFromRecord(record: Record<string, RuntimeTaskSessionSummary>): void {
		for (const [taskId, summary] of Object.entries(record)) {
			if (summary.sessionInstanceId) {
				const entry = this.ensureProcessEntry(taskId);
				entry.hookEventOrder = restoreHookEventOrderState({
					sessionInstanceId: summary.sessionInstanceId,
					observations: summary.recentProviderHookOrderObservations,
					providerSessionId: summary.agentId === "codex" ? summary.resumeSessionId : null,
					recentDeliveryIds: summary.recentProviderHookDeliveryIds,
					outstandingInteraction: summary.outstandingInteraction,
					localForegroundInterrupt: summary.localForegroundInterrupt,
				});
				entry.providerHookReplayBoundary = {
					context: "startup",
					sessionInstanceId: summary.sessionInstanceId,
					legacyOccurredAtFloor:
						summary.recentProviderHookOrderObservations.length === 0 ? summary.lastProviderHookOccurredAt : null,
					recentDeliveryIds: new Set(summary.recentProviderHookDeliveryIds),
					closedAt: null,
				};
			}
		}
		const corrections = this.lifecycle.hydrateFromRecord(record);
		for (const correction of corrections) {
			this.record(
				"session.persisted_state_reconciled",
				{
					action: correction.action,
					previousState: correction.previousState,
					previousReviewReason: correction.previousReviewReason,
					hadPersistedPid: correction.hadPersistedPid,
					requiresStartupRecovery: correction.requiresStartupRecovery,
				},
				correction.taskId,
				{ level: "warn" },
			);
		}
		for (const summary of this.store.listSummaries()) {
			this.previousSummaries.set(summary.taskId, {
				summary,
				sessionInstanceId: this.entries.get(summary.taskId)?.launchMonitor?.sessionInstanceId ?? null,
			});
		}
	}

	attach(taskId: string, listener: TerminalSessionListener): (() => void) | null {
		const entry = this.ensureProcessEntry(taskId);

		const summary = this.store.getSummary(taskId);
		if (summary) {
			listener.onState?.(summary);
		}
		if (entry.active && listener.onOutput) {
			disableOutputOscIntercept(entry);
		}

		const listenerId = entry.listenerIdCounter;
		entry.listenerIdCounter += 1;
		entry.listeners.set(listenerId, listener);

		if (listener.onOutput) {
			entry.terminalStateMirror?.setBatching(false);
		}

		return () => {
			entry.listeners.delete(listenerId);
			if (listener.onOutput && !hasLiveOutputListener(entry)) {
				entry.terminalStateMirror?.setBatching(true);
			}
		};
	}

	async getRestoreSnapshot(taskId: string) {
		const entry = this.entries.get(taskId);
		if (!entry?.terminalStateMirror) {
			return null;
		}
		return await entry.terminalStateMirror.getSnapshot();
	}

	async startTaskSession(request: StartTaskSessionRequest): Promise<RuntimeTaskSessionSummary> {
		return (await this.startTaskSessionWithReadiness(request)).summary;
	}

	/** The registry supplies project admission and revalidates this manager's location after waiting. */
	setLaunchOperationRunner(runner: <T>(operation: () => Promise<T>) => Promise<T>): void {
		this.runLaunchOperation = runner;
	}

	async startTaskSessionWithReadiness(request: StartTaskSessionRequest): Promise<TaskSessionStartWithReadinessResult> {
		return this.admitSessionLaunch(request.taskId, () => this.startAdmittedTaskSession(request));
	}

	private canAdmitSessionLaunch(): boolean {
		return !this.launchAdmissionClosed && this.projectLaunchSuspensions === 0;
	}

	private async admitSessionLaunch<T>(taskId: string, operation: () => Promise<T>): Promise<T> {
		if (!this.canAdmitSessionLaunch()) throw new TaskSessionStartCancelledError();
		let cancel!: () => void;
		const cancelled = new Promise<never>((_resolve, reject) => {
			cancel = () => reject(new TaskSessionStartCancelledError());
			this.pendingLaunchAdmissions.set(cancel, taskId);
		});
		try {
			const launch = this.runLaunchOperation(() => {
				this.pendingLaunchAdmissions.delete(cancel);
				if (!this.canAdmitSessionLaunch()) throw new TaskSessionStartCancelledError();
				return operation();
			});
			return await Promise.race([launch, cancelled]);
		} finally {
			this.pendingLaunchAdmissions.delete(cancel);
		}
	}

	private async startAdmittedTaskSession(
		request: StartTaskSessionRequest,
	): Promise<TaskSessionStartWithReadinessResult> {
		const operationId = randomUUID();
		this.record(
			"session.start_requested",
			{
				agentId: request.agentId,
				resumeRequested: request.resumeConversation === true,
				hasTargetResumeId: Boolean(request.resumeSessionId),
				startupRecovery: Boolean(request.startupRecoveryToken),
			},
			request.taskId,
			{ operationId },
		);
		try {
			const result = await this.lifecycle.startTaskSessionWithReadiness(request);
			// An identity hook may beat native process registration. A mismatch is
			// actionable only once the exact PTY has been handed to the manager.
			const entry = this.entries.get(request.taskId);
			const failed =
				entry && result.startedNewSession && entry.active?.sessionInstanceId === result.sessionInstanceId
					? this.stopMismatchedResume(entry)
					: null;
			this.record(
				"session.launch_prepared",
				{
					startedNewSession: result.startedNewSession,
					agentId: request.agentId,
				},
				request.taskId,
				{ operationId, sessionInstanceId: result.sessionInstanceId ?? undefined },
			);
			return failed ? { ...result, summary: failed } : result;
		} catch (error) {
			this.record(
				"session.start_rejected",
				{ errorClass: error instanceof Error ? normalizeDiagnosticErrorClass(error.name) : "UnknownError" },
				request.taskId,
				{ operationId, level: "warn" },
			);
			throw error;
		}
	}

	async startShellSession(request: StartShellSessionRequest): Promise<RuntimeTaskSessionSummary> {
		return this.admitSessionLaunch(request.taskId, () => {
			const workspace = parseRuntimeTaskWorkspaceTerminalId(request.taskId);
			if (workspace) this.reserveWorkspaceTerminalSlot(workspace.taskId, request.taskId);
			return this.lifecycle.startShellSession(request);
		});
	}

	private reserveWorkspaceTerminalSlot(parentId: string, terminalId: string): void {
		if (this.hasTaskSessionLifecycleActivity(terminalId)) return;
		const ids = this.lifecycle.listTaskWorkspaceTerminalIds(parentId);
		if (
			ids.filter((id) => this.hasTaskSessionLifecycleActivity(id)).length >= MAX_ACTIVE_WORKSPACE_TERMINALS_PER_TASK
		) {
			throw new Error("This task already has 16 active workspace terminals. Stop one before starting another.");
		}
		if (ids.length < MAX_RETAINED_WORKSPACE_TERMINALS_PER_TASK || ids.includes(terminalId)) return;
		const evictable = ids.find(
			(id) => !this.hasTaskSessionLifecycleActivity(id) && !this.entries.get(id)?.listeners.size,
		);
		if (!evictable) throw new Error("Close a stopped workspace terminal before starting another.");
		this.lifecycle.forgetStoppedWorkspaceTerminal(evictable);
		this.previousSummaries.delete(evictable);
	}

	recoverStaleSession(taskId: string): RuntimeTaskSessionSummary | null {
		return this.lifecycle.recoverStaleSession(taskId);
	}

	/**
	 * A state-changing hook can beat the PTY's process-ownership handoff. Keep
	 * reliable delivery pending until the exact launch is active instead of
	 * acknowledging an unconfirmed no-op that the hook outbox would then erase.
	 */
	shouldDeferProviderHookUntilLaunchHandoff(taskId: string, input: RuntimeHookIngestRequest): boolean {
		if (input.event === "activity") return false;
		const entry = this.entries.get(taskId);
		const restartRequest = entry?.restartRequest;
		const sessionInstanceId = input.metadata?.sessionInstanceId?.trim() || null;
		const source = input.metadata?.source?.trim().toLowerCase() || null;
		return Boolean(
			entry?.pendingSessionStart &&
				!entry.active &&
				sessionInstanceId &&
				entry.launchMonitor?.sessionInstanceId === sessionInstanceId &&
				restartRequest?.kind === "task" &&
				restartRequest.request.agentId === source,
		);
	}

	/** Applies one native provider event through the canonical session reducer. */
	applyProviderHook(
		taskId: string,
		input: RuntimeHookIngestRequest,
	): (SessionTransitionResult & { summary: RuntimeTaskSessionSummary }) | null {
		const entry = this.entries.get(taskId);
		if (!entry || !this.store.getSummary(taskId)) {
			return null;
		}
		return this.transitions.applyTransitionEvent(entry, {
			type: "provider.hook",
			event: input.event,
			...(input.metadata ? { metadata: input.metadata } : {}),
			...(input.delivery ? { occurredAt: input.delivery.occurredAt, deliveryId: input.delivery.id } : {}),
			correlatedToolUseId:
				correlateClaudePermissionToolUseId(entry.hookEventOrder, input) ??
				correlateCodexPermissionToolUseId(entry.hookEventOrder, input),
			subagentToolUseCandidates: getSubagentPermissionToolUseCandidates(entry.hookEventOrder, input),
			codexPermissionRequiresRenderedPrompt:
				entry.restartRequest?.kind === "task" &&
				entry.restartRequest.request.agentId === "codex" &&
				entry.restartRequest.request.codexApprovalsReviewer !== "user",
		});
	}

	/** Provider-structured lifecycle events enter through the same canonical reducer as native hooks. */
	applyStructuredTransition(
		taskId: string,
		transition: Extract<SessionTransitionEvent, { type: `structured.${string}` }>,
	): (SessionTransitionResult & { summary: RuntimeTaskSessionSummary }) | null {
		this.store.ensureEntry(taskId);
		return this.transitions.applyTransitionEvent(this.ensureProcessEntry(taskId), transition);
	}

	applyStructuredLaunchPathMissing(
		taskId: string,
		warningMessage: string,
	): (SessionTransitionResult & { summary: RuntimeTaskSessionSummary }) | null {
		this.store.ensureEntry(taskId);
		return this.transitions.applyTransitionEvent(this.ensureProcessEntry(taskId), {
			type: "reconciliation.launch_path_missing",
			warningMessage,
		});
	}

	/**
	 * Returns true while deleting the task's launch directory could invalidate
	 * an active or in-flight agent lifecycle operation.
	 */
	hasTaskSessionLifecycleActivity(taskId: string): boolean {
		const entry = this.entries.get(taskId);
		return Boolean(entry?.active || entry?.workspaceProcessStop || this.hasPendingTaskSessionLaunch(taskId));
	}

	listTaskWorkspaceTerminalIds(taskId: string, taskCreatedAt?: number): string[] {
		const ids = [getRuntimeDetailTerminalTaskId(taskId), ...this.lifecycle.listTaskWorkspaceTerminalIds(taskId)];
		return taskCreatedAt === undefined
			? ids
			: ids.filter((id) => this.lifecycle.matchesWorkspaceGeneration(id, taskCreatedAt));
	}

	hasTaskWorkspaceTerminalActivity(taskId: string): boolean {
		return this.listTaskWorkspaceTerminalIds(taskId).some((id) => this.hasTaskSessionLifecycleActivity(id));
	}

	forgetStoppedTaskWorkspaceTerminals(taskId: string, taskCreatedAt: number): void {
		const ids = this.listTaskWorkspaceTerminalIds(taskId, taskCreatedAt);
		if (ids.some((id) => this.hasTaskSessionLifecycleActivity(id))) {
			throw new Error("A workspace terminal is still active.");
		}
		for (const id of ids) {
			this.lifecycle.forgetStoppedWorkspaceTerminal(id);
			this.previousSummaries.delete(id);
		}
	}

	getTaskWorkspacePreviewLaunch(taskId: string, sessionInstanceId: string) {
		return this.lifecycle.getTaskWorkspacePreviewLaunch(taskId, sessionInstanceId);
	}

	getTaskCreatedAt(taskId: string): number | undefined {
		return this.store.getSummary(taskId)?.taskCreatedAt;
	}

	/** In-flight launch/recovery protection without treating an idle agent PTY as foreground work. */
	hasPendingTaskSessionLaunch(taskId: string): boolean {
		const entry = this.entries.get(taskId);
		return Boolean(
			entry?.pendingSessionStart ||
				entry?.pendingAutoRestart ||
				entry?.pendingStartupRecoveryToken ||
				this.lifecycle.hasPendingShellStart(taskId),
		);
	}

	/** Exact live PTY identity for server-owned execution-owner fencing. */
	getTaskSessionProcessIdentity(
		taskId: string,
		options?: { forHandoff?: boolean },
	): NativeTaskSessionProcessIdentity | null {
		if (options?.forHandoff) {
			// A process can still be present while its stop or replacement is in flight.
			const entry = this.entries.get(taskId);
			if (
				!entry?.active ||
				entry.active.session.wasInterrupted() ||
				!this.canAdmitSessionLaunch() ||
				this.hasPendingTaskSessionLaunch(taskId) ||
				!isTaskSessionLaunchEligibleForHandoff(
					entry.launchMonitor,
					entry.active.sessionInstanceId,
					entry.active.session.pid,
				)
			) {
				return null;
			}
		}
		return this.lifecycle.getTaskSessionProcessIdentity(taskId);
	}

	writeInput(taskId: string, data: Buffer, options?: TerminalSessionInputOptions): RuntimeTaskSessionSummary | null {
		const entry = this.entries.get(taskId);
		if (
			!entry?.active ||
			entry.active.session.wasInterrupted() ||
			entry.launchMonitor?.identityOutcome?.status === "identity_mismatch"
		) {
			return null;
		}
		// Immediate approval choices are single-byte input. Multi-report mouse
		// frames (and other longer writes) need no pre-input summary for this check.
		const summaryBeforeInput = data.length === 1 ? this.store.getSummary(taskId) : null;
		const summary = processSessionInput(
			entry,
			taskId,
			data,
			{
				getSummary: (id) => this.store.getSummary(id),
				getEntry: (id) => this.entries.get(id),
				applyTransitionEvent: (e, ev) => this.transitions.applyTransitionEvent(e, ev),
				onInterruptRecoveryScheduled: (signal) => {
					this.record(
						"session.interrupt_recovery_scheduled",
						{ signal, delayMs: INTERRUPT_RECOVERY_DELAY_MS },
						taskId,
						{ sessionInstanceId: entry.active?.sessionInstanceId },
					);
				},
				onInterruptRecoveryApplied: (signal, result) => {
					this.recordInterruptRecoveryApplied(taskId, signal, result, entry.active?.sessionInstanceId);
				},
			},
			options,
		);
		// Recovery ownership changes only after the live PTY accepted the write.
		// A stale or non-browser client cannot cancel recovery merely by
		// addressing a processless or explicitly stopping task.
		this.lifecycle.engageTaskSession(entry, summary);
		if (
			options?.explicitUserSubmission === true ||
			isExplicitUserSubmission(data) ||
			isImmediateInteractionSubmission(summaryBeforeInput, data)
		) {
			this.record("session.input_submitted", {}, taskId);
		}
		return summary;
	}

	recordHookReceived(taskId: string): void {
		const entry = this.entries.get(taskId);
		if (entry) {
			entry.hookCount += 1;
		}
	}

	observeTaskSessionLaunchHook(taskId: string, metadata?: RuntimeHookMetadata): boolean {
		const entry = this.entries.get(taskId);
		if (!entry) {
			return true;
		}
		// Explicit stop retires the live writer immediately, before its PTY exit callback.
		if (entry.active?.session.wasInterrupted()) return false;
		const previousIdentity = entry.launchMonitor?.identityOutcome;
		markTaskSessionLaunchReady(entry.launchMonitor, metadata);
		if (entry.launchMonitor?.identityOutcome?.status !== "identity_mismatch") return true;
		if (!previousIdentity) this.stopMismatchedResume(entry);
		return false;
	}

	private stopMismatchedResume(entry: ProcessEntry): RuntimeTaskSessionSummary | null {
		const mismatch = entry.launchMonitor?.identityOutcome;
		if (
			mismatch?.status !== "identity_mismatch" ||
			entry.launchMonitor?.identityAdmissionRetired ||
			entry.pendingStartupRecoveryToken ||
			entry.active?.sessionInstanceId !== mismatch.sessionInstanceId
		)
			return null;

		const { taskId } = entry;
		const agentId = entry.active.agentId;
		const warningMessage = getStoredResumeFailedWarning(agentId) ?? STORED_CODEX_RESUME_FAILED_WARNING;
		const failedSummary = this.lifecycle.failTargetedResumeIdentity(
			taskId,
			mismatch.sessionInstanceId,
			warningMessage,
		);
		const output = Buffer.from(`\r\n[quarterdeck] ${warningMessage}\r\n`, "utf8");
		const outputCursor = entry.terminalStateMirror?.applyOutput(output) ?? null;
		for (const listener of entry.listeners.values()) listener.onOutput?.(output, outputCursor);
		this.record(
			"session.resume_identity_mismatch",
			{
				agentId,
				hasExpectedSessionId: Boolean(mismatch.expectedSessionId),
				hasObservedSessionId: Boolean(mismatch.observedSessionId),
				state: failedSummary?.state ?? null,
			},
			taskId,
			{ level: "warn", sessionInstanceId: mismatch.sessionInstanceId },
		);
		return failedSummary;
	}

	beginStartupRecovery(taskId: string, token: string): boolean {
		const entry = this.ensureProcessEntry(taskId);
		if (entry.pendingStartupRecoveryToken === token) return true;
		// A deferred recovery scan can race a manual resume before a PID is
		// published. Never take ownership of its identity checks or its exit.
		if (this.hasTaskSessionLifecycleActivity(taskId)) return false;
		for (const queuedTaskId of this.pendingLaunchAdmissions.values()) {
			if (queuedTaskId === taskId) return false;
		}
		entry.pendingStartupRecoveryToken = token;
		return true;
	}

	isStartupRecoveryCurrent(taskId: string, token: string): boolean {
		return this.entries.get(taskId)?.pendingStartupRecoveryToken === token;
	}

	private getStartupRecoveryLaunch(taskId: string, sessionInstanceId: string, token: string): ProcessEntry | null {
		const entry = this.entries.get(taskId);
		if (
			entry?.pendingStartupRecoveryToken !== token ||
			entry.launchMonitor?.sessionInstanceId !== sessionInstanceId ||
			entry.launchMonitor.pid === null ||
			(entry.active &&
				(entry.active.sessionInstanceId !== sessionInstanceId ||
					entry.active.session.pid !== entry.launchMonitor.pid))
		)
			return null;
		return entry;
	}

	isTaskSessionLaunchActive(taskId: string, sessionInstanceId: string, token: string): boolean {
		return Boolean(this.getStartupRecoveryLaunch(taskId, sessionInstanceId, token)?.active);
	}

	/** Cancellation releases this runtime's claim, not the previous runtime's durable handoff. */
	releaseStartupRecovery(taskId: string, token: string): boolean {
		const entry = this.entries.get(taskId);
		if (entry?.pendingStartupRecoveryToken !== token) return false;
		entry.pendingStartupRecoveryToken = null;
		return true;
	}

	completeStartupRecovery(taskId: string, token: string): void {
		if (this.isStartupRecoveryCurrent(taskId, token)) this.lifecycle.acknowledgeStartupRecovery(taskId);
	}

	finalizeStartupRecoveryFailure(
		taskId: string,
		token: string,
		options: {
			processStillRunning: boolean;
			warningMessage: string;
			fallbackReviewState: StartupRecoveryReviewState | null;
		},
	): RuntimeTaskSessionSummary | null {
		const entry = this.entries.get(taskId);
		if (!entry || entry.pendingStartupRecoveryToken !== token) {
			return null;
		}
		// Exhaustion is the terminal outcome for coordinator-owned recovery.
		// Discard the cached automatic restart request so a later socket attach
		// or delayed process exit cannot replay it outside the bounded policy.
		// An explicit user Restart prepares and installs a fresh request.
		entry.pendingStartupRecoveryToken = null;
		entry.restartRequest = null;
		return (
			this.transitions.applyTransitionEvent(entry, {
				type: "startup_recovery.exhausted",
				...options,
			})?.summary ?? null
		);
	}

	async waitForTaskSessionLaunch(
		taskId: string,
		sessionInstanceId: string,
		timeoutMs: number,
	): Promise<TaskSessionLaunchReadinessOutcome> {
		const monitor = this.entries.get(taskId)?.launchMonitor ?? null;
		if (!monitor || monitor.sessionInstanceId !== sessionInstanceId) {
			return { status: "superseded", sessionInstanceId };
		}
		return await waitForTaskSessionLaunchReadiness(monitor, timeoutMs);
	}

	async stopTaskSessionForStartupRecovery(
		taskId: string,
		sessionInstanceId: string,
		token: string,
		timeoutMs = 3_000,
	): Promise<"stopped" | "inactive" | "superseded" | "timeout"> {
		const entry = this.getStartupRecoveryLaunch(taskId, sessionInstanceId, token);
		if (!entry) return "superseded";
		if (!entry.active) return "inactive";
		await this.lifecycle.stopTaskSessionAndWaitForExit(taskId, timeoutMs, sessionInstanceId, {
			preserveStartupRecovery: true,
		});
		return entry.active ? "timeout" : "stopped";
	}

	evaluateHookEventOrder(taskId: string, input: RuntimeHookIngestRequest): HookEventOrderDecision {
		const entry = this.entries.get(taskId);
		if (
			entry &&
			this.transitions.canApplyReplayedProviderHook(entry, {
				type: "provider.hook",
				event: input.event,
				...(input.metadata ? { metadata: input.metadata } : {}),
				...(input.delivery ? { occurredAt: input.delivery.occurredAt, deliveryId: input.delivery.id } : {}),
			}) &&
			!entry.hookEventOrder
		) {
			const sessionInstanceId = input.metadata?.sessionInstanceId?.trim();
			if (sessionInstanceId) entry.hookEventOrder = createHookEventOrderState(sessionInstanceId);
		}
		const decision = evaluateHookEventOrder(entry?.hookEventOrder ?? null, input);
		this.record(
			decision.accepted ? "hook.order_accepted" : "hook.order_rejected",
			{
				event: input.event,
				hookEventName: input.metadata?.hookEventName ?? null,
				reason: decision.accepted ? null : decision.reason,
			},
			taskId,
			{
				deliveryId: input.delivery?.id,
				sessionInstanceId: input.metadata?.sessionInstanceId ?? undefined,
				level: decision.accepted ? "debug" : "warn",
				essential: !decision.accepted,
			},
		);
		return decision;
	}

	commitHookEventOrder(taskId: string, input: RuntimeHookIngestRequest, advanceTurn: boolean): void {
		commitHookEventOrder(this.entries.get(taskId)?.hookEventOrder ?? null, input, { advanceTurn });
		if (advanceTurn) {
			this.store.recordProviderHookReceipt(taskId, createProviderHookOrderObservation(input));
		}
	}

	resize(
		taskId: string,
		cols: number,
		rows: number,
		pixelWidth?: number,
		pixelHeight?: number,
		force?: boolean,
	): boolean {
		const entry = this.entries.get(taskId);
		if (!entry?.active) {
			return false;
		}
		const safeCols = Math.max(1, Math.floor(cols));
		const safeRows = Math.max(1, Math.floor(rows));
		const safePixelWidth = Number.isFinite(pixelWidth ?? Number.NaN) ? Math.floor(pixelWidth as number) : undefined;
		const safePixelHeight = Number.isFinite(pixelHeight ?? Number.NaN)
			? Math.floor(pixelHeight as number)
			: undefined;
		const normalizedPixelWidth = safePixelWidth !== undefined && safePixelWidth > 0 ? safePixelWidth : undefined;
		const normalizedPixelHeight = safePixelHeight !== undefined && safePixelHeight > 0 ? safePixelHeight : undefined;
		const dimensionsUnchanged = safeCols === entry.active.cols && safeRows === entry.active.rows;
		if (force && dimensionsUnchanged) {
			entry.active.session.forceRedraw(safeCols, safeRows, normalizedPixelWidth, normalizedPixelHeight);
		} else {
			entry.active.session.resize(safeCols, safeRows, normalizedPixelWidth, normalizedPixelHeight);
		}
		entry.terminalStateMirror?.resize(safeCols, safeRows);
		entry.active.cols = safeCols;
		entry.active.rows = safeRows;
		return true;
	}

	pauseOutput(taskId: string): boolean {
		const entry = this.entries.get(taskId);
		if (!entry?.active) {
			return false;
		}
		entry.active.session.pause();
		return true;
	}

	resumeOutput(taskId: string): boolean {
		const entry = this.entries.get(taskId);
		if (!entry?.active) {
			return false;
		}
		entry.active.session.resume();
		return true;
	}

	stopTaskSession(taskId: string): RuntimeTaskSessionSummary | null {
		this.record("session.stop_requested", { waitForExit: false }, taskId);
		return this.lifecycle.stopTaskSession(taskId);
	}

	async stopTaskSessionAndWaitForExit(
		taskId: string,
		timeoutMs?: number,
		sessionInstanceId?: string,
	): Promise<StopTaskSessionResult> {
		const startedAt = Date.now();
		this.record(
			"session.stop_requested",
			{ waitForExit: true, ...(timeoutMs === undefined ? {} : { timeoutMs }) },
			taskId,
			{ sessionInstanceId },
		);
		const result = await this.lifecycle.stopTaskSessionAndWaitForExit(taskId, timeoutMs, sessionInstanceId);
		const timedOut = result.outcome === "timed_out";
		this.record(
			timedOut ? "session.stop_wait_timed_out" : "session.stop_wait_completed",
			{
				durationMs: Date.now() - startedAt,
				outcome: result.outcome,
			},
			taskId,
			{ level: timedOut ? "warn" : "info", sessionInstanceId },
		);
		return result;
	}

	/** Hold until project removal/relocation commits or fails; never reopen a permanent shutdown fence. */
	suspendLaunchesForProjectMutation(): () => void {
		this.projectLaunchSuspensions++;
		this.cancelQueuedLaunchAdmissions();
		let released = false;
		return () => {
			if (released) return;
			released = true;
			this.projectLaunchSuspensions--;
		};
	}

	/** Stop currently owned processes, including captured descendants without a live PTY root. */
	async stopAllForProjectMutation(): Promise<StopTaskSessionResult | undefined> {
		await this.waitForShutdownQuiescence();
		const ids = [...this.entries.keys()].filter((id) => this.hasTaskSessionLifecycleActivity(id));
		const results = await Promise.all(ids.map((id) => this.stopTaskSessionAndWaitForExit(id)));
		return results.find((result) => !result.didExit);
	}

	markInterruptedAndStopAll(options?: { signalProcesses?: boolean }): RuntimeTaskSessionSummary[] {
		// A relocation holds exclusive project admission while stopping this
		// manager. Queued launches must settle without waiting for that same lock;
		// admitted launches remain owned and drained by the lifecycle controller.
		this.launchAdmissionClosed = true;
		this.cancelQueuedLaunchAdmissions();
		return this.lifecycle.markInterruptedAndStopAll(options);
	}

	private cancelQueuedLaunchAdmissions(): void {
		for (const cancel of this.pendingLaunchAdmissions.keys()) cancel();
		this.pendingLaunchAdmissions.clear();
	}

	getRetainedProcessTreeEvidence() {
		return this.lifecycle.getRetainedProcessTreeEvidence();
	}

	/** Live in-memory PTYs only, including an unpublished root still awaiting exact exit. */
	private ownedPtys() {
		return Array.from(this.entries.values()).flatMap(({ active, pendingTaskPty }) => {
			if (active) return [active.session];
			const session = pendingTaskPty?.session;
			return session && Number.isSafeInteger(session.pid) && session.pid > 0 ? [session] : [];
		});
	}

	getOwnedProcessRootPids(): number[] {
		return this.ownedPtys().map((session) => session.pid);
	}

	/** Bind verification to the original PTY, not whichever entry still has its PID after a snapshot. */
	getOwnedProcessRootVerifiers() {
		return this.ownedPtys().map((session) => {
			const pid = session.pid;
			return { pid, matches: (identity: string) => session.matchesOwnedProcessRoot(pid, identity) };
		});
	}

	/** Quit/restart confirmation also covers work queued before any process can exist. */
	hasPendingLaunchesForQuit(): boolean {
		return (
			this.pendingLaunchAdmissions.size > 0 ||
			Array.from(this.entries.keys()).some((id) => this.hasPendingTaskSessionLaunch(id))
		);
	}

	hasPendingOwnedProcessLaunches(): boolean {
		return Array.from(this.entries.values()).some((entry) =>
			Boolean((entry.pendingSessionStart && !entry.pendingTaskPty?.registered) || entry.pendingAutoRestart),
		);
	}

	async waitForShutdownQuiescence(): Promise<void> {
		await this.lifecycle.waitForShutdownQuiescence();
	}

	startReconciliation(): void {
		this.reconciliation.start();
	}

	stopReconciliation(): void {
		this.reconciliation.stop();
	}

	getDiagnosticSnapshot(scope: Readonly<DiagnosticCaptureScope> = {}): TerminalSessionManagerDiagnosticSnapshot {
		const summaries = new Map(this.store.listSummaries().map((summary) => [summary.taskId, summary]));
		const taskIds = new Set([...summaries.keys(), ...this.entries.keys()]);
		return {
			projectId: this.projectId,
			sessions: Array.from(taskIds)
				.filter((taskId) => !scope.taskId || taskId === scope.taskId)
				.flatMap((taskId) => {
					const summary = summaries.get(taskId) ?? null;
					const entry = this.entries.get(taskId) ?? null;
					const sessionInstanceId = entry?.launchMonitor?.sessionInstanceId ?? null;
					if (scope.sessionInstanceId && sessionInstanceId !== scope.sessionInstanceId) return [];
					const pid = summary?.pid ?? entry?.active?.session.pid ?? null;
					return [
						{
							projectId: this.projectId,
							taskId,
							sessionInstanceId,
							hasSummary: summary !== null,
							hasProcessEntry: entry !== null,
							hasActiveProcess: entry?.active !== null && entry?.active !== undefined,
							state: summary?.state ?? "idle",
							reviewReason: summary?.reviewReason ?? null,
							agentId: summary?.agentId ?? null,
							pid,
							pidAlive: pid === null ? null : isProcessAliveForDiagnostics(pid),
							pendingSessionStart: entry?.pendingSessionStart ?? false,
							pendingSince: entry?.pendingSessionStartSince ?? null,
							exiting: Boolean(entry?.active?.session.wasInterrupted()),
							suppressAutoRestartOnExit: entry?.suppressAutoRestartOnExit ?? false,
							autoRestartCount: entry?.autoRestartTimestamps.length ?? 0,
							listenerCount: entry?.listeners.size ?? 0,
							hookCount: entry?.hookCount ?? 0,
							hookOrderingActive: entry?.hookEventOrder !== null && entry?.hookEventOrder !== undefined,
							hasResumeSessionId: Boolean(summary?.resumeSessionId?.trim()),
							startupRecoveryRequired: summary?.startupRecoveryRequired === true,
							hasLaunchPath: Boolean(summary?.sessionLaunchPath),
							mirror: entry?.terminalStateMirror?.getDiagnosticSnapshot() ?? null,
						},
					];
				}),
		};
	}

	// ── Private helpers ──────────────────────────────────────────────────

	private handleTaskSessionOutput(entry: ProcessEntry, taskId: string, chunk: Buffer): void {
		processTaskSessionOutput(entry, taskId, chunk, {
			getSummary: (id) => this.store.getOutputInspectionSummary(id),
			updateStore: (id, patch) => this.store.update(id, patch),
			applyTransitionEvent: (e, ev) => this.transitions.applyTransitionEvent(e, ev),
		});
	}

	private recordInterruptRecoveryApplied(
		taskId: string,
		signal: InterruptSignal,
		result: (SessionTransitionResult & { summary: RuntimeTaskSessionSummary }) | null,
		sessionInstanceId: string | undefined,
	): void {
		this.record(
			"session.interrupt_recovery_applied",
			{
				signal,
				changed: result?.changed === true,
				nextState: result?.summary.state ?? null,
				nextReviewReason: result?.summary.reviewReason ?? null,
			},
			taskId,
			{ sessionInstanceId },
		);
	}

	private observeSummaryChange(summary: RuntimeTaskSessionSummary): void {
		const previousObservation = this.previousSummaries.get(summary.taskId) ?? null;
		const previous = previousObservation?.summary ?? null;
		this.transitions.observeSummaryChange(previous, summary);
		const entry = this.entries.get(summary.taskId);
		const sessionInstanceId = entry?.launchMonitor?.sessionInstanceId ?? null;
		this.previousSummaries.set(summary.taskId, { summary, sessionInstanceId });
		if (summary.pid !== null && summary.pid !== previous?.pid) {
			this.record(
				"session.process_spawned",
				{
					pid: summary.pid,
					agentId: summary.agentId,
					state: summary.state,
				},
				summary.taskId,
				{ sessionInstanceId: sessionInstanceId ?? undefined },
			);
		}
		if (previous?.pid !== null && previous?.pid !== undefined && previous.pid !== summary.pid) {
			this.record(
				"session.process_exit_observed",
				{
					pid: previous.pid,
					exitCode: summary.exitCode,
					nextState: summary.state,
					nextReviewReason: summary.reviewReason,
				},
				summary.taskId,
				{
					sessionInstanceId: previousObservation?.sessionInstanceId ?? undefined,
					level: summary.exitCode === 0 ? "info" : "warn",
				},
			);
		}
		if (previous && (previous.state !== summary.state || previous.reviewReason !== summary.reviewReason)) {
			this.record(
				"session.transition_applied",
				{
					previousState: previous.state,
					previousReviewReason: previous.reviewReason,
					nextState: summary.state,
					nextReviewReason: summary.reviewReason,
				},
				summary.taskId,
				{ sessionInstanceId: sessionInstanceId ?? undefined },
			);
		}
		// Subagent waits change user-visible Needs Input without changing the
		// foreground state, so record their content-free counts separately.
		const previousSubagentWaits = countSubagentInteractions(previous);
		const subagentWaits = countSubagentInteractions(summary);
		if (
			previous &&
			(previousSubagentWaits.waiting !== subagentWaits.waiting ||
				previousSubagentWaits.responseSubmitted !== subagentWaits.responseSubmitted)
		) {
			this.record(
				"session.subagent_interactions_changed",
				{
					previousWaiting: previousSubagentWaits.waiting,
					previousResponseSubmitted: previousSubagentWaits.responseSubmitted,
					waiting: subagentWaits.waiting,
					responseSubmitted: subagentWaits.responseSubmitted,
					state: summary.state,
				},
				summary.taskId,
				{ sessionInstanceId: sessionInstanceId ?? undefined },
			);
		}
	}

	private record(
		name: string,
		payload: unknown,
		taskId: string,
		options: {
			operationId?: string;
			sessionInstanceId?: string;
			deliveryId?: string;
			level?: "debug" | "info" | "warn" | "error";
			essential?: boolean;
		} = {},
	): void {
		this.diagnostics?.recordEvent(
			name,
			payload,
			{
				...(this.projectId ? { projectId: this.projectId } : {}),
				taskId,
				...(options.operationId ? { operationId: options.operationId } : {}),
				...(options.sessionInstanceId ? { sessionInstanceId: options.sessionInstanceId } : {}),
				...(options.deliveryId ? { deliveryId: options.deliveryId } : {}),
			},
			{
				level: options.level,
				essential: options.essential ?? true,
			},
		);
	}

	private ensureProcessEntry(taskId: string): ProcessEntry {
		const existing = this.entries.get(taskId);
		if (existing) {
			return existing;
		}
		this.store.ensureEntry(taskId);
		const created = createProcessEntry(taskId);
		this.entries.set(taskId, created);
		return created;
	}
}
