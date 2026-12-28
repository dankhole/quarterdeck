import { realpath } from "node:fs/promises";
import { resolve as resolvePath } from "node:path";

import { normalizeFileSystemPathForComparison, type RuntimeBoardData } from "../core";
import { assertTaskWorktreeRegistration, getTaskWorktreePath, pathExists } from "../workdir";
import type { CachedTaskWorktreeMetadata } from "./project-metadata-task-cache";

export interface TrackedTaskWorktree {
	taskId: string;
	baseRef: string;
	workingDirectory: string | null;
	useWorktree?: boolean;
}

export interface ResolvedTaskWorktreePath {
	taskId: string;
	path: string;
	normalizedPath: string;
	exists: boolean;
	baseRef: string;
}

export interface ResolvedTaskWorktreeMetadataInput {
	task: TrackedTaskWorktree;
	pathInfo: ResolvedTaskWorktreePath;
	current: CachedTaskWorktreeMetadata | null;
}

export interface BoardTrackedTaskWorktree extends TrackedTaskWorktree {
	taskCreatedAt: number;
	branch?: string | null;
	baseRefPinned?: boolean;
}

export function collectTrackedTasks(board: RuntimeBoardData): BoardTrackedTaskWorktree[] {
	const tracked: BoardTrackedTaskWorktree[] = [];
	for (const column of board.columns) {
		if (column.id === "trash") continue;
		for (const card of column.cards) {
			// A saved shared-checkout preference does not assign the project root.
			// An isolated task can already have a checkout (e.g. from a detail shell).
			if (column.id === "review" && !card.workingDirectory && card.useWorktree === false) continue;
			tracked.push({
				taskId: card.id,
				taskCreatedAt: card.createdAt,
				branch: card.branch,
				baseRefPinned: card.baseRefPinned,
				baseRef: card.baseRef,
				workingDirectory: card.workingDirectory ?? null,
				useWorktree: card.useWorktree,
			});
		}
	}
	return tracked;
}

async function normalizePhysicalPath(path: string, exists: boolean): Promise<string> {
	const absolutePath = resolvePath(path);
	if (!exists) {
		return normalizeFileSystemPathForComparison(absolutePath);
	}
	try {
		return normalizeFileSystemPathForComparison(await realpath(absolutePath));
	} catch {
		return normalizeFileSystemPathForComparison(absolutePath);
	}
}

export async function resolveTaskWorktreePath(
	projectPath: string,
	task: TrackedTaskWorktree,
): Promise<ResolvedTaskWorktreePath> {
	if (task.useWorktree === false) {
		const exists = await pathExists(projectPath);
		return {
			taskId: task.taskId,
			path: projectPath,
			normalizedPath: await normalizePhysicalPath(projectPath, exists),
			exists,
			baseRef: task.baseRef,
		};
	}
	// Use the card's workingDirectory if available (set at session start).
	if (task.workingDirectory) {
		const exists = await pathExists(task.workingDirectory);
		return {
			taskId: task.taskId,
			path: task.workingDirectory,
			normalizedPath: await normalizePhysicalPath(task.workingDirectory, exists),
			exists,
			baseRef: task.baseRef,
		};
	}
	// Discover an isolated checkout only if the task actually owns its Git registration.
	const worktreePath = getTaskWorktreePath(projectPath, task.taskId);
	let exists = await pathExists(worktreePath);
	if (exists) {
		try {
			await assertTaskWorktreeRegistration(worktreePath);
		} catch {
			exists = false;
		}
	}
	return {
		taskId: task.taskId,
		path: worktreePath,
		normalizedPath: await normalizePhysicalPath(worktreePath, exists),
		exists,
		baseRef: task.baseRef.trim(),
	};
}

export async function resolveTaskWorktreeMetadataInput(
	projectPath: string,
	task: TrackedTaskWorktree,
	current: CachedTaskWorktreeMetadata | null,
): Promise<ResolvedTaskWorktreeMetadataInput> {
	return {
		task,
		pathInfo: await resolveTaskWorktreePath(projectPath, task),
		current,
	};
}
