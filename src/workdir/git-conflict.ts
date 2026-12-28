import { readFile, stat } from "node:fs/promises";
import { isAbsolute, join } from "node:path";

import type {
	RuntimeAutoMergedFile,
	RuntimeConflictAbortResponse,
	RuntimeConflictContinueResponse,
	RuntimeConflictFile,
	RuntimeConflictState,
	RuntimeGitMergeResponse,
	RuntimeGitRebaseResponse,
} from "../core";
import { lockedFileSystem } from "../fs";
import { getGitSyncSummary } from "./git-probe";
import {
	GIT_INSPECTION_OPTIONS,
	GIT_USER_ACTION_OPTIONS,
	GIT_USER_ACTION_PREFLIGHT_OPTIONS,
	resolveRepoRoot,
	runGit,
	splitNullSeparatedGitOutput,
	validateGitPath,
	validateGitRef,
} from "./git-utils";
import { readWorkdirFile, resolveWorkdirFilePath } from "./read-workdir-file";
import { invalidateWorkdirFileListCache } from "./search-workdir-files";

// ---------------------------------------------------------------------------
// Conflict detection / query functions
// ---------------------------------------------------------------------------

interface DetectedConflict {
	operation: RuntimeConflictState["operation"];
	/** Sequencer retained changes after a hook failure before REVERT_HEAD was written. */
	revertNeedsCommit?: boolean;
	sourceBranch: string | null;
	currentStep: number | null;
	totalSteps: number | null;
}

async function fileExists(path: string): Promise<boolean> {
	try {
		await stat(path);
		return true;
	} catch {
		return false;
	}
}

async function readFileSafe(path: string): Promise<string | null> {
	try {
		return await readFile(path, "utf8");
	} catch {
		return null;
	}
}

/**
 * Detect whether `cwd` is in an active merge or rebase conflict state.
 * Returns structured info about the conflict, or `null` if the repo is clean.
 */
export async function detectActiveConflict(cwd: string): Promise<DetectedConflict | null> {
	// Resolve the actual git directory — in worktrees, .git is a file, not a directory.
	const gitDirResult = await runGit(cwd, ["rev-parse", "--git-dir"]);
	if (!gitDirResult.ok || !gitDirResult.stdout) {
		return null;
	}
	const rawGitDir = gitDirResult.stdout.trim();
	// git rev-parse --git-dir may return a relative path; resolve against cwd.
	const gitDir = isAbsolute(rawGitDir) ? rawGitDir : join(cwd, rawGitDir);

	if (await fileExists(join(gitDir, "REVERT_HEAD"))) {
		return { operation: "revert", sourceBranch: null, currentStep: null, totalSteps: null };
	}

	// A failed commit hook can leave only the sequencer, without REVERT_HEAD.
	const sequencerTodo = await readFileSafe(join(gitDir, "sequencer", "todo"));
	if (sequencerTodo?.trimStart().startsWith("revert ")) {
		return { operation: "revert", revertNeedsCommit: true, sourceBranch: null, currentStep: null, totalSteps: null };
	}

	// Check for active merge
	if (await fileExists(join(gitDir, "MERGE_HEAD"))) {
		let sourceBranch: string | null = null;
		const mergeMsg = await readFileSafe(join(gitDir, "MERGE_MSG"));
		if (mergeMsg) {
			const match = mergeMsg.match(/^Merge branch '([^']+)'/);
			if (match) {
				sourceBranch = match[1] ?? null;
			}
		}
		return { operation: "merge", sourceBranch, currentStep: null, totalSteps: null };
	}

	// Check for active rebase
	const rebaseMergeDir = join(gitDir, "rebase-merge");
	if (await fileExists(rebaseMergeDir)) {
		let sourceBranch: string | null = null;
		let currentStep: number | null = null;
		let totalSteps: number | null = null;

		const headName = await readFileSafe(join(rebaseMergeDir, "head-name"));
		if (headName) {
			sourceBranch = headName.trim().replace(/^refs\/heads\//, "");
		}

		const msgnumRaw = await readFileSafe(join(rebaseMergeDir, "msgnum"));
		if (msgnumRaw) {
			const parsed = Number.parseInt(msgnumRaw.trim(), 10);
			if (Number.isFinite(parsed)) {
				currentStep = parsed;
			}
		}

		const endRaw = await readFileSafe(join(rebaseMergeDir, "end"));
		if (endRaw) {
			const parsed = Number.parseInt(endRaw.trim(), 10);
			if (Number.isFinite(parsed)) {
				totalSteps = parsed;
			}
		}

		return { operation: "rebase", sourceBranch, currentStep, totalSteps };
	}

	return null;
}

