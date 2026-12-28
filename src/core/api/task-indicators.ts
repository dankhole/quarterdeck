import { PI_COMPACTION_STALL_TEXT } from "../pi-run-warning.js";
import {
	getWaitingSubagentInteraction,
	hasPendingInitialWorkConfirmation,
	type RuntimeTaskHookActivity,
	type RuntimeTaskInteractionKind,
	type RuntimeTaskSessionSummary,
} from "./task-session.js";

export type RuntimeTaskIndicatorKind =
	| "idle"
	| "running"
	| "unconfirmed"
	| "approval_required"
	| "response_pending"
	| "interaction_unknown"
	| "review_ready"
	| "needs_input"
	| "completed"
	| "error"
	| "stalled"
	| "interrupted";

export type RuntimeTaskIndicatorTone = "neutral" | "running" | "review" | "needs_input" | "error";

export type RuntimeTaskIndicatorColumn = "active" | "stopped" | "silent";

export type RuntimeTaskIndicatorNotification = "permission" | "review" | "failure";

export type RuntimeTaskPublicStatus = "none" | "running" | "review" | "needs_input" | "error";

export interface RuntimeTaskIndicatorState {
	kind: RuntimeTaskIndicatorKind;
	publicStatus: RuntimeTaskPublicStatus;
	tone: RuntimeTaskIndicatorTone;
	column: RuntimeTaskIndicatorColumn;
	notification: RuntimeTaskIndicatorNotification | null;
	approvalRequired: boolean;
	needsInput: boolean;
	reviewReady: boolean;
	failure: boolean;
	hookReview: boolean;
}

export type RuntimeSessionWorkColumn = "in_progress" | "review";

/** Reject summaries from an earlier card that used the same task ID. Prefer the launch time
 * over the update time: a delayed update from an older launch can arrive after creation. */
export function sessionSummaryMatchesTask(
	task: { id: string; createdAt: number },
	summary: Pick<RuntimeTaskSessionSummary, "taskId" | "taskCreatedAt" | "startedAt" | "updatedAt">,
): boolean {
	if (summary.taskId !== task.id) return false;
	return summary.taskCreatedAt !== undefined
		? summary.taskCreatedAt === task.createdAt
		: (summary.startedAt ?? summary.updatedAt) >= task.createdAt;
}

/**
 * Returns the browser-owned work column implied by authoritative runtime
 * session state. Keeping this mapping in the shared semantic layer prevents
 * hydration, live projection, and diagnostics from inventing separate rules.
 */
export function getRuntimeSessionWorkColumn(summary: RuntimeTaskSessionSummary): RuntimeSessionWorkColumn | null {
	const publicStatus = deriveTaskIndicatorState(summary).publicStatus;
	if (publicStatus === "running") return "in_progress";
	if (publicStatus !== "none") return "review";
	return null;
}

function createIndicatorState(
	kind: RuntimeTaskIndicatorKind,
	{
		tone,
		column,
		notification = null,
		approvalRequired = false,
		needsInput = false,
		reviewReady = false,
		failure = false,
		hookReview = false,
	}: {
		tone: RuntimeTaskIndicatorTone;
		column: RuntimeTaskIndicatorColumn;
		notification?: RuntimeTaskIndicatorNotification | null;
		approvalRequired?: boolean;
		needsInput?: boolean;
		reviewReady?: boolean;
		failure?: boolean;
		hookReview?: boolean;
	},
): RuntimeTaskIndicatorState {
	const publicStatus: RuntimeTaskPublicStatus =
		kind === "idle"
			? "none"
			: kind === "running"
				? "running"
				: needsInput
					? "needs_input"
					: failure
						? "error"
						: "review";
	return {
		kind,
		publicStatus,
		tone,
		column,
		notification,
		approvalRequired,
		needsInput,
		reviewReady,
		failure,
		hookReview,
	};
}

export function isPermissionActivity(activity: RuntimeTaskHookActivity | null | undefined): boolean {
	if (!activity) {
		return false;
	}
	const hook = activity.hookEventName?.toLowerCase() ?? "";
	const source = activity.source?.toLowerCase() ?? "";
	// Claude Notification hooks are presentation signals with human-readable
	// text, not an exact actionable interaction identity. Persisted legacy
	// notification activity must not be promoted back into task authority.
	if (source === "claude" && hook === "notification") return false;
	const notif = activity.notificationType?.toLowerCase() ?? "";
	const text = activity.activityText?.toLowerCase() ?? "";
	return (
		hook === "permissionrequest" ||
		notif === "permission_prompt" ||
		notif === "permission.asked" ||
		text === "waiting for approval"
	);
}

