import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runGit } from "../../workdir/git-utils.js";
import { workChildEnv } from "./process.js";

const GIT_TIMEOUT_MS = 30_000;
const GIT_SAFETY_ARGS = [
	"-c",
	"core.fsmonitor=false",
	"-c",
	"core.symlinks=false",
	"-c",
	"filter.lfs.smudge=",
	"-c",
	"filter.lfs.process=",
	"-c",
	"filter.lfs.required=false",
	"-c",
	"submodule.recurse=false",
	"-c",
	"fetch.recurseSubmodules=false",
	"-c",
	"credential.interactive=never",
	"-c",
	"fetch.bundleURI=",
];

/** Use the runtime's Git admission/timeout path but never inherit hooks or launch settings. */
export function reviewGit(run: typeof runGit = runGit) {
	return async (cwd: string, args: string[], signal: AbortSignal): ReturnType<typeof runGit> => {
		signal.throwIfAborted();
		const emptyHooks = await mkdtemp(join(tmpdir(), "quarterdeck-work-no-hooks-"));
		try {
			const result = await run(cwd, ["-c", `core.hooksPath=${emptyHooks}`, ...GIT_SAFETY_ARGS, ...args], {
				signal,
				timeoutMs: GIT_TIMEOUT_MS,
				trimStdout: false,
				priority: "background",
				env: {
					...workChildEnv("git"),
					GIT_TERMINAL_PROMPT: "0",
					GIT_LFS_SKIP_SMUDGE: "1",
					GCM_INTERACTIVE: "never",
					GIT_ALLOW_PROTOCOL: "https:ssh:file",
					GIT_NO_REPLACE_OBJECTS: "1",
					GIT_CONFIG_NOSYSTEM: "1",
				},
			});
			signal.throwIfAborted();
			return result;
		} finally {
			await rm(emptyHooks, { recursive: true, force: true }).catch(() => undefined);
		}
	};
}

export type ReviewGit = ReturnType<typeof reviewGit>;

export class ReviewGitError extends Error {}

export async function gitOutput(
	git: ReviewGit,
	cwd: string,
	args: string[],
	signal: AbortSignal,
	error: string,
): Promise<string> {
	const result = await git(cwd, args, signal);
	if (result.ok) return result.stdout;
	throw new ReviewGitError(result.timedOut ? "Review checkout Git command timed out." : error);
}

/** A PR controls .gitattributes, so checkout must not dispatch any configured external filters. */
export async function checkoutFilterOverrides(git: ReviewGit, path: string, signal: AbortSignal): Promise<string[]> {
	const result = await git(path, ["config", "--null", "--name-only", "--get-regexp", "^filter\\."], signal);
	if (!result.ok && (result.exitCode !== 1 || result.failureKind !== "command_failed"))
		throw new ReviewGitError("Could not verify that review checkout filters are disabled.");
	const names = new Set<string>();
	for (const key of result.stdout.split("\0").filter(Boolean)) {
		const match = /^filter\.(.+)\.(?:process|smudge|required)$/i.exec(key);
		if (!match) continue;
		if (!/^[\w.-]+$/.test(match[1]))
			throw new ReviewGitError("A configured checkout filter could not be disabled safely.");
		names.add(match[1]);
	}
	return [...names].flatMap((name) => [
		"-c",
		`filter.${name}.process=`,
		"-c",
		`filter.${name}.smudge=`,
		"-c",
		`filter.${name}.required=false`,
	]);
}