/**
 * List currently-unresolved conflicted file paths in the working tree.
 * Uses `git ls-files -u` and deduplicates across stage entries.
 */
export async function getConflictedFiles(cwd: string): Promise<string[]> {
	const result = await runGit(cwd, ["ls-files", "-u", "-z"], { trimStdout: false });
	if (!result.ok || !result.stdout) {
		return [];
	}

	const paths = new Set<string>();
	for (const record of splitNullSeparatedGitOutput(result.stdout)) {
		// Format: <mode> <object> <stage>\t<path>
		const tabIndex = record.indexOf("\t");
		if (tabIndex === -1) {
			continue;
		}
		const filePath = record.slice(tabIndex + 1);
		if (filePath) {
			paths.add(filePath);
		}
	}

	return Array.from(paths).sort();
}

/**
 * Retrieve the "ours" (stage 2) and "theirs" (stage 3) content for a single conflicted file.
 * Returns empty strings for content if the corresponding stage doesn't exist.
 */
export async function getConflictFileContent(cwd: string, path: string): Promise<RuntimeConflictFile> {
	if (!validateGitPath(path)) {
		return { path, oursContent: "", theirsContent: "" };
	}
	// Unlike a display-only diff, these sources can replace the entire worktree result.
	const options = { ...GIT_INSPECTION_OPTIONS, trimStdout: false, requireUtf8Stdout: true };
	const [oursResult, theirsResult, baseResult] = await Promise.all([
		runGit(cwd, ["cat-file", "blob", `:2:${path}`], options),
		runGit(cwd, ["cat-file", "blob", `:3:${path}`], options),
		runGit(cwd, ["cat-file", "blob", `:1:${path}`], options),
	]);
	const binary = [baseResult, oursResult, theirsResult].some((result) => result.stdout.includes("\0"));
	return {
		path,
		baseContent: !binary && baseResult.ok ? baseResult.stdout : "",
		binary,
		sourcesUnavailable: !oursResult.ok || !theirsResult.ok,
		oursContent: !binary && oursResult.ok ? oursResult.stdout : "",
		theirsContent: !binary && theirsResult.ok ? theirsResult.stdout : "",
	};
}

/**
 * Compute the list of auto-merged files (staged by git but not conflicted).
 * These are files where git successfully merged changes from both sides.
 */
export async function computeAutoMergedFiles(cwd: string, conflictedFiles: string[]): Promise<string[]> {
	const cachedResult = await runGit(cwd, ["diff", "--cached", "--name-only", "-z"], {
		trimStdout: false,
		...GIT_INSPECTION_OPTIONS,
	});
	if (!cachedResult.ok || !cachedResult.stdout.trim()) {
		return [];
	}
	const conflictedSet = new Set(conflictedFiles);
	return splitNullSeparatedGitOutput(cachedResult.stdout)
		.filter((line) => line.length > 0 && !conflictedSet.has(line))
		.sort();
}

/**
 * Get the before/after content of an auto-merged file.
 * `HEAD:<path>` gives the content before merge, `:0:<path>` (stage 0) gives the merged result.
 */
