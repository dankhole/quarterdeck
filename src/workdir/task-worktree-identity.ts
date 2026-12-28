import { createHash } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

import { areFileSystemPathsEqual } from "../core";
import { isNodeError } from "../fs/node-error";
import { getGitStdout } from "./git-utils";

/** Resolve physical aliases even if the checkout or its parent folders have disappeared. */
export async function resolvePhysicalWorktreePath(worktreePath: string): Promise<string> {
	let existingPath = resolve(worktreePath);
	const missingSegments: string[] = [];
	while (true) {
		try {
			return join(await realpath(existingPath), ...missingSegments.reverse());
		} catch (error) {
			const parent = dirname(existingPath);
			if (!isNodeError(error, "ENOENT") || parent === existingPath) throw error;
			missingSegments.push(basename(existingPath));
			existingPath = parent;
		}
	}
}

export async function getTaskWorktreePathKey(worktreePath: string): Promise<string> {
	const absolutePath = await resolvePhysicalWorktreePath(worktreePath);
	const identity = process.platform === "win32" ? absolutePath.toLowerCase() : absolutePath;
	return createHash("sha256").update(identity).digest("hex");
}

interface GitWorktreeRegistration {
	path: string;
	main: boolean;
	locked: boolean;
}

/** Use NUL-delimited records: path whitespace and lock reasons can include newlines. */
export async function listGitWorktreeRegistrations(repoPath: string): Promise<GitWorktreeRegistration[]> {
	const output = await getGitStdout(["worktree", "list", "--porcelain", "-z"], repoPath, { trimStdout: false });
	if (!output.endsWith("\0\0")) throw new Error("Incomplete Git worktree listing.");
	return output
		.slice(0, -2)
		.split("\0\0")
		.map((record, index) => {
			const [header, ...fields] = record.split("\0");
			const path = header?.startsWith("worktree ") ? header.slice("worktree ".length) : "";
			if (!isAbsolute(path)) throw new Error("Invalid Git worktree path in registration listing.");
			return {
				path,
				main: index === 0,
				locked: fields.some((field) => field === "locked" || field.startsWith("locked ")),
			};
		});
}

const UNAVAILABLE_REGISTRATION_ERRORS = ["ENOTDIR", "EACCES", "EPERM", "ENODEV", "ENXIO", "ENOTCONN", "ESTALE", "EIO"];

/** Resolve the requested path strictly; other registrations may be on offline storage. */
export async function createRegistrationPathMatcher(requested: string): Promise<(listed: string) => Promise<boolean>> {
	const physical = await resolvePhysicalWorktreePath(requested);
	return async (listed) => {
		if (areFileSystemPathsEqual(listed, requested) || areFileSystemPathsEqual(listed, physical)) return true;
		// Probe aliases even across different task names: a redirected sibling must
		// still be detected and rejected by the removal ownership check.
		try {
			return areFileSystemPathsEqual(await resolvePhysicalWorktreePath(listed), physical);
		} catch (error) {
			if (UNAVAILABLE_REGISTRATION_ERRORS.some((code) => isNodeError(error, code))) return false;
			throw error;
		}
	};
}

/** Never select a registration by Git's abbreviated path matching or by branch. */
export async function findGitWorktreeRegistration(
	repoPath: string,
	worktreePath: string,
): Promise<GitWorktreeRegistration | null> {
	const matches = await createRegistrationPathMatcher(worktreePath);
	let match: GitWorktreeRegistration | null = null;
	for (const entry of await listGitWorktreeRegistrations(repoPath)) {
		if (!(await matches(entry.path))) continue;
		if (match)
			throw new Error("More than one Git registration matches the task worktree. Repair it before retrying.");
		match = entry;
	}
	return match;
}

export async function isGitWorktreePathRegistered(repoPath: string, worktreePath: string): Promise<boolean> {
	return (await findGitWorktreeRegistration(repoPath, worktreePath)) !== null;
}

export class TaskWorktreeRegistrationError extends Error {
	constructor(worktreePath: string) {
		super(
			`Git worktree registration is missing or belongs to another workspace at "${worktreePath}". Task files were preserved. Repair the worktree registration before retrying.`,
		);
		this.name = "TaskWorktreeRegistrationError";
	}
}

/** A stale gitfile can resolve successfully after Git reuses its admin directory for another task. */
export async function assertTaskWorktreeRegistration(worktreePath: string): Promise<void> {
	try {
		const gitFilePath = join(worktreePath, ".git");
		const gitFile = (await readFile(gitFilePath, "utf8")).trim();
		if (!gitFile.startsWith("gitdir: ")) throw new Error("Invalid gitfile");
		const gitDir = resolve(worktreePath, gitFile.slice("gitdir: ".length));
		const backlink = (await readFile(join(gitDir, "gitdir"), "utf8")).trim();
		const [expectedPath, registeredPath] = await Promise.all([
			realpath(gitFilePath),
			realpath(resolve(gitDir, backlink)),
		]);
		if (!areFileSystemPathsEqual(expectedPath, registeredPath)) throw new Error("Worktree backlink mismatch");
	} catch {
		throw new TaskWorktreeRegistrationError(worktreePath);
	}
}
