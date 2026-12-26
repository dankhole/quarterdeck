import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { runtimePersistedBoardDataSchema } from "../../src/core/api/board";
import { isFileSystemPathWithin } from "../../src/core/path-comparison";
import { createEmptyBoard, ensureProjectEntry } from "../../src/state/project-state-index";
import type { DesktopLabFixture } from "./desktop-fixture";
import { writeJsonAtomic } from "./paths";

export const LAB_REVIEW_TASK_ID = "lab-stopped-review";

export function createDesktopReviewBoard(
	tasks: readonly { id: string; prompt: string; useWorktree: boolean }[],
	createdAt: number,
) {
	const board = createEmptyBoard();
	const review = board.columns.find(({ id }) => id === "review");
	if (!review) throw new Error("The desktop task fixture requires a Review column.");
	for (const task of tasks) {
		review.cards.push({
			...task,
			title: task.prompt,
			baseRef: "main",
			agentId: "codex",
			createdAt,
			updatedAt: createdAt,
		});
	}
	return runtimePersistedBoardDataSchema.parse(board);
}

/** Seed stopped tasks before launch, never by mutating a running project's board. */
export async function prepareDesktopPrimaryReviewTask(
	fixture: {
		config: Pick<DesktopLabFixture["config"], "tempRoot" | "stateHome" | "projectPath">;
		environment: DesktopLabFixture["environment"];
	},
	prompt: string,
): Promise<void> {
	const { config, environment } = fixture;
	if (
		environment.QUARTERDECK_STATE_HOME !== config.stateHome ||
		[config.stateHome, config.projectPath].some(
			(path) => path === config.tempRoot || !isFileSystemPathWithin(config.tempRoot, path),
		)
	) {
		throw new Error("Review task fixtures must be contained in the lab's private directory.");
	}
	const { entry, index } = ensureProjectEntry(
		{ version: 1, entries: {}, repoPathToId: {}, projectOrder: [] },
		config.projectPath,
	);
	const projectsPath = join(config.stateHome, "projects");
	const projectDir = join(projectsPath, entry.projectId);
	await mkdir(projectDir, { recursive: true });
	await Promise.all([
		writeJsonAtomic(join(projectsPath, "index.json"), index),
		writeJsonAtomic(
			join(projectDir, "board.json"),
			createDesktopReviewBoard([{ id: LAB_REVIEW_TASK_ID, prompt, useWorktree: false }], Date.now()),
		),
	]);
}
