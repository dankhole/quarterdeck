import { deriveTaskIndicatorState } from "./task-indicators.js";
import type { RuntimeTaskSessionSummary } from "./task-session.js";

function hasLiveOrdinaryAgentPrompt(
	summary: RuntimeTaskSessionSummary | null | undefined,
): summary is RuntimeTaskSessionSummary {
	return Boolean(
		summary?.pid != null &&
			(summary.agentId === "codex" || summary.agentId === "claude" || summary.agentId === "pi") &&
			summary.sessionInstanceId &&
			!summary.outstandingInteraction,
	);
}

/** A board reply targets an ordinary, live agent prompt, never an approval or a replacement PTY. */
export function canSendTaskQuickReply(summary: RuntimeTaskSessionSummary | null | undefined): boolean {
	return hasLiveOrdinaryAgentPrompt(summary) && deriveTaskIndicatorState(summary).kind === "review_ready";
}

/** Mobile may also type ahead during a proven foreground turn, never an unconfirmed launch or interaction wait. */
export function canSendMobileTaskInput(summary: RuntimeTaskSessionSummary | null | undefined): boolean {
	if (!hasLiveOrdinaryAgentPrompt(summary)) return false;
	const indicator = deriveTaskIndicatorState(summary).kind;
	if (indicator === "review_ready") return true;
	return (
		indicator === "running" &&
		summary.state === "running" &&
		summary.nativeWorkEvidence?.provider === summary.agentId &&
		summary.nativeWorkEvidence.sessionInstanceId === summary.sessionInstanceId
	);
}

export const TASK_QUICK_REPLY_MAX_LENGTH = 8_000;
