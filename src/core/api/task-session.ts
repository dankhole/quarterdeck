import { z } from "zod";
import { CODEX_SESSION_START_SOURCES } from "../codex-session-start-sources.js";
import { type RuntimeProjectShortcut, runtimeAgentIdSchema, runtimeTaskImageSchema } from "./shared.js";

export const RUNTIME_HOME_TERMINAL_TASK_ID = "__home_terminal__";
export const RUNTIME_DETAIL_TERMINAL_TASK_PREFIX = "__detail_terminal__:";
const RUNTIME_TASK_WORKSPACE_TERMINAL_PREFIX = "__task_workspace_terminal__:";
const workspaceTerminalKindSchema = z.enum(["shell", "command"]);
const workspaceTabIdSchema = z.string().min(1).max(128);
type WorkspaceTerminalKind = z.infer<typeof workspaceTerminalKindSchema>;

export function getRuntimeDetailTerminalTaskId(taskId: string): string {
	return `${RUNTIME_DETAIL_TERMINAL_TASK_PREFIX}${taskId}`;
}

export function getRuntimeTaskWorkspaceTerminalId(taskId: string, kind: WorkspaceTerminalKind, tabId: string): string {
	return `${RUNTIME_TASK_WORKSPACE_TERMINAL_PREFIX}${JSON.stringify([taskId, kind, tabId])}`;
}

export function parseRuntimeTaskWorkspaceTerminalId(
	terminalId: string,
): { taskId: string; kind: WorkspaceTerminalKind; tabId: string } | null {
	if (!terminalId.startsWith(RUNTIME_TASK_WORKSPACE_TERMINAL_PREFIX)) return null;
	try {
		const result = workspaceTerminalIdentitySchema.safeParse(
			JSON.parse(terminalId.slice(RUNTIME_TASK_WORKSPACE_TERMINAL_PREFIX.length)),
		);
		if (!result.success) return null;
		const [taskId, kind, tabId] = result.data;
		return getRuntimeTaskWorkspaceTerminalId(taskId, kind, tabId) === terminalId ? { taskId, kind, tabId } : null;
	} catch {
		return null;
	}
}

const workspaceTerminalIdentitySchema = z.tuple([z.string().min(1), workspaceTerminalKindSchema, workspaceTabIdSchema]);

/** Reserve the entire namespace, including malformed workspace IDs, against agent launches. */
export function isRuntimeManualTerminalTaskId(taskId: string): boolean {
	return (
		taskId === RUNTIME_HOME_TERMINAL_TASK_ID ||
		taskId.startsWith(RUNTIME_DETAIL_TERMINAL_TASK_PREFIX) ||
		taskId.startsWith(RUNTIME_TASK_WORKSPACE_TERMINAL_PREFIX)
	);
}

/** Task terminals (including the default detail shell) need exact process identity for mutations. */
export function isRuntimeTaskScopedTerminalId(taskId: string): boolean {
	return taskId !== RUNTIME_HOME_TERMINAL_TASK_ID && isRuntimeManualTerminalTaskId(taskId);
}

/** Manual terminals share their checkout owner's task-resource lock. Home scopes to the project. */
export function getRuntimeTerminalResourceTaskId(taskId: string): string {
	const workspace = parseRuntimeTaskWorkspaceTerminalId(taskId);
	if (workspace) return workspace.taskId;
	return taskId.startsWith(RUNTIME_DETAIL_TERMINAL_TASK_PREFIX)
		? taskId.slice(RUNTIME_DETAIL_TERMINAL_TASK_PREFIX.length)
		: taskId;
}

export const runtimeTaskSessionStateSchema = z.enum(["idle", "running", "awaiting_review"]);
export type RuntimeTaskSessionState = z.infer<typeof runtimeTaskSessionStateSchema>;

// Input-only compatibility for session records written before failures and
// interruptions became Review detail. Canonical runtime output cannot author
// either value.
const persistedRuntimeTaskSessionStateSchema = z.union([
	runtimeTaskSessionStateSchema,
	z.enum(["failed", "interrupted"]),
]);

