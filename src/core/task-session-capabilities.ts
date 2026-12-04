import type { RuntimeTaskSessionSummary } from "./api/task-session";

/** Positive evidence of a prior chat. Workspace metadata and launch errors alone are not evidence. */
export function hasTaskSessionEvidence(summary: RuntimeTaskSessionSummary | null | undefined): boolean {
	if (!summary) return false;
	return (
		summary.pid != null ||
		summary.startedAt != null ||
		Boolean(summary.resumeSessionId?.trim()) ||
		summary.lastHookAt != null ||
		Boolean(summary.outstandingInteraction) ||
		summary.completedResponses.length > 0 ||
		Boolean(summary.sessionInstanceId?.trim())
	);
}
