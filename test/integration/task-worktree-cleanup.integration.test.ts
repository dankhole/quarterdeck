import { randomUUID } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { realpath } from "node:fs/promises";
import { dirname, join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { getRuntimeHomePath, getTaskWorktreesHomePath } from "../../src/state/project-state-utils";
import { installRuntimeWriteAdmission, waitForRuntimeWriteQuiescence } from "../../src/state/runtime-write-admission";
import * as gitUtils from "../../src/workdir/git-utils";
import {
	deferredTaskWorkspaceDeletes,
	getPendingTaskWorkspaceDeleteRoot,
	stageTaskWorkspaceForDelete,
} from "../../src/workdir/task-worktree-deferred-delete";
import { getTaskWorktreePath, purgeTaskWorkspaceForDelete } from "../../src/workdir/task-worktree-lifecycle";
import { commitAll, initGitRepository, runGit } from "../utilities/git-env";
import { createTempDir, withTemporaryHome } from "../utilities/temp-dir";

const linkType = process.platform === "win32" ? "junction" : "dir";

describe("deferred task workspace deletion", { concurrent: false }, () => {
	it.each(["pending-delete", "worktrees"])("rejects a redirected %s before staging or recovery", async (component) => {
		await withTemporaryHome(async () => {
			const outside = join(getRuntimeHomePath(), "outside");
			const root = getPendingTaskWorkspaceDeleteRoot();
			const redirected = component === "worktrees" ? getTaskWorktreesHomePath() : root;
			mkdirSync(outside, { recursive: true });
			mkdirSync(dirname(redirected), { recursive: true });
			symlinkSync(outside, redirected, linkType);
			const source = join(getTaskWorktreesHomePath(), "task", "repo");
			mkdirSync(source, { recursive: true });
			const victim = join(root, `task-${randomUUID()}`);
			mkdirSync(victim, { recursive: true });
			writeFileSync(join(victim, "keep"), "keep");

			await expect(stageTaskWorkspaceForDelete(source, "task")).rejects.toThrow("Unsafe");
			await expect(deferredTaskWorkspaceDeletes.scheduleLeftovers()).rejects.toThrow("Unsafe");
			await deferredTaskWorkspaceDeletes.whenIdle();
			expect(existsSync(source)).toBe(true);
			expect(readFileSync(join(victim, "keep"), "utf8")).toBe("keep");
		});
	});

	it("preserves a source redirected outside its task and rejects paths outside staging", async () => {
		await withTemporaryHome(async () => {
			const outside = join(getRuntimeHomePath(), `other-${randomUUID()}`);
			const task = join(getTaskWorktreesHomePath(), "task");
			mkdirSync(join(outside, "repo"), { recursive: true });
			mkdirSync(dirname(task));
			symlinkSync(outside, task, linkType);
			await expect(stageTaskWorkspaceForDelete(join(task, "repo"), "task")).rejects.toThrow("outside");
			deferredTaskWorkspaceDeletes.schedule(outside);
			await deferredTaskWorkspaceDeletes.whenIdle();
			expect(existsSync(join(outside, "repo"))).toBe(true);
		});
	});

	it("resumes only staged directories with expected names and never follows nested links", async () => {
		await withTemporaryHome(async () => {
			const root = getPendingTaskWorkspaceDeleteRoot();
			const source = join(getTaskWorktreesHomePath(), "old-task", "repo");
			const outside = join(getRuntimeHomePath(), "outside");
			mkdirSync(join(source, "nested"), { recursive: true });
			writeFileSync(join(source, "nested", "file.txt"), "x");
			mkdirSync(outside);
			writeFileSync(join(outside, "keep"), "keep");
			symlinkSync(outside, join(source, "linked"), linkType);
			const staged = await stageTaskWorkspaceForDelete(source, "old-task");
			expect(staged).not.toBeNull();
			expect(existsSync(source)).toBe(false);
			const unknown = ["old-task-1", `..other-${randomUUID()}`, `task-${randomUUID()}-extra`];
			for (const name of unknown) mkdirSync(join(root, name));
			const file = `file-${randomUUID()}`;
			const link = `linked-${randomUUID()}`;
			writeFileSync(join(root, file), "keep");
			symlinkSync(outside, join(root, link), linkType);

			await deferredTaskWorkspaceDeletes.scheduleLeftovers();
			await deferredTaskWorkspaceDeletes.whenIdle();

			expect(readdirSync(root).sort()).toEqual([...unknown, file, link].sort());
			expect(readFileSync(join(outside, "keep"), "utf8")).toBe("keep");
		});
	});

	it("rechecks the staging root when a queued deletion starts", async () => {
		await withTemporaryHome(async () => {
			const root = getPendingTaskWorkspaceDeleteRoot();
			const outside = join(getRuntimeHomePath(), "outside");
			const name = `task-${randomUUID()}`;
			mkdirSync(join(root, name), { recursive: true });
			mkdirSync(join(outside, name), { recursive: true });
			deferredTaskWorkspaceDeletes.schedule(join(root, name));
			renameSync(root, `${root}-saved`);
			symlinkSync(outside, root, linkType);
			await deferredTaskWorkspaceDeletes.whenIdle();
			expect(existsSync(join(outside, name))).toBe(true);
			expect(existsSync(join(`${root}-saved`, name))).toBe(true);
		});
	});

	it("tracks staging through mkdir and refuses the rename after a write fence", async () => {
		await withTemporaryHome(async () => {
			const source = join(getTaskWorktreesHomePath(), "task", "repo");
			const root = getPendingTaskWorkspaceDeleteRoot();
			mkdirSync(source, { recursive: true });
			const home = getRuntimeHomePath();
			const dispose = installRuntimeWriteAdmission({ canonicalStateHome: home, isCurrent: () => !existsSync(root) });
			try {
				const staging = stageTaskWorkspaceForDelete(source, "task");
				expect(dispose).toThrow("have not quiesced");
				await expect(staging).rejects.toMatchObject({ code: "RuntimeWriteAdmissionDenied" });
				await waitForRuntimeWriteQuiescence(home);
				expect(readdirSync(root)).toEqual([]);
				expect(existsSync(source)).toBe(true);
			} finally {
				dispose();
			}
		});
	});
});

describe("task worktree cleanup", { concurrent: false }, () => {
	it("moves a workspace aside, unregisters only it, and deletes its files in the background", async () => {
		await withTemporaryHome(async () => {
			const { path: repoPath, cleanup } = createTempDir("quarterdeck-worktree-deferred-");
			try {
				initGitRepository(repoPath);
				writeFileSync(join(repoPath, "tracked.txt"), "initial\n");
				commitAll(repoPath, "initial");
				const worktreePath = getTaskWorktreePath(repoPath, "deferred-task");
				const otherPath = getTaskWorktreePath(repoPath, "other-task");
				mkdirSync(dirname(worktreePath), { recursive: true });
				mkdirSync(dirname(otherPath), { recursive: true });
				runGit(repoPath, ["worktree", "add", "-b", "deferred-branch", worktreePath]);
				runGit(repoPath, ["worktree", "add", "-b", "other-branch", otherPath]);
				mkdirSync(join(worktreePath, "node_modules", "pkg"), { recursive: true });
				writeFileSync(join(worktreePath, "node_modules", "pkg", "index.js"), "ignored\n");
				// A missing sibling registration must survive; only a repo-wide prune would remove it.
				rmSync(otherPath, { recursive: true, force: true });

				expect(await purgeTaskWorkspaceForDelete({ repoPath, taskId: "deferred-task" })).toMatchObject({
					ok: true,
					removed: true,
				});
				expect(existsSync(worktreePath)).toBe(false);
				const worktrees = runGit(repoPath, ["worktree", "list", "--porcelain"]);
				expect(worktrees).not.toContain("branch refs/heads/deferred-branch");
				expect(worktrees).toContain("branch refs/heads/other-branch");
				runGit(repoPath, ["branch", "-D", "deferred-branch"]);

				await deferredTaskWorkspaceDeletes.whenIdle();
				expect(readdirSync(getPendingTaskWorkspaceDeleteRoot())).toEqual([]);
			} finally {
				cleanup();
			}
		});
	});

	it.each([false, true])("deduplicates Git path aliases with a missing workspace=%s", async (missing) => {
		await withTemporaryHome(async () => {
			const { path: repoPath, cleanup } = createTempDir("quarterdeck-worktree-alias-");
			const originalGetGitStdout = gitUtils.getGitStdout;
			const gitSpy = vi.spyOn(gitUtils, "getGitStdout");
			try {
				initGitRepository(repoPath);
				writeFileSync(join(repoPath, "tracked.txt"), "initial\n");
				commitAll(repoPath, "initial");
				const taskId = "alias-task";
				const branch = "alias-branch";
				const worktreePath = getTaskWorktreePath(repoPath, taskId);
				mkdirSync(dirname(worktreePath), { recursive: true });
				runGit(repoPath, ["worktree", "add", "-b", branch, worktreePath]);
				const physicalPath = await realpath(worktreePath);
				const gitPath =
					process.platform === "win32" ? physicalPath.replaceAll("\\", "/") : physicalPath.replaceAll("/", "//");
				gitSpy.mockImplementation(async (args, cwd, options) => {
					if (args[0] === "worktree" && args[1] === "list") return `worktree ${gitPath}\n`;
					return await originalGetGitStdout(args, cwd, options);
				});
				if (missing) rmSync(worktreePath, { recursive: true, force: true });

				expect(await purgeTaskWorkspaceForDelete({ repoPath, taskId })).toMatchObject({
					ok: true,
					removed: !missing,
				});
				expect(existsSync(worktreePath)).toBe(false);
				expect(runGit(repoPath, ["worktree", "list", "--porcelain"])).not.toContain(`branch refs/heads/${branch}`);
				runGit(repoPath, ["checkout", branch]);
			} finally {
				gitSpy.mockRestore();
				cleanup();
			}
		});
	});

	it("preserves distinct task directories despite equivalent Git registration paths", async () => {
		await withTemporaryHome(async () => {
			const { path: repoPath, cleanup } = createTempDir("quarterdeck-worktree-ambiguous-");
			try {
				initGitRepository(repoPath);
				writeFileSync(join(repoPath, "tracked.txt"), "initial\n");
				commitAll(repoPath, "initial");
				const taskId = "ambiguous-task";
				const worktreePath = getTaskWorktreePath(repoPath, taskId);
				mkdirSync(dirname(worktreePath), { recursive: true });
				runGit(repoPath, ["worktree", "add", "--detach", worktreePath]);
				const otherPath = join(dirname(worktreePath), "other-workspace");
				mkdirSync(otherPath);
				writeFileSync(join(otherPath, "keep.txt"), "task work");

				expect(await purgeTaskWorkspaceForDelete({ repoPath, taskId })).toMatchObject({
					ok: false,
					removed: false,
					error: expect.stringContaining("More than one task workspace exists"),
				});
				expect(existsSync(join(worktreePath, ".git"))).toBe(true);
				expect(readFileSync(join(otherPath, "keep.txt"), "utf8")).toBe("task work");
			} finally {
				cleanup();
			}
		});
	});

	it.each(["remove fails", "directory already missing", "prune fails"] as const)(
		"permanent delete releases the branch when %s",
		async (failure) => {
			await withTemporaryHome(async () => {
				const { path: repoPath, cleanup } = createTempDir("quarterdeck-worktree-cleanup-");
				const originalRunGit = gitUtils.runGit;
				const gitSpy = vi.spyOn(gitUtils, "runGit");
				try {
					initGitRepository(repoPath);
					writeFileSync(join(repoPath, "tracked.txt"), "initial\n");
					commitAll(repoPath, "initial");
					const taskId = "cleanup-task";
					const branch = "task-branch";
					const worktreePath = getTaskWorktreePath(repoPath, taskId);
					mkdirSync(worktreePath, { recursive: true });
					runGit(repoPath, ["worktree", "add", "-b", branch, worktreePath]);
					if (failure === "directory already missing") {
						rmSync(worktreePath, { recursive: true, force: true });
					}
					expect(() => runGit(repoPath, ["checkout", branch])).toThrow();

					gitSpy.mockImplementation(async (cwd, args, options) => {
						if (
							args[0] === "worktree" &&
							(args[1] === "remove" || (failure === "prune fails" && args[1] === "prune"))
						) {
							return {
								ok: false,
								stdout: "",
								stderr: "Injected Git cleanup failure",
								output: "Injected Git cleanup failure",
								error: "Injected Git cleanup failure",
								exitCode: 1,
								timedOut: false,
							};
						}
						return await originalRunGit(cwd, args, options);
					});

					const result = await purgeTaskWorkspaceForDelete({ repoPath, taskId });
					if (failure === "prune fails") {
						expect(result).toMatchObject({ ok: false, error: expect.stringContaining("cleanup failure") });
						expect(existsSync(worktreePath)).toBe(false);
						gitSpy.mockImplementation(originalRunGit);
						expect(await purgeTaskWorkspaceForDelete({ repoPath, taskId })).toMatchObject({
							ok: true,
							removed: false,
						});
					} else {
						expect(result).toMatchObject({ ok: true, removed: failure !== "directory already missing" });
					}
					expect(existsSync(worktreePath)).toBe(false);
					expect(runGit(repoPath, ["worktree", "list", "--porcelain"])).not.toContain(
						`branch refs/heads/${branch}`,
					);
					runGit(repoPath, ["checkout", branch]);
					expect(runGit(repoPath, ["branch", "--show-current"])).toBe(branch);
				} finally {
					gitSpy.mockRestore();
					cleanup();
				}
			});
		},
	);
});