export const runtimeTaskSessionReviewReasonSchema = z
	.enum(["attention", "exit", "error", "interrupted", "hook", "stalled", "unconfirmed"])
	.nullable();
export type RuntimeTaskSessionReviewReason = z.infer<typeof runtimeTaskSessionReviewReasonSchema>;

export const runtimeTaskHookActivitySchema = z.object({
	activityText: z.string().nullable().default(null),
	toolName: z.string().nullable().default(null),
	toolInputSummary: z.string().nullable().default(null),
	finalMessage: z.string().nullable().default(null),
	hookEventName: z.string().nullable().default(null),
	notificationType: z.string().nullable().default(null),
	source: z.string().nullable().default(null),
});
export type RuntimeTaskHookActivity = z.infer<typeof runtimeTaskHookActivitySchema>;

export const runtimeTaskInteractionProviderSchema = z.enum(["codex", "claude", "pi"]);
export type RuntimeTaskInteractionProvider = z.infer<typeof runtimeTaskInteractionProviderSchema>;

export const runtimeTaskInteractionKindSchema = z.enum(["permission", "question", "plan_approval", "elicitation"]);
export type RuntimeTaskInteractionKind = z.infer<typeof runtimeTaskInteractionKindSchema>;

export const runtimeTaskInteractionStatusSchema = z.enum(["waiting", "response_submitted", "resolution_unknown"]);
export type RuntimeTaskInteractionStatus = z.infer<typeof runtimeTaskInteractionStatusSchema>;

export const runtimeTaskInteractionResponseKindSchema = z.enum(["submit", "cancel", "provider_denied"]);
export type RuntimeTaskInteractionResponseKind = z.infer<typeof runtimeTaskInteractionResponseKindSchema>;

/**
 * Positive launch-scoped evidence that admitted the current foreground
 * execution. Running remains authoritative until a typed provider or process
 * lifecycle event ends or suspends that execution; elapsed wall-clock time is
 * health information, not a completion signal. A live PTY, terminal bytes, and
 * browser input are deliberately absent: only the current provider hook path
 * can author this record.
 */
export const runtimeTaskNativeWorkEvidenceSchema = z.object({
	provider: runtimeTaskInteractionProviderSchema,
	sessionInstanceId: z.string().min(1),
	providerSessionId: z.string().nullable(),
	turnId: z.string().nullable(),
	promptId: z.string().nullable().default(null),
	hookEventName: z.string().min(1),
	confirmedAt: z.number().int().nonnegative(),
});
export type RuntimeTaskNativeWorkEvidence = z.infer<typeof runtimeTaskNativeWorkEvidenceSchema>;

/**
 * Durable identity and lifecycle for the one provider interaction currently
 * blocking (or recently blocking) a task. The top-level session state remains
 * the execution/review lifecycle; this nested record distinguishes an active
 * wait from a response whose delivery succeeded but whose provider-side
 * resumption has not yet been confirmed.
 */
export const runtimeTaskOutstandingInteractionSchema = z.object({
	provider: runtimeTaskInteractionProviderSchema,
	kind: runtimeTaskInteractionKindSchema,
	status: runtimeTaskInteractionStatusSchema,
	requestEventName: z.string(),
	openedAt: z.number().int().nonnegative(),
	updatedAt: z.number().int().nonnegative(),
	responseSubmittedAt: z.number().int().nonnegative().nullable(),
	responseKind: runtimeTaskInteractionResponseKindSchema.nullable(),
	sessionInstanceId: z.string().nullable(),
	providerSessionId: z.string().nullable(),
	turnId: z.string().nullable(),
	promptId: z.string().nullable(),
	toolUseId: z.string().nullable(),
	elicitationId: z.string().nullable(),
	providerAgentId: z.string().nullable(),
	toolName: z.string().nullable(),
});
export type RuntimeTaskOutstandingInteraction = z.infer<typeof runtimeTaskOutstandingInteractionSchema>;

/** Upper bound on concurrently tracked subagent waits for one task. */
export const MAX_RUNTIME_TASK_SUBAGENT_INTERACTIONS = 32;
/** Upper bound on the open sibling tools one uncorrelated subagent request may belong to. */
export const MAX_RUNTIME_TASK_SUBAGENT_TOOL_CANDIDATES = 16;

