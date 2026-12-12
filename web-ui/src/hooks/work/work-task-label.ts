import { sessionSummaryMatchesTask } from "@runtime-contract";
import type { RuntimeProjectNotificationStateMap } from "@/runtime/runtime-notification-projects";
import { truncateTaskPromptLabel } from "@/utils/task-prompt";
import { presentTaskStatus, type TaskStatusPresentation } from "@/utils/task-status-presentation";
import type { WorkTaskTarget } from "./work-task-handoff";

export interface LinkedWorkTaskLabel {
	title: string;
	status: TaskStatusPresentation | "In Trash";
}

export function describeLinkedWorkTask(
	projects: RuntimeProjectNotificationStateMap,
	target: WorkTaskTarget,
): LinkedWorkTaskLabel | null {
	const bucket = Object.hasOwn(projects, target.projectId) ? projects[target.projectId] : undefined;
	const card = bucket?.cards && Object.hasOwn(bucket.cards, target.taskId) ? bucket.cards[target.taskId] : undefined;
	if (!card || card.createdAt !== target.taskCreatedAt) return null;
	const session =
		bucket?.sessions && Object.hasOwn(bucket.sessions, target.taskId) ? bucket.sessions[target.taskId] : undefined;
	return {
		title: card.title?.trim() || truncateTaskPromptLabel(card.promptPreview) || "Untitled task",
		status:
			card.columnId === "trash"
				? "In Trash"
				: session && sessionSummaryMatchesTask({ id: target.taskId, createdAt: card.createdAt }, session)
					? presentTaskStatus(session)
					: { visual: "not_started", label: "Not running" },
	};
}
