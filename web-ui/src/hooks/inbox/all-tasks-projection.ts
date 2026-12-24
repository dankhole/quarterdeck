import {
	getRuntimeSessionWorkColumn,
	getWaitingSubagentInteraction,
	sessionSummaryMatchesTask,
} from "@runtime-contract";
import { createProjectTaskNotificationKey } from "@/hooks/notifications/project-notifications";
import {
	indexNotificationCardsFromBoard,
	type RuntimeProjectNotificationStateMap,
} from "@/runtime/runtime-notification-projects";
import type {
	CompletedAgentResponse,
	RuntimeAgentId,
	RuntimeInboxSeenReview,
	RuntimeNotificationTaskCard,
	RuntimeProjectSummary,
	RuntimeTaskSessionSummary,
} from "@/runtime/types";
import type { BoardData } from "@/types";
import { truncateTaskPromptLabel } from "@/utils/task-prompt";
import {
	presentTaskStatus,
	TASK_STATUS_ATTENTION_ORDER,
	type TaskStatusVisual,
} from "@/utils/task-status-presentation";

export type AllTasksColumnId = Exclude<RuntimeNotificationTaskCard["columnId"], "trash">;

export interface AllTasksEntry {
	key: string;
	projectId: string;
	projectName: string;
	projectUnavailable: boolean;
	taskId: string;
	taskCreatedAt: number;
	colorIndex?: number;
	pinned?: boolean;
	useWorktree?: boolean;
	title: string;
	agentId: RuntimeAgentId | null;
	visual: TaskStatusVisual;
	statusLabel: string;
	waitingSince: number;
	/** Identity of the agent turn; null for statuses other than Ready for review. */
	reviewMarker: string | null;
	unread: boolean;
}

export interface AllTasksProjectionInput {
	notificationProjects: RuntimeProjectNotificationStateMap;
	projects: readonly Pick<RuntimeProjectSummary, "id" | "name" | "displayName" | "availability">[];
	/** Present only when the displayed board belongs to this exact project. */
	currentBoard: { projectId: string; board: BoardData } | null;
	seenReviews: Readonly<Record<string, RuntimeInboxSeenReview>>;
}

export type UnreadReviewsByProject = ReadonlyMap<string, ReadonlyMap<string, number>>;

export interface AllTasksProjection {
	columns: Readonly<Record<AllTasksColumnId, readonly AllTasksEntry[]>>;
	/** Latest unseen review, keyed by project and task ID with its creation identity. */
	unreadReviewsByProject: UnreadReviewsByProject;
	/** Needs input + Failed + unread Ready for review. */
	attentionCount: number;
	unreadReviewCount: number;
	hasUrgent: boolean;
	/** Oldest input request first, independently of board column. */
	waitingEntries: readonly AllTasksEntry[];
	nextWaitingEntry: AllTasksEntry | null;
}

