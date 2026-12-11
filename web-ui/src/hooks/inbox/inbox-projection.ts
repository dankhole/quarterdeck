import { deriveTaskIndicatorState, getWaitingSubagentInteraction, sessionSummaryMatchesTask } from "@runtime-contract";
import type { InboxEntry, InboxEntryExcerpt, InboxGroup, InboxGroupId } from "@/hooks/inbox/inbox-types";
import { createProjectTaskNotificationKey } from "@/hooks/notifications/project-notifications";
import {
	indexNotificationCardsFromBoard,
	type RuntimeProjectNotificationStateMap,
} from "@/runtime/runtime-notification-projects";
import type {
	CompletedAgentResponse,
	RuntimeInboxSeenReview,
	RuntimeProjectSummary,
	RuntimeTaskSessionSummary,
} from "@/runtime/types";
import type { BoardData } from "@/types";
import { truncateTaskPromptLabel } from "@/utils/task-prompt";

export interface InboxProjectionInput {
	notificationProjects: RuntimeProjectNotificationStateMap;
	projects: readonly Pick<RuntimeProjectSummary, "id" | "name" | "displayName" | "availability">[];
	/** Present only when the displayed board belongs to this exact project. */
	currentBoard: { projectId: string; board: BoardData } | null;
	seenReviews: Readonly<Record<string, RuntimeInboxSeenReview>>;
}

export interface InboxProjection {
	/** All three groups in fixed order, each possibly empty. */
	groups: readonly InboxGroup[];
	/** Needs input + Failed + unread Ready for review. */
	attentionCount: number;
	/** Whether any Needs input or Failed entry exists. */
	hasUrgent: boolean;
	/** Longest-waiting Needs input entry whose project can be opened. */
	nextWaitingEntry: InboxEntry | null;
}

const GROUPS = [
	{ id: "needs_input", label: "Needs input" },
	{ id: "failed", label: "Failed" },
	{ id: "ready_for_review", label: "Ready for review" },
] as const;

type EntryStatus = Pick<
	InboxEntry,
	"group" | "reason" | "reasonTone" | "waitingSince" | "reviewMarker" | "destination"
>;

function shorten(text: string, limit: number): string {
	return text.length > limit ? `${text.slice(0, limit - 1).trimEnd()}…` : text;
}

function latestCompletedResponse(summary: RuntimeTaskSessionSummary): CompletedAgentResponse | undefined {
	return summary.completedResponses.reduce<CompletedAgentResponse | undefined>(
		(latest, response) => (!latest || response.capturedAt >= latest.capturedAt ? response : latest),
		undefined,
	);
}

function selectEntryStatus(
	summary: RuntimeTaskSessionSummary,
	latestResponse: CompletedAgentResponse | undefined,
): EntryStatus | null {
	const indicator = deriveTaskIndicatorState(summary);
	if (indicator.needsInput) {
		const foreground = summary.outstandingInteraction?.status === "waiting" ? summary.outstandingInteraction : null;
		const subagent = foreground ? null : getWaitingSubagentInteraction(summary);
		const interaction = foreground ?? subagent;
		const toolName = interaction?.toolName?.trim();
		const reason = indicator.approvalRequired
			? `Waiting for permission${toolName ? ` · ${toolName}` : ""}`
			: "Waiting for an answer";
		return {
			group: "needs_input",
			reason: shorten(subagent ? `Subagent: ${reason}` : reason, 60),
			reasonTone: "default",
			waitingSince: interaction?.openedAt ?? summary.updatedAt,
			reviewMarker: null,
			destination: "terminal",
		};
	}

	if (indicator.failure) {
		const reason =
			indicator.kind === "interaction_unknown" ? "Outcome unknown" : summary.warningMessage?.trim() || "Run failed";
		return {
			group: "failed",
			reason: shorten(reason.replace(/\s+/g, " "), 60),
			reasonTone: "default",
			waitingSince: summary.updatedAt,
			reviewMarker: null,
			destination: "terminal",
		};
	}

	if (!indicator.reviewReady) return null;
	const exitCode = summary.exitCode;
	const completed = indicator.kind === "completed";
	const markerPrefix = `${summary.reviewReason}:${exitCode ?? ""}`;
	const exitReason =
		exitCode === 0 ? "Agent exited" : exitCode === null ? "Exited unexpectedly" : `Exited with code ${exitCode}`;
	return {
		group: "ready_for_review",
		reason: completed ? exitReason : indicator.kind === "stalled" ? "Stalled" : "Finished a turn",
		reasonTone: completed && exitCode !== 0 ? "warning" : "default",
		waitingSince: latestResponse?.capturedAt ?? summary.lastHookAt ?? summary.updatedAt,
		// Recovery and activity can update session timestamps without producing a review.
		reviewMarker: latestResponse
			? `${markerPrefix}:${latestResponse.sessionIndex}:${latestResponse.capturedAt}`
			: markerPrefix,
		destination: "review",
	};
}