/**
 * A subagent wait. A request that could not be bound to exactly one open tool
 * retains every open same-agent candidate; only completion of all of them proves
 * the request is gone.
 */
export const runtimeTaskSubagentInteractionSchema = runtimeTaskOutstandingInteractionSchema.extend({
	candidateToolUseIds: z.array(z.string()).max(MAX_RUNTIME_TASK_SUBAGENT_TOOL_CANDIDATES).optional(),
});
export type RuntimeTaskSubagentInteraction = z.infer<typeof runtimeTaskSubagentInteractionSchema>;

export const runtimeCodexSessionStartSourceSchema = z.enum(CODEX_SESSION_START_SOURCES);

export const runtimeHookMetadataSchema = runtimeTaskHookActivitySchema
	.extend({
		/** Legacy native-hook input for completed assistant text; finalMessage takes precedence. */
		conversationSummaryText: z.string().nullable().default(null),
		sessionId: z.string().nullable().default(null),
		sessionInstanceId: z.string().nullable().default(null),
		turnId: z.string().nullable().default(null),
		promptId: z.string().nullable().default(null),
		toolUseId: z.string().nullable().default(null),
		elicitationId: z.string().nullable().default(null),
		providerAgentId: z.string().nullable().default(null),
		transcriptPath: z.string().nullable().default(null),
		/** Native Codex SessionStart source; separate from the hook provider's source. */
		sessionStartSource: runtimeCodexSessionStartSourceSchema,
		/** Content-free transcript presence retained when reliable SessionStart delivery retries. */
		sessionStartHasTranscript: z.boolean(),
		/** Pi's observed, displayable background workers; zero clears, never lifecycle evidence. */
		backgroundSubagentCount: z.number().int().min(0).max(999),
		/** Claude root Stop left only shell/monitor background work, which may wake the same prompt later. */
		unboundedBackgroundWorkPending: z.boolean(),
	})
	.partial();
export type RuntimeHookMetadata = z.infer<typeof runtimeHookMetadataSchema>;

export const runtimeHookDeliverySchema = z.object({
	id: z.string().uuid(),
	occurredAt: z.number().int().nonnegative(),
});
export type RuntimeHookDelivery = z.infer<typeof runtimeHookDeliverySchema>;

export const runtimeHookEventSchema = z.enum(["to_review", "to_in_progress", "activity"]);
export type RuntimeHookEvent = z.infer<typeof runtimeHookEventSchema>;

/**
 * Content-free provider identity retained only to rebuild the native-hook
 * ordering guard after a runtime restart. This is not task meaning and must
 * never be interpreted by cards, notifications, or other consumers.
 */
export const runtimeTaskProviderHookOrderObservationSchema = z.object({
	event: runtimeHookEventSchema,
	deliveryId: z.string().uuid(),
	occurredAt: z.number().int().nonnegative(),
	source: z.enum(["codex", "claude", "pi"]),
	sessionInstanceId: z.string().min(1),
	providerSessionId: z.string().min(1).nullish(),
	sessionStartHasTranscript: z.boolean().optional(),
	sessionStartSource: runtimeCodexSessionStartSourceSchema.optional(),
	unboundedBackgroundWorkPending: z.boolean().optional(),
	hookEventName: z.string().nullable(),
	notificationType: z.string().nullable(),
	turnId: z.string().nullable(),
	promptId: z.string().nullable(),
	toolUseId: z.string().nullable(),
	elicitationId: z.string().nullable(),
	toolName: z.string().nullable(),
});
export type RuntimeTaskProviderHookOrderObservation = z.infer<typeof runtimeTaskProviderHookOrderObservationSchema>;

/** Local negative ordering evidence, never a provider completion or positive work proof. */
export const runtimeTaskLocalForegroundInterruptSchema = z.object({
	sessionInstanceId: z.string().min(1),
	provider: runtimeTaskInteractionProviderSchema,
	scopeId: z.string().min(1).nullable(),
	occurredAt: z.number().int().nonnegative(),
	toolUseIds: z.array(z.string().min(1)).max(512),
	awaitingNativeStart: z.boolean(),
});
export type RuntimeTaskLocalForegroundInterrupt = z.infer<typeof runtimeTaskLocalForegroundInterruptSchema>;