export async function getAutoMergedFileContent(cwd: string, path: string): Promise<RuntimeAutoMergedFile> {
	if (!validateGitPath(path)) {
		return { path, oldContent: "", newContent: "" };
	}
	const [oldResult, newResult] = await Promise.all([
		runGit(cwd, ["show", `HEAD:${path}`], GIT_INSPECTION_OPTIONS),
		runGit(cwd, ["show", `:0:${path}`], GIT_INSPECTION_OPTIONS),
	]);
	return {
		path,
		oldContent: oldResult.ok ? oldResult.stdout : "",
		newContent: newResult.ok ? newResult.stdout : "",
	};
}

/**
 * Build a complete `RuntimeConflictState` for the given working directory.
 * When called from `runGitMergeAction`, overrides provide known operation/branch.
 * When called from metadata polling, auto-detect via filesystem checks.
 * Returns `null` if no conflict is detected and no overrides are given.
 */
export async function getConflictState(
	cwd: string,
	overrides?: { operation?: RuntimeConflictState["operation"]; sourceBranch?: string; autoMergedFiles?: string[] },
): Promise<RuntimeConflictState | null> {
	const detected = await detectActiveConflict(cwd);

	// If there's no active conflict and no overrides forcing an operation, nothing to report.
	if (!detected && !overrides?.operation) {
		return null;
	}

	const operation = overrides?.operation ?? detected?.operation ?? "merge";
	const sourceBranch = overrides?.sourceBranch ?? detected?.sourceBranch ?? null;
	const currentStep = detected?.currentStep ?? null;
	const totalSteps = detected?.totalSteps ?? null;

	const conflictedFiles = await getConflictedFiles(cwd);
	const autoMergedFiles = overrides?.autoMergedFiles ?? (await computeAutoMergedFiles(cwd, conflictedFiles));

	return {
		operation,
		sourceBranch,
		currentStep,
		totalSteps,
		conflictedFiles,
		autoMergedFiles,
	};
}

// ---------------------------------------------------------------------------
// Conflict resolution actions
// ---------------------------------------------------------------------------

/**
 * Explicitly stage a saved result, or choose and stage a complete side.
 * Hash-guarded staging shares the Files save lock so an in-process save cannot interleave.
 */
export async function resolveConflictFile(
	cwd: string,
	path: string,
	resolution: "ours" | "theirs" | "manual",
	expectedContentHash?: string,
): Promise<{ ok: boolean; error?: string }> {
	if (!validateGitPath(path)) {
		return { ok: false, error: "Invalid file path." };
	}
	const apply = async (): Promise<{ ok: boolean; error?: string }> => {
		if (expectedContentHash || resolution === "manual") {
			const content = await readWorkdirFile(cwd, path);
			if (!expectedContentHash || content.contentHash !== expectedContentHash) {
				return { ok: false, error: "File changed on disk. Reload before staging." };
			}
			if (resolution === "manual") {
				if (!content.editable || content.binary || content.truncated) {
					return { ok: false, error: content.editBlockedReason ?? "Cannot stage a non-editable text result." };
				}
				const markerAttribute = await runGit(
					cwd,
					["check-attr", "-z", "conflict-marker-size", "--", path],
					GIT_INSPECTION_OPTIONS,
				);
				if (!markerAttribute.ok) return { ok: false, error: "Could not check conflict markers. Try again." };
				const configuredSize = Number.parseInt(markerAttribute.stdout.split("\0")[2] ?? "", 10);
				const markerSize = configuredSize > 0 ? configuredSize : 7;
				const text = content.content.replace(/^\uFEFF/, "");
				const hasMarkers = [...text.matchAll(/^([<|=>])\1*(?=\s|$)/gm)].some(
					(marker) => marker[0].length === markerSize,
				);
				if (hasMarkers) {
					return { ok: false, error: "Remove conflict markers and save the text result before staging." };
				}
			}
		}
		if (resolution !== "manual") {
			const checkoutResult = await runGit(cwd, ["checkout", `--${resolution}`, "--", path], GIT_USER_ACTION_OPTIONS);
			invalidateWorkdirFileListCache(cwd);
			if (!checkoutResult.ok)
				return { ok: false, error: checkoutResult.error ?? `Failed to checkout --${resolution} for ${path}.` };
		}
		const addResult = await runGit(cwd, ["add", "--", path], GIT_USER_ACTION_OPTIONS);
		return addResult.ok
			? { ok: true }
			: { ok: false, error: addResult.error ?? `Failed to stage resolved file ${path}.` };
	};
	if (expectedContentHash || resolution === "manual") {
		const absolutePath = await resolveWorkdirFilePath(cwd, path);
		return await lockedFileSystem.withLock({ path: absolutePath, type: "file" }, apply);
	}
	return await apply();
}