function buildExcerpt(response: CompletedAgentResponse | undefined, promptPreview: string): InboxEntryExcerpt | null {
	const reply = response?.text.trim();
	if (reply) return { label: "Latest reply", text: shorten(reply, 500) };
	const prompt = promptPreview.trim();
	return prompt ? { label: "Original prompt", text: prompt } : null;
}

function compareInboxEntries(a: InboxEntry, b: InboxEntry): number {
	return (
		a.waitingSince - b.waitingSince ||
		a.projectName.localeCompare(b.projectName) ||
		a.title.localeCompare(b.title) ||
		a.key.localeCompare(b.key)
	);
}

export function projectInbox({
	notificationProjects,
	projects,
	currentBoard,
	seenReviews,
}: InboxProjectionInput): InboxProjection {
	const entries: Record<InboxGroupId, InboxEntry[]> = { needs_input: [], failed: [], ready_for_review: [] };
	const liveCards = currentBoard ? indexNotificationCardsFromBoard(currentBoard.board) : null;
	for (const project of projects) {
		const bucket = notificationProjects[project.id];
		if (!bucket) continue;
		// A current board's absence is authoritative, too: never resurrect a card
		// the user just deleted (or accept an old identity for its replacement).
		const cards = project.id === currentBoard?.projectId ? liveCards : bucket.cards;
		if (!cards) continue;
		for (const summary of Object.values(bucket.sessions)) {
			const card = Object.hasOwn(cards, summary.taskId) ? cards[summary.taskId] : undefined;
			if (
				!card ||
				card.columnId === "trash" ||
				!sessionSummaryMatchesTask({ id: card.taskId, createdAt: card.createdAt }, summary)
			)
				continue;

			const latestResponse = latestCompletedResponse(summary);
			const status = selectEntryStatus(summary, latestResponse);
			if (!status) continue;
			const key = createProjectTaskNotificationKey(project.id, summary.taskId);
			const seen = seenReviews[key];
			entries[status.group].push({
				...status,
				excerpt: buildExcerpt(latestResponse, card.promptPreview),
				key,
				projectId: project.id,
				projectName: project.displayName ?? project.name,
				projectUnavailable: project.availability?.status === "unavailable",
				taskId: summary.taskId,
				taskCreatedAt: card.createdAt,
				title: card.title?.trim() || truncateTaskPromptLabel(card.promptPreview) || "Untitled task",
				agentId: summary.agentId,
				unread:
					status.reviewMarker === null ||
					seen?.taskCreatedAt !== card.createdAt ||
					seen.marker !== status.reviewMarker,
			});
		}
	}

	const urgentCount = entries.needs_input.length + entries.failed.length;
	return {
		groups: GROUPS.map((group) => ({ ...group, entries: entries[group.id].sort(compareInboxEntries) })),
		attentionCount: urgentCount + entries.ready_for_review.filter((entry) => entry.unread).length,
		hasUrgent: urgentCount > 0,
		nextWaitingEntry: entries.needs_input.find((entry) => !entry.projectUnavailable) ?? null,
	};
}
