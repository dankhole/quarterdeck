import { promisify } from "node:util";

import { beforeEach, describe, expect, it, vi } from "vitest";

const childProcessMocks = vi.hoisted(() => ({
	execFile: vi.fn(),
	execFilePromise: vi.fn(),
}));

vi.mock("node:child_process", () => ({
	execFile: Object.assign(childProcessMocks.execFile, {
		[promisify.custom]: childProcessMocks.execFilePromise,
	}),
}));

vi.mock("node:fs/promises", () => ({
	lstat: vi.fn().mockRejectedValue(new Error("ENOENT")),
	realpath: vi.fn().mockRejectedValue(new Error("ENOENT")),
	stat: vi.fn().mockRejectedValue(new Error("ENOENT")),
	readFile: vi.fn().mockRejectedValue(new Error("ENOENT")),
}));

import {
	discardGitChanges,
	type GitWorkdirProbe,
	getCommitsBehindBase,
	getGitSyncSummary,
	probeGitWorkdirState,
	stashCount,
} from "../../src/workdir";

const FAKE_REPO = "/fake/repo";
const FAKE_COMMIT = "abc123def456789012345678901234567890abcd";
const FAKE_MERGE_BASE = "def456789012345678901234567890abcdef4567";

interface ExecCall {
	args: string[];
}

function capturedCalls(): ExecCall[] {
	return childProcessMocks.execFilePromise.mock.calls.map((call: unknown[]) => ({
		args: call[1] as string[],
	}));
}

function findCallContaining(...keywords: string[]): ExecCall {
	const match = capturedCalls().find((call) => keywords.every((kw) => call.args.includes(kw)));
	if (!match) {
		throw new Error(`No exec call found containing: ${keywords.join(", ")}`);
	}
	return match;
}

function assertFlagBeforeSubcommand(call: ExecCall, subcommand: string): void {
	const flagIndex = call.args.indexOf("--no-optional-locks");
	const subcommandIndex = call.args.indexOf(subcommand);
	expect(flagIndex).toBeGreaterThanOrEqual(0);
	expect(subcommandIndex).toBeGreaterThan(flagIndex);
}

function setupExecFileMock(statusOutput?: string): void {
	childProcessMocks.execFilePromise.mockImplementation((_cmd: string, args: string[]) => {
		if (args.includes("--show-toplevel")) {
			return Promise.resolve({ stdout: `${FAKE_REPO}\n`, stderr: "" });
		}
		if (args.includes("status")) {
			return Promise.resolve({
				stdout:
					statusOutput ??
					[
						`# branch.oid ${FAKE_COMMIT}`,
						"# branch.head main",
						"# branch.upstream origin/main",
						"# branch.ab +0 -0",
					].join("\0"),
				stderr: "",
			});
		}
		if (args.includes("--verify") && args.includes("HEAD")) {
			return Promise.resolve({ stdout: `${FAKE_COMMIT}\n`, stderr: "" });
		}
		if (args.includes("diff")) {
			return Promise.resolve({ stdout: "", stderr: "" });
		}
		return Promise.resolve({ stdout: "", stderr: "" });
	});
}

