import {
	deriveTaskIndicatorState,
	getRuntimeSessionWorkColumn,
	type RuntimeProjectStateResponse,
	sessionSummaryMatchesTask,
} from "../core";
import { getWaitingSubagentInteraction } from "../core/api/task-session.js";
import { MOBILE_MAX_SNAPSHOT_BYTES, type MobileActivityTask, type MobileResponse } from "./mobile-protocol.js";
import {
	fitMobileTaskIdentityBudget,
	type PeekTaskUncommittedChanges,
	projectMobileTaskIdentity,
} from "./mobile-task-identity-projection.js";

export const MOBILE_ACTIVITY_MAX_PROJECTS = 16;
export const MOBILE_ACTIVITY_MAX_SCANNED_CARDS = 1024;
const MOBILE_ACTIVITY_MAX_TASKS = 64;

type ActivityResponse = Extract<MobileResponse, { kind: "activity" }>;
type ActivityEntry = { task: MobileActivityTask; pinned: boolean; priority: number; eventAt: number };

/** Reads are capped by the caller; scanning is capped here across all projects. */
export function projectMobileActivity(
	states: readonly {
		projectId: string;
		projectToken: string;
		projectName: string;
		state: Pick<RuntimeProjectStateResponse, "repoPath" | "board" | "sessions" | "metadataRevision">;
	}[],
	initialPartial = false,
	peekTaskUncommittedChanges?: PeekTaskUncommittedChanges,
): ActivityResponse {
	const entries: ActivityEntry[] = [];
	let scanned = 0;
	let partial = initialPartial;
	for (const { projectId, projectToken, projectName, state } of states) {
		const scope = { projectId, repoPath: state.repoPath, metadataRevision: state.metadataRevision };
		for (const column of state.board.columns) {
			if (column.id === "trash") continue;
			for (const card of column.cards) {
				if (scanned++ >= MOBILE_ACTIVITY_MAX_SCANNED_CARDS) {
					partial = true;
					break;
				}
				const summary = state.sessions[card.id];
				if (!summary || !sessionSummaryMatchesTask(card, summary)) continue;
				const indicator = deriveTaskIndicatorState(summary);
				const workColumn = getRuntimeSessionWorkColumn(summary) ?? column.id;
				const progress = indicator.publicStatus === "running" ? summary.progressMessage?.trim() : null;
				const completed = summary.latestHookActivity?.finalMessage || summary.completedResponses.at(-1)?.text;
				const waiting =
					summary.outstandingInteraction?.status === "waiting"
						? summary.outstandingInteraction
						: getWaitingSubagentInteraction(summary);
				const latestResponse = summary.completedResponses.reduce<
					(typeof summary.completedResponses)[number] | undefined
				>(
					(latest, response) => (!latest || response.capturedAt >= latest.capturedAt ? response : latest),
					undefined,
				);
				const eventAt =
					indicator.publicStatus === "needs_input"
						? (waiting?.openedAt ?? summary.updatedAt)
						: indicator.publicStatus === "review"
							? latestResponse
								? Math.max(latestResponse.capturedAt, summary.lastHookAt ?? 0)
								: (summary.lastHookAt ?? summary.updatedAt)
							: summary.updatedAt;
				const hasUncommittedChanges = peekTaskUncommittedChanges?.(scope, card);
				entries.push({
					task: {
						projectId,
						projectToken,
						projectName,
						taskId: card.id,
						taskCreatedAt: card.createdAt,
						title: card.title?.trim().slice(0, 200) || "Untitled task",
						columnId: workColumn,
						indicator: indicator.kind,
						state: indicator.publicStatus,
						preview: (progress || completed)?.slice(0, 500) || null,
						...projectMobileTaskIdentity(card, state.repoPath),
						...(hasUncommittedChanges === true ? { hasUncommittedChanges } : {}),
					},
					pinned: card.pinned === true,
					priority: indicator.publicStatus === "needs_input" ? 0 : indicator.publicStatus === "error" ? 1 : 2,
					eventAt,
				});
			}
			if (partial && scanned > MOBILE_ACTIVITY_MAX_SCANNED_CARDS) break;
		}
		if (scanned > MOBILE_ACTIVITY_MAX_SCANNED_CARDS) break;
	}
	entries.sort((a, b) => {
		const x = a.task,
			y = b.task;
		return (
			(x.columnId === "in_progress" ? 0 : 1) - (y.columnId === "in_progress" ? 0 : 1) ||
			Number(b.pinned) - Number(a.pinned) ||
			(x.columnId === "review"
				? a.priority - b.priority || b.eventAt - a.eventAt
				: y.taskCreatedAt - x.taskCreatedAt) ||
			x.projectId.localeCompare(y.projectId) ||
			x.taskId.localeCompare(y.taskId) ||
			x.taskCreatedAt - y.taskCreatedAt
		);
	});
	if (entries.length > MOBILE_ACTIVITY_MAX_TASKS) partial = true;
	const tasks = entries.slice(0, MOBILE_ACTIVITY_MAX_TASKS).map(({ task }) => task);
	const response = fitMobileTaskIdentityBudget<ActivityResponse>({ kind: "activity", partial, tasks });
	// If the original rows still exceed the UTF-8 JSON budget, drop previews, then rows.
	const bytes = () => Buffer.byteLength(JSON.stringify(response), "utf8");
	if (bytes() > MOBILE_MAX_SNAPSHOT_BYTES) {
		for (let index = tasks.length - 1; index >= 0 && bytes() > MOBILE_MAX_SNAPSHOT_BYTES; index--) {
			const task = tasks[index];
			if (task?.preview) {
				tasks[index] = { ...task, preview: null };
				response.partial = true;
			}
		}
	}
	while (bytes() > MOBILE_MAX_SNAPSHOT_BYTES && tasks.length) {
		tasks.pop();
		response.partial = true;
	}
	return response;
}
