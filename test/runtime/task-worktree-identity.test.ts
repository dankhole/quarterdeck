import type * as FsPromises from "node:fs/promises";
import { resolve } from "node:path";
import { expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	realpath: vi.fn<(path: string) => Promise<string>>(),
	getGitStdout: vi.fn<() => Promise<string>>(),
}));

vi.mock("node:fs/promises", async (importOriginal) => ({
	...(await importOriginal<typeof FsPromises>()),
	realpath: mocks.realpath,
}));
vi.mock("../../src/workdir/git-utils", () => ({ getGitStdout: mocks.getGitStdout }));

import { findGitWorktreeRegistration } from "../../src/workdir/task-worktree-identity";

it.each(["ENOTDIR", "EACCES", "ENOTCONN"])("ignores %s only for an unrelated registration", async (code) => {
	const repo = resolve("/synthetic/repo");
	const sibling = resolve("/synthetic/offline/repo");
	const target = resolve("/synthetic/task/repo");
	const error = Object.assign(new Error("unavailable"), { code });
	mocks.realpath.mockImplementation(async (path) => {
		if (path === sibling) throw error;
		return path;
	});
	mocks.getGitStdout.mockResolvedValue(`worktree ${repo}\0\0worktree ${sibling}\0\0worktree ${target}\0\0`);
	await expect(findGitWorktreeRegistration(repo, target)).resolves.toMatchObject({ path: target });
	await expect(findGitWorktreeRegistration(repo, resolve("/synthetic/new/repo"))).resolves.toBeNull();
	await expect(findGitWorktreeRegistration(repo, sibling)).rejects.toBe(error);
});
