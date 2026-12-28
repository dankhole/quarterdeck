import { lstat, readdir, realpath, rm, rmdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import pLimit from "p-limit";

import { areFileSystemPathsEqual } from "../core/path-comparison";
import { assertRuntimeWriteAdmission, withRuntimeWriteOperation } from "../state/runtime-write-admission.js";

const RECURSIVE_REMOVE_MAX_RETRIES = 10;
const RECURSIVE_REMOVE_RETRY_DELAY_MS = 100;
const RETRYABLE_REMOVE_ERRORS = new Set(["EBUSY", "EMFILE", "ENFILE", "ENOTEMPTY", "EPERM"]);

/**
 * Process-wide cap on in-flight filesystem calls made by recursive removal.
 * Node's recursive `rm` fans out every directory entry at once, so deleting a
 * large tree (a worktree's node_modules or .venv) fills libuv's shared thread
 * pool queue and stalls every unrelated file read, lock, and hook write in the
 * runtime until the delete finishes. Keeping removal below the default pool
 * size leaves threads free for the rest of the runtime.
 */
export const RECURSIVE_REMOVE_FS_CONCURRENCY = 2;
/** Deferred deletes get their own lane so request-path removals never queue behind a large tree. */
const BACKGROUND_REMOVE_FS_CONCURRENCY = 1;
const removeLanes = {
	foreground: pLimit(RECURSIVE_REMOVE_FS_CONCURRENCY),
	background: pLimit(BACKGROUND_REMOVE_FS_CONCURRENCY),
};

export interface RemoveDirectoryOptions {
	force?: boolean;
	lane?: keyof typeof removeLanes;
	/** Require an already canonical directory and refuse redirected parents throughout the walk. */
	requirePhysicalDirectory?: boolean;
	/** Stops issuing filesystem calls; an aborted removal leaves the remaining entries in place. */
	signal?: AbortSignal;
}

type RemoveFsCall = <T>(directory: string, call: () => Promise<T>) => Promise<T>;

function createRemoveFsCall(path: string, options: RemoveDirectoryOptions): RemoveFsCall {
	const limit = removeLanes[options.lane ?? "foreground"];
	const checkAdmission = () => {
		options.signal?.throwIfAborted();
		assertRuntimeWriteAdmission(path);
	};
	return (directory, call) =>
		limit(async () => {
			checkAdmission();
			if (options.requirePhysicalDirectory) {
				// Queued paths can acquire a junction after readdir, even when the leaf is not a link.
				if (!areFileSystemPathsEqual(await realpath(directory), directory)) {
					throw new Error("Refusing to remove through a redirected directory.");
				}
				checkAdmission();
			}
			return call();
		});
}

const RM_ENTRY_OPTIONS = {
	recursive: true,
	force: true,
	maxRetries: RECURSIVE_REMOVE_MAX_RETRIES,
	retryDelay: RECURSIVE_REMOVE_RETRY_DELAY_MS,
} as const;

/** Do not let recursive rm or its internal retries bypass a guarded walk's path and lease checks. */
async function removeCheckedEntry(
	path: string,
	directory: boolean,
	call: RemoveFsCall,
	options: RemoveDirectoryOptions,
): Promise<void> {
	for (let retry = 0; ; retry++) {
		try {
			return await call(directory ? path : dirname(path), () =>
				directory ? rmdir(path) : rm(path, { force: true }),
			);
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code === "ENOENT" && (!directory || options.force !== false)) return;
			if (retry >= RECURSIVE_REMOVE_MAX_RETRIES || !code || !RETRYABLE_REMOVE_ERRORS.has(code)) throw error;
			await delay((retry + 1) * RECURSIVE_REMOVE_RETRY_DELAY_MS, undefined, { signal: options.signal });
		}
	}
}

/** Removes one directory's entries, then the directory itself, gating each filesystem call. */
async function removeDirectoryTree(
	path: string,
	options: RemoveDirectoryOptions,
	removeFsCalls: RemoveFsCall,
): Promise<void> {
	const entries = await removeFsCalls(path, () => readdir(path, { withFileTypes: true }));
	const removals = entries.map((entry) => {
		const entryPath = join(path, entry.name);
		// Dirent types never follow symlinks. Unknown types fall through to `rm`, which lstat()s.
		if (entry.isDirectory()) return removeDirectoryTree(entryPath, { ...options, force: true }, removeFsCalls);
		return options.requirePhysicalDirectory
			? removeCheckedEntry(entryPath, false, removeFsCalls, options)
			: removeFsCalls(path, () => rm(entryPath, RM_ENTRY_OPTIONS));
	});
	try {
		await Promise.all(removals);
	} catch (error) {
		// Keep the write tracked while siblings drain, then report the original failure.
		await Promise.allSettled(removals);
		throw error;
	}
	if (options.requirePhysicalDirectory) return removeCheckedEntry(path, true, removeFsCalls, options);
	// Recursive so entries created during the walk are still removed, with Windows handle retries.
	await removeFsCalls(path, () => rm(path, { ...RM_ENTRY_OPTIONS, force: options.force ?? true }));
}

/** Removes a directory tree while tolerating bounded transient Windows handle races. */
export async function removeDirectoryWithRetries(path: string, options: RemoveDirectoryOptions = {}): Promise<void> {
	const force = options.force ?? true;
	const removeFsCalls = createRemoveFsCall(path, options);
	await withRuntimeWriteOperation([path], async () => {
		let isDirectory: boolean;
		try {
			isDirectory = (await removeFsCalls(dirname(path), () => lstat(path))).isDirectory();
		} catch (error) {
			if (force && (error as NodeJS.ErrnoException).code === "ENOENT") return;
			throw error;
		}
		if (isDirectory) await removeDirectoryTree(path, options, removeFsCalls);
		else if (options.requirePhysicalDirectory) throw new Error("Refusing to remove a non-directory workspace.");
		// Files and symlinks are removed without following them, matching `rm`.
		else await removeFsCalls(dirname(path), () => rm(path, { ...RM_ENTRY_OPTIONS, force }));
	});
}
