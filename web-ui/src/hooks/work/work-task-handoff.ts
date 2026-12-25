import type {
	RuntimeProjectBoardCommandBatchEnvelope,
	RuntimeProjectStateResponse,
	WorkTaskDraft,
} from "@runtime-contract";
import { createTaskOnBoard } from "@/hooks/board/task-editor-drafts";
import { deriveProjectBoardCommands } from "@/hooks/project/project-board-command-sync";
import { findCardSelection } from "@/state/board-state";
import type { BoardCard, TaskImage } from "@/types";
import { createRandomId } from "@/utils/random-id";

export interface WorkTaskTarget {
	projectId: string;
	taskId: string;
	taskCreatedAt: number;
}

export interface WorkTaskHandoffResult {
	task: WorkTaskTarget | null;
	warning?: string;
}

export interface WorkTaskHandoffDeps {
	save: (prepared: PreparedWorkTaskHandoff) => Promise<RuntimeProjectStateResponse>;
	start: (target: WorkTaskTarget, expectedRevision: number) => Promise<string | undefined>;
	link: (target: WorkTaskTarget & { itemId: string }) => Promise<unknown>;
}

export interface PreparedWorkTaskHandoff {
	readonly batch: RuntimeProjectBoardCommandBatchEnvelope;
	readonly projectId: string;
	readonly itemId: string;
	readonly task: BoardCard;
}

/** Allocate all task, link, and command IDs once. A retry must keep this exact intent. */
export function prepareWorkTaskHandoff(
	input: {
		draft: WorkTaskDraft & { projectId: string };
		agentId: NonNullable<BoardCard["agentId"]>;
		defaultBranchRef: string;
		images?: TaskImage[];
		sourceContentReviewed?: boolean;
	},
	before: RuntimeProjectStateResponse,
): PreparedWorkTaskHandoff {
	const { draft, agentId, defaultBranchRef, images = [] } = input;
	if (draft.containsUntrustedContent !== false && !input.sourceContentReviewed) {
		throw new Error("Review the task prompt before starting an agent with outside content.");
	}
	const { projectId } = draft;

	if (before.availability?.status === "unavailable") throw new Error("The selected project folder is unavailable.");
	const useWorktree = draft.useWorktree && !before.git?.folderOnly;
	const prepared = createTaskOnBoard({
		board: before.board,
		prompt: draft.prompt,
		images,
		agentId,
		codexOptions: draft.agent?.codexOptions,
		piOptions: draft.agent?.piOptions,
		claudeOptions: draft.agent?.claudeOptions,
		branchRef: draft.baseRef ?? "",
		defaultBranchRef,
		useWorktree,
		branchName: draft.branch ?? "",
		createFeatureBranch: !!draft.branch && useWorktree,
	});
	if (!prepared.createdTask) throw new Error("Enter a prompt and choose a base branch before creating the task.");
	const task = {
		...prepared.createdTask,
		...(draft.title.trim() ? { title: draft.title.trim() } : {}),
		pullRequestLink: draft.pullRequestLink ? { ...draft.pullRequestLink, linkId: crypto.randomUUID() } : undefined,
		jiraLink: draft.jiraLink ? { ...draft.jiraLink, linkId: crypto.randomUUID() } : undefined,
	};
	// Stage the exact card and its links before the Work link and lifecycle start.
	const board = {
		...prepared.board,
		columns: prepared.board.columns.map((column) =>
			column.id === "review"
				? { ...column, cards: column.cards.map((card) => (card.id === task.id ? task : card)) }
				: column,
		),
	};

	return {
		projectId,
		itemId: draft.itemId,
		task,
		batch: {
			commandId: createRandomId("work-task-handoff"),
			expectedRevision: before.revision,
			commands: deriveProjectBoardCommands(before.board, board),
		},
	};
}

export function matchPreparedWorkTask(state: RuntimeProjectStateResponse, task: BoardCard) {
	const current = findCardSelection(state.board, task.id)?.card;
	if (current?.createdAt !== task.createdAt) return null;
	return current;
}

export async function commitWorkTaskHandoff(
	prepared: PreparedWorkTaskHandoff,
	deps: WorkTaskHandoffDeps,
): Promise<WorkTaskHandoffResult> {
	const { projectId, task, itemId } = prepared;
	const state = await deps.save(prepared);
	if (!matchPreparedWorkTask(state, task)) {
		return {
			task: null,
			warning: "Quarterdeck could not verify the new task. Check the project board before trying again.",
		};
	}
	const target = { projectId, taskId: task.id, taskCreatedAt: task.createdAt };
	try {
		await deps.link({ ...target, itemId });
	} catch {
		return {
			task: target,
			warning:
				"The task was created but could not be linked. Use Link to task to attach it without creating another task.",
		};
	}
	try {
		const warning = await deps.start(target, state.revision);
		return { task: target, warning };
	} catch {
		return {
			task: target,
			warning:
				"The task was created, but Quarterdeck could not confirm that its agent started. Check the task before starting it again.",
		};
	}
}
