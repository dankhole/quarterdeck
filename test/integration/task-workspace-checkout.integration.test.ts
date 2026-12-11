import { mkdir, realpath, symlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { findCardInBoard, type RuntimeBoardCard } from "../../src/core";
import { resolveTaskWorkspaceLaunchPath } from "../../src/server/task-workspace-checkout";
import { loadProjectContext, loadProjectState, ProjectBoardCommandService } from "../../src/state";
import { getTaskWorktreesHomePath } from "../../src/state/project-state-utils";
import { initGitRepository, runGit } from "../utilities/git-env";
import { createTempDir, withTemporaryHome } from "../utilities/temp-dir";

const taskId = "task-a";
const card: RuntimeBoardCard = {
	id: taskId,
	title: null,
	prompt: "Test the workspace",
	baseRef: "main",
	createdAt: 1,
	updatedAt: 1,
};

async function addWorktree(repo: string, path: string): Promise<string> {
	await mkdir(dirname(path), { recursive: true });
	runGit(repo, ["worktree", "add", "--detach", path, "HEAD"]);
	return await realpath(path);
}

async function fixture(run: (projectPath: string, otherRepo: string) => Promise<void>): Promise<void> {
	await withTemporaryHome(async () => {
		const temp = createTempDir("quarterdeck-workspace-terminal-");
		try {
			const projectPath = join(temp.path, "github-project");
			const otherRepo = join(temp.path, "unrelated-project");
			for (const repo of [projectPath, otherRepo]) {
				await mkdir(repo);
				initGitRepository(repo);
				runGit(repo, ["commit", "--allow-empty", "-m", "seed"]);
			}
			await run(projectPath, otherRepo);
		} finally {
			temp.cleanup();
		}
	});
}

function launch(projectPath: string, workingDirectory: string): Promise<string> {
	return resolveTaskWorkspaceLaunchPath(projectPath, { card: { ...card, workingDirectory }, folderOnly: false });
}

describe("workspace shell checkout identity", () => {
	it("accepts an exact legacy worktree but rejects another task's checkout and another project's Git common dir", async () => {
		await fixture(async (projectPath, otherRepo) => {
			const home = getTaskWorktreesHomePath();
			const legacy = await addWorktree(projectPath, join(home, taskId, "previous-project-label"));
			const sibling = await addWorktree(projectPath, join(home, "task-b", "github-project"));
			const foreign = await addWorktree(otherRepo, join(home, taskId, "foreign-project"));
			await expect(launch(projectPath, legacy)).resolves.toBe(legacy);
			await expect(launch(projectPath, sibling)).rejects.toThrow("outside its managed folder");
			await expect(launch(projectPath, foreign)).rejects.toThrow("belongs to another project");
		});
	});

	it.skipIf(process.platform === "win32")(
		"does not overwrite or reject a checkout already assigned under its physical spelling",
		async () => {
			await fixture(async (path) => {
				const context = await loadProjectContext(path);
				const scope = { projectPath: context.repoPath, projectId: context.projectId };
				const board = new ProjectBoardCommandService({ getAuthoritativeSessions: () => ({}) });
				const checkout = await addWorktree(path, join(getTaskWorktreesHomePath(), taskId, "legacy-label"));
				const alias = join(path, "checkout-alias");
				await symlink(checkout, alias, "dir");
				const base = await board.execute(scope, {
					commandId: "create-task",
					expectedRevision: 0,
					command: {
						kind: "create_task",
						taskId,
						columnId: "review",
						baseRef: card.baseRef,
						prompt: card.prompt,
						createdAt: card.createdAt,
					},
				});
				await board.execute(scope, {
					commandId: "git-metadata",
					expectedRevision: base.state.revision,
					command: {
						kind: "patch_task",
						taskId,
						workingDirectory: checkout,
						branch: "discovered",
						useWorktree: true,
						updatedAt: 2,
					},
				});
				await board.assignPreparedTaskWorktree(scope, {
					taskId,
					taskCreatedAt: card.createdAt,
					baseRef: card.baseRef,
					observedBranch: "discovered",
					path: alias,
				});
				expect(findCardInBoard((await loadProjectState(path)).board, taskId)).toMatchObject({
					workingDirectory: checkout,
					branch: "discovered",
					useWorktree: true,
				});
				await expect(
					board.assignPreparedTaskWorktree(scope, {
						taskId,
						taskCreatedAt: card.createdAt,
						baseRef: card.baseRef,
						observedBranch: "moved",
						path: alias,
					}),
				).rejects.toThrow("task branch changed");
			});
		},
	);
});