describe("git-sync --no-optional-locks", () => {
	beforeEach(() => {
		childProcessMocks.execFile.mockReset();
		childProcessMocks.execFilePromise.mockReset();
		childProcessMocks.execFile.mockImplementation(
			(command: string, args: string[], options: unknown, callback: (...values: unknown[]) => void) => {
				void childProcessMocks.execFilePromise(command, args, options).then(
					(result: { stdout?: unknown; stderr?: unknown }) =>
						callback(null, result.stdout ?? "", result.stderr ?? ""),
					(error: { stdout?: unknown; stderr?: unknown }) =>
						callback(error, error.stdout ?? "", error.stderr ?? ""),
				);
				return { pid: 12_345, kill: vi.fn(() => true) };
			},
		);
	});

	it("reads HEAD with status so a tracking branch needs only root discovery and status", async () => {
		setupExecFileMock();
		const probe = await probeGitWorkdirState(FAKE_REPO);

		expect(probe.headCommit).toBe(FAKE_COMMIT);
		expect(capturedCalls()).toHaveLength(2);
		const statusCall = findCallContaining("status");
		assertFlagBeforeSubcommand(statusCall, "status");
		expect(statusCall.args).toEqual(expect.arrayContaining(["--porcelain=v2", "--branch", "-z"]));
	});

	it("reads a detached SHA-256 HEAD from status", async () => {
		const oid = "a".repeat(64);
		setupExecFileMock(`# branch.oid ${oid}\0# branch.head (detached)\0`);
		const probe = await probeGitWorkdirState(FAKE_REPO);

		expect(probe.headCommit).toBe(oid);
		expect(probe.currentBranch).toBeNull();
		expect(capturedCalls()).toHaveLength(2);
	});

	it("treats an initial branch as having no HEAD without a separate verification", async () => {
		setupExecFileMock("# branch.oid (initial)\0# branch.head main\0");
		const probe = await probeGitWorkdirState(FAKE_REPO);

		expect(probe.headCommit).toBeNull();
		expect(probe.currentBranch).toBe("main");
		expect(capturedCalls().some(({ args }) => args.includes("--verify"))).toBe(false);
	});

	it.each(["", "# branch.oid invalid\0"])("falls back to lock-free HEAD verification for %j", async (header) => {
		setupExecFileMock(`${header}# branch.head (detached)\0`);
		const probe = await probeGitWorkdirState(FAKE_REPO);

		expect(probe.headCommit).toBe(FAKE_COMMIT);
		const revParseCall = findCallContaining("rev-parse", "--verify", "HEAD");
		assertFlagBeforeSubcommand(revParseCall, "rev-parse");
	});

	it("preserves raw rev-parse output when trimming is disabled", async () => {
		setupExecFileMock();
		const probe = await probeGitWorkdirState(FAKE_REPO, { trimStdout: false });

		expect(probe.headCommit).toBe(`${FAKE_COMMIT}\n`);
	});

	it("getGitSyncSummary passes --no-optional-locks to git diff", async () => {
		setupExecFileMock();

		const fakeProbe: GitWorkdirProbe = {
			repoRoot: FAKE_REPO,
			headCommit: FAKE_COMMIT,
			currentBranch: "main",
			upstreamBranch: "origin/main",
			aheadCount: 0,
			behindCount: 0,
			changedFiles: 0,
			untrackedPaths: [],
			pathFingerprints: [],
			stateToken: "fake-token",
		};

		await getGitSyncSummary(FAKE_REPO, { probe: fakeProbe });

		const diffCall = findCallContaining("diff");
		assertFlagBeforeSubcommand(diffCall, "diff");
	});

	it("resolveRepoRoot passes --no-optional-locks to git rev-parse --show-toplevel", async () => {
		setupExecFileMock();
		await probeGitWorkdirState(FAKE_REPO);

		const repoRootCall = findCallContaining("rev-parse", "--show-toplevel");
		assertFlagBeforeSubcommand(repoRootCall, "rev-parse");
	});

	it("getCommitsBehindBase passes --no-optional-locks to ref resolution and comparison", async () => {
		childProcessMocks.execFilePromise.mockImplementation((_cmd: string, args: string[]) => {
			if (args.includes("rev-parse")) {
				return Promise.resolve({ stdout: `${FAKE_COMMIT}\n`, stderr: "" });
			}
			if (args.includes("merge-base")) {
				return Promise.resolve({ stdout: `${FAKE_MERGE_BASE}\n`, stderr: "" });
			}
			if (args.includes("rev-list")) {
				return Promise.resolve({ stdout: "3\n", stderr: "" });
			}
			return Promise.resolve({ stdout: "", stderr: "" });
		});

		await getCommitsBehindBase(FAKE_REPO, "main");

		assertFlagBeforeSubcommand(findCallContaining("rev-parse"), "rev-parse");

		const mergeBaseCalls = capturedCalls().filter((c) => c.args.includes("merge-base"));
		expect(mergeBaseCalls.length).toBe(1);
		for (const call of mergeBaseCalls) {
			assertFlagBeforeSubcommand(call, "merge-base");
		}

		const revListCalls = capturedCalls().filter((c) => c.args.includes("rev-list"));
		expect(revListCalls.length).toBe(1);
		for (const call of revListCalls) {
			assertFlagBeforeSubcommand(call, "rev-list");
		}
	});

	it("stashCount passes --no-optional-locks to git stash list", async () => {
		setupExecFileMock();
		await stashCount(FAKE_REPO);

		const stashListCall = findCallContaining("stash", "list");
		assertFlagBeforeSubcommand(stashListCall, "stash");
	});

	it("stashCount returns null (not 0) when the list command is indeterminate, so a caller never shows a false-empty badge", async () => {
		childProcessMocks.execFilePromise.mockImplementation((_cmd: string, args: string[]) => {
			if (args.includes("--show-toplevel")) {
				return Promise.resolve({ stdout: `${FAKE_REPO}\n`, stderr: "" });
			}
			if (args.includes("stash") && args.includes("list")) {
				return Promise.reject(
					Object.assign(new Error("Git command timed out after 5000ms"), { code: "ETIMEDOUT" }),
				);
			}
			return Promise.resolve({ stdout: "", stderr: "" });
		});

		await expect(stashCount(FAKE_REPO)).resolves.toBeNull();
	});

	it("probeGitWorkdirState output is unchanged with --no-optional-locks", async () => {
		const statusOutput = [
			`# branch.oid ${FAKE_COMMIT}`,
			"# branch.head main",
			"# branch.upstream origin/main",
			"# branch.ab +2 -1",
			"1 .M N... 100644 100644 100644 abc123 def456 src/file.ts",
			"? untracked.txt",
		].join("\0");

		setupExecFileMock(statusOutput);
		const result = await probeGitWorkdirState(FAKE_REPO);

		expect(result.currentBranch).toBe("main");
		expect(result.upstreamBranch).toBe("origin/main");
		expect(result.aheadCount).toBe(2);
		expect(result.behindCount).toBe(1);
		expect(result.changedFiles).toBe(2);
		expect(result.untrackedPaths).toContain("untracked.txt");
	});

	it("discardGitChanges reports success with a stale summary when the post-action summary probe fails", async () => {
		// The restore/clean action itself succeeds; only the follow-up summary
		// probe (the second `status` call) fails, simulating a timeout under load.
		let statusCallCount = 0;
		childProcessMocks.execFilePromise.mockImplementation((_cmd: string, args: string[]) => {
			if (args.includes("--show-toplevel")) {
				return Promise.resolve({ stdout: `${FAKE_REPO}\n`, stderr: "" });
			}
			if (args.includes("status")) {
				statusCallCount += 1;
				if (statusCallCount > 1) {
					return Promise.reject(
						Object.assign(new Error("Git command timed out after 30000ms"), { code: "ETIMEDOUT" }),
					);
				}
				return Promise.resolve({
					stdout: [
						`# branch.oid ${FAKE_COMMIT}`,
						"# branch.head main",
						"# branch.upstream origin/main",
						"# branch.ab +0 -0",
						"1 .M N... 100644 100644 100644 abc123 def456 file.ts",
					].join("\0"),
					stderr: "",
				});
			}
			if (args.includes("--verify") && args.includes("HEAD")) {
				return Promise.resolve({ stdout: `${FAKE_COMMIT}\n`, stderr: "" });
			}
			if (args.includes("diff")) {
				return Promise.resolve({ stdout: "1\t0\tfile.ts\n", stderr: "" });
			}
			if (args.includes("restore") || args.includes("clean")) {
				return Promise.resolve({ stdout: "", stderr: "" });
			}
			return Promise.resolve({ stdout: "", stderr: "" });
		});

		const response = await discardGitChanges({ cwd: FAKE_REPO });

		expect(response.ok).toBe(true);
		expect(response.summary.stale).toBe(true);
		// Falls back to the last known-good (pre-action) summary rather than an
		// empty one, since the action ran after a successful initial probe.
		expect(response.summary.currentBranch).toBe("main");
		expect(response.summary.changedFiles).toBe(1);
	});

	it("preserves leading filename whitespace and rename source paths in status records", async () => {
		const statusOutput = [
			`# branch.oid ${FAKE_COMMIT}`,
			"# branch.head main",
			"1 .M N... 100644 100644 100644 abc123 def456  tracked.txt",
			"2 R. N... 100644 100644 100644 abc123 def456 R100  renamed.txt",
			" original.txt",
			"?  untracked.txt",
		].join("\0");

		setupExecFileMock(statusOutput);
		const result = await probeGitWorkdirState(FAKE_REPO);

		expect(result.changedFiles).toBe(3);
		expect(result.untrackedPaths).toEqual([" untracked.txt"]);
		expect(result.pathFingerprints.map((entry) => entry.path)).toEqual([
			" original.txt",
			" renamed.txt",
			" tracked.txt",
			" untracked.txt",
		]);
	});
});
