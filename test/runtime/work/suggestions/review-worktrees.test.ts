import { execFile } from "node:child_process";
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { installRuntimeWriteAdmission } from "../../../../src/state/runtime-write-admission.js";
import { createWorkReviewContextProvider, WorkReviewCleanupError } from "../../../../src/work/suggestions/index.js";
import type { RunWorkProcess } from "../../../../src/work/suggestions/process.js";
import { reviewGit } from "../../../../src/work/suggestions/review-git.js";
import { ReviewWorktrees } from "../../../../src/work/suggestions/review-worktrees.js";
import { createSuggestionRunner } from "../../../../src/work/suggestions/runner.js";
import { createItem, createProfile, createRequest, PATCH } from "./fixtures.js";

const execAsync = promisify(execFile);
const signal = new AbortController().signal;
const dirs: string[] = [];

afterEach(async () => {
	await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
	vi.unstubAllEnvs();
});

async function git(cwd: string, ...args: string[]): Promise<string> {
	const { stdout } = await execAsync("git", args, { cwd, timeout: 10_000 });
	return stdout.trim();
}

async function createFixture() {
	const base = await realpath(await mkdtemp(join(tmpdir(), "work-git-fixture-")));
	dirs.push(base);
	const home = join(base, "home");
	const origin = join(base, "origin");
	const project = join(base, "project");
	const stateHome = join(base, "state");
	for (const path of [home, origin, project, stateHome]) await mkdir(path);
	vi.stubEnv("HOME", home);
	vi.stubEnv("USERPROFILE", home);
	vi.stubEnv("QUARTERDECK_STATE_HOME", stateHome);
	vi.stubEnv("XDG_CONFIG_HOME", home);
	vi.stubEnv("GIT_CONFIG_GLOBAL", join(home, ".gitconfig"));
	vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
	await git(origin, "init", "-b", "main");
	await git(origin, "config", "user.name", "Alice");
	await git(origin, "config", "user.email", "alice@example.com");
	await writeFile(join(origin, "file.txt"), "base\n");
	await git(origin, "add", "file.txt");
	await git(origin, "commit", "-m", "Base");
	const baseCommit = await git(origin, "rev-parse", "HEAD");
	await git(base, "clone", "--", origin, project);
	await writeFile(join(origin, "file.txt"), "reviewed\n");
	await writeFile(join(origin, "target.dat"), "worktree config test\n");
	await writeFile(join(origin, "large.bin"), "LFS pointer substitute\n");
	await writeFile(
		join(origin, ".gitattributes"),
		"*.txt filter=testfilter\n*.dat filter=worktreeonly\n*.bin filter=lfs\n",
	);
	// A 120000 Git blob represents a symlink, without relying on OS symlink privileges.
	const outside = join(base, "outside.txt");
	await writeFile(outside, "outside checkout contents");
	const targetFile = join(base, "link-target");
	await writeFile(targetFile, outside);
	const linkOid = await git(origin, "hash-object", "-w", "--", targetFile);
	await git(origin, "update-index", "--add", "--cacheinfo", `120000,${linkOid},out-of-tree-link`);
	await git(origin, "update-index", "--add", "--cacheinfo", `160000,${baseCommit},vendor`);
	await writeFile(
		join(origin, ".gitmodules"),
		'[submodule "vendor"]\n\tpath = vendor\n\turl = ../missing-submodule\n',
	);
	await git(origin, "add", "--", "file.txt", ".gitattributes", ".gitmodules", "target.dat", "large.bin");
	await git(origin, "commit", "-m", "Change for review");
	const headCommit = await git(origin, "rev-parse", "HEAD");
	await git(origin, "update-ref", "refs/pull/7/head", headCommit);
	await git(origin, "update-ref", "refs/pull-requests/7/from", headCommit);
	await git(origin, "update-ref", "refs/pull/8/head", headCommit);
	const deps = {
		stateHome,
		resolveProjectPath: async (id: string) => (id === "project-1" ? project : null),
		credentialsFor: () => ({ read: async () => ({ status: "missing" as const }) }),
		http: { request: async () => ({ kind: "unreachable" as const, message: "No HTTP in Git fixtures" }) },
	};
	return { deps, origin, project, baseCommit, headCommit, base, outside };
}

