import type { RuntimeHookMetadata } from "./api/task-session.js";

export const PI_COMPACTION_STALL_TEXT = "Compaction is taking longer than expected";

export function isPiCompactionWarningHook(metadata: RuntimeHookMetadata | undefined): boolean {
	if (metadata?.source?.trim().toLowerCase() !== "pi") return false;
	const hook = metadata.hookEventName?.trim().toLowerCase();
	return hook === "compactionstalled" || hook === "compactionended";
}

export function describePiBackgroundPending(count: number): string {
	if (count === 0) return "Waiting for background work to settle";
	return `${count} background ${count === 1 ? "subagent" : "subagents"} running`;
}
