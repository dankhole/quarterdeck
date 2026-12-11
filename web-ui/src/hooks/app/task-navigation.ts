import type { RuntimeProjectSummary } from "@runtime-contract";
import type { InboxEntry } from "@/hooks/inbox/inbox-types";
import { findCardSelection } from "@/state/board-state";
import type { BoardCard, BoardData, ReviewTaskWorktreeSnapshot } from "@/types";

export interface TaskNavigationTarget {
	projectId: string | null;
	taskId: string | null;
	taskCreatedAt?: number;
	destination: "terminal" | "review";
}

export interface TaskNavigationContext {
	enabled: boolean;
	taskDraftCount: number;
	projects: readonly Pick<RuntimeProjectSummary, "id" | "availability" | "folderOnly">[];
	currentProjectId: string | null;
	navigationProjectId: string | null;
	boardProjectId: string | null;
	isProjectSwitching: boolean;
	board: BoardData;
}

export type TaskNavigationSource = "inbox" | "notification";

export type TaskNavigationDecision =
	| { kind: "refuse"; message?: string }
	| { kind: "wait" | "board" }
	| { kind: "project"; projectId: string }
	| { kind: "task"; card: BoardCard; folderOnly: boolean };

export function resolveTaskNavigationTarget(
	target: TaskNavigationTarget,
	context: TaskNavigationContext,
	source: TaskNavigationSource = "inbox",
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
	return { kind: "task", card: selection.card, folderOnly: project.folderOnly === true };
}

type WaitingTaskIdentity = Pick<InboxEntry, "projectId" | "taskId" | "taskCreatedAt">;

/** Entries arrive oldest first; skip unavailable projects and the exact selected task. */
export function pickNextWaitingAgent<Entry extends WaitingTaskIdentity & Pick<InboxEntry, "projectUnavailable">>(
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

export const TASK_REVIEW_WAIT_MS = 3_000;

export function resolveTaskReviewDestination(
	snapshot: Pick<ReviewTaskWorktreeSnapshot, "changedFiles" | "hasUnmergedChanges"> | null,
	timedOut: boolean,
): "wait" | "uncommitted" | "compare" | "terminal" {
	if ((snapshot?.changedFiles ?? 0) > 0) return "uncommitted";
	// A partial snapshot does not yet tell us whether Uncommitted should take precedence.
	if (snapshot?.changedFiles != null && snapshot.hasUnmergedChanges !== null)
		return snapshot.hasUnmergedChanges ? "compare" : "terminal";
	if (!timedOut) return "wait";
	return snapshot?.hasUnmergedChanges ? "compare" : "terminal";
}

export type TaskReviewNavigation =
	| { kind: "wait" | "terminal" | "uncommitted" }
	| { kind: "compare"; sourceRef: string; targetRef: string };

export function resolveTaskReviewNavigation(input: {
	projectId: string | null;
	card: BoardCard;
	folderOnly: boolean;
	worktreeProjectId: string | null;
	worktreeSnapshot: ReviewTaskWorktreeSnapshot | null;
	timedOut: boolean;
}): TaskReviewNavigation {
	if (input.folderOnly) return { kind: "terminal" };
	const { card, worktreeSnapshot } = input;
	const snapshot =
		input.worktreeProjectId === input.projectId &&
		worktreeSnapshot?.taskId === card.id &&
		(worktreeSnapshot.baseRef === undefined || worktreeSnapshot.baseRef === card.baseRef)
			? worktreeSnapshot
			: null;
	const kind = resolveTaskReviewDestination(snapshot, input.timedOut);
	return kind === "compare" ? { kind, sourceRef: snapshot?.branch ?? "HEAD", targetRef: card.baseRef } : { kind };
}
