import { randomUUID } from "node:crypto";
import { lstat, mkdir, readdir, realpath, rename } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import pLimit from "p-limit";
import { z } from "zod";

import { areFileSystemPathsEqual } from "../core/path-comparison";
import { createTaggedLogger } from "../core/runtime-logger";
import { isNodeError } from "../fs/node-error";
import { removeDirectoryWithRetries } from "../fs/remove-path";
import { getTaskWorktreesHomePath } from "../state/project-state-utils";
import { assertRuntimeWriteAdmission, withRuntimeWriteOperation } from "../state/runtime-write-admission.js";
import { normalizeTaskIdForWorktreePath } from "./task-worktree-path";

// Task ids may not contain "..", so this can never collide with a task folder.
const PENDING_DELETE_DIR = "..pending-delete";
const deleteId = z.uuidv4().lowercase();
const UUID_LENGTH = 36;
const log = createTaggedLogger("task-worktree-deferred-delete");

/** Rename refusals that mean "delete in place instead": another volume, or open Windows handles. */
const IN_PLACE_DELETE_CODES = ["EXDEV", "EPERM", "EACCES", "EBUSY"] as const;

export function getPendingTaskWorkspaceDeleteRoot(): string {
	return join(getTaskWorktreesHomePath(), PENDING_DELETE_DIR);
}

function isStagedWorkspaceName(name: string): boolean {
	// Match exactly the normalized task id and lowercase randomUUID() written by staging.
	const separator = name.length - UUID_LENGTH - 1;
	if (separator <= 0 || name[separator] !== "-" || !deleteId.safeParse(name.slice(separator + 1)).success) {
		return false;
	}
	const taskId = name.slice(0, separator);
	try {
		return taskId !== "." && taskId === normalizeTaskIdForWorktreePath(taskId);
	} catch {
		return false;
	}
}

async function assertPhysicalDirectory(path: string): Promise<void> {
	const entry = await lstat(path);
	if (!entry.isDirectory() || entry.isSymbolicLink() || !areFileSystemPathsEqual(await realpath(path), path)) {
		throw new Error("Unsafe task workspace deletion directory. Files were preserved.");
	}
}

/** Anchor both managed components to the runtime home, never to a redirected worktrees directory. */
async function checkedDeleteRoot(requestedRoot: string, create: boolean): Promise<string> {
	const worktrees = dirname(requestedRoot);
	const stateHome = dirname(worktrees);
	// Allow system path aliases above the state home (e.g. /var on macOS), not links inside it.
	const physicalHome = join(await realpath(dirname(stateHome)), basename(stateHome));
	const physicalWorktrees = join(physicalHome, basename(worktrees));
	await assertPhysicalDirectory(physicalWorktrees);
	const root = join(physicalWorktrees, PENDING_DELETE_DIR);
	if (create) {
		assertRuntimeWriteAdmission(requestedRoot);
		assertRuntimeWriteAdmission(root);
		try {
			await mkdir(root, { mode: 0o700 });
		} catch (error) {
			if (!isNodeError(error, "EEXIST")) throw error;
		}
	}
	await assertPhysicalDirectory(root);
	return root;
}

/**
 * Atomically moves a task workspace out of its managed path so permanent deletion
 * can finish without holding repository locks while its files are removed.
 * Returns null when the folder cannot be renamed and must be deleted in place.
 */
export async function stageTaskWorkspaceForDelete(worktreePath: string, taskId: string): Promise<string | null> {
	const name = `${taskId}-${randomUUID()}`;
	if (!isStagedWorkspaceName(name)) throw new Error("Invalid task id for workspace deletion.");
	const requestedRoot = getPendingTaskWorkspaceDeleteRoot();
	const stagedPath = join(requestedRoot, name);
	return withRuntimeWriteOperation([worktreePath, stagedPath], async () => {
		if (!(await lstat(worktreePath)).isDirectory()) throw new Error("Expected a task workspace directory.");
		const source = await realpath(worktreePath);
		const root = await checkedDeleteRoot(requestedRoot, true);
		if (!areFileSystemPathsEqual(dirname(source), join(dirname(root), taskId))) {
			throw new Error("The task workspace is outside its managed folder. Its files were preserved.");
		}
		const destination = join(root, name);
		assertRuntimeWriteAdmission(worktreePath);
		assertRuntimeWriteAdmission(stagedPath);
		assertRuntimeWriteAdmission(source);
		assertRuntimeWriteAdmission(destination);
		try {
			await rename(source, destination);
			return stagedPath;
		} catch (error) {
			if (IN_PLACE_DELETE_CODES.some((code) => isNodeError(error, code))) return null;
			throw error;
		}
	});
}

/** One staged workspace at a time; the removal lane separately bounds filesystem calls. */
class DeferredTaskWorkspaceDeleter {
	private readonly queue = pLimit(1);
	private readonly scheduled = new Map<string, Promise<void>>();
	private controller = new AbortController();

	schedule(stagedPath: string): void {
		const name = basename(stagedPath);
		if (!isStagedWorkspaceName(name) || stagedPath !== join(getPendingTaskWorkspaceDeleteRoot(), name)) return;
		if (this.scheduled.has(stagedPath)) return;
		const signal = this.controller.signal;
		const deletion = this.queue(async () => {
			const startedAt = Date.now();
			signal.throwIfAborted();
			assertRuntimeWriteAdmission(stagedPath);
			const root = await checkedDeleteRoot(dirname(stagedPath), false);
			await removeDirectoryWithRetries(join(root, name), {
				lane: "background",
				signal,
				requirePhysicalDirectory: true,
			});
			log.info("deferred task workspace delete completed", { durationMs: Date.now() - startedAt });
		})
			.catch((error: unknown) => {
				// Leftovers stay staged and are retried on the next runtime start.
				if (!signal.aborted) log.warn("deferred task workspace delete failed", { error: String(error) });
			})
			.finally(() => this.scheduled.delete(stagedPath));
		this.scheduled.set(stagedPath, deletion);
	}

	async scheduleLeftovers(): Promise<void> {
		const root = getPendingTaskWorkspaceDeleteRoot();
		try {
			const physicalRoot = await checkedDeleteRoot(root, false);
			for (const entry of await readdir(physicalRoot, { withFileTypes: true })) {
				if (entry.isDirectory()) this.schedule(join(root, entry.name));
			}
		} catch (error) {
			if (!isNodeError(error, "ENOENT")) throw error;
		}
	}

	/** Shutdown must not wait for a large tree; remaining files are retried on the next start. */
	abort(): void {
		this.controller.abort();
		this.controller = new AbortController();
	}

	async whenIdle(): Promise<void> {
		while (this.scheduled.size > 0) await Promise.all(this.scheduled.values());
	}
}

export const deferredTaskWorkspaceDeletes = new DeferredTaskWorkspaceDeleter();
