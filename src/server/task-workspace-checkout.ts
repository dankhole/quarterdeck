import { realpath } from "node:fs/promises";
import { join } from "node:path";
import {
	areFileSystemPathsEqual,
	findCardInBoard,
	getTaskColumnId,
	type RuntimeBoardCard,
	type RuntimeBoardData,
} from "../core";
import { isNodeError } from "../fs/node-error";
import type { ProjectBoardCommandScope } from "../state/project-board-command-service";
import { loadProjectScopeById } from "../state/project-state";
import { readProjectBoardUnderLock } from "../state/project-state-index";
import { withProjectStateLock } from "../state/project-state-transaction";
import { getTaskWorktreesHomePath } from "../state/project-state-utils";
import { hasPendingTaskLifecycleUnderLock } from "../state/project-task-lifecycle-operation-store";
import { readGitHeadInfo } from "../workdir/git-utils";
import { resolveTaskWorktreeCleanupPath } from "../workdir/task-worktree-cleanup-path";
import { getTaskWorktreePathKey } from "../workdir/task-worktree-identity";
import { ensureTaskWorktreeIfDoesntExist, getTaskWorktreePath } from "../workdir/task-worktree-lifecycle";
import { normalizeTaskIdForWorktreePath } from "../workdir/task-worktree-path";
import { getPendingTaskPatchRestore, taskWorktreeEntryExists } from "../workdir/task-worktree-restore";
import { assertTaskWorktreeReadyForLaunch } from "../workdir/task-worktree-setup";

interface TaskWorkspaceCheckout {
	card: RuntimeBoardCard;
	folderOnly: boolean;
}

function assertTerminalIdUnoccupied(board: RuntimeBoardData, terminalId: string): void {
	if (findCardInBoard(board, terminalId)) {
		throw new Error("A saved task uses this reserved terminal identity. The terminal cannot be targeted safely.");
	}
}

/** Legacy cards remain readable, but must never be treated as manual terminals. */
export async function assertManualTerminalIdsUnoccupied(
	projectId: string,
	terminalIds: readonly string[],
): Promise<void> {
	await withProjectStateLock(projectId, async () => {
		const board = await readProjectBoardUnderLock(projectId);
		for (const terminalId of terminalIds) assertTerminalIdUnoccupied(board, terminalId);
	});
}

export async function loadTaskWorkspaceCheckout(
	scope: ProjectBoardCommandScope,
	taskId: string,
	terminalId: string,
	expectedCreatedAt: number,
): Promise<TaskWorkspaceCheckout> {
	const project = await loadProjectScopeById(scope.projectId);
	if (!project || !areFileSystemPathsEqual(project.repoPath, scope.projectPath)) {
		throw new Error("The project changed before its workspace terminal could start.");
	}
	return await withProjectStateLock(scope.projectId, async () => {
		const board = await readProjectBoardUnderLock(scope.projectId);
		assertTerminalIdUnoccupied(board, terminalId);
		const card = findCardInBoard(board, taskId);
		if (!card) throw new Error("The task no longer exists.");
		if (card.createdAt !== expectedCreatedAt)
			throw new Error("The task changed before its workspace terminal could start.");
		if (getTaskColumnId(board, taskId) === "trash") {
			throw new Error("Restore the task from Trash before starting its workspace terminal.");
		}
		// Restore can publish Review before its process stops and can still roll back to Trash.
		if (await hasPendingTaskLifecycleUnderLock(scope, card)) {
			throw new Error("Wait for the pending task lifecycle operation before starting its workspace terminal.");
		}
		return { card, folderOnly: project.folderOnly === true };
	});
}

