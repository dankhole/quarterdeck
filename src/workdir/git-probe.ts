import type { RuntimeGitSyncSummary } from "../core";
import {
	buildCheckoutPathFingerprints,
	buildFingerprintToken,
	canCountUntrackedLines,
	createCheckoutPathResolver,
	fingerprintMetadataToken,
	type GitPathFingerprint,
	readUntrackedLineCount,
	resolveCheckoutRoot,
	UNTRACKED_LINE_COUNT_FILE_CAP,
} from "./checkout-file";
import { GIT_INSPECTION_OPTIONS, type RunGitOptions, runGit, splitNullSeparatedGitOutput } from "./git-utils";

export interface GitWorkdirProbe {
	repoRoot: string;
	headCommit: string | null;
	currentBranch: string | null;
	upstreamBranch: string | null;
	aheadCount: number;
	behindCount: number;
	changedFiles: number;
	untrackedPaths: string[];
	pathFingerprints: GitPathFingerprint[];
	stateToken: string;
}

function parseNumstatTotals(output: string): { additions: number; deletions: number } {
	let additions = 0;
	let deletions = 0;

	for (const rawLine of output.split("\n")) {
		const line = rawLine.trim();
		if (!line) {
			continue;
		}
		const [addedRaw, deletedRaw] = line.split("\t");
		const added = Number.parseInt(addedRaw ?? "", 10);
		const deleted = Number.parseInt(deletedRaw ?? "", 10);
		if (Number.isFinite(added)) {
			additions += added;
		}
		if (Number.isFinite(deleted)) {
			deletions += deleted;
		}
	}

	return { additions, deletions };
}

function parseAheadBehindCounts(output: string): { aheadCount: number; behindCount: number } {
	const [aheadRaw, behindRaw] = output.trim().split(/\s+/, 2);
	const ahead = Math.abs(Number.parseInt(aheadRaw ?? "", 10));
	const behind = Math.abs(Number.parseInt(behindRaw ?? "", 10));
	return {
		aheadCount: Number.isFinite(ahead) ? ahead : 0,
		behindCount: Number.isFinite(behind) ? behind : 0,
	};
}

function pathAfterSpaceDelimitedFields(record: string, fieldCount: number): string | null {
	let delimiterIndex = -1;
	for (let index = 0; index < fieldCount; index += 1) {
		delimiterIndex = record.indexOf(" ", delimiterIndex + 1);
		if (delimiterIndex === -1) return null;
	}
	const path = record.slice(delimiterIndex + 1);
	return path.length > 0 ? path : null;
}

function parseStatusPath(record: string): string | null {
	if (record.startsWith("1 ")) return pathAfterSpaceDelimitedFields(record, 8);
	if (record.startsWith("2 ")) return pathAfterSpaceDelimitedFields(record, 9);
	if (record.startsWith("u ")) return pathAfterSpaceDelimitedFields(record, 10);
	return null;
}

/**
 * Probe the working tree's branch/status state.
 *
 * `options` defaults to background `inspection` priority/timeout for metadata
 * and polling callers. A caller inside a user-initiated action (push, pull,
 * checkout, discard, ...) should pass `GIT_USER_ACTION_PREFLIGHT_OPTIONS` so
 * this preflight queues at foreground priority with a moderate timeout
 * instead of behind unbounded background work.
 */
