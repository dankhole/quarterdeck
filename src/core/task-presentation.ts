import type { RuntimeTaskIndicatorKind } from "./api/task-indicators.js";

// Also serialized into the hosted phone page. Keep this module free of runtime dependencies.
export const ACTIVITY_GROUPS = [
	{ id: "in_progress", label: "In progress" },
	{ id: "review", label: "Review" },
] as const;

/** Only the glyph is shared. Accessible labels can include platform-specific detail. */
export const TASK_STATUS_VISUAL = {
	idle: "idle",
	running: "running",
	unconfirmed: "idle",
	approval_required: "needs_input",
	response_pending: "idle",
	interaction_unknown: "failed",
	review_ready: "review",
	needs_input: "needs_input",
	completed: "review",
	error: "failed",
	stalled: "review",
	interrupted: "idle",
	not_started: "not_started",
} as const satisfies Record<RuntimeTaskIndicatorKind | "not_started", string>;

export type TaskStatusVisual = (typeof TASK_STATUS_VISUAL)[keyof typeof TASK_STATUS_VISUAL];
