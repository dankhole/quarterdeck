import { deriveTaskIndicatorState } from "@runtime-contract";
import type { RuntimeTaskSessionSummary } from "@/runtime/types";

/**
 * The five task states every surface shows the same way: board cards, the
 * Tasks and All tasks side panels, and project activity counts. Permission
 * requests and questions are one "needs input" state; the detail lives in the
 * agent chat.
 */
export type TaskStatusVisual = "running" | "needs_input" | "failed" | "review" | "not_started" | "idle";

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

/**
 * Maps authoritative runtime session state to the shared visual state.
 *
 * The visual is one of five icons; the label is the accessible name and tooltip,
 * and keeps the distinctions the icon drops (for example "Interrupted" or
 * "Ready for review · Exited with code 1"). Only review-ready work gets the
 * review icon, so a task interrupted by a runtime restart never looks finished.
 */
export function presentTaskStatus(summary: RuntimeTaskSessionSummary | null): TaskStatusPresentation {
	if (!summary) return { visual: "not_started", label: LABELS.not_started };
	const indicator = deriveTaskIndicatorState(summary);
	switch (indicator.kind) {
		case "running":
			return { visual: "running", label: LABELS.running };
		case "approval_required":
		case "needs_input":
			return { visual: "needs_input", label: LABELS.needs_input };
		case "error":
			return { visual: "failed", label: LABELS.failed };
		case "interaction_unknown":
			return { visual: "failed", label: `${LABELS.failed} · Response outcome unknown` };
		case "completed":
			return {
				visual: "review",
				label:
					summary.exitCode === 0 || summary.exitCode === null
						? LABELS.review
						: `${LABELS.review} · Exited with code ${summary.exitCode}`,
			};
		case "stalled":
			return { visual: "review", label: `${LABELS.review} · Stalled` };
		case "review_ready":
			return { visual: "review", label: LABELS.review };
		case "response_pending":
			return { visual: "idle", label: "Response sent" };
		case "unconfirmed":
			return { visual: "idle", label: "Not confirmed running" };
		case "interrupted":
			return { visual: "idle", label: "Interrupted" };
		default:
			return { visual: "idle", label: LABELS.idle };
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