/**
 * Continue an in-progress merge or rebase after conflicts have been resolved.
 * If new conflicts appear (e.g. during a multi-step rebase), returns the new conflict state.
 */
export async function continueMergeOrRebase(cwd: string): Promise<RuntimeConflictContinueResponse> {
	const detected = await detectActiveConflict(cwd);

	let continueResult: { ok: boolean; output: string; stdout: string; error: string | null };
	if (detected?.operation === "revert") {
		const staged = detected.revertNeedsCommit ? await runGit(cwd, ["diff", "--cached", "--name-only"]) : null;
		const commitResult =
			staged?.ok && staged.stdout.trim()
				? await runGit(cwd, ["commit", "--no-edit"], GIT_USER_ACTION_OPTIONS)
				: null;
		continueResult =
			commitResult && !commitResult.ok
				? commitResult
				: await runGit(cwd, ["-c", "core.editor=true", "revert", "--continue"], GIT_USER_ACTION_OPTIONS);
	} else if (detected?.operation === "rebase") {
		continueResult = await runGit(cwd, ["-c", "core.editor=true", "rebase", "--continue"], GIT_USER_ACTION_OPTIONS);
	} else {
		// Default to merge commit (also handles case where detected is null — graceful attempt)
		continueResult = await runGit(cwd, ["commit", "--no-edit"], GIT_USER_ACTION_OPTIONS);
	}

	invalidateWorkdirFileListCache(cwd);
	// Check if new conflicts appeared after the continue
	const lsUnmerged = await runGit(cwd, ["ls-files", "-u"]);
	const hasNewConflicts = lsUnmerged.ok && lsUnmerged.stdout.trim().length > 0;
	const summary = await getGitSyncSummary(cwd, { runOptions: GIT_USER_ACTION_PREFLIGHT_OPTIONS });

	if (hasNewConflicts) {
		const conflictState = await getConflictState(cwd);
		return {
			ok: false,
			completed: false,
			conflictState: conflictState ?? undefined,
			summary,
			output: continueResult.output,
		};
	}

	if (continueResult.ok) {
		return {
			ok: true,
			completed: true,
			summary,
			output: continueResult.output,
		};
	}

	// Command failed without new conflicts — some other error
	const conflictState = await getConflictState(cwd);
	return {
		ok: false,
		completed: false,
		conflictState: conflictState ?? undefined,
		summary,
		output: continueResult.output,
		error: continueResult.error ?? "Continue operation failed.",
	};
}

/**
 * Abort an in-progress merge or rebase, restoring the working tree to a clean state.
 * If no active conflict is detected, returns a graceful no-op success.
 */
export async function abortMergeOrRebase(cwd: string): Promise<RuntimeConflictAbortResponse> {
	const detected = await detectActiveConflict(cwd);

	if (!detected) {
		const summary = await getGitSyncSummary(cwd, { runOptions: GIT_USER_ACTION_PREFLIGHT_OPTIONS });
		return { ok: true, summary };
	}

	const abortArgs = [detected.operation, "--abort"];
	const abortResult = await runGit(cwd, abortArgs, GIT_USER_ACTION_OPTIONS);
	invalidateWorkdirFileListCache(cwd);
	const summary = await getGitSyncSummary(cwd, { runOptions: GIT_USER_ACTION_PREFLIGHT_OPTIONS });

	if (!abortResult.ok) {
		return {
			ok: false,
			summary,
			error: abortResult.error ?? `Failed to abort ${detected.operation}.`,
		};
	}

	return { ok: true, summary };
}

