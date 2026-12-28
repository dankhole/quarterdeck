import { randomUUID } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	symlinkSync,
	unlinkSync,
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
import {
	ensureTaskWorktreeIfDoesntExist,
	getTaskWorktreePath,
	purgeTaskWorkspaceForDelete,
} from "../../src/workdir/task-worktree-lifecycle";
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

// Simulate unavailable storage, then bring it back and verify both branch ownership and the original index.
function setAsideSibling(repoPath: string): () => void {
	const sibling = getTaskWorktreePath(repoPath, "other-task");
	const offline = `${dirname(sibling)}-offline`;
	mkdirSync(dirname(sibling), { recursive: true });
	runGit(repoPath, ["worktree", "add", "-b", "other-branch", sibling]);
	writeFileSync(join(sibling, "tracked.txt"), "staged sibling work\n");
	runGit(sibling, ["add", "tracked.txt"]);
	renameSync(sibling, offline);
	return () => {
		expect(runGit(repoPath, ["worktree", "list", "--porcelain"])).toContain("branch refs/heads/other-branch");
		renameSync(offline, sibling);
		expect(runGit(sibling, ["branch", "--show-current"])).toBe("other-branch");
		expect(runGit(sibling, ["show", ":tracked.txt"])).toBe("staged sibling work");
	};
}