export { MAX_COMPLETED_REPLY_CHARS } from "../foreground-completion.js";

export const completedAgentResponseSchema = z.object({
	/** The bounded assistant reply, with a trailing ellipsis if truncated. */
	text: z.string(),
	/** Timestamp when this completed foreground response was captured. */
	capturedAt: z.number(),
	/** Which session stop event produced this (first, latest, etc.). */
	sessionIndex: z.number().int().nonnegative(),
});
export type CompletedAgentResponse = z.infer<typeof completedAgentResponseSchema>;

const runtimeTaskSessionSummaryBaseSchema = z.object({
	taskId: z.string(),
	/** Exact board-card generation at admission. Missing on legacy summaries and manual shells. */
	taskCreatedAt: z.number().finite().nonnegative().optional(),
	/** Stable identity for the exact PTY process represented by this summary. */
	sessionInstanceId: z.string().nullable().optional(),
	/** Stable lifecycle operation that launched this session, when applicable. */
	launchOperationId: z.string().nullable().optional(),
	state: persistedRuntimeTaskSessionStateSchema,
	agentId: runtimeAgentIdSchema.nullable(),
	sessionLaunchPath: z.string().nullable().default(null),
	resumeSessionId: z.string().nullable().optional(),
	pid: z.number().nullable(),
	startedAt: z.number().nullable(),
	updatedAt: z.number(),
	lastOutputAt: z.number().nullable(),
	reviewReason: runtimeTaskSessionReviewReasonSchema,
	exitCode: z.number().nullable(),
	lastHookAt: z.number().nullable().default(null),
	/** Provider-recorded occurrence time of the newest accepted launch-scoped hook. */
	lastProviderHookOccurredAt: z.number().int().nonnegative().nullable().default(null),
	/** Bounded durable deduplication window for reliable hook delivery retries. */
	recentProviderHookDeliveryIds: z.array(z.string().uuid()).max(128).default([]),
	/** Bounded content-free history used only to rebuild provider-specific ordering after restart. */
	recentProviderHookOrderObservations: z.array(runtimeTaskProviderHookOrderObservationSchema).max(512).default([]),
	/** Durable-only Ctrl-C boundary; older summaries and browsers may omit it. */
	localForegroundInterrupt: runtimeTaskLocalForegroundInterruptSchema.nullable().optional(),
	latestHookActivity: runtimeTaskHookActivitySchema.nullable().default(null),
	/** Current provider interaction, if user input was requested or its resolution remains unconfirmed. */
	outstandingInteraction: runtimeTaskOutstandingInteractionSchema.nullable().default(null),
	/**
	 * Claude and Codex subagent prompts rendered in the main TUI, one per
	 * `agent_id`. They suspend user-visible Running without replacing the
	 * foreground lifecycle or the foreground interaction above. Claude waits exist
	 * only while that foreground turn is active on a live process; Codex waits
	 * exist while the live process does.
	 */
	subagentInteractions: z
		.array(runtimeTaskSubagentInteractionSchema)
		.max(MAX_RUNTIME_TASK_SUBAGENT_INTERACTIONS)
		.optional(),
	/** Current-launch Pi background worker observation only; null means unknown, not zero workers. */
	backgroundSubagentCount: z.number().int().min(1).max(999).nullable().optional(),
	/** Presentation only: the current native Pi run is waiting on context compaction. */
	piCompactionStallRunId: z.string().min(1).nullable().optional(),
	/** Current launch-scoped proof that admitted a native Codex/Claude/Pi foreground execution. */
	nativeWorkEvidence: runtimeTaskNativeWorkEvidenceSchema.nullable().default(null),
	/** Optimistic explicit Start; never provider work evidence and invalidated on cold hydration. */
	initialWorkConfirmation: z
		.object({
			sessionInstanceId: z.string().min(1),
			deadlineAt: z.number().int().nonnegative(),
		})
		.nullable()
		.optional(),
	stalledSince: z.number().nullable().default(null),
	/** Durable handoff indicating that the next runtime must restore the task's interactive agent session. */
	startupRecoveryRequired: z.boolean().optional(),
	/** Legacy persistence erased the prior semantic state; remain neutral until a new event establishes meaning. */
	startupRecoverySemanticStateUncertain: z.boolean().optional(),
	warningMessage: z.string().nullable().optional(),
	/** Last accepted foreground completion, independent of reply retention. Absent on legacy summaries. */
	foregroundCompletion: z
		.object({
			id: z.string().min(1).max(64),
			completedAt: z.number().int().nonnegative(),
			/** A pre-exit settlement replayed after this exact launch exited successfully. */
			exitSessionInstanceId: z.string().min(1).optional(),
		})
		.optional(),
	completedResponses: z.array(completedAgentResponseSchema).default([]),
	/** Best-effort running preview; never completion or lifecycle evidence. */
	progressMessage: z.string().max(500).nullable().optional(),
});

