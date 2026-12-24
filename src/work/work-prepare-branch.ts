import { createGitProcessEnv } from "../core/index.js";
import { GIT_USER_ACTION_PREFLIGHT_OPTIONS, runGit } from "../workdir/git-utils.js";
import { sanitizeWorkBranch } from "./work-task-draft.js";

/** An explicit task draft fetches only the named remote head, never the working tree or a local branch. */
/** Read-only check that a full commit ID already exists in the project's repository. Never fetches. */
export async function hasWorkCommit(path: string, commit: string, signal: AbortSignal): Promise<boolean> {
	if (!/^(?:[a-f\d]{40}|[a-f\d]{64})$/i.test(commit)) return false;
	const env = { ...createGitProcessEnv(), GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never" };
	const resolved = await runGit(path, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${commit}^{commit}`], {
		...GIT_USER_ACTION_PREFLIGHT_OPTIONS,
		signal,
		env,
	});
	return resolved.ok && resolved.stdout.trim().toLowerCase() === commit.toLowerCase();
}

export async function prepareWorkPullRequestBranch(
	path: string,
	branch: string,
	commit: string,
	signal: AbortSignal,
): Promise<boolean> {
	if (branch.length > 248 || sanitizeWorkBranch(branch) !== branch || !/^(?:[a-f\d]{40}|[a-f\d]{64})$/i.test(commit))
		return false;
	const remoteRef = `refs/remotes/origin/${branch}`;
	const env = { ...createGitProcessEnv(), GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never" };
	const options = { ...GIT_USER_ACTION_PREFLIGHT_OPTIONS, signal, env };
	const fetch = await runGit(
		path,
		[
			"fetch",
			"--no-tags",
			"--no-recurse-submodules",
			"--no-write-fetch-head",
			"--",
			"origin",
			`+refs/heads/${branch}:${remoteRef}`,
		],
		options,
	);
	if (!fetch.ok) return false;
	const resolved = await runGit(path, ["rev-parse", "--verify", "--end-of-options", `${remoteRef}^{commit}`], options);
	return resolved.ok && resolved.stdout.toLowerCase() === commit.toLowerCase();
}
