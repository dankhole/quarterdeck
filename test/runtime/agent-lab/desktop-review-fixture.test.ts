import { mkdtemp, readdir, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	createDesktopReviewBoard,
	LAB_REVIEW_TASK_ID,
	prepareDesktopPrimaryReviewTask,
} from "../../../scripts/agent-lab/desktop-review-fixture";
import { runtimePersistedBoardDataSchema } from "../../../src/core/api/board";

describe("desktop Review task fixtures", () => {
	it("seeds each workspace task in Review with its own identity and worktree opt-in", () => {
		const tasks = ["a", "b"].map((id) => ({ id, prompt: `Synthetic task ${id}`, useWorktree: true }));
		const board = createDesktopReviewBoard(tasks, 100);
		expect(board.columns.filter(({ cards }) => cards.length > 0)).toEqual([
			expect.objectContaining({
				id: "review",
				cards: tasks.map((task) => ({
					...task,
					title: task.prompt,
					baseRef: "main",
					agentId: "codex",
					createdAt: 100,
					updatedAt: 100,
				})),
			}),
		]);
	});

	it("writes only board state for the primary stopped task, and refuses a mismatched state home", async () => {
		const tempRoot = await realpath(await mkdtemp(join(tmpdir(), "quarterdeck-review-fixture-test-")));
		try {
			const config = { tempRoot, stateHome: join(tempRoot, "state"), projectPath: join(tempRoot, "project") };
			await expect(
				prepareDesktopPrimaryReviewTask({ config, environment: {} }, "Synthetic Review task"),
			).rejects.toThrow("private directory");
			expect(await readdir(tempRoot)).toEqual([]);
			await prepareDesktopPrimaryReviewTask(
				{ config, environment: { QUARTERDECK_STATE_HOME: config.stateHome } },
				"Synthetic Review task",
			);
			const projects = join(config.stateHome, "projects");
			const index = JSON.parse(await readFile(join(projects, "index.json"), "utf8"));
			const [projectId] = index.projectOrder;
			expect(index.entries[projectId].repoPath).toBe(config.projectPath);
			const projectDir = join(projects, projectId);
			expect(await readdir(projectDir)).toEqual(["board.json"]);
			const board = runtimePersistedBoardDataSchema.parse(
				JSON.parse(await readFile(join(projectDir, "board.json"), "utf8")),
			);
			expect(board.columns.find(({ id }) => id === "review")?.cards).toEqual([
				expect.objectContaining({ id: LAB_REVIEW_TASK_ID, prompt: "Synthetic Review task", useWorktree: false }),
			]);
		} finally {
			await rm(tempRoot, { recursive: true, force: true });
		}
	});
});