type ParsedRuntimeTaskSessionSummary = z.infer<typeof runtimeTaskSessionSummaryBaseSchema>;
type NormalizedRuntimeTaskSessionSummary = Omit<ParsedRuntimeTaskSessionSummary, "state"> & {
	state: RuntimeTaskSessionState;
};

/** Exact live launch eligibility for optimistic initial Running, shared by normalization and projections. */
export function hasPendingInitialWorkConfirmation(summary: ParsedRuntimeTaskSessionSummary): boolean {
	return (
		summary.state === "running" &&
		!summary.nativeWorkEvidence &&
		Boolean(summary.sessionInstanceId) &&
		summary.initialWorkConfirmation?.sessionInstanceId === summary.sessionInstanceId &&
		summary.pid !== null
	);
}

/**
 * Returns the subagent prompt that currently blocks the user, if any. Claude
 * renders queued permission prompts oldest first, so the oldest unanswered
 * subagent request owns the dialog. Summaries from older runtimes omit the list.
 */
export function getWaitingSubagentInteraction(summary: {
	subagentInteractions?: readonly RuntimeTaskSubagentInteraction[] | null;
}): RuntimeTaskSubagentInteraction | null {
	let oldest: RuntimeTaskSubagentInteraction | null = null;
	for (const interaction of summary.subagentInteractions ?? []) {
		if (interaction.status === "waiting" && (!oldest || interaction.openedAt < oldest.openedAt)) {
			oldest = interaction;
		}
	}
	return oldest;
}

/**
 * Claude subagents belong to the foreground turn that launched them. Their
 * prompts can only be on screen while that turn is still Running or blocked on
 * its own interaction in a live process; completion, interruption, exit,
 * replacement, and cold hydration retire every subagent wait with it.
 *
 * Codex thread-spawned agents outlive the root turn: Codex keeps routing their
 * approvals to the main TUI after a root Stop or Interrupt. Their waits last
 * while the live process does; exit, replacement, cold hydration, and
 * foreground session navigation retire them.
 */
export function canSummaryHoldSubagentInteractions(
	summary: Pick<NormalizedRuntimeTaskSessionSummary, "agentId" | "pid" | "state" | "outstandingInteraction">,
): boolean {
	if (summary.pid === null) return false;
	if (summary.agentId === "codex") return true;
	const foregroundStatus = summary.outstandingInteraction?.status;
	return summary.state === "running" || foregroundStatus === "waiting" || foregroundStatus === "response_submitted";
}

export interface NormalizeRuntimeTaskSessionSummaryOptions {
	/** Hydrated native execution evidence belongs to a process owned by the previous runtime. */
	invalidateNativeWorkEvidence?: boolean;
}

/**
 * Normalize legacy and contradictory records into the conservative canonical
 * session contract. Compatibility input may still contain old top-level
 * `failed`/`interrupted` values, but normal runtime output represents both as
 * Review plus a reason. An interaction always outranks Running.
 */