describe("Work's detached review checkouts", () => {
	it("checks out the exact PR commit without hooks, filters, or writes to user branches", async () => {
		const { deps, project, baseCommit, headCommit, base, outside } = await createFixture();
		const marker = join(base, "should-not-exist");
		await git(project, "config", "filter.testfilter.smudge", `echo smudge > "${marker}"`);
		await git(project, "config", "filter.testfilter.process", `echo process > "${marker}"`);
		await git(project, "config", "filter.testfilter.required", "true");
		await git(project, "config", "filter.lfs.smudge", `echo lfs > "${marker}"`);
		await git(project, "config", "filter.lfs.process", `echo lfs > "${marker}"`);
		await git(project, "config", "filter.lfs.required", "true");
		await git(project, "config", "submodule.recurse", "true");
		const checkoutConfig = join(base, "checkout.config");
		await git(
			base,
			"config",
			"--file",
			checkoutConfig,
			"filter.worktreeonly.smudge",
			`echo worktree-only > "${marker}"`,
		);
		await git(
			project,
			"config",
			`includeIf.gitdir:${project.replaceAll("\\", "/")}/.git/worktrees/**.path`,
			checkoutConfig,
		);
		await expect(git(project, "config", "filter.worktreeonly.smudge")).rejects.toThrow();
		await writeFile(
			join(project, ".git", "hooks", "post-checkout"),
			`#!/bin/sh
echo hook > "${marker}"
`,
			{ mode: 0o700 },
		);
		const provider = createWorkReviewContextProvider(deps);
		const item = createItem("github", headCommit);
		const profile = createProfile();
		const result = await provider.ensureReviewWorktree(profile, item, signal);
		expect(result).toMatchObject({ ok: true });
		if (!result.ok) return;
		expect(result.path).toBe(join(deps.stateHome, "work", "review-worktrees", profile.id, item.id));
		expect(await git(result.path, "rev-parse", "HEAD")).toBe(headCommit);
		await expect(git(result.path, "symbolic-ref", "-q", "HEAD")).rejects.toMatchObject({ code: 1 });
		expect(await readFile(join(result.path, "file.txt"), "utf8")).toBe("reviewed\n");
		expect(await git(result.path, "config", "filter.worktreeonly.smudge")).toContain("worktree-only");
		expect(await readFile(join(result.path, "target.dat"), "utf8")).toBe("worktree config test\n");
		expect(await readFile(join(result.path, "large.bin"), "utf8")).toBe("LFS pointer substitute\n");
		const link = join(result.path, "out-of-tree-link");
		expect(await git(project, "ls-tree", headCommit, "out-of-tree-link")).toMatch(/^120000 blob /);
		expect((await lstat(link)).isFile()).toBe(true);
		expect(await readFile(link, "utf8")).toBe(outside);
		await expect(lstat(join(result.path, "vendor", ".git"))).rejects.toMatchObject({ code: "ENOENT" });
		expect(await git(project, "rev-parse", "HEAD")).toBe(baseCommit);
		expect(await git(project, "rev-parse", "refs/remotes/origin/main")).toBe(baseCommit);
		expect(await git(project, "rev-parse", "refs/quarterdeck-work/item-1")).toBe(headCommit);
		await expect(lstat(marker)).rejects.toMatchObject({ code: "ENOENT" });
		await expect(provider.cleanup([profile], [])).rejects.toMatchObject({
			failures: [{ profileId: profile.id, itemId: item.id, artifact: "checkout", reason: "in_use" }],
		});
		await expect(lstat(result.path)).resolves.toBeDefined();
		if (process.platform !== "win32") expect((await lstat(result.path)).mode & 0o777).toBe(0o700);
		result.release?.();
		// A new provider instance can clean state retained over a runtime restart.
		await createWorkReviewContextProvider(deps).cleanup([profile], []);
		await expect(lstat(result.path)).rejects.toMatchObject({ code: "ENOENT" });
		await expect(git(project, "show-ref", "--verify", "refs/quarterdeck-work/item-1")).rejects.toThrow();
	}, 18_000);

	it("uses Bitbucket review refs and waits for leases before replacing the same checkout", async () => {
		const { deps, origin, headCommit, baseCommit } = await createFixture();
		const provider = createWorkReviewContextProvider(deps);
		const profile = createProfile("bitbucket_server");
		const current = await provider.ensureReviewWorktree(profile, createItem("bitbucket_server", headCommit), signal);
		const alsoCurrent = await provider.ensureReviewWorktree(
			profile,
			createItem("bitbucket_server", headCommit),
			signal,
		);
		expect(current.ok && alsoCurrent.ok && current.path === alsoCurrent.path).toBe(true);
		await git(origin, "update-ref", "refs/pull-requests/7/from", baseCommit);
		const nextItem = createItem("bitbucket_server", baseCommit);
		if (current.ok) current.release?.();
		if (current.ok) current.release?.();
		expect(await provider.ensureReviewWorktree(profile, nextItem, signal)).toMatchObject({
			ok: false,
			error: expect.stringContaining("Another review"),
		});
		if (alsoCurrent.ok) alsoCurrent.release?.();
		const next = await provider.ensureReviewWorktree(profile, nextItem, signal);
		expect(next.ok).toBe(true);
		if (!next.ok) return;
		expect(await git(next.path, "rev-parse", "HEAD")).toBe(baseCommit);
		next.release?.();
	}, 18_000);

	it("rejects old snapshots, caps worktrees, and removes idle worktrees", async () => {
		const { deps, project, headCommit, baseCommit } = await createFixture();
		const provider = createWorkReviewContextProvider(deps);
		const profile = createProfile();
		profile.limits.reviewWorktreeCap = 1;
		expect(await provider.ensureReviewWorktree(profile, createItem("github", baseCommit), signal)).toMatchObject({
			ok: false,
			error: expect.stringContaining("head changed"),
		});
		await expect(git(project, "show-ref", "--verify", "refs/quarterdeck-work/item-1")).rejects.toThrow();
		const item = createItem("github", headCommit);
		const first = await provider.ensureReviewWorktree(profile, item, signal);
		expect(first.ok).toBe(true);
		const nextItem = createItem("github", headCommit, "item-2", 8);
		expect(await provider.ensureReviewWorktree(profile, nextItem, signal)).toMatchObject({
			ok: false,
			error: expect.stringContaining("limit"),
		});
		if (!first.ok) return;
		first.release?.();
		vi.spyOn(Date, "now").mockReturnValue(Date.now() + 10 * 86_400_000);
		try {
			await provider.cleanup([profile], [item]);
		} finally {
			vi.restoreAllMocks();
		}
		await expect(lstat(first.path)).rejects.toMatchObject({ code: "ENOENT" });
		expect(await provider.ensureReviewWorktree(profile, nextItem, signal)).toMatchObject({ ok: true });
	}, 18_000);

	it("returns a private-ref cleanup failure, keeps its record, and retries after the ref unlocks", async () => {
		const { deps, project, headCommit } = await createFixture();
		const provider = createWorkReviewContextProvider(deps);
		const item = createItem("github", headCommit);
		const profile = createProfile();
		const checkout = await provider.ensureReviewWorktree(profile, item, signal);
		expect(checkout.ok).toBe(true);
		if (!checkout.ok) throw new Error(checkout.error);
		checkout.release?.();
		const refLock = join(project, ".git", "refs", "quarterdeck-work", `${item.id}.lock`);
		await writeFile(refLock, "");
		const evidence = provider.cleanup([], []);
		await expect(evidence).rejects.toBeInstanceOf(WorkReviewCleanupError);
		await expect(evidence).rejects.toMatchObject({
			failures: [{ profileId: profile.id, itemId: item.id, artifact: "ref", reason: "not_removed" }],
		});
		expect(await git(project, "rev-parse", `refs/quarterdeck-work/${item.id}`)).toBe(headCommit);
		const record = join(deps.stateHome, "work", "review-worktrees", profile.id, `${item.id}.json`);
		await expect(lstat(record)).resolves.toBeDefined();
		await rm(refLock);
		await expect(provider.cleanup([], [])).resolves.toBeUndefined();
		await expect(lstat(record)).rejects.toMatchObject({ code: "ENOENT" });
		await expect(git(project, "show-ref", "--verify", `refs/quarterdeck-work/${item.id}`)).rejects.toThrow();
	}, 18_000);

	it("fences the checkout and the profile's runner after an unconfirmed cancellation", async () => {
		const { deps, headCommit } = await createFixture();
		const provider = createWorkReviewContextProvider(deps);
		const profile = createProfile();
		const item = createItem("github", headCommit);
		const checkout = await provider.ensureReviewWorktree(profile, item, signal);
		if (!checkout.ok) throw new Error(checkout.error);
		const confirm = vi.fn<() => Promise<boolean>>().mockResolvedValue(false);
		const controller = new AbortController();
		const runProcess = vi.fn<RunWorkProcess>().mockImplementation(async () => {
			controller.abort();
			return { kind: "cleanup_unconfirmed", retryCleanup: confirm };
		});
		const runner = createSuggestionRunner({ runProcess, isBinaryAvailable: () => true });
		const request = createRequest({
			profile,
			item,
			feature: "pr_review",
			signal: controller.signal,
			context: { diff: PATCH, reviewWorktreePath: checkout.path, previousNotes: [], digest: null },
		});
		const outcome = await runner.run(request);
		expect(outcome).toMatchObject({
			ok: false,
			error: expect.stringContaining("Could not confirm"),
			retryUnconfirmedCleanup: expect.any(Function),
		});
		checkout.release?.(); // A caller releasing its handle must not override the runner's process custody.
		try {
			const mcpPath = (runProcess.mock.calls[0][0].args.find((arg) => arg.startsWith("--mcp-config=")) ?? "").slice(
				"--mcp-config=".length,
			);
			await expect(lstat(mcpPath)).resolves.toBeDefined();
			await expect(provider.cleanup([], [])).rejects.toMatchObject({
				failures: [{ profileId: profile.id, itemId: item.id, artifact: "checkout", reason: "unconfirmed_stop" }],
			});
			await expect(lstat(checkout.path)).resolves.toBeDefined();
			await expect(provider.ensureReviewWorktree(profile, item, signal)).resolves.toMatchObject({
				ok: false,
				error: expect.stringContaining("previous agent"),
			});
			expect(await runner.run(createRequest({ profile }))).toMatchObject({
				ok: false,
				retryUnconfirmedCleanup: expect.any(Function),
			});
			expect(runProcess).toHaveBeenCalledTimes(1);
			confirm.mockResolvedValue(true);
			if (!outcome.ok) await expect(outcome.retryUnconfirmedCleanup?.()).resolves.toBe(true);
			await expect(lstat(mcpPath)).rejects.toMatchObject({ code: "ENOENT" });
			await provider.cleanup([], []);
			await expect(lstat(checkout.path)).rejects.toMatchObject({ code: "ENOENT" });
		} finally {
			confirm.mockResolvedValue(true);
			if (!outcome.ok) await outcome.retryUnconfirmedCleanup?.();
		}
	}, 18_000);

	it("does not check out files after runtime write ownership is lost during fetch", async () => {
		const { deps, headCommit } = await createFixture();
		let current = true;
		const uninstall = installRuntimeWriteAdmission({ canonicalStateHome: deps.stateHome, isCurrent: () => current });
		const run = reviewGit();
		const gitCall = vi.fn<typeof run>().mockImplementation(async (cwd, args, signal) => {
			const result = await run(cwd, args, signal);
			if (args[0] === "fetch") current = false;
			return result;
		});
		try {
			const worktrees = new ReviewWorktrees(deps, gitCall);
			const item = createItem("github", headCommit);
			const profile = createProfile();
			await expect(worktrees.ensure(profile, item, signal)).resolves.toMatchObject({ ok: false });
			expect(
				gitCall.mock.calls.some(
					([, args]) => args[0] === "read-tree" || (args[0] === "worktree" && args[1] === "add"),
				),
			).toBe(false);
			const folder = join(deps.stateHome, "work", "review-worktrees", profile.id);
			await expect(lstat(join(folder, item.id))).rejects.toMatchObject({ code: "ENOENT" });
			expect(JSON.parse(await readFile(join(folder, `${item.id}.json`), "utf8"))).toMatchObject({ ready: false });
			current = true;
			await expect(worktrees.cleanup([], [])).resolves.toBeUndefined();
		} finally {
			uninstall();
		}
	}, 18_000);

	it("rejects invalid IDs and repositories not linked to a project before invoking Git", async () => {
		const { deps, headCommit } = await createFixture();
		const provider = createWorkReviewContextProvider({
			...deps,
			resolveProjectPath: async () => {
				throw new Error("Unexpected project access");
			},
		});
		const profile = createProfile();
		expect(
			await provider.ensureReviewWorktree(profile, createItem("github", headCommit, "../outside"), signal),
		).toMatchObject({ ok: false, error: expect.stringContaining("identity") });
		profile.watch.pullRequests.repositories[0].projectId = null;
		expect(await provider.ensureReviewWorktree(profile, createItem("github", headCommit), signal)).toMatchObject({
			ok: false,
			error: expect.stringContaining("Quarterdeck project"),
		});
	});
});
