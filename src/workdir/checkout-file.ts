import { constants, type Stats } from "node:fs";
import { lstat, readlink, realpath } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

import { areFileSystemPathsEqual } from "../core/path-comparison";
import { isWindowsSafePathComponent } from "../core/windows-path-component";
import { limitBulkFsCall } from "../fs/bulk-fs-limit";
import { fileIdentity, getPhysicalDirectoryStat } from "../fs/physical-path";
import { openValidatedContainedRegularFile, resolveReadOnlyFileOpenFlags } from "../fs/validated-file-open";
import { countLines, GIT_INSPECTION_OPTIONS, type RunGitOptions, resolveRepoRoot } from "./git-utils";

export async function resolveCheckoutRoot(
	cwd: string,
	options: RunGitOptions = GIT_INSPECTION_OPTIONS,
): Promise<string> {
	const raw = await resolveRepoRoot(cwd, { ...options, trimStdout: false });
	// Strip Git's record terminator, not spaces or newlines in a POSIX checkout name.
	return raw.replace(process.platform === "win32" ? /\r?\n$/u : /\n$/u, "");
}

export interface GitPathFingerprint {
	path: string;
	size: number | null;
	mtimeMs: number | null;
	ctimeMs: number | null;
	regularFileId: string | null;
}

/** Skip untracked statistics above these poll budgets. */
const UNTRACKED_LINE_COUNT_SIZE_CAP_BYTES = 1024 * 1024;
export const UNTRACKED_LINE_COUNT_FILE_CAP = 2_000;

// O_NONBLOCK keeps a FIFO substituted between validation and open from blocking.
const checkoutReadFlags = resolveReadOnlyFileOpenFlags() | (process.platform === "win32" ? 0 : constants.O_NONBLOCK);

function fingerprintMetadata(stats?: Stats): Omit<GitPathFingerprint, "path"> {
	return {
		size: stats?.size ?? null,
		mtimeMs: stats?.mtimeMs ?? null,
		ctimeMs: stats?.ctimeMs ?? null,
		regularFileId: stats?.isFile() ? fileIdentity(stats) : null,
	};
}

export function fingerprintMetadataToken(entry: Omit<GitPathFingerprint, "path">): string {
	return `${entry.size}\t${entry.mtimeMs}\t${entry.ctimeMs}\t${entry.regularFileId}`;
}

export function buildFingerprintToken(fingerprints: GitPathFingerprint[]): string {
	return fingerprints.map((entry) => `${entry.path}\t${fingerprintMetadataToken(entry)}`).join("\n");
}

export function createCheckoutPathResolver(repoRoot: string) {
	const root = resolve(repoRoot);
	// Reject linked parents before inspecting descendants. Share checks within
	// each pass only; path-based checks cannot pin directories against renames.
	const directoryChecks = new Map<string, Promise<boolean>>();
	function isDirectory(path: string): Promise<boolean> {
		const cached = directoryChecks.get(path);
		if (cached) return cached;
		const checked = (async () => {
			if (path !== root && !(await isDirectory(dirname(path)))) return false;
			return await limitBulkFsCall(async () =>
				path === root ? (await getPhysicalDirectoryStat(root)) !== null : (await lstat(path)).isDirectory(),
			);
		})().catch(() => false);
		directoryChecks.set(path, checked);
		return checked;
	}

	return async (relativePath: string): Promise<string | null> => {
		// Git emits slash-separated paths on every platform. POSIX backslashes are literal.
		const valid = relativePath
			.split("/")
			.every(
				(part) =>
					part &&
					part !== "." &&
					part !== ".." &&
					!part.includes("\0") &&
					(process.platform !== "win32" || (!part.includes("\\") && isWindowsSafePathComponent(part))),
			);
		if (!valid) return null;
		const absolutePath = join(root, relativePath);
		return (await isDirectory(dirname(absolutePath))) ? absolutePath : null;
	};
}

export async function buildCheckoutPathFingerprints(repoRoot: string, paths: string[]): Promise<GitPathFingerprint[]> {
	const uniqueSortedPaths = Array.from(new Set(paths)).sort((left, right) => left.localeCompare(right));
	const resolveCheckoutPath = createCheckoutPathResolver(repoRoot);
	return await Promise.all(
		uniqueSortedPaths.map(async (path) => {
			const absolutePath = await resolveCheckoutPath(path);
			const stats = absolutePath
				? await limitBulkFsCall(() => lstat(absolutePath)).catch(() => undefined)
				: undefined;
			return { path, ...fingerprintMetadata(stats) };
		}),
	);
}

export function canCountUntrackedLines(fp: GitPathFingerprint | undefined): fp is GitPathFingerprint {
	return !!fp?.regularFileId && fp.size !== null && fp.size <= UNTRACKED_LINE_COUNT_SIZE_CAP_BYTES;
}

/** Read at most the size admitted by the fingerprint, even if the file grows. */
export async function readUntrackedLineCount(
	repoRoot: string,
	canonicalPath: string,
	fingerprint: GitPathFingerprint,
): Promise<number | null> {
	if (!canCountUntrackedLines(fingerprint)) return null;
	const metadataToken = fingerprintMetadataToken(fingerprint);
	return await limitBulkFsCall(async () => {
		// A stale snapshot must not authorize opening a known replacement.
		if (fingerprintMetadataToken(fingerprintMetadata(await lstat(canonicalPath))) !== metadataToken) return null;
		const opened = await openValidatedContainedRegularFile({
			canonicalRoot: resolve(repoRoot),
			canonicalPath,
			openFlags: checkoutReadFlags,
		});
		if (opened.status === "invalid") return null;
		const { fileHandle, fileStat } = opened;
		try {
			if (fingerprintMetadataToken(fingerprintMetadata(fileStat)) !== metadataToken) return null;
			const buffer = Buffer.allocUnsafe(fileStat.size);
			let offset = 0;
			while (offset < buffer.length) {
				const { bytesRead } = await fileHandle.read(buffer, offset, buffer.length - offset, offset);
				if (bytesRead === 0) return null;
				offset += bytesRead;
			}
			if (fingerprintMetadataToken(fingerprintMetadata(await fileHandle.stat())) !== metadataToken) return null;
			return countLines(buffer.toString("utf8"));
		} finally {
			await fileHandle.close();
		}
	}).catch(() => null);
}

/** Explicit file diff: read a regular file or the symlink's own contents, never its target. */
export async function readCheckoutFileText(repoRoot: string, path: string): Promise<string | null> {
	const canonicalRoot = resolve(repoRoot);
	const canonicalPath = await createCheckoutPathResolver(canonicalRoot)(path);
	if (canonicalPath === null) return null;
	try {
		const before = await lstat(canonicalPath);
		if (before.isSymbolicLink()) {
			const text = await readlink(canonicalPath);
			if (!areFileSystemPathsEqual(dirname(canonicalPath), await realpath(dirname(canonicalPath)))) return null;
			const after = await lstat(canonicalPath);
			return after.isSymbolicLink() && fileIdentity(before) === fileIdentity(after) ? text : null;
		}
		const opened = await openValidatedContainedRegularFile({
			canonicalRoot,
			canonicalPath,
			openFlags: checkoutReadFlags,
		});
		if (opened.status === "invalid") return null;
		try {
			return await opened.fileHandle.readFile("utf8");
		} finally {
			await opened.fileHandle.close();
		}
	} catch {
		return null;
	}
}
