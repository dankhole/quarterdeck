import type { RuntimeHookEvent, RuntimeHookMetadata } from "./api/task-session.js";

export const MAX_COMPLETED_REPLY_CHARS = 800;

/** Keep direct delivery, recovery and session deduplication on the same text boundary. */
export function boundCompletedReply(text: string): string {
	return text.length > MAX_COMPLETED_REPLY_CHARS ? `${text.slice(0, MAX_COMPLETED_REPLY_CHARS)}\u2026` : text;
}

/** The native foreground replies retained by both live ingest and recovery. */
export function isForegroundCompletionHook(
	event: RuntimeHookEvent,
	metadata: RuntimeHookMetadata | undefined,
): boolean {
	if (metadata?.providerAgentId?.trim()) return false;
	const source = metadata?.source?.trim().toLowerCase();
	const hookEventName = metadata?.hookEventName?.trim().toLowerCase();
	return (
		((source === "codex" || source === "claude") && event === "to_review" && hookEventName === "stop") ||
		(source === "pi" &&
			((event === "to_review" && hookEventName === "agentsettled") ||
				// The reply is complete even while background work defers Review.
				(event === "activity" && hookEventName === "agentsettledbackgroundpending")))
	);
}