// ---------------------------------------------------------------------------
// Rebase action
// ---------------------------------------------------------------------------

export async function runGitRebaseAction(options: { cwd: string; onto: string }): Promise<RuntimeGitRebaseResponse> {
	const ontoRef = options.onto.trim();
	const repoRoot = await resolveRepoRoot(options.cwd, GIT_USER_ACTION_PREFLIGHT_OPTIONS);
	const initialSummary = await getGitSyncSummary(repoRoot, { runOptions: GIT_USER_ACTION_PREFLIGHT_OPTIONS });

	if (!ontoRef || !validateGitRef(ontoRef)) {
		return {
			ok: false,
			onto: ontoRef,
			summary: initialSummary,
			output: "",
			error: "Invalid ref name.",
		};
	}

	const rebaseResult = await runGit(repoRoot, ["rebase", ontoRef], GIT_USER_ACTION_OPTIONS);
	invalidateWorkdirFileListCache(options.cwd);
	if (repoRoot !== options.cwd) invalidateWorkdirFileListCache(repoRoot);

	if (!rebaseResult.ok) {
		const lsUnmerged = await runGit(repoRoot, ["ls-files", "-u"]);
		const hasConflicts = lsUnmerged.ok && lsUnmerged.stdout.trim().length > 0;

		if (hasConflicts) {
			const conflictedFiles = await getConflictedFiles(repoRoot);
			const autoMergedFiles = await computeAutoMergedFiles(repoRoot, conflictedFiles);
			const conflictState = await getConflictState(repoRoot, {
				operation: "rebase",
				sourceBranch: initialSummary.currentBranch ?? undefined,
				autoMergedFiles,
			});
			const conflictSummary = await getGitSyncSummary(repoRoot, { runOptions: GIT_USER_ACTION_PREFLIGHT_OPTIONS });
			return {
				ok: false,
				onto: ontoRef,
				summary: conflictSummary,
				output: rebaseResult.output,
				conflictState: conflictState ?? undefined,
			};
		}

		await runGit(repoRoot, ["rebase", "--abort"], GIT_USER_ACTION_OPTIONS);
		invalidateWorkdirFileListCache(options.cwd);
		if (repoRoot !== options.cwd) invalidateWorkdirFileListCache(repoRoot);
		const abortedSummary = await getGitSyncSummary(repoRoot, { runOptions: GIT_USER_ACTION_PREFLIGHT_OPTIONS });
		return {
			ok: false,
			onto: ontoRef,
			summary: abortedSummary,
			output: rebaseResult.output,
			error: rebaseResult.error ?? `Rebase onto ${ontoRef} failed and was aborted.`,
		};
	}

	const nextSummary = await getGitSyncSummary(repoRoot, { runOptions: GIT_USER_ACTION_PREFLIGHT_OPTIONS });
	return {
		ok: true,
		onto: ontoRef,
		summary: nextSummary,
		output: rebaseResult.output,
	};
}

// ---------------------------------------------------------------------------
// Merge action
// ---------------------------------------------------------------------------

