// Shared types and helpers for session-manager and its extracted modules.
// These are internal to the terminal layer — external consumers should only
// import TerminalSessionManager from session-manager.ts.

import {
	mergeProcessEnvironment,
	type RuntimeTaskImage,
	type RuntimeTaskSessionStopOutcome,
	type RuntimeTaskSessionSummary,
} from "../core";
import type { TaskWorkspacePreviewLaunch } from "../server/task-workspace-preview";
import type { CodexAccountQuotaLaunchContext } from "../usage/codex-quota-launch";
import type {
	AgentAdapterLaunchInput,
	AgentOutputTransitionDetector,
	AgentOutputTransitionInspectionPredicate,
} from "./agent-session-adapters";
import type { ClaudeWorkspaceTrustDriverState } from "./claude-workspace-trust";
import { type CodexWorkspaceTrustDriverState, createCodexWorkspaceTrustDriverState } from "./codex-workspace-trust";
import type { HookEventOrderState } from "./hook-event-order";
import { withoutWorkspacePreviewEnvironment } from "./preview-environment";
import { PtyLaunchError, PtySpawnError } from "./pty-runtime-health";
import type { PtySession } from "./pty-session";
import { markTaskSessionLaunchSuperseded, type TaskSessionLaunchMonitor } from "./session-launch-readiness";
import type { SessionResumeSemanticState } from "./session-startup-recovery-policy";
import type { TerminalProtocolFilterState } from "./terminal-protocol-filter";
import type { TerminalSessionListener } from "./terminal-session-service";
import type { TerminalStateMirror } from "./terminal-state-mirror";
import type { WorkspaceProcessStop } from "./workspace-process-stop";

// ── Session types ────────────────────────────────────────────────────────────

export interface NativeTaskSessionProfileEnvironment {
	CODEX_HOME?: string;
	CLAUDE_CONFIG_DIR?: string;
	HOME?: string;
}

export interface ActiveProcessState {
	session: PtySession;
	sessionInstanceId: string;
	launchOperationId: string | null;
	agentId: StartTaskSessionRequest["agentId"] | null;
	launchBinary: string | null;
	launchProfileEnvironment: NativeTaskSessionProfileEnvironment;
	codexQuotaLaunchContext?: CodexAccountQuotaLaunchContext;
	workspacePreview?: TaskWorkspacePreviewLaunch;
	/** Raw-output trust detection (Codex). */
	workspaceTrustBuffer: string | null;
	/** Rendered-screen trust confirmation (Claude). */
	claudeWorkspaceTrust: ClaudeWorkspaceTrustDriverState | null;
	/** Modern Codex startup trust confirmation, fenced by rendered-output revision. */
	codexWorkspaceTrust: CodexWorkspaceTrustDriverState | null;
	cols: number;
	rows: number;
	terminalProtocolFilter: TerminalProtocolFilterState;
	onSessionCleanup: (() => Promise<void>) | null;
	detectOutputTransition: AgentOutputTransitionDetector | null;
	shouldInspectOutputForTransition: AgentOutputTransitionInspectionPredicate | null;
	resetOutputTransitionDetection: (() => void) | null;
	observeBareEscapeInput: ((summary: RuntimeTaskSessionSummary, occurredAt: number) => void) | null;
	autoConfirmedWorkspaceTrust: boolean;
	workspaceTrustConfirmCount: number;
	workspaceTrustConfirmTimer: NodeJS.Timeout | null;
	initialWorkConfirmationPending: boolean;
	initialWorkConfirmationTimer: NodeJS.Timeout | null;
	/** Set once this launch produced native work evidence; later Review/Unconfirmed is not a launch failure. */
	nativeWorkConfirmed: boolean;
	interruptRecoveryTimer: NodeJS.Timeout | null;
	interruptRecoveryStartedAt: number | null;
	/** Launch-scoped causal fence; recovery timer cleanup must not erase it. */
	lastInterruptAt: number | null;
	interruptRecoverySignal: "ctrl_c" | null;
}

export interface ProcessEntry {
	taskId: string;
	active: ActiveProcessState | null;
	workspaceProcessStop: WorkspaceProcessStop | null;
	terminalStateMirror: TerminalStateMirror | null;
	listenerIdCounter: number;
	listeners: Map<number, TerminalSessionListener>;
	restartRequest: RestartableSessionRequest | null;
	suppressAutoRestartOnExit: boolean;
	autoRestartTimestamps: number[];
	pendingAutoRestart: Promise<void> | null;
	/** Native ownership precedes publication. A rejected handoff retains this exact PTY until exit. */
	pendingTaskPty: { session: PtySession; registered: boolean } | null;
	pendingSessionStart: boolean;
	pendingSessionStartSince: number | null;
	pendingExitResolvers: Array<() => void>;
	hookCount: number;
	hookEventOrder: HookEventOrderState | null;
	/** Frozen launch boundary retained only for exact durable hook replay after process ownership is lost. */
	providerHookReplayBoundary: ProviderHookReplayBoundary | null;
	launchMonitor: TaskSessionLaunchMonitor | null;
	pendingStartupRecoveryToken: string | null;
}

