import { sessionSummaryMatchesTask, toNotificationTaskPromptPreview } from "@runtime-contract";
import { pruneOrphanSessionsForNotification } from "@runtime-task-state";
import type {
	RuntimeNotificationTaskCard,
	RuntimeProjectStateResponse,
	RuntimeProjectSummary,
	RuntimeTaskSessionSummary,
} from "@/runtime/types";
import type { BoardData } from "@/types";
import { mergeTaskSessionSummaryMap } from "@/utils/session-summary-utils";

export interface RuntimeProjectNotificationState {
	sessions: Record<string, RuntimeTaskSessionSummary>;
	cards?: Record<string, RuntimeNotificationTaskCard>;
}

export type RuntimeProjectNotificationStateMap = Record<string, RuntimeProjectNotificationState>;

/** A retained session is actionable only while it belongs to a current, non-Trash card. */
export function getActionableNotificationSession(
	card: RuntimeNotificationTaskCard,
	sessions: RuntimeProjectNotificationState["sessions"] | undefined,
): RuntimeTaskSessionSummary | undefined {
	if (card.columnId === "trash" || !sessions || !Object.hasOwn(sessions, card.taskId)) return undefined;
	const summary = sessions[card.taskId];
	return summary && sessionSummaryMatchesTask({ id: card.taskId, createdAt: card.createdAt }, summary)
		? summary
		: undefined;
}

export function indexNotificationCardsFromBoard(board: BoardData): Record<string, RuntimeNotificationTaskCard> {
	return Object.fromEntries(
		board.columns.flatMap((column) =>
			column.cards.map((card) => [
				card.id,
				{
					taskId: card.id,
					createdAt: card.createdAt,
					title: card.title,
					promptPreview: toNotificationTaskPromptPreview(card.prompt),
					colorIndex: card.colorIndex,
					pinned: card.pinned,
					useWorktree: card.useWorktree,
					branch: card.branch,
					baseRef: card.baseRef,
					columnId: column.id,
				},
			]),
		),
	);
}

function projectBucket(
	existing: RuntimeProjectNotificationState | undefined,
	sessions: RuntimeProjectNotificationState["sessions"],
	cards: RuntimeProjectNotificationState["cards"],
): RuntimeProjectNotificationState | undefined {
	if (existing?.sessions === sessions && existing.cards === cards) return existing;
	if (Object.keys(sessions).length === 0 && (!cards || Object.keys(cards).length === 0)) return undefined;
	return { sessions, ...(cards && { cards }) };
}

export function writeProjectBucket(
	projects: RuntimeProjectNotificationStateMap,
	projectId: string,
	bucket: RuntimeProjectNotificationState | undefined,
): RuntimeProjectNotificationStateMap {
	if (projects[projectId] === bucket) return projects;
	if (bucket) return { ...projects, [projectId]: bucket };
	const nextProjects = { ...projects };
	delete nextProjects[projectId];
	return nextProjects;
}

function omitRemoved<T>(current: Record<string, T>, removedIds: ReadonlySet<string>): Record<string, T> {
	if (![...removedIds].some((id) => Object.hasOwn(current, id))) return current;
	return Object.fromEntries(Object.entries(current).filter(([id]) => !removedIds.has(id)));
}

export function applyRuntimeProjectNotificationDelta(
	current: RuntimeProjectNotificationState | undefined,
	summaries: readonly RuntimeTaskSessionSummary[],
	removedTaskIds: readonly string[],
	cards: readonly RuntimeNotificationTaskCard[] | undefined,
	replace: boolean | undefined,
	updateCards = true,
): RuntimeProjectNotificationState | undefined {
	if (!replace && summaries.length === 0 && removedTaskIds.length === 0 && cards === undefined) return current;

	const removedIds = new Set(removedTaskIds);
	const sessions = replace
		? Object.fromEntries(summaries.map((summary) => [summary.taskId, summary]))
		: mergeTaskSessionSummaryMap(omitRemoved(current?.sessions ?? {}, removedIds), summaries);
	let nextCards = current?.cards;
	if (!updateCards) return projectBucket(current, sessions, nextCards);
	if (replace) {
		// Omission means no board read was available (or an older runtime). Keep
		// only the previous identities for summaries retained by the replacement.
		nextCards = cards
			? Object.fromEntries(cards.map((card) => [card.taskId, card]))
			: nextCards && Object.fromEntries(Object.entries(nextCards).filter(([id]) => Object.hasOwn(sessions, id)));
	} else if (cards?.length) {
		nextCards = { ...nextCards, ...Object.fromEntries(cards.map((card) => [card.taskId, card])) };
	}
	return projectBucket(current, sessions, nextCards && omitRemoved(nextCards, removedIds));
}

export function seedRuntimeProjectNotificationStateMapFromProjectState(
	currentProjects: RuntimeProjectNotificationStateMap,
	projectId: string | null,
	projectState: RuntimeProjectStateResponse | null,
	seedSessions = true,
): RuntimeProjectNotificationStateMap {
	if (!projectId || !projectState) return currentProjects;

	const current = currentProjects[projectId];
	const sessions = current?.sessions ?? {};
	const bucket = projectBucket(
		current,
		seedSessions
			? mergeTaskSessionSummaryMap(
					sessions,
					Object.values(pruneOrphanSessionsForNotification(projectState.sessions ?? {}, projectState.board)),
				)
			: sessions,
		indexNotificationCardsFromBoard(projectState.board),
	);
	return writeProjectBucket(currentProjects, projectId, bucket);
}

export function pruneRuntimeProjectNotificationStateMap(
	currentProjects: RuntimeProjectNotificationStateMap,
	projects: readonly RuntimeProjectSummary[],
): RuntimeProjectNotificationStateMap {
	const validProjectIds = new Set(projects.map((project) => project.id));
	const nextEntries = Object.entries(currentProjects).filter(([projectId]) => validProjectIds.has(projectId));

	if (nextEntries.length === Object.keys(currentProjects).length) {
		return currentProjects;
	}

	return Object.fromEntries(nextEntries);
}