export async function resolveTaskWorkspaceLaunchPath(
	projectPath: string,
	{ card, folderOnly }: TaskWorkspaceCheckout,
): Promise<string> {
	const assignedPath = card.workingDirectory;
	if (
		folderOnly ||
		card.useWorktree === false ||
		(assignedPath && areFileSystemPathsEqual(assignedPath, projectPath))
	) {
		return projectPath;
	}
	const worktree = { repoPath: projectPath, taskId: normalizeTaskIdForWorktreePath(card.id) };
	const path = await resolveTaskWorktreeCleanupPath({ ...worktree, existingPath: assignedPath ?? undefined });
	if (await getPendingTaskPatchRestore({ ...worktree, worktreePath: assignedPath ?? path })) {
		throw new Error(
			"Worktree patch restoration did not complete. Restore the task before opening its workspace terminal.",
		);
	}
	if (assignedPath || (await taskWorktreeEntryExists(path))) {
		// The cleanup resolver checks containment of a supplied path, plus Git
		// registration and common-directory ownership. Enforce it for discovered paths too.
		const verifiedPath = assignedPath
			? path
			: await resolveTaskWorktreeCleanupPath({ ...worktree, existingPath: path });
		await assertTaskWorktreeReadyForLaunch(verifiedPath);
		return verifiedPath;
	}
	const defaultPath = getTaskWorktreePath(projectPath, card.id);
	if ((await getTaskWorktreePathKey(path)) !== (await getTaskWorktreePathKey(defaultPath))) {
		throw new Error("The registered task worktree is unavailable. Its registration was preserved.");
	}
	// Do not create through a task-root symlink, even when the checkout is missing.
	const home = getTaskWorktreesHomePath();
	const canonicalHome = await realpath(home).catch((error: unknown) => {
		if (isNodeError(error, "ENOENT")) return home;
		throw error;
	});
	const root = join(canonicalHome, normalizeTaskIdForWorktreePath(card.id));
	if ((await taskWorktreeEntryExists(root)) && !areFileSystemPathsEqual(await realpath(root), root)) {
		throw new Error("The task workspace is outside its managed folder. Its files were preserved.");
	}
	// The existing preparer owns checkout, patch and setup semantics.
	const ensured = await ensureTaskWorktreeIfDoesntExist({
		cwd: projectPath,
		taskId: card.id,
		baseRef: card.baseRef,
		branch: card.branch,
	});
	if (!ensured.ok || !ensured.path) throw new Error(ensured.error ?? "Could not prepare the task worktree.");
	return await resolveTaskWorktreeCleanupPath({ ...worktree, existingPath: ensured.path });
}

export async function assertTaskWorkspaceCheckoutUnchanged(
	scope: ProjectBoardCommandScope,
	terminalId: string,
	previous: TaskWorkspaceCheckout,
	launchPath: string,
): Promise<string | null> {
	const { card, folderOnly } = await loadTaskWorkspaceCheckout(
		scope,
		previous.card.id,
		terminalId,
		previous.card.createdAt,
	);
	// The Git monitor may publish this worktree's physical path, effective isolation and branch before launch.
	const isolated = !areFileSystemPathsEqual(launchPath, scope.projectPath);
	const sameVerifiedWorktree =
		isolated &&
		card.workingDirectory &&
		(await getTaskWorktreePathKey(card.workingDirectory)) === (await getTaskWorktreePathKey(launchPath));
	const branchChanged = card.branch !== previous.card.branch;
	const observedBranch =
		isolated && (!previous.card.workingDirectory || (sameVerifiedWorktree && branchChanged))
			? (await readGitHeadInfo(launchPath)).branch
			: null;
	if (
		folderOnly !== previous.folderOnly ||
		(card.workingDirectory !== previous.card.workingDirectory && !sameVerifiedWorktree) ||
		(card.useWorktree !== previous.card.useWorktree &&
			!(sameVerifiedWorktree && previous.card.useWorktree == null && card.useWorktree === true)) ||
		card.baseRef !== previous.card.baseRef ||
		(branchChanged && !(sameVerifiedWorktree && observedBranch && card.branch === observedBranch))
	) {
		throw new Error("The task checkout changed before its workspace terminal could start.");
	}
	return observedBranch;
}