export async function runGitMergeAction(options: { cwd: string; branch: string }): Promise<RuntimeGitMergeResponse> {
	const branchToMerge = options.branch.trim();
	const repoRoot = await resolveRepoRoot(options.cwd, GIT_USER_ACTION_PREFLIGHT_OPTIONS);
	const initialSummary = await getGitSyncSummary(repoRoot, { runOptions: GIT_USER_ACTION_PREFLIGHT_OPTIONS });

	if (!branchToMerge || !validateGitRef(branchToMerge)) {
		return {
			ok: false,
			branch: branchToMerge,
			summary: initialSummary,
			output: "",
			error: "Invalid branch name.",
		};
	}

	if (initialSummary.currentBranch === branchToMerge) {
		return {
			ok: false,
			branch: branchToMerge,
			summary: initialSummary,
			output: "",
			error: "Cannot merge a branch into itself.",
		};
	}

	const mergeResult = await runGit(
		repoRoot,
		["merge", branchToMerge, "--no-commit", "--no-edit"],
		GIT_USER_ACTION_OPTIONS,
	);
	invalidateWorkdirFileListCache(options.cwd);
	if (repoRoot !== options.cwd) invalidateWorkdirFileListCache(repoRoot);

	if (!mergeResult.ok) {
		// Check if this is a conflict (unmerged files present) vs some other merge error
		const lsUnmerged = await runGit(repoRoot, ["ls-files", "-u"]);
		const hasConflicts = lsUnmerged.ok && lsUnmerged.stdout.trim().length > 0;

		if (hasConflicts) {
			// Conflict detected — leave the merge in progress so the user can resolve.
			// Compute auto-merged files (staged but not conflicted).
			const conflictedFiles = await getConflictedFiles(repoRoot);
			const autoMergedFiles = await computeAutoMergedFiles(repoRoot, conflictedFiles);
			const conflictState = await getConflictState(repoRoot, {
				operation: "merge",
				sourceBranch: branchToMerge,
				autoMergedFiles,
			});
			const conflictSummary = await getGitSyncSummary(repoRoot, { runOptions: GIT_USER_ACTION_PREFLIGHT_OPTIONS });
			return {
				ok: false,
				branch: branchToMerge,
				summary: conflictSummary,
				output: mergeResult.output,
				conflictState: conflictState ?? undefined,
			};
		}

		// Non-conflict merge failure — abort to restore clean state
		await runGit(repoRoot, ["merge", "--abort"], GIT_USER_ACTION_OPTIONS);
		invalidateWorkdirFileListCache(options.cwd);
		if (repoRoot !== options.cwd) invalidateWorkdirFileListCache(repoRoot);
		const abortedSummary = await getGitSyncSummary(repoRoot, { runOptions: GIT_USER_ACTION_PREFLIGHT_OPTIONS });

		const hasUncommittedChanges =
			mergeResult.output.includes("Your local changes") || mergeResult.output.includes("overwritten by merge");
		const error = hasUncommittedChanges
			? "Merge failed — you have uncommitted changes that would be overwritten. Commit or stash your changes first."
			: `Merge failed and was aborted. The branch may have conflicts with ${initialSummary.currentBranch ?? "the current branch"}.`;

		return {
			ok: false,
			branch: branchToMerge,
			summary: abortedSummary,
			output: mergeResult.output,
			error,
		};
	}

	// --no-commit succeeded (no conflicts) — auto-commit to finalize the merge.
	// For fast-forward merges, git ignores --no-commit and commits directly,
	// so only run commit if MERGE_HEAD exists (indicating a real merge in progress).
	const detected = await detectActiveConflict(repoRoot);
	if (detected) {
		const commitResult = await runGit(repoRoot, ["commit", "--no-edit"], GIT_USER_ACTION_OPTIONS);
		invalidateWorkdirFileListCache(options.cwd);
		if (repoRoot !== options.cwd) invalidateWorkdirFileListCache(repoRoot);
		if (!commitResult.ok) {
			const conflictState = await getConflictState(repoRoot);
			const nextSummary = await getGitSyncSummary(repoRoot, { runOptions: GIT_USER_ACTION_PREFLIGHT_OPTIONS });
			return {
				ok: false,
				branch: branchToMerge,
				conflictState: conflictState ?? undefined,
				summary: nextSummary,
				output: [mergeResult.output, commitResult.output].filter(Boolean).join("\n"),
				error: commitResult.error ?? "Merge succeeded but commit failed.",
			};
		}
	}

	const nextSummary = await getGitSyncSummary(repoRoot, { runOptions: GIT_USER_ACTION_PREFLIGHT_OPTIONS });
	return {
		ok: true,
		branch: branchToMerge,
		summary: nextSummary,
		output: mergeResult.output,
	};
}