export async function probeGitWorkdirState(
	cwd: string,
	options: RunGitOptions = GIT_INSPECTION_OPTIONS,
): Promise<GitWorkdirProbe> {
	const repoRoot = await resolveCheckoutRoot(cwd, options);
	const statusResult = await runGit(
		repoRoot,
		["--no-optional-locks", "status", "--porcelain=v2", "--branch", "--untracked-files=all", "-z"],
		{ trimStdout: false, ...options },
	);

	if (!statusResult.ok) {
		throw new Error(statusResult.error ?? "Git status command failed.");
	}

	// Porcelain v2 reports HEAD alongside the branch. Only an unborn branch is explicitly null.
	let headCommit: string | null | undefined;
	let currentBranch: string | null = null;
	let upstreamBranch: string | null = null;
	let aheadCount = 0;
	let behindCount = 0;
	const fingerprintPaths: string[] = [];
	const untrackedPaths: string[] = [];
	let changedFiles = 0;

	const statusRecords = splitNullSeparatedGitOutput(statusResult.stdout);
	for (let index = 0; index < statusRecords.length; index += 1) {
		const record = statusRecords[index];
		if (!record) continue;
		if (record.startsWith("# branch.oid ")) {
			const oid = record.slice("# branch.oid ".length);
			if (oid === "(initial)") headCommit = null;
			else if (/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(oid)) headCommit = oid;
			continue;
		}
		if (record.startsWith("# branch.head ")) {
			const branchName = record.slice("# branch.head ".length).trim();
			currentBranch = branchName && branchName !== "(detached)" ? branchName : null;
			continue;
		}
		if (record.startsWith("# branch.upstream ")) {
			upstreamBranch = record.slice("# branch.upstream ".length).trim() || null;
			continue;
		}
		if (record.startsWith("# branch.ab ")) {
			const counts = parseAheadBehindCounts(record.slice("# branch.ab ".length));
			aheadCount = counts.aheadCount;
			behindCount = counts.behindCount;
			continue;
		}
		if (record.startsWith("? ")) {
			const path = record.slice(2);
			if (!path) {
				continue;
			}
			changedFiles += 1;
			untrackedPaths.push(path);
			fingerprintPaths.push(path);
			continue;
		}
		if (record.startsWith("1 ") || record.startsWith("2 ") || record.startsWith("u ")) {
			const path = parseStatusPath(record);
			if (!path) {
				continue;
			}
			changedFiles += 1;
			fingerprintPaths.push(path);
			if (record.startsWith("2 ")) {
				const previousPath = statusRecords[index + 1];
				if (previousPath) fingerprintPaths.push(previousPath);
				index += 1;
			}
		}
	}

	// Fallback: when no upstream is configured, try to compute ahead/behind
	// against origin/<branch> so indicators still appear for untracked branches.
	if (upstreamBranch === null && currentBranch !== null && aheadCount === 0 && behindCount === 0) {
		const originRef = `origin/${currentBranch}`;
		const revListResult = await runGit(repoRoot, [
			"--no-optional-locks",
			"rev-list",
			"--left-right",
			"--count",
			`HEAD...${originRef}`,
		]);
		if (revListResult.ok && revListResult.stdout) {
			const fallback = parseAheadBehindCounts(revListResult.stdout);
			aheadCount = fallback.aheadCount;
			behindCount = fallback.behindCount;
		}
	}

	// Keep the original lookup for missing/unrecognized headers and callers requesting raw stdout.
	if (headCommit === undefined || options.trimStdout === false) {
		const result = await runGit(repoRoot, ["--no-optional-locks", "rev-parse", "--verify", "HEAD"], options);
		headCommit = result.ok && result.stdout ? result.stdout : null;
	}
	const fingerprints = await buildCheckoutPathFingerprints(repoRoot, fingerprintPaths);

	return {
		repoRoot,
		headCommit,
		currentBranch,
		upstreamBranch,
		aheadCount,
		behindCount,
		changedFiles,
		untrackedPaths,
		pathFingerprints: fingerprints,
		stateToken: [
			repoRoot,
			headCommit ?? "no-head",
			currentBranch ?? "detached",
			upstreamBranch ?? "no-upstream",
			String(aheadCount),
			String(behindCount),
			statusResult.stdout,
			buildFingerprintToken(fingerprints),
		].join("\n--\n"),
	};
}

const untrackedLineCountCache = new Map<string, { metadataToken: string; lineCount: number }>();
const UNTRACKED_CACHE_MAX_SIZE = 2_000;

/** Unknown, non-regular and oversized files contribute no additions. */
async function countUntrackedAdditions(
	repoRoot: string,
	untrackedPaths: string[],
	fingerprints: GitPathFingerprint[],
): Promise<number> {
	if (untrackedPaths.length > UNTRACKED_LINE_COUNT_FILE_CAP) {
		return 0;
	}
	const fingerprintByPath = new Map(fingerprints.map((fp) => [fp.path, fp]));
	const resolveCheckoutPath = createCheckoutPathResolver(repoRoot);
	const counts = await Promise.all(
		untrackedPaths.map(async (relativePath) => {
			const fp = fingerprintByPath.get(relativePath);
			if (!canCountUntrackedLines(fp)) return 0;
			const absolutePath = await resolveCheckoutPath(relativePath);
			if (absolutePath === null) return 0;

			const metadataToken = fingerprintMetadataToken(fp);
			const cached = untrackedLineCountCache.get(absolutePath);
			if (cached?.metadataToken === metadataToken) return cached.lineCount;

			const lineCount = await readUntrackedLineCount(repoRoot, absolutePath, fp);
			if (lineCount === null) return 0;
			if (untrackedLineCountCache.size >= UNTRACKED_CACHE_MAX_SIZE) {
				const firstKey = untrackedLineCountCache.keys().next().value;
				if (firstKey !== undefined) untrackedLineCountCache.delete(firstKey);
			}
			untrackedLineCountCache.set(absolutePath, { metadataToken, lineCount });
			return lineCount;
		}),
	);
	return counts.reduce((total, value) => total + value, 0);
}

/**
 * `options.runOptions` governs admission priority/timeout for the probe (when
 * `options.probe` isn't already computed) and the diff command. Defaults to
 * background `inspection` behavior for metadata/polling callers; a caller
 * inside a user-initiated action should pass `GIT_USER_ACTION_PREFLIGHT_OPTIONS`.
 */
export async function getGitSyncSummary(
	cwd: string,
	options?: { probe?: GitWorkdirProbe; runOptions?: RunGitOptions },
): Promise<RuntimeGitSyncSummary> {
	const probe = options?.probe ?? (await probeGitWorkdirState(cwd, options?.runOptions));
	const diffResult = await runGit(
		probe.repoRoot,
		["--no-optional-locks", "diff", "--numstat", "HEAD", "--"],
		options?.runOptions,
	);
	const trackedTotals = diffResult.ok ? parseNumstatTotals(diffResult.stdout) : { additions: 0, deletions: 0 };
	const untrackedAdditions = await countUntrackedAdditions(
		probe.repoRoot,
		probe.untrackedPaths,
		probe.pathFingerprints,
	);

	return {
		currentBranch: probe.currentBranch,
		upstreamBranch: probe.upstreamBranch,
		changedFiles: probe.changedFiles,
		additions: trackedTotals.additions + untrackedAdditions,
		deletions: trackedTotals.deletions,
		aheadCount: probe.aheadCount,
		behindCount: probe.behindCount,
	};
}