export function normalizeRuntimeTaskSessionSummary(
	summary: ParsedRuntimeTaskSessionSummary,
	options: NormalizeRuntimeTaskSessionSummaryOptions = {},
): NormalizedRuntimeTaskSessionSummary {
	const migratedLegacyInterrupted =
		summary.state === "interrupted" && typeof summary.startupRecoveryRequired !== "boolean";
	let next: NormalizedRuntimeTaskSessionSummary = {
		...summary,
		state: summary.state === "failed" || summary.state === "interrupted" ? "awaiting_review" : summary.state,
		reviewReason:
			summary.state === "failed" ? "error" : summary.state === "interrupted" ? "interrupted" : summary.reviewReason,
		nativeWorkEvidence:
			summary.state === "failed" || summary.state === "interrupted" ? null : summary.nativeWorkEvidence,
		...(migratedLegacyInterrupted
			? { startupRecoveryRequired: true, startupRecoverySemanticStateUncertain: true }
			: {}),
	};

	if (
		next.localForegroundInterrupt &&
		(next.state === "idle" ||
			next.localForegroundInterrupt.sessionInstanceId !== next.sessionInstanceId ||
			next.localForegroundInterrupt.provider !== next.agentId)
	) {
		next = { ...next, localForegroundInterrupt: null };
	}

	const interaction = next.outstandingInteraction;
	if (interaction) {
		const reviewReason =
			interaction.status === "resolution_unknown"
				? "error"
				: interaction.kind === "permission"
					? "hook"
					: "attention";
		next = {
			...next,
			state: "awaiting_review",
			reviewReason,
			nativeWorkEvidence: null,
		};
	}

	const isSupportedNativeAgent = next.agentId === "codex" || next.agentId === "claude" || next.agentId === "pi";
	if (next.state === "running" && isSupportedNativeAgent) {
		const evidence = next.nativeWorkEvidence;
		const validInitialStart = !options.invalidateNativeWorkEvidence && hasPendingInitialWorkConfirmation(next);
		const invalidEvidence =
			options.invalidateNativeWorkEvidence === true ||
			!evidence ||
			evidence.provider !== next.agentId ||
			!next.sessionInstanceId ||
			evidence.sessionInstanceId !== next.sessionInstanceId ||
			next.pid === null;
		if (invalidEvidence && !validInitialStart) {
			next = {
				...next,
				state: "awaiting_review",
				reviewReason: options.invalidateNativeWorkEvidence ? "interrupted" : "unconfirmed",
				nativeWorkEvidence: null,
				...(options.invalidateNativeWorkEvidence ? { pid: null, startupRecoveryRequired: true } : {}),
			};
		} else if (next.reviewReason !== null) {
			next = { ...next, reviewReason: null };
		}
	}

	if (
		next.initialWorkConfirmation &&
		(next.state !== "running" ||
			next.nativeWorkEvidence ||
			next.initialWorkConfirmation.sessionInstanceId !== next.sessionInstanceId ||
			options.invalidateNativeWorkEvidence)
	) {
		next = { ...next, initialWorkConfirmation: null };
	}
	if (next.state !== "running" && next.nativeWorkEvidence) {
		next = { ...next, nativeWorkEvidence: null };
	}
	if (next.state === "idle") {
		next = {
			...next,
			reviewReason: null,
			outstandingInteraction: null,
			nativeWorkEvidence: null,
		};
	}
	const piEvidence = next.nativeWorkEvidence;
	const hasLivePiWork =
		options.invalidateNativeWorkEvidence !== true &&
		next.agentId === "pi" &&
		next.state === "running" &&
		next.pid !== null &&
		Boolean(next.sessionInstanceId) &&
		piEvidence?.provider === "pi" &&
		piEvidence.sessionInstanceId === next.sessionInstanceId;
	if (!hasLivePiWork && next.backgroundSubagentCount != null) next = { ...next, backgroundSubagentCount: null };
	if (next.piCompactionStallRunId && (!hasLivePiWork || next.piCompactionStallRunId !== piEvidence?.turnId)) {
		next = { ...next, piCompactionStallRunId: null };
	}
	if (
		next.progressMessage &&
		(next.state !== "running" || !next.nativeWorkEvidence || options.invalidateNativeWorkEvidence)
	) {
		next = { ...next, progressMessage: null };
	}
	if (
		next.subagentInteractions?.length &&
		(options.invalidateNativeWorkEvidence === true || !canSummaryHoldSubagentInteractions(next))
	) {
		next = { ...next, subagentInteractions: [] };
	}
	return next;
}

