import { deriveTaskIndicatorState, TASK_STATUS_VISUAL, type TaskStatusVisual } from "@runtime-contract";
import type { RuntimeTaskSessionSummary } from "@/runtime/types";

export type { TaskStatusVisual } from "@runtime-contract";

export interface TaskStatusPresentation {
	visual: TaskStatusVisual;
	/** Short accessible name and tooltip for an icon-only status. */
	label: string;
}

const LABELS: Record<TaskStatusVisual, string> = {
	running: "Running",
	needs_input: "Needs input",
	failed: "Failed",
	review: "Ready for review",
	not_started: "Not started",
	idle: "Idle",
};

export function taskStatusLabel(visual: TaskStatusVisual): string {
	return LABELS[visual];
}

/** Desktop tooltips retain session details that the shared glyph doesn't convey. */
export function presentTaskStatus(summary: RuntimeTaskSessionSummary | null): TaskStatusPresentation {
	const kind = summary ? deriveTaskIndicatorState(summary).kind : "not_started";
	const visual = TASK_STATUS_VISUAL[kind];
	const label = LABELS[visual];
	switch (kind) {
		case "interaction_unknown":
			return { visual, label: `${label} · Response outcome unknown` };
		case "completed":
			return { visual, label: summary?.exitCode ? `${label} · Exited with code ${summary.exitCode}` : label };
		case "stalled":
			return { visual, label: `${label} · Stalled` };
		case "response_pending":
			return { visual, label: "Response sent" };
		case "unconfirmed":
			return { visual, label: "Not confirmed running" };
		case "interrupted":
			return { visual, label: "Interrupted" };
		default:
			return { visual, label };
	}
}

/** Attention order used inside Review lists: needs input, failed, ready, then everything else. */
export const TASK_STATUS_ATTENTION_ORDER: Record<TaskStatusVisual, number> = {
	needs_input: 0,
	failed: 1,
	review: 2,
	running: 3,
	idle: 4,
	not_started: 5,
};
