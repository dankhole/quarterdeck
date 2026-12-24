import { toRuntimeClaudeOptions } from "@runtime-contract";
import { isTaskSaveValid, resolveEffectiveBaseRef } from "@/hooks/board/task-editor";
import type { RuntimeAgentId, RuntimeTaskLifecycleCommand } from "@/runtime/types";
import { addTaskToColumnWithResult } from "@/state/board-state";
import type { BoardCard, BoardData, TaskImage } from "@/types";

export function taskCommandInput(
	task: BoardCard,
): Extract<RuntimeTaskLifecycleCommand, { kind: "create_and_start" }>["task"] {
	return {
		taskId: task.id,
		title: task.title,
		prompt: task.prompt,
		images: task.images,
		baseRef: task.baseRef,
		agentId: task.agentId,
		codexOptions: task.codexOptions,
		piOptions: task.piOptions,
		claudeOptions: toRuntimeClaudeOptions(task.claudeOptions),
		useWorktree: task.useWorktree,
		branch: task.branch ?? undefined,
		pinned: task.pinned,
		createdAt: task.createdAt,
	};
}

export interface TaskCreateDraftReset {
	prompt: string;
	images: TaskImage[];
	useWorktree: boolean;
	createFeatureBranch: boolean;
	branchName: string;
	branchRef: string;
	agentId: RuntimeAgentId;
}

export function createResetTaskCreateDraft(
	defaultBranchRef: string,
	agentId: RuntimeAgentId,
	defaultUseWorktree = true,
): TaskCreateDraftReset {
	return {
		prompt: "",
		images: [],
		useWorktree: defaultUseWorktree,
		createFeatureBranch: false,
		branchName: "",
		branchRef: defaultBranchRef,
		agentId,
	};
}

export function createTaskEditDraft(task: BoardCard): { prompt: string; images: TaskImage[] } {
	return {
		prompt: task.prompt.trim(),
		images: task.images?.map((image) => ({ ...image })) ?? [],
	};
}

export function createTaskOnBoard({
	board,
	prompt,
	images,
	branchRef,
	defaultBranchRef,
	useWorktree,
	branchName,
	createFeatureBranch,
	agentId,
	codexOptions,
	piOptions,
	claudeOptions,
}: {
	board: BoardData;
	prompt: string;
	images: TaskImage[];
	branchRef: string;
	defaultBranchRef: string;
	useWorktree: boolean;
	branchName: string;
	createFeatureBranch: boolean;
	agentId: RuntimeAgentId;
	codexOptions?: BoardCard["codexOptions"];
	piOptions?: BoardCard["piOptions"];
	claudeOptions?: BoardCard["claudeOptions"];
}): { board: BoardData; createdTaskId: string | null; createdTask: BoardCard | null; baseRef: string } {
	if (!isTaskSaveValid(prompt, branchRef, defaultBranchRef, useWorktree)) {
		return {
			board,
			createdTaskId: null,
			createdTask: null,
			baseRef: resolveEffectiveBaseRef(branchRef, defaultBranchRef),
		};
	}

	const trimmedPrompt = prompt.trim();
	const baseRef = resolveEffectiveBaseRef(branchRef, defaultBranchRef);
	const created = addTaskToColumnWithResult(board, "review", {
		prompt: trimmedPrompt,
		images,
		baseRef,
		agentId,
		...(agentId === "codex" && codexOptions ? { codexOptions } : {}),
		...(agentId === "pi" && piOptions ? { piOptions } : {}),
		...(agentId === "claude" && claudeOptions ? { claudeOptions } : {}),
		useWorktree,
		branchName: createFeatureBranch && branchName ? branchName : undefined,
	});

	return {
		board: created.board,
		createdTaskId: created.task.id,
		createdTask: created.task,
		baseRef,
	};
}

export function createTasksOnBoard({
	board,
	prompts,
	images,
	branchRef,
	defaultBranchRef,
	useWorktree,
	agentId,
	codexOptions,
	piOptions,
	claudeOptions,
}: {
	board: BoardData;
	prompts: string[];
	images: TaskImage[];
	branchRef: string;
	defaultBranchRef: string;
	useWorktree: boolean;
	agentId: RuntimeAgentId;
	codexOptions?: BoardCard["codexOptions"];
	piOptions?: BoardCard["piOptions"];
	claudeOptions?: BoardCard["claudeOptions"];
}): { board: BoardData; createdTaskIds: string[]; createdTasks: BoardCard[]; baseRef: string } {
	const validPrompts = prompts.map((prompt) => prompt.trim()).filter(Boolean);
	const baseRef = resolveEffectiveBaseRef(branchRef, defaultBranchRef);
	if (validPrompts.length === 0 || (useWorktree && !baseRef)) {
		return { board, createdTaskIds: [], createdTasks: [], baseRef };
	}

	let updatedBoard = board;
	const createdTaskIds: string[] = [];
	const createdTasks: BoardCard[] = [];
	for (const prompt of validPrompts) {
		const created = addTaskToColumnWithResult(updatedBoard, "review", {
			prompt,
			images,
			baseRef,
			agentId,
			...(agentId === "codex" && codexOptions ? { codexOptions } : {}),
			...(agentId === "pi" && piOptions ? { piOptions } : {}),
			...(agentId === "claude" && claudeOptions ? { claudeOptions } : {}),
			useWorktree,
		});
		updatedBoard = created.board;
		createdTaskIds.push(created.task.id);
		createdTasks.push(created.task);
	}

	return {
		board: updatedBoard,
		createdTaskIds,
		createdTasks,
		baseRef,
	};
}
