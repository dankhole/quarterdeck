/**
 * Centralized lock artifact cleanup.
 *
 * This module is the single source of truth for the Quarterdeck lock topology.
 * It declares every directory that may contain lock artifacts, distinguishes
 * between Quarterdeck-owned directories (safe for broad `.lock` / `.tmp.*`
 * scanning) and shared directories like `.git/` (targeted removal of specific
 * named artifacts only), and provides a two-phase cleanup API:
 *
 *   Phase 1 — {@link cleanupGlobalStaleLockArtifacts}
 *     Cleans `~/.quarterdeck/` hierarchy. Safe to call before the project
 *     registry is loaded.
 *
 *   Phase 2 — {@link cleanupProjectStaleLockArtifacts}
 *     Cleans per-project directories. Requires project repo paths (typically
 *     read from the project index after phase 1 has run).
 *
 * When adding a new lock anywhere in the codebase, register its cleanup target
 * in the appropriate function below so it gets automatic coverage.
 */

import { lstat, readdir, realpath, rmdir, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";

import {
	areFileSystemPathsEqual,
	isFileSystemPathWithin,
	normalizeFileSystemPathForComparison,
} from "../core/path-comparison";
import { getProjectsRootPath, getRuntimeHomePath } from "../state/project-state.js";
import { assertRuntimeWriteAdmission, withRuntimeWriteOperation } from "../state/runtime-write-admission.js";
import { resolveCheckoutRoot } from "../workdir/checkout-file";
import { getGitCommonDir, getGitDir } from "../workdir/git-utils.js";
import { assertTaskWorktreeRegistration } from "../workdir/task-worktree-identity";
import { cleanupStaleLockAndTempFiles, DEFAULT_LOCK_STALE_MS } from "./locked-file-system.js";
import { fileIdentity, getPhysicalDirectoryStat } from "./physical-path";

/** Staleness threshold for Git index locks (milliseconds). */
const GIT_INDEX_LOCK_STALE_MS = 10_000;

/**
 * Artifact name for the task worktree setup lock created in `.git/` directories.
 * Must match `QUARTERDECK_TASK_WORKTREE_SETUP_LOCKFILE_NAME` in `task-worktree.ts`.
 */
const TASK_WORKTREE_SETUP_LOCK_NAME = "quarterdeck-task-worktree-setup.lock";

type WarnFn = (message: string) => void;

// ---------------------------------------------------------------------------
// Phase 1 — Global cleanup (~/.quarterdeck/ hierarchy)
// ---------------------------------------------------------------------------

/**
 * Resolve all Quarterdeck-owned directories under `~/.quarterdeck/` that may
 * contain lock or temp artifacts. These directories are fully owned by
 * Quarterdeck, so a broad scan for any `.lock` / `.tmp.*` entry is safe.
 */
async function getGlobalCleanupDirectories(): Promise<string[]> {
	const runtimeHome = getRuntimeHomePath();
	const projectsRoot = getProjectsRootPath();

	const dirs = [runtimeHome, projectsRoot];

	// Include per-project subdirectories (for temp file cleanup).
	try {
		const entries = await readdir(projectsRoot, { withFileTypes: true });
		for (const entry of entries) {
			if (entry.isDirectory() && !entry.name.endsWith(".lock") && !entry.name.includes(".tmp.")) {
				dirs.push(join(projectsRoot, entry.name));
			}
		}
	} catch {
		// projectsRoot may not exist yet — safe to skip.
	}

	return dirs;
}

/**
 * Phase 1: Remove stale lock directories and orphaned temp files from the
 * `~/.quarterdeck/` hierarchy. Safe to call before the project registry is
 * loaded — only touches Quarterdeck-owned directories.
 */
export async function cleanupGlobalStaleLockArtifacts(warn?: WarnFn): Promise<void> {
	const dirs = await getGlobalCleanupDirectories();
	await cleanupStaleLockAndTempFiles(dirs, undefined, warn);
}

// ---------------------------------------------------------------------------
// Phase 2 — Per-project cleanup
// ---------------------------------------------------------------------------

/** Snapshot an admin directory so cleanup can recheck it after async discovery. */
interface PhysicalDirectory {
	path: string;
	id: string;
}

async function inspectDirectory(path: string): Promise<PhysicalDirectory | null> {
	const stat = await getPhysicalDirectoryStat(path).catch(() => null);
	return stat ? { path, id: fileIdentity(stat) } : null;
}

async function directoryStillMatches(directory: PhysicalDirectory): Promise<boolean> {
	return (await inspectDirectory(directory.path))?.id === directory.id;
}

async function resolveGitCleanupDirectories(
	cwd: string,
): Promise<{ common: PhysicalDirectory; index: PhysicalDirectory } | null> {
	try {
		const root = await resolveCheckoutRoot(cwd);
		if (!isFileSystemPathWithin(root, await realpath(cwd)) || !(await inspectDirectory(root))) return null;
		const gitEntry = join(root, ".git");
		const entry = await lstat(gitEntry);
		if (!entry.isDirectory() && !entry.isFile()) return null;

		const [commonPath, indexPath] = await Promise.all([getGitCommonDir(root), getGitDir(root)]);
		if (entry.isDirectory()) {
			// A primary checkout cannot authorize cleanup in a redirected common dir.
			if (!areFileSystemPathsEqual(commonPath, gitEntry) || !areFileSystemPathsEqual(indexPath, gitEntry))
				return null;
			const common = await inspectDirectory(gitEntry);
			return common?.id === fileIdentity(entry) ? { common, index: common } : null;
		}

		// A gitfile may point outside the checkout for real linked worktrees.
		// Require the standard admin layout and a backlink to this exact checkout.
		const worktreesPath = join(commonPath, "worktrees");
		if (!areFileSystemPathsEqual(dirname(indexPath), worktreesPath)) return null;
		const common = await inspectDirectory(commonPath);
		if (!common || !(await inspectDirectory(worktreesPath))) return null;
		const index = await inspectDirectory(indexPath);
		if (!index) return null;
		for (const name of ["gitdir", "commondir"]) {
			if (!(await lstat(join(indexPath, name))).isFile()) return null;
		}
		await assertTaskWorktreeRegistration(root);
		return { common, index };
	} catch {
		return null; // Not a Git checkout, or ownership could not be verified.
	}
}

async function getCommonDirectories(paths: string[]): Promise<PhysicalDirectory[]> {
	const directories = new Map<string, PhysicalDirectory>();
	for (const path of paths) {
		const verified = await resolveGitCleanupDirectories(path);
		if (verified) directories.set(normalizeFileSystemPathForComparison(verified.common.path), verified.common);
	}
	return [...directories.values()];
}

/** Phase 2: Sweep only named locks in verified project Git admin directories. */
export async function cleanupProjectStaleLockArtifacts(projectRepoPaths: string[], warn?: WarnFn): Promise<void> {
	for (const common of await getCommonDirectories(projectRepoPaths)) {
		await removeGitLock(common, "setup", DEFAULT_LOCK_STALE_MS, warn);
		await sweepIndexLocks(common, warn);
	}
}

/**
 * Remove stale index.lock files from per-worktree git directories.
 *
 * For worktrees, git stores the index in a per-worktree git directory
 * (not the shared .git/index). When a git process is killed mid-operation
 * — typically by SIGTERM when Quarterdeck stops an agent — the lock file
 * is never released. Subsequent git commands in that worktree then fail
 * with "Unable to create index.lock: File exists."
 *
 * This function scans every per-worktree git directory under .git/worktrees/
 * and the main .git/ directory itself, removing index.lock files that are
 * older than the staleness threshold. Age is a heuristic, not proof that
 * there are no live Git writers.
 */
export async function cleanStaleGitIndexLocks(repoOrWorktreePaths: string[], warn?: WarnFn): Promise<void> {
	for (const common of await getCommonDirectories(repoOrWorktreePaths)) {
		await sweepIndexLocks(common, warn);
	}
}

async function sweepIndexLocks(common: PhysicalDirectory, warn?: WarnFn): Promise<void> {
	await removeGitLock(common, "index", GIT_INDEX_LOCK_STALE_MS, warn);
	if (!(await directoryStillMatches(common))) return;
	const worktrees = await inspectDirectory(join(common.path, "worktrees"));
	if (!worktrees) return;
	const entries = await readdir(worktrees.path, { withFileTypes: true }).catch(() => []);
	for (const entry of entries) {
		if (!entry.isDirectory()) continue;
		if (!(await directoryStillMatches(common)) || !(await directoryStillMatches(worktrees))) return;
		const index = await inspectDirectory(join(worktrees.path, entry.name));
		if (index) await removeGitLock(index, "index", GIT_INDEX_LOCK_STALE_MS, warn);
	}
}

async function removeGitLock(
	directory: PhysicalDirectory,
	kind: "index" | "setup",
	staleMs: number | null,
	warn?: WarnFn,
): Promise<void> {
	const lockPath = join(directory.path, kind === "index" ? "index.lock" : TASK_WORKTREE_SETUP_LOCK_NAME);
	try {
		const stateHome = getRuntimeHomePath();
		const removed = await withRuntimeWriteOperation([stateHome, lockPath], async () => {
			if (!(await directoryStillMatches(directory))) return false;
			const observed = await lstat(lockPath);
			if (kind === "index" ? !observed.isFile() : !observed.isDirectory()) return false;
			if (staleMs !== null && Date.now() - observed.mtimeMs < staleMs) return false;
			const current = await lstat(lockPath);
			if (fileIdentity(observed) !== fileIdentity(current) || observed.ctimeMs !== current.ctimeMs) return false;
			if (kind === "index" ? !current.isFile() : !current.isDirectory()) return false;
			// Recheck the parent even if a rename left the leaf identity unchanged.
			if (!(await directoryStillMatches(directory))) return false;
			assertRuntimeWriteAdmission(stateHome);
			assertRuntimeWriteAdmission(lockPath);
			// Never recurse into Git admin data; the proper-lockfile lock is an empty directory.
			await (kind === "index" ? unlink(lockPath) : rmdir(lockPath));
			return true;
		});
		if (removed) warn?.(`Removed stale ${kind === "index" ? "git index.lock" : "artifact"}: ${lockPath}`);
	} catch {
		// Best effort — absent, changed, or inaccessible lock artifacts stay untouched.
	}
}

/** Targeted post-exit cleanup keeps the existing immediate removal policy. */
export async function cleanStaleIndexLockForWorktree(worktreePath: string, warn?: WarnFn): Promise<void> {
	const verified = await resolveGitCleanupDirectories(worktreePath);
	if (verified) await removeGitLock(verified.index, "index", null, warn);
}