export interface ProviderHookReplayBoundary {
	context: "startup" | "exited";
	sessionInstanceId: string;
	/** Legacy-only floor used when no provider-specific ordering history exists. */
	legacyOccurredAtFloor: number | null;
	/** Delivery ids already included in the durable summary. */
	recentDeliveryIds: ReadonlySet<string>;
	/** Natural-exit fence; startup crash recovery cannot know the prior process's exact close time. */
	closedAt: number | null;
}

export interface StartTaskSessionRequest {
	taskId: string;
	taskCreatedAt?: number;
	launchOperationId?: string;
	agentId: AgentAdapterLaunchInput["agentId"];
	binary: string;
	args: string[];
	cwd: string;
	prompt: string;
	images?: RuntimeTaskImage[];
	resumeConversation?: boolean;
	resumeSessionId?: string;
	awaitReview?: boolean;
	cols?: number;
	rows?: number;
	env?: Record<string, string | undefined>;
	projectId?: string;
	projectPath?: string;
	claudeLaunchPermissionMode?: AgentAdapterLaunchInput["claudeLaunchPermissionMode"];
	codexApprovalsReviewer?: AgentAdapterLaunchInput["codexApprovalsReviewer"];
	/** Launch-scoped: start the agent PTY at below-normal CPU priority so its builds yield to the UI. */
	lowerProcessPriority?: boolean;
	codexOptions?: AgentAdapterLaunchInput["codexOptions"];
	piOptions?: AgentAdapterLaunchInput["piOptions"];
	claudeOptions?: AgentAdapterLaunchInput["claudeOptions"];
	worktreeSystemPromptTemplate?: string;
	startupRecoveryToken?: string;
	/** Fence a queued/admitted startup launch before the runtime takes its first process snapshot. */
	startupRecoveryShutdown?: AbortSignal;
	/** Server-derived task meaning to preserve while replacing only the provider process. */
	resumeSemanticState?: SessionResumeSemanticState;
	/** True only when legacy persistence could not preserve the task's prior semantic state. */
	startupRecoverySemanticStateUncertain?: boolean;
	/** Retained when legacy persistence no longer contains enough information to classify the restored task. */
	startupRecoveryWarningMessage?: string;
}

export interface StartShellSessionRequest {
	taskId: string;
	taskCreatedAt?: number;
	workspacePreview?: TaskWorkspacePreviewLaunch;
	/** Verbatim argv for a server-configured one-shot cmd.exe launch. */
	windowsCommandLine?: string;
	/** Automatic recovery may replace only this exact unexpectedly exited shell. */
	expectedExitedSessionInstanceId?: string;
	cwd: string;
	cols?: number;
	rows?: number;
	binary: string;
	args?: string[];
	env?: Record<string, string | undefined>;
}

export type RestartableSessionRequest =
	| { kind: "task"; request: StartTaskSessionRequest }
	| { kind: "shell"; request: StartShellSessionRequest };

export interface StopTaskSessionResult {
	summary: RuntimeTaskSessionSummary | null;
	requestedSessionInstanceId: string | null;
	didExit: boolean;
	outcome: Exclude<RuntimeTaskSessionStopOutcome, "requested">;
	error?: string;
}

/** Server-only identity used to fence native/structured ownership handoffs. */
export interface NativeTaskSessionProcessIdentity {
	pid: number;
	sessionInstanceId: string;
	launchOperationId: string | null;
	agentId: StartTaskSessionRequest["agentId"] | null;
	binary: string | null;
	profileEnvironment: NativeTaskSessionProfileEnvironment;
	codexQuotaLaunchContext?: CodexAccountQuotaLaunchContext;
}

export class TaskSessionStartCancelledError extends Error {
	readonly reason = "shutdown" as const;

	constructor() {
		super("Task session launch was cancelled because the terminal manager is shutting down.");
		this.name = "TaskSessionStartCancelledError";
	}
}

export function isTaskSessionStartCancelledError(error: unknown): error is TaskSessionStartCancelledError {
	return error instanceof TaskSessionStartCancelledError;
}

