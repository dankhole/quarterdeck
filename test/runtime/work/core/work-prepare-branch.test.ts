import { beforeEach, expect, it, vi } from "vitest";
import { prepareWorkPullRequestBranch } from "../../../../src/work/work-prepare-branch.js";
import { runGit } from "../../../../src/workdir/git-utils.js";

vi.mock("../../../../src/workdir/git-utils.js", () => ({
	runGit: vi.fn(),
	GIT_USER_ACTION_PREFLIGHT_OPTIONS: { priority: "foreground" },
}));
const git = vi.mocked(runGit);
const SHA = "a".repeat(40);
const result = {
	ok: true,
	stdout: SHA,
	output: SHA,
	stderr: "",
	error: null,
	exitCode: 0,
	timedOut: false,
	terminatedBySignal: false,
};
beforeEach(() => git.mockReset());

it("fetches only the remote-tracking ref and verifies the saved PR head without running Git in tests", async () => {
	const signal = new AbortController().signal;
	git.mockResolvedValue(result);
	await expect(prepareWorkPullRequestBranch("/example", "demo/feature", SHA, signal)).resolves.toBe(true);
	expect(git.mock.calls.map(([, args]) => args)).toEqual([
		[
			"fetch",
			"--no-tags",
			"--no-recurse-submodules",
			"--no-write-fetch-head",
			"--",
			"origin",
			"+refs/heads/demo/feature:refs/remotes/origin/demo/feature",
		],
		["rev-parse", "--verify", "--end-of-options", "refs/remotes/origin/demo/feature^{commit}"],
	]);
	git.mockResolvedValue({ ...result, stdout: "b".repeat(40) });
	await expect(prepareWorkPullRequestBranch("/example", "demo/feature", SHA, signal)).resolves.toBe(false);
});

it("does not probe an invalid or option-shaped source branch", async () => {
	await expect(prepareWorkPullRequestBranch("/example", "--danger", SHA, new AbortController().signal)).resolves.toBe(
		false,
	);
	expect(git).not.toHaveBeenCalled();
});
