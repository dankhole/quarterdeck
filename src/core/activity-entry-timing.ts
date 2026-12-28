import { getTaskReviewCompletion, type RuntimeTaskPublicStatus } from "./api/task-indicators.js";
import { getWaitingSubagentInteraction, type RuntimeTaskSessionSummary } from "./api/task-session.js";
import type { TaskStatusVisual } from "./task-presentation.js";

export function activityEntryTiming(
	status: TaskStatusVisual | RuntimeTaskPublicStatus,
	summary: RuntimeTaskSessionSummary,
	fallbackAt: number,
): { waitingSince: number; reviewMarker: string | null } {
	if (status === "review") {
		const completion = getTaskReviewCompletion(summary);
		if (completion) {
			return { waitingSince: completion.completedAt, reviewMarker: `completion:${completion.id}` };
		}
		// Preserve existing Seen marks for legacy summaries and non-hook outcomes.
		const response = summary.completedResponses.reduce<(typeof summary.completedResponses)[number] | undefined>(
			(latest, candidate) => (!latest || candidate.capturedAt >= latest.capturedAt ? candidate : latest),
			undefined,
		);
		const marker = `${summary.reviewReason}:${summary.exitCode ?? ""}`;
		return {
			// A newer hook can finish a turn without capturing a reply. A redraw or restore
			// alone should not move an earlier result ahead of fresh work.
			waitingSince: response
				? Math.max(response.capturedAt, summary.lastHookAt ?? 0)
				: (summary.lastHookAt ?? summary.updatedAt),
			// Activity and recovery can change timestamps without producing a new review.
			reviewMarker: response ? `${marker}:${response.sessionIndex}:${response.capturedAt}` : marker,
		};
	}
	if (status === "needs_input") {
		const interaction =
			summary.outstandingInteraction?.status === "waiting"
				? summary.outstandingInteraction
				: getWaitingSubagentInteraction(summary);
		return { waitingSince: interaction?.openedAt ?? summary.updatedAt, reviewMarker: null };
	}
	return {
		waitingSince: status === "failed" || status === "error" ? summary.updatedAt : fallbackAt,
		reviewMarker: null,
	};
}