describe("task worktree cleanup", { concurrent: false }, () => {
	it.each([false, true])("creates a worktree without pruning a missing sibling (stale target=%s)", async (stale) => {
		await withTemporaryHome(async () => {
			const { path: repoPath, cleanup } = createTempDir("quarterdeck-worktree-create-");
			try {
				initGitRepository(repoPath);
				writeFileSync(join(repoPath, "tracked.txt"), "initial\n");
				commitAll(repoPath, "initial");
				const taskId = "new-task";
				const path = getTaskWorktreePath(repoPath, taskId);
				if (stale) {
					mkdirSync(dirname(path), { recursive: true });
					runGit(repoPath, ["worktree", "add", "-b", "task-branch", path]);
					rmSync(path, { recursive: true });
				}
				const verifySibling = setAsideSibling(repoPath);
				const result = await ensureTaskWorktreeIfDoesntExist({
					cwd: repoPath,
					taskId,
					baseRef: "HEAD",
					branch: "task-branch",
				});
				expect(result).toMatchObject({ ok: true, branch: "task-branch" });
				expect(runGit(path, ["branch", "--show-current"])).toBe("task-branch");
				verifySibling();
			} finally {
				cleanup();
			}
		});
	});

	it("rejects a task folder redirected to a missing sibling on creation and deletion", async () => {
		await withTemporaryHome(async () => {
			const { path: repoPath, cleanup } = createTempDir("quarterdeck-worktree-redirected-");
			try {
				initGitRepository(repoPath);
				writeFileSync(join(repoPath, "tracked.txt"), "initial\n");
				commitAll(repoPath, "initial");
				const verifySibling = setAsideSibling(repoPath);
				const taskId = "redirected";
				const home = getTaskWorktreesHomePath();
				symlinkSync(join(home, "other-task"), join(home, taskId), linkType);
				const refused = { ok: false, error: expect.stringContaining("outside its managed task folder") };
				expect(await ensureTaskWorktreeIfDoesntExist({ cwd: repoPath, taskId, baseRef: "HEAD" })).toMatchObject(
					refused,
				);
				expect(await purgeTaskWorkspaceForDelete({ repoPath, taskId })).toMatchObject(refused);
				verifySibling();
			} finally {
				cleanup();
			}
		});
	});

	it.each(["redirected", "inaccessible"] as const)(
		"preserves an offline sibling whose registered task root is %s",
		async (siblingState) => {
			await withTemporaryHome(async () => {
				const { path: repoPath, cleanup } = createTempDir("quarterdeck-worktree-offline-");
				try {
					initGitRepository(repoPath);
					writeFileSync(join(repoPath, "tracked.txt"), "initial\n");
					commitAll(repoPath, "initial");
					const verifySibling = setAsideSibling(repoPath);
					const taskId = "requested";
					const home = getTaskWorktreesHomePath();
					const siblingRoot = join(home, "other-task");
					const requestedRoot = join(home, taskId);
					mkdirSync(requestedRoot);
					renameSync(siblingRoot, `${siblingRoot}-empty`);
					if (siblingState === "redirected") symlinkSync(requestedRoot, siblingRoot, linkType);
					else writeFileSync(siblingRoot, "The registered path now has a non-directory parent.");

					const result = await ensureTaskWorktreeIfDoesntExist({ cwd: repoPath, taskId, baseRef: "HEAD" });
					if (siblingState === "redirected") {
						expect(result).toMatchObject({ ok: false, error: expect.stringContaining("managed task folder") });
						expect(await purgeTaskWorkspaceForDelete({ repoPath, taskId })).toMatchObject({ ok: false });
						expect(readdirSync(requestedRoot)).toEqual([]);
					} else {
						expect(result).toMatchObject({ ok: true });
						expect(await purgeTaskWorkspaceForDelete({ repoPath, taskId })).toMatchObject({
							ok: true,
							removed: true,
						});
					}
					unlinkSync(siblingRoot);
					renameSync(`${siblingRoot}-empty`, siblingRoot);
					verifySibling();
				} finally {
					await deferredTaskWorkspaceDeletes.whenIdle();
					cleanup();
				}
			});
		},
	);

	it("preserves a locked target before staging or attempting to replace its missing checkout", async () => {
		await withTemporaryHome(async () => {
			const { path: repoPath, cleanup } = createTempDir("quarterdeck-worktree-locked-");
			try {
				initGitRepository(repoPath);
				writeFileSync(join(repoPath, "tracked.txt"), "initial\n");
				commitAll(repoPath, "initial");
				const taskId = "locked-task";
				const path = getTaskWorktreePath(repoPath, taskId);
				mkdirSync(dirname(path), { recursive: true });
				runGit(repoPath, ["worktree", "add", "-b", "task-branch", path]);
				runGit(repoPath, ["worktree", "lock", "--reason", "offline storage", path]);
				expect(await purgeTaskWorkspaceForDelete({ repoPath, taskId })).toMatchObject({
					ok: false,
					error: expect.stringContaining("locked"),
				});
				expect(readFileSync(join(path, "tracked.txt"), "utf8")).toBe("initial\n");
				renameSync(path, `${path}-offline`);
				expect(await ensureTaskWorktreeIfDoesntExist({ cwd: repoPath, taskId, baseRef: "HEAD" })).toMatchObject({
					ok: false,
					error: expect.stringContaining("locked"),
				});
				expect(existsSync(path)).toBe(false);
				expect(runGit(repoPath, ["worktree", "list", "--porcelain"])).toContain("locked offline storage");
			} finally {
				cleanup();
			}
		});
	});

	it("moves a workspace aside, unregisters only it, and deletes its files in the background", async () => {
		await withTemporaryHome(async () => {
			const { path: repoPath, cleanup } = createTempDir("quarterdeck-worktree-deferred-");
			try {
				initGitRepository(repoPath);
				writeFileSync(join(repoPath, "tracked.txt"), "initial\n");
				commitAll(repoPath, "initial");
				const worktreePath = getTaskWorktreePath(repoPath, "deferred-task");
				mkdirSync(dirname(worktreePath), { recursive: true });
				runGit(repoPath, ["worktree", "add", "-b", "deferred-branch", worktreePath]);
				const verifySibling = setAsideSibling(repoPath);
				mkdirSync(join(worktreePath, "node_modules", "pkg"), { recursive: true });
				writeFileSync(join(worktreePath, "node_modules", "pkg", "index.js"), "ignored\n");

				expect(await purgeTaskWorkspaceForDelete({ repoPath, taskId: "deferred-task" })).toMatchObject({
					ok: true,
					removed: true,
				});
				expect(existsSync(worktreePath)).toBe(false);
				const worktrees = runGit(repoPath, ["worktree", "list", "--porcelain"]);
				expect(worktrees).not.toContain("branch refs/heads/deferred-branch");
				verifySibling();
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
					const output = await originalGetGitStdout(args, cwd, options);
					if (args[0] !== "worktree" || args[1] !== "list") return output;
					return output.replace(/worktree [^\0]*alias-task[^\0]*/u, () => `worktree ${gitPath}`);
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

	it.each(["remove fails", "directory already missing", "lost response", "false success"] as const)(
		"permanent delete verifies the exact registration and preserves a missing sibling: %s",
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
					const verifySibling = setAsideSibling(repoPath);

					gitSpy.mockImplementation(async (cwd, args, options) => {
						if (args[0] === "worktree" && args[1] === "remove" && failure !== "directory already missing") {
							if (failure === "false success") return await originalRunGit(cwd, ["rev-parse", "HEAD"]);
							if (failure === "lost response") await originalRunGit(cwd, args, options);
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
					if (failure === "remove fails" || failure === "false success") {
						expect(result).toMatchObject({
							ok: false,
							error: expect.stringMatching(/cleanup failure|did not remove/),
						});
						expect(runGit(repoPath, ["worktree", "list", "--porcelain"])).toContain(
							`branch refs/heads/${branch}`,
						);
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
					verifySibling();
				} finally {
					gitSpy.mockRestore();
					await deferredTaskWorkspaceDeletes.whenIdle();
					cleanup();
				}
			});
		},
	);
});
