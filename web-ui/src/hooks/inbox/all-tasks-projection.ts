import {
	getRuntimeSessionWorkColumn,
	getWaitingSubagentInteraction,
	sessionSummaryMatchesTask,
} from "@runtime-contract";
import type { StartingActivityTask } from "@/hooks/inbox/starting-activity-store";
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

interface AllTasksEntryIdentity {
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
	statusLabel: string;
	waitingSince: number;
}

export interface AllTasksSessionEntry extends AllTasksEntryIdentity {
	visual: TaskStatusVisual;
	/** Identity of the agent turn; null for statuses other than Ready for review. */
	reviewMarker: string | null;
	unread: boolean;
}

export interface AllTasksStartingEntry extends AllTasksEntryIdentity {
	visual: "starting";
	reviewMarker: null;
	unread: false;
}

export type AllTasksEntry = AllTasksSessionEntry | AllTasksStartingEntry;

export interface AllTasksProjectionInput {
	notificationProjects: RuntimeProjectNotificationStateMap;
	projects: readonly Pick<RuntimeProjectSummary, "id" | "name" | "displayName" | "availability">[];
	/** Present only when the displayed board belongs to this exact project. */
	currentBoard: {
		projectId: string;
		board: BoardData;
		revision: number | null;
		sessions?: Readonly<Record<string, RuntimeTaskSessionSummary>>;
	} | null;
	startingTasks?: readonly StartingActivityTask[];
	seenReviews: Readonly<Record<string, RuntimeInboxSeenReview>>;
}

export type UnreadReviewsByProject = ReadonlyMap<string, ReadonlyMap<string, number>>;

export interface AllTasksProjection {
	columns: { readonly in_progress: readonly AllTasksEntry[]; readonly review: readonly AllTasksSessionEntry[] };
	/** Latest unseen review, keyed by project and task ID with its creation identity. */
	unreadReviewsByProject: UnreadReviewsByProject;
	/** Needs input + Failed + unread Ready for review. */
	attentionCount: number;
	unreadReviewCount: number;
	hasUrgent: boolean;
	/** Oldest input request first, independently of board column. */
	waitingEntries: readonly AllTasksSessionEntry[];
	nextWaitingEntry: AllTasksSessionEntry | null;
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
	startingTasks = [],
	seenReviews,
}: AllTasksProjectionInput): AllTasksProjection {
	const columns: { in_progress: AllTasksEntry[]; review: AllTasksSessionEntry[] } = { in_progress: [], review: [] };
	const liveCards = currentBoard ? indexNotificationCardsFromBoard(currentBoard.board) : null;
	const waitingEntries: AllTasksSessionEntry[] = [];
	const includedKeys = new Set<string>();
	const startingByKey = new Map(
		startingTasks.map((task) => [createProjectTaskNotificationKey(task.projectId, task.taskId), task]),
	);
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
			const summary = sessions && Object.hasOwn(sessions, card.taskId) ? sessions[card.taskId] : undefined;
			// Ordinary Activity requires a matching agent session. For a newly accepted launch,
			// only explicit creation identity can prove a canonical handoff, not legacy timing.
			if (!summary || !sessionSummaryMatchesTask({ id: card.taskId, createdAt: card.createdAt }, summary)) continue;
			const key = createProjectTaskNotificationKey(project.id, card.taskId);
			const starting = startingByKey.get(key);
			if (starting?.taskCreatedAt === card.createdAt && summary.taskCreatedAt !== card.createdAt) continue;

			const { visual, label: statusLabel } = presentTaskStatus(summary);
			const { waitingSince, reviewMarker } = entryTiming(visual, summary, card.createdAt);
			const seen = seenReviews[key];
			const unread =
				reviewMarker !== null && (seen?.taskCreatedAt !== card.createdAt || seen.marker !== reviewMarker);
			const entry: AllTasksSessionEntry = {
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
				agentId: summary.agentId ?? null,
				visual,
				statusLabel,
				waitingSince,
				reviewMarker,
				unread,
			};
			const column = getRuntimeSessionWorkColumn(summary) ?? card.columnId;
			columns[column].push(entry);
			includedKeys.add(key);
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

	for (const [key, task] of startingByKey) {
		const { projectId, taskId, taskCreatedAt } = task;
		const project = projects.find((candidate) => candidate.id === projectId);
		if (!project || project.availability?.status === "unavailable" || includedKeys.has(key)) continue;

		const current = currentBoard?.projectId === projectId ? currentBoard : null;
		const bucket = Object.hasOwn(notificationProjects, projectId) ? notificationProjects[projectId] : undefined;
		const cards = current ? liveCards : bucket?.cards;
		const card = cards && Object.hasOwn(cards, taskId) ? cards[taskId] : undefined;
		if (card && (card.taskId !== taskId || card.createdAt !== taskCreatedAt || card.columnId === "trash")) continue;
		// Board state can show a session-backed Review move before Activity receives its
		// own notification. Bridge that gap without treating a real withdrawal as pending.
		if (
			current?.revision != null &&
			current.revision >= task.acceptedBoardRevision &&
			card?.columnId !== "in_progress"
		) {
			const session = current.sessions?.[taskId];
			if (!card || session?.taskId !== taskId || session.taskCreatedAt !== taskCreatedAt) continue;
		}

		columns.in_progress.push({
			key,
			projectId,
			projectName: project.displayName ?? project.name,
			projectUnavailable: false,
			taskId,
			taskCreatedAt,
			colorIndex: card?.colorIndex,
			pinned: card?.pinned,
			useWorktree: card?.useWorktree ?? task.useWorktree,
			title: card?.title?.trim() || task.title,
			agentId: task.agentId,
			visual: "starting",
			statusLabel: "Starting…",
			waitingSince: taskCreatedAt,
			reviewMarker: null,
			unread: false,
		});
		includedKeys.add(key);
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