export const runtimeTaskSessionSummarySchema = z.preprocess(
	(input) => {
		if (typeof input !== "object" || input === null || Array.isArray(input)) return input;
		// Both sessions.json and pending transaction journals use this boundary.
		// An explicitly present canonical history, including [], always wins.
		if (Object.hasOwn(input, "completedResponses") || !Object.hasOwn(input, "conversationSummaries")) return input;
		const legacy = input as Record<string, unknown>;
		return { ...legacy, completedResponses: legacy.conversationSummaries };
	},
	runtimeTaskSessionSummaryBaseSchema.transform((summary) => normalizeRuntimeTaskSessionSummary(summary)),
);
export type RuntimeTaskSessionSummary = z.infer<typeof runtimeTaskSessionSummarySchema>;

export const runtimeTaskSessionStartRequestSchema = z.object({
	taskId: z.string(),
	launchOperationId: z.string().trim().min(1).max(128).optional(),
	prompt: z.string(),
	images: z.array(runtimeTaskImageSchema).optional(),
	agentId: runtimeAgentIdSchema.optional(),
	resumeConversation: z.boolean().optional(),
	awaitReview: z.boolean().optional(),
	baseRef: z.string(),
	useWorktree: z.boolean().optional(),
	cols: z.number().int().positive().optional(),
	rows: z.number().int().positive().optional(),
});
export type RuntimeTaskSessionStartRequest = z.infer<typeof runtimeTaskSessionStartRequestSchema>;

export const runtimeTaskSessionStartResponseSchema = z.object({
	ok: z.boolean(),
	summary: runtimeTaskSessionSummarySchema.nullable(),
	error: z.string().optional(),
});
export type RuntimeTaskSessionStartResponse = z.infer<typeof runtimeTaskSessionStartResponseSchema>;

export const runtimeTaskSessionStopRequestSchema = z.object({
	taskId: z.string(),
	waitForExit: z.boolean().optional(),
	sessionInstanceId: z.string().trim().min(1).optional(),
});
export type RuntimeTaskSessionStopRequest = z.infer<typeof runtimeTaskSessionStopRequestSchema>;

export const runtimeTaskSessionStopOutcomeSchema = z.enum([
	"requested",
	"not_running",
	"exited",
	"timed_out",
	"failed",
]);
export type RuntimeTaskSessionStopOutcome = z.infer<typeof runtimeTaskSessionStopOutcomeSchema>;

export const runtimeTaskSessionStopResponseSchema = z.object({
	ok: z.boolean(),
	summary: runtimeTaskSessionSummarySchema.nullable(),
	didExit: z.boolean().nullable(),
	outcome: runtimeTaskSessionStopOutcomeSchema,
	error: z.string().optional(),
});
export type RuntimeTaskSessionStopResponse = z.infer<typeof runtimeTaskSessionStopResponseSchema>;

const runtimeTaskSessionTextInputRequestSchema = z
	.object({
		taskId: z.string(),
		text: z.string(),
		appendNewline: z.boolean().optional(),
		intent: z.enum(["write", "submit"]),
		// Workspace terminal text targets this exact process.
		sessionInstanceId: z.string().min(1).optional(),
		// Board replies target this exact live launch before writing any bytes.
		replyToSessionInstanceId: z.string().min(1).optional(),
	})
	.strict();

export const TERMINAL_IMAGE_PASTE_MAX_BYTES = 20 * 1024 * 1024;
export const TERMINAL_IMAGE_PASTE_MAX_COUNT = 10;

const terminalPasteImageSchema = runtimeTaskImageSchema.extend({
	data: z
		.string()
		.min(4)
		.max(Math.ceil(TERMINAL_IMAGE_PASTE_MAX_BYTES / 3) * 4)
		.regex(/^[A-Za-z0-9+/]+={0,2}$/)
		.refine((data) => data.length % 4 === 0),
	mimeType: z.string().refine((mime) => ["image/png", "image/jpeg", "image/gif", "image/webp"].includes(mime)),
});

