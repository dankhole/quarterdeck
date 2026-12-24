import type { RuntimeProjectSummary } from "@runtime-contract";
import type { AllTasksEntry } from "@/hooks/inbox/all-tasks-projection";
import { findCardSelection } from "@/state/board-state";
import type { BoardCard, BoardData } from "@/types";

export interface TaskNavigationTarget {
	projectId: string | null;
	taskId: string | null;
	taskCreatedAt?: number;
}

export interface TaskNavigationContext {
	enabled: boolean;
	taskDraftCount: number;
	projects: readonly Pick<RuntimeProjectSummary, "id" | "availability">[];
	currentProjectId: string | null;
	navigationProjectId: string | null;
	boardProjectId: string | null;
	isProjectSwitching: boolean;
	board: BoardData;
}

export type TaskNavigationSource =
	| "all-tasks"
	| "activity-show-tasks"
	| "created-task"
	| "next-waiting-agent"
	| "notification"
	| "work";

export type TaskNavigationDecision =
	| { kind: "refuse"; message?: string }
	| { kind: "wait" | "board" }
	| { kind: "project"; projectId: string }
	| { kind: "task"; card: BoardCard };

export function resolveTaskNavigationTarget(
	target: TaskNavigationTarget,
	context: TaskNavigationContext,
	source: TaskNavigationSource,
): TaskNavigationDecision {
	if (!context.enabled) return { kind: "refuse" };
	if (context.taskDraftCount > 0) {
		return {
			kind: "refuse",
			message: `Save or cancel your task draft before opening this ${source === "notification" ? "notification" : "task"}.`,
		};
	}
	// Native notifications can open a project or the main window without targeting a task.
	if (target.projectId === null) return { kind: "board" };
	const project = context.projects.find(({ id }) => id === target.projectId);
	if (!project || project.availability?.status === "unavailable") {
		return source === "notification"
			? { kind: "board" }
			: { kind: "refuse", message: "That project is no longer available" };
	}
	if (
		context.isProjectSwitching &&
		(context.navigationProjectId === project.id || context.currentProjectId === project.id)
	) {
		return { kind: "wait" };
	}
	if (context.currentProjectId !== project.id) return { kind: "project", projectId: project.id };
	if (target.taskId === null) return { kind: "board" };
	if (context.boardProjectId !== project.id) return { kind: "wait" };
	const selection = findCardSelection(context.board, target.taskId);
	if (
		!selection ||
		selection.column.id === "trash" ||
		(target.taskCreatedAt !== undefined && selection.card.createdAt !== target.taskCreatedAt)
	) {
		return source === "notification"
			? { kind: "board" }
			: { kind: "refuse", message: "That task is no longer available" };
	}
	return { kind: "task", card: selection.card };
}

type WaitingTaskIdentity = Pick<AllTasksEntry, "projectId" | "taskId" | "taskCreatedAt">;

/** Entries arrive oldest first; skip unavailable projects and the exact selected task. */
export function pickNextWaitingAgent<Entry extends WaitingTaskIdentity & Pick<AllTasksEntry, "projectUnavailable">>(
	entries: readonly Entry[],
	selected: WaitingTaskIdentity | null,
): Entry | null {
	return (
		entries.find(
			(entry) =>
				!entry.projectUnavailable &&
				(entry.projectId !== selected?.projectId ||
					entry.taskId !== selected.taskId ||
					entry.taskCreatedAt !== selected.taskCreatedAt),
		) ?? null
	);
}