function createWaitingInteractionIndicatorState(kind: RuntimeTaskInteractionKind): RuntimeTaskIndicatorState {
	if (kind === "permission") {
		return createIndicatorState("approval_required", {
			tone: "needs_input",
			column: "stopped",
			notification: "permission",
			approvalRequired: true,
			needsInput: true,
			hookReview: true,
		});
	}
	return createIndicatorState("needs_input", {
		tone: "review",
		column: "stopped",
		notification: "review",
		needsInput: true,
	});
}

export function deriveTaskIndicatorState(summary: RuntimeTaskSessionSummary): RuntimeTaskIndicatorState {
	const interaction = summary.outstandingInteraction ?? null;
	// A subagent prompt shown in the main TUI blocks the user even while the
	// foreground turn is Running or its own answered prompt awaits provider
	// confirmation. An unanswered foreground interaction keeps precedence.
	const subagentInteraction = interaction?.status === "waiting" ? null : getWaitingSubagentInteraction(summary);
	if (subagentInteraction) {
		return createWaitingInteractionIndicatorState(subagentInteraction.kind);
	}
	if (interaction?.status === "response_submitted") {
		return createIndicatorState("response_pending", {
			tone: "review",
			column: "stopped",
		});
	}
	if (interaction?.status === "resolution_unknown") {
		return createIndicatorState("interaction_unknown", {
			tone: "error",
			column: "stopped",
			notification: "failure",
			failure: true,
		});
	}
	if (interaction?.status === "waiting") {
		return createWaitingInteractionIndicatorState(interaction.kind);
	}

	if (summary.state === "running") {
		const evidence = summary.nativeWorkEvidence;
		if (
			(summary.agentId === "codex" || summary.agentId === "claude" || summary.agentId === "pi") &&
			!hasPendingInitialWorkConfirmation(summary) &&
			(!evidence ||
				evidence.provider !== summary.agentId ||
				evidence.sessionInstanceId !== summary.sessionInstanceId ||
				summary.pid === null)
		) {
			return createIndicatorState("unconfirmed", {
				tone: "review",
				column: "stopped",
			});
		}
		return createIndicatorState("running", {
			tone: "running",
			column: "active",
		});
	}

	if (summary.state === "awaiting_review") {
		switch (summary.reviewReason) {
			case "hook":
				return createIndicatorState("review_ready", {
					tone: "review",
					column: "stopped",
					notification: "review",
					reviewReady: true,
					hookReview: true,
				});
			case "attention":
				return createIndicatorState("interrupted", {
					tone: "neutral",
					column: "silent",
				});
			case "exit":
				return createIndicatorState("completed", {
					tone: "review",
					column: "stopped",
					notification: summary.exitCode === 0 ? "review" : "failure",
					reviewReady: true,
				});
			case "error":
				return createIndicatorState("error", {
					tone: "error",
					column: "stopped",
					notification: "failure",
					failure: true,
				});
			case "interrupted":
				return createIndicatorState("interrupted", {
					tone: "neutral",
					column: "silent",
				});
			case "stalled":
				return createIndicatorState("stalled", {
					tone: "review",
					column: "stopped",
					reviewReady: true,
				});
			case "unconfirmed":
				return createIndicatorState("unconfirmed", {
					tone: "review",
					column: "stopped",
				});
			default:
				return createIndicatorState("review_ready", {
					tone: "review",
					column: "stopped",
					reviewReady: true,
				});
		}
	}

	return createIndicatorState("idle", {
		tone: "neutral",
		column: "stopped",
	});
}

/** A Pi hook can carry the same warning until the model produces output again. */
export function isPiModelStallActivity(activity: RuntimeTaskHookActivity | null): boolean {
	return (
		activity?.source === "pi" &&
		(activity.hookEventName === "ModelStalled" ||
			activity.activityText?.startsWith("No model output since ") === true)
	);
}