export const runtimeTaskSessionInputRequestSchema = z.union([
	runtimeTaskSessionTextInputRequestSchema,
	z
		.object({
			taskId: z.string(),
			sessionInstanceId: z.string().min(1),
			intent: z.literal("write"),
			images: z
				.array(terminalPasteImageSchema)
				.min(1)
				.max(TERMINAL_IMAGE_PASTE_MAX_COUNT)
				.refine(
					(images) =>
						images.reduce((sum, image) => sum + image.data.length, 0) <=
						Math.ceil(TERMINAL_IMAGE_PASTE_MAX_BYTES / 3) * 4,
					"Pasted images must total at most 20 MB.",
				),
		})
		.strict(),
]);
export type RuntimeTaskSessionInputRequest = z.infer<typeof runtimeTaskSessionInputRequestSchema>;

export const runtimeTaskSessionInputResponseSchema = z.object({
	ok: z.boolean(),
	summary: runtimeTaskSessionSummarySchema.nullable(),
	error: z.string().optional(),
});
export type RuntimeTaskSessionInputResponse = z.infer<typeof runtimeTaskSessionInputResponseSchema>;

/** Canonical SHA-256 input for a saved command launch. The shortcut ID is checked separately. */
export function getTaskWorkspaceCommandDigestInput({ label, command, kind, preview }: RuntimeProjectShortcut): string {
	return JSON.stringify([
		label,
		command,
		kind ?? "run",
		preview ? [preview.port, preview.path ?? "/", preview.taskPort ?? false] : null,
	]);
}

export const runtimeShellSessionStartRequestSchema = z
	.object({
		taskId: z.string(),
		expectedExitedSessionInstanceId: z.string().min(1).optional(),
		cols: z.number().int().positive().optional(),
		rows: z.number().int().positive().optional(),
		projectTaskId: z.string().optional(),
		/** Required for the default detail shell; auxiliary terminals carry it in workspace. */
		taskCreatedAt: z.number().finite().nonnegative().optional(),
		baseRef: z.string().optional(),
		workspace: z
			.object({
				kind: workspaceTerminalKindSchema,
				tabId: workspaceTabIdSchema,
				taskCreatedAt: z.number().finite().nonnegative(),
				/** Optional for legacy callers. Keep inside the strict object so old runtimes cannot silently ignore it. */
				expectedCommandDigest: z
					.string()
					.regex(/^[a-f0-9]{64}$/u)
					.optional(),
			})
			.strict()
			.refine((workspace) => workspace.kind === "command" || workspace.expectedCommandDigest === undefined, {
				path: ["expectedCommandDigest"],
				message: "Only saved commands carry a command digest.",
			})
			.optional(),
	})
	.refine((request) => request.workspace !== undefined || request.baseRef !== undefined, {
		path: ["baseRef"],
		message: "A base ref is required for a legacy shell request.",
	})
	.refine(
		(request) => !request.projectTaskId || request.workspace !== undefined || request.taskCreatedAt !== undefined,
		{
			path: ["taskCreatedAt"],
			message: "Starting a task detail shell requires the current task generation.",
		},
	);
export type RuntimeShellSessionStartRequest = z.infer<typeof runtimeShellSessionStartRequestSchema>;

export const runtimeShellSessionStartResponseSchema = z.object({
	ok: z.boolean(),
	hadExistingSession: z.boolean(),
	summary: runtimeTaskSessionSummarySchema.nullable(),
	shellBinary: z.string().nullable().optional(),
	error: z.string().optional(),
});
export type RuntimeShellSessionStartResponse = z.infer<typeof runtimeShellSessionStartResponseSchema>;

export const runtimeHookIngestRequestSchema = z.object({
	taskId: z.string(),
	projectId: z.string(),
	event: runtimeHookEventSchema,
	metadata: runtimeHookMetadataSchema.optional(),
	delivery: runtimeHookDeliverySchema.optional(),
});
export type RuntimeHookIngestRequest = z.infer<typeof runtimeHookIngestRequestSchema>;

export const runtimeHookIngestResponseSchema = z.object({
	ok: z.boolean(),
	error: z.string().optional(),
});
export type RuntimeHookIngestResponse = z.infer<typeof runtimeHookIngestResponseSchema>;