function entryTiming(
	visual: TaskStatusVisual,
	summary: RuntimeTaskSessionSummary | null,
	createdAt: number,
): Pick<AllTasksEntry, "waitingSince" | "reviewMarker"> {
	if (summary && visual === "review") {
		const response = summary.completedResponses.reduce<CompletedAgentResponse | undefined>(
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
	if (summary && visual === "needs_input") {
		const interaction =
			summary.outstandingInteraction?.status === "waiting"
				? summary.outstandingInteraction
				: getWaitingSubagentInteraction(summary);
		return { waitingSince: interaction?.openedAt ?? summary.updatedAt, reviewMarker: null };
	}
	return { waitingSince: visual === "failed" ? (summary?.updatedAt ?? createdAt) : createdAt, reviewMarker: null };
}

function comparePinnedFirst(a: AllTasksEntry, b: AllTasksEntry): number {
	return Number(b.pinned === true) - Number(a.pinned === true);
}

function compareIdentity(a: AllTasksEntry, b: AllTasksEntry): number {
	return a.projectName.localeCompare(b.projectName) || a.title.localeCompare(b.title) || a.key.localeCompare(b.key);
}

export function projectAllTasks({
	notificationProjects,
	projects,
	currentBoard,
	seenReviews,
}: AllTasksProjectionInput): AllTasksProjection {
	const columns: Record<AllTasksColumnId, AllTasksEntry[]> = { in_progress: [], review: [] };
	const liveCards = currentBoard ? indexNotificationCardsFromBoard(currentBoard.board) : null;
	const waitingEntries: AllTasksEntry[] = [];
	const unreadReviewsByProject = new Map<string, Map<string, number>>();
	let urgentCount = 0;
	let unreadReviewCount = 0;
	for (const project of projects) {
		const bucket = Object.hasOwn(notificationProjects, project.id) ? notificationProjects[project.id] : undefined;
		// Absence from the current board is authoritative; don't resurrect deleted or replaced tasks.
		const cards = project.id === currentBoard?.projectId ? liveCards : bucket?.cards;
		if (!cards) continue;
		for (const card of Object.values(cards)) {
			if (card.columnId === "trash") continue;
			const sessions = bucket?.sessions;
			const candidate = sessions && Object.hasOwn(sessions, card.taskId) ? sessions[card.taskId] : undefined;
			const summary =
				candidate && sessionSummaryMatchesTask({ id: card.taskId, createdAt: card.createdAt }, candidate)
					? candidate
					: null;
			// Activity shows only tasks with an agent session. Keep the card as the projection root so the
			// inclusion rule can expand independently if session-less card data becomes available.
			if (!summary) continue;

			const { visual, label: statusLabel } = presentTaskStatus(summary);
			const { waitingSince, reviewMarker } = entryTiming(visual, summary, card.createdAt);
			const key = createProjectTaskNotificationKey(project.id, card.taskId);
			const seen = seenReviews[key];
			const unread =
				reviewMarker !== null && (seen?.taskCreatedAt !== card.createdAt || seen.marker !== reviewMarker);
			const entry: AllTasksEntry = {
				key,
				projectId: project.id,
				projectName: project.displayName ?? project.name,
				projectUnavailable: project.availability?.status === "unavailable",
				taskId: card.taskId,
				taskCreatedAt: card.createdAt,
				colorIndex: card.colorIndex,
				pinned: card.pinned,
				useWorktree: card.useWorktree,
				title: card.title?.trim() || truncateTaskPromptLabel(card.promptPreview) || "Untitled task",
				agentId: summary?.agentId ?? null,
				visual,
				statusLabel,
				waitingSince,
				reviewMarker,
				unread,
			};
			const column = getRuntimeSessionWorkColumn(summary) ?? card.columnId;
			columns[column].push(entry);
			if (visual === "needs_input") waitingEntries.push(entry);
			if (visual === "needs_input" || visual === "failed") urgentCount++;
			if (unread) {
				let unreadTasks = unreadReviewsByProject.get(project.id);
				if (!unreadTasks) {
					unreadTasks = new Map();
					unreadReviewsByProject.set(project.id, unreadTasks);
				}
				unreadTasks.set(card.taskId, card.createdAt);
				unreadReviewCount++;
			}
		}
	}

	// Next Waiting Agent serves the oldest outstanding request, regardless of display order.
	waitingEntries.sort((a, b) => a.waitingSince - b.waitingSince || compareIdentity(a, b));
	columns.in_progress.sort(
		(a, b) => comparePinnedFirst(a, b) || b.taskCreatedAt - a.taskCreatedAt || compareIdentity(a, b),
	);
	columns.review.sort(
		(a, b) =>
			comparePinnedFirst(a, b) ||
			TASK_STATUS_ATTENTION_ORDER[a.visual] - TASK_STATUS_ATTENTION_ORDER[b.visual] ||
			Number(b.unread) - Number(a.unread) ||
			b.waitingSince - a.waitingSince ||
			compareIdentity(a, b),
	);
	return {
		columns,
		unreadReviewsByProject,
		attentionCount: urgentCount + unreadReviewCount,
		unreadReviewCount,
		hasUrgent: urgentCount > 0,
		waitingEntries,
		nextWaitingEntry: waitingEntries.find((entry) => !entry.projectUnavailable) ?? null,
	};
}