// ── Helpers ──────────────────────────────────────────────────────────────────

export function cloneStartTaskSessionRequest(request: StartTaskSessionRequest): StartTaskSessionRequest {
	const resumeSemanticState = request.resumeSemanticState;
	return {
		...request,
		args: [...request.args],
		piOptions: request.piOptions
			? {
					...request.piOptions,
					...(request.piOptions.model ? { model: { ...request.piOptions.model } } : {}),
				}
			: undefined,
		images: request.images ? request.images.map((image) => ({ ...image })) : undefined,
		env: request.env ? { ...request.env } : undefined,
		resumeSemanticState: resumeSemanticState
			? resumeSemanticState.state === "awaiting_review"
				? {
						...resumeSemanticState,
						latestHookActivity: resumeSemanticState.latestHookActivity
							? { ...resumeSemanticState.latestHookActivity }
							: null,
						outstandingInteraction: resumeSemanticState.outstandingInteraction
							? { ...resumeSemanticState.outstandingInteraction }
							: null,
					}
				: {
						...resumeSemanticState,
						latestHookActivity: null,
					}
			: undefined,
	};
}

export function cloneStartShellSessionRequest(request: StartShellSessionRequest): StartShellSessionRequest {
	return {
		...request,
		args: request.args ? [...request.args] : undefined,
		env: request.env ? { ...request.env } : undefined,
		workspacePreview: request.workspacePreview ? { ...request.workspacePreview } : undefined,
	};
}

/** Normalize optional cols/rows to safe integers with a fallback default. */
export function normalizeDimension(value: number | undefined, fallback: number): number {
	return Number.isFinite(value) && (value ?? 0) > 0 ? Math.floor(value ?? 0) : fallback;
}

/** Format a PTY spawn failure for display. */
export function formatSpawnFailure(binary: string, error: unknown, context: "task" | "shell"): string {
	const classified = error instanceof PtyLaunchError ? error : new PtySpawnError(error);
	const subject = context === "task" ? "task terminal" : "shell terminal";
	return `Failed to launch ${subject} "${binary}". ${classified.message}`;
}

export function buildTerminalEnvironment(
	...sources: Array<Record<string, string | undefined> | undefined>
): Record<string, string | undefined> {
	let environment = withoutWorkspacePreviewEnvironment(process.env);
	for (const source of sources) {
		if (source) environment = mergeProcessEnvironment(environment, withoutWorkspacePreviewEnvironment(source));
	}
	return mergeProcessEnvironment(environment, {
		COLORTERM: "truecolor",
		TERM: "xterm-256color",
		TERM_PROGRAM: "quarterdeck",
	});
}

export function createProcessEntry(taskId: string): ProcessEntry {
	return {
		taskId,
		active: null,
		workspaceProcessStop: null,
		terminalStateMirror: null,
		listenerIdCounter: 1,
		listeners: new Map(),
		restartRequest: null,
		suppressAutoRestartOnExit: false,
		autoRestartTimestamps: [],
		pendingAutoRestart: null,
		pendingTaskPty: null,
		pendingSessionStart: false,
		pendingSessionStartSince: null,
		pendingExitResolvers: [],
		hookCount: 0,
		hookEventOrder: null,
		providerHookReplayBoundary: null,
		launchMonitor: null,
		pendingStartupRecoveryToken: null,
	};
}

/** Check whether any listener has an output handler attached. */
export function hasLiveOutputListener(entry: ProcessEntry): boolean {
	for (const listener of entry.listeners.values()) {
		if (listener.onOutput) {
			return true;
		}
	}
	return false;
}

// ── ActiveProcessState factory ───────────────────────────────────────────────

import type { PreparedAgentLaunch } from "./agent-session-adapters";
import { createClaudeWorkspaceTrustDriverState } from "./claude-workspace-trust";
import { createTerminalProtocolFilterState } from "./terminal-protocol-filter";

export interface CreateActiveProcessStateOptions {
	session: PtySession;
	sessionInstanceId: string;
	launchOperationId?: string | null;
	agentId: StartTaskSessionRequest["agentId"] | null;
	launchBinary?: string | null;
	launchProfileEnvironment?: NativeTaskSessionProfileEnvironment;
	codexQuotaLaunchContext?: CodexAccountQuotaLaunchContext;
	workspacePreview?: TaskWorkspacePreviewLaunch;
	cols: number;
	rows: number;
	willAutoTrust: boolean;
	launch?: PreparedAgentLaunch;
}