export function isPiBackgroundPendingActivity(activity: RuntimeTaskHookActivity | null): boolean {
	return (
		activity?.source === "pi" &&
		(activity.hookEventName === "AgentSettledBackgroundPending" || activity.hookEventName === "ModelResumed") &&
		/^(?:1 background subagent running|\d+ background subagents running|Background subagent work running|Waiting for background work to settle)\b/u.test(
			activity.activityText ?? "",
		)
	);
}

/** Selects display-only Pi status text without using it as evidence of Running. */
export function getRunningPiTaskActivityText(summary: RuntimeTaskSessionSummary | null | undefined): string | null {
	if (summary?.agentId !== "pi" || deriveTaskIndicatorState(summary).publicStatus !== "running") return null;
	if (summary.piCompactionStallRunId && summary.piCompactionStallRunId === summary.nativeWorkEvidence?.turnId) {
		return PI_COMPACTION_STALL_TEXT;
	}

	const activity = summary.latestHookActivity;
	if (activity?.source !== "pi") return null;
	const text = activity.activityText?.split(" · Final: ", 1)[0]?.trim();
	if (!text) return null;

	return isPiModelStallActivity(activity) || isPiBackgroundPendingActivity(activity) ? text : null;
}

/** A clean exit is already review-ready, even if its native Stop is still in the outbox. */
export function getTaskReviewExitSessionInstanceId(summary: RuntimeTaskSessionSummary): string | undefined {
	return summary.state === "awaiting_review" &&
		summary.reviewReason === "exit" &&
		summary.exitCode === 0 &&
		summary.pid === null
		? summary.sessionInstanceId || undefined
		: undefined;
}

/** A retained completion does not identify a later wait, interruption, or unrelated process exit. */
export function getTaskReviewCompletion(
	summary: RuntimeTaskSessionSummary,
	indicator = deriveTaskIndicatorState(summary),
): RuntimeTaskSessionSummary["foregroundCompletion"] {
	if (!indicator.reviewReady) return undefined;
	const completion = summary.foregroundCompletion;
	if (indicator.hookReview) return completion;
	const exit = getTaskReviewExitSessionInstanceId(summary);
	return exit && completion?.exitSessionInstanceId === exit ? completion : undefined;
}

export interface TaskReviewNotificationIdentity {
	reviewCompletionId?: string;
	reviewExitSessionInstanceId?: string;
}

export function taskReviewNotificationIdentity(
	summary: RuntimeTaskSessionSummary,
	indicator = deriveTaskIndicatorState(summary),
): TaskReviewNotificationIdentity {
	const completion = getTaskReviewCompletion(summary, indicator);
	const exit = getTaskReviewExitSessionInstanceId(summary);
	return {
		...(completion ? { reviewCompletionId: completion.id } : {}),
		...(exit ? { reviewExitSessionInstanceId: exit } : {}),
	};
}

export function hasNewTaskReviewCompletion(
	previous: TaskReviewNotificationIdentity,
	next: TaskReviewNotificationIdentity,
): boolean {
	if (next.reviewExitSessionInstanceId) {
		// Batching can hide Running. Announce the clean exit once, not again
		// when the outbox later supplies its missing completion identity.
		if (previous.reviewExitSessionInstanceId !== next.reviewExitSessionInstanceId) return true;
		if (!previous.reviewCompletionId) return false;
	}
	return next.reviewCompletionId !== undefined && next.reviewCompletionId !== previous.reviewCompletionId;
}

/**
 * Returns whether one authoritative mutation newly entered an ordinary
 * review-ready result. Notifications must use this same
 * semantic edge instead of reclassifying raw provider events.
 */
export function didEnterTaskReviewReady(previous: RuntimeTaskSessionSummary, next: RuntimeTaskSessionSummary): boolean {
	const previousIndicator = deriveTaskIndicatorState(previous);
	const nextIndicator = deriveTaskIndicatorState(next);
	return (
		next.state === "awaiting_review" &&
		nextIndicator.reviewReady &&
		nextIndicator.notification === "review" &&
		(!(previousIndicator.reviewReady && previousIndicator.notification === "review") ||
			hasNewTaskReviewCompletion(
				taskReviewNotificationIdentity(previous, previousIndicator),
				taskReviewNotificationIdentity(next, nextIndicator),
			))
	);
}
