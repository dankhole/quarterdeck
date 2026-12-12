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
	tasks: WorkTaskTarget[];
	warnings: string[];
}

export interface WorkTaskHandoffDeps {
	save: (prepared: PreparedWorkTaskHandoff) => Promise<RuntimeProjectStateResponse>;
	start: (target: WorkTaskTarget, expectedRevision: number) => Promise<{ revision: number; warning?: string }>;
	link: (target: WorkTaskTarget & { itemId: string }) => Promise<unknown>;
}

export interface PreparedWorkTaskHandoff {
	readonly batch: RuntimeProjectBoardCommandBatchEnvelope;
	readonly projectId: string;
	readonly itemId: string;
	readonly startAgent: boolean;
	readonly created: readonly BoardCard[];
}

/** Allocate all task, link, and command IDs once. A retry must keep this exact intent. */
export function prepareWorkTaskHandoff(
	input: {
		draft: WorkTaskDraft & { projectId: string };
		agentId: NonNullable<BoardCard["agentId"]>;
		defaultBranchRef: string;
		images?: TaskImage[];
		prompts?: string[];
		sourceContentReviewed?: boolean;
	},
	before: RuntimeProjectStateResponse,
): PreparedWorkTaskHandoff {
	const { draft, agentId, defaultBranchRef, images = [], prompts = [draft.prompt] } = input;
	if (draft.containsUntrustedContent !== false && draft.startAgent && !input.sourceContentReviewed) {
		throw new Error("Review the task prompt before starting an agent with outside content.");
	}
	const { projectId } = draft;

	if (before.availability?.status === "unavailable") throw new Error("The selected project folder is unavailable.");
	let board = before.board;
	const created: BoardCard[] = [];
	for (const prompt of prompts) {
		const prepared = createTaskOnBoard({
			board,
			prompt,
			images,
			agentId,
			codexOptions: draft.agent?.codexOptions,
			piOptions: draft.agent?.piOptions,
			claudeOptions: draft.agent?.claudeOptions,
			branchRef: draft.baseRef ?? "",
			defaultBranchRef,
			useWorktree: draft.useWorktree && !before.git?.folderOnly,
			branchName: draft.branch ?? "",
			createFeatureBranch: prompts.length === 1 && !!draft.branch && draft.useWorktree && !before.git?.folderOnly,
		});
		if (!prepared.createdTask) throw new Error("Enter a prompt and choose a base branch before creating the task.");
		const task = {
			...prepared.createdTask,
			...(prompts.length === 1 && draft.title.trim() ? { title: draft.title.trim() } : {}),
			pullRequestLink: draft.pullRequestLink ? { ...draft.pullRequestLink, linkId: crypto.randomUUID() } : undefined,
			jiraLink: draft.jiraLink ? { ...draft.jiraLink, linkId: crypto.randomUUID() } : undefined,
		};
		// The draft remains in memory. Only ordered create_task and set_task_links go over the wire.
		board = {
			...prepared.board,
			columns: prepared.board.columns.map((column) =>
				column.id === "review"
					? { ...column, cards: column.cards.map((card) => (card.id === task.id ? task : card)) }
					: column,
			),
		};
		created.push(task);
	}
	if (!created.length) throw new Error("Enter a prompt before creating the task.");

	return {
		projectId,
		itemId: draft.itemId,
		startAgent: draft.startAgent,
		created,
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
	const { projectId, created, itemId, startAgent } = prepared;
	const state = await deps.save(prepared);
	const tasks: WorkTaskTarget[] = [];
	const warnings: string[] = [];
	let revision = state.revision;
	for (const task of created) {
		const committedTask = matchPreparedWorkTask(state, task);
		if (committedTask?.createdAt !== task.createdAt) {
			warnings.push("Quarterdeck could not verify the new task. Check the project board before trying again.");
			continue;
		}
		const target = { projectId, taskId: task.id, taskCreatedAt: committedTask.createdAt };
		tasks.push(target);
		try {
			await deps.link({ ...target, itemId });
		} catch {
			warnings.push(
				"The task was created but could not be linked. Use Link to task to attach it without creating another task.",
			);
			continue;
		}
		if (startAgent) {
			try {
				const result = await deps.start(target, revision);
				revision = result.revision;
				if (result.warning) warnings.push(result.warning);
			} catch {
				warnings.push(
					"The task was created, but Quarterdeck could not confirm that its agent started. Check the task before starting it again.",
				);
			}
		}
	}
	return { tasks, warnings };
}