export function createActiveProcessState(opts: CreateActiveProcessStateOptions): ActiveProcessState {
	return {
		session: opts.session,
		sessionInstanceId: opts.sessionInstanceId,
		launchOperationId: opts.launchOperationId ?? null,
		agentId: opts.agentId,
		launchBinary: opts.launchBinary ?? null,
		launchProfileEnvironment: { ...opts.launchProfileEnvironment },
		codexQuotaLaunchContext: opts.codexQuotaLaunchContext,
		workspacePreview: opts.workspacePreview,
		workspaceTrustBuffer: opts.willAutoTrust && opts.agentId !== "claude" ? "" : null,
		claudeWorkspaceTrust:
			opts.willAutoTrust && opts.agentId === "claude" ? createClaudeWorkspaceTrustDriverState() : null,
		codexWorkspaceTrust:
			opts.willAutoTrust && opts.agentId === "codex" ? createCodexWorkspaceTrustDriverState() : null,
		cols: opts.cols,
		rows: opts.rows,
		terminalProtocolFilter: createTerminalProtocolFilterState({
			interceptOscColorQueries: true,
			suppressDeviceAttributeQueries: false,
		}),
		onSessionCleanup: opts.launch?.cleanup ?? null,
		detectOutputTransition: opts.launch?.detectOutputTransition ?? null,
		shouldInspectOutputForTransition: opts.launch?.shouldInspectOutputForTransition ?? null,
		resetOutputTransitionDetection: opts.launch?.resetOutputTransitionDetection ?? null,
		observeBareEscapeInput: opts.launch?.observeBareEscapeInput ?? null,
		autoConfirmedWorkspaceTrust: false,
		workspaceTrustConfirmCount: 0,
		workspaceTrustConfirmTimer: null,
		initialWorkConfirmationPending: false,
		initialWorkConfirmationTimer: null,
		nativeWorkConfirmed: false,
		interruptRecoveryTimer: null,
		interruptRecoveryStartedAt: null,
		lastInterruptAt: null,
		interruptRecoverySignal: null,
	};
}

export const INITIAL_WORK_CONFIRMATION_TIMEOUT_MS = 45_000;

export function clearInitialWorkConfirmation(active: ActiveProcessState): void {
	if (active.initialWorkConfirmationTimer) clearTimeout(active.initialWorkConfirmationTimer);
	active.initialWorkConfirmationTimer = null;
	active.initialWorkConfirmationPending = false;
}

// ── Teardown helpers ─────────────────────────────────────────────────────────

import { stopWorkspaceTrustTimers } from "./claude-workspace-trust";
import { clearInterruptRecoveryTimer } from "./session-interrupt-recovery";
import { cloneSummary } from "./session-summary-store";

/** Stop timers and kill the PTY for an active session. Nulls out entry.active and disposes the mirror. */
export function teardownActiveSession(entry: ProcessEntry): void {
	markTaskSessionLaunchSuperseded(entry.launchMonitor);
	if (entry.active) {
		clearInitialWorkConfirmation(entry.active);
		stopWorkspaceTrustTimers(entry.active);
		clearInterruptRecoveryTimer(entry.active);
		// The launch-scoped exit callback retains cleanup even after this entry
		// stops owning the process. A stop request alone cannot release its files.
		entry.active.session.stop();
		entry.active = null;
	}
	entry.terminalStateMirror?.dispose();
	entry.terminalStateMirror = null;
	entry.hookEventOrder = null;
	entry.providerHookReplayBoundary = null;
}

/**
 * Shared exit-cleanup sequence: notify listeners, extract cleanup fn, null active,
 * resolve exit promises. Timer cleanup is the caller's responsibility since each
 * call site handles timers at different points in its flow.
 */
export function finalizeProcessExit(
	entry: ProcessEntry,
	summary: RuntimeTaskSessionSummary | null,
	exitCode: number | null,
): (() => Promise<void>) | null {
	for (const listener of entry.listeners.values()) {
		if (summary) {
			listener.onState?.(cloneSummary(summary));
		}
		listener.onExit?.(exitCode);
	}

	const cleanupFn = entry.active?.onSessionCleanup ?? null;
	if (entry.active) {
		clearInitialWorkConfirmation(entry.active);
		entry.active.onSessionCleanup = null;
	}
	entry.active = null;
	// Natural exits retain one exact launch-scoped ordering window for the
	// durable hook outbox. Explicit teardown paths clear the boundary first.
	if (!entry.providerHookReplayBoundary) entry.hookEventOrder = null;

	for (const resolve of entry.pendingExitResolvers) {
		resolve();
	}
	entry.pendingExitResolvers = [];

	return cleanupFn;
}
