import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyProjectBoardMutationById, ProjectBoardCommandService } from "../../../src/state";
import {
	getProjectDirectoryPath,
	getProjectIndexPath,
	getProjectsRootPath,
} from "../../../src/state/project-state-utils";
import { createReviewBoard } from "../../utilities/board-factory";
import { observeBaseRef } from "../../utilities/task-metadata-observation";
import { createTempDir } from "../../utilities/temp-dir";

const scope = { projectId: "project-1", projectPath: process.cwd() };
const originalStateHome = process.env.QUARTERDECK_STATE_HOME;
let cleanup = () => {};
let taskCreatedAt = 0;

beforeEach(async () => {
	const temp = createTempDir("quarterdeck-board-committed-change-");
	cleanup = temp.cleanup;
	process.env.QUARTERDECK_STATE_HOME = join(temp.path, "state");
	await mkdir(getProjectsRootPath(), { recursive: true });
	await mkdir(getProjectDirectoryPath(scope.projectId), { recursive: true });
	await writeFile(
		getProjectIndexPath(),
		JSON.stringify({
			version: 1,
			entries: { [scope.projectId]: { projectId: scope.projectId, repoPath: scope.projectPath } },
			repoPathToId: { [scope.projectPath]: scope.projectId },
		}),
	);
	const board = createReviewBoard("task-1", "Prompt");
	taskCreatedAt = board.columns[1]?.cards[0]?.createdAt ?? 0;
	await applyProjectBoardMutationById(scope.projectId, { sessions: {}, mutate: () => ({ board, changed: true }) });
});

afterEach(() => {
	vi.restoreAllMocks();
	cleanup();
	if (originalStateHome === undefined) delete process.env.QUARTERDECK_STATE_HOME;
	else process.env.QUARTERDECK_STATE_HOME = originalStateHome;
});

describe("board committed-change observer", { concurrent: false }, () => {
	it("observes ordinary commands, runtime-owned projections, and generated titles, but not reads, no-ops, or replays", async () => {
		const service = new ProjectBoardCommandService({ getAuthoritativeSessions: () => ({}) });
		const notify = vi.fn();
		const unsubscribe = service.subscribeToCommittedBoardChanges(notify);
		const generated = await service.setGeneratedTaskTitle(scope, "task-1", taskCreatedAt, "AI title");
		expect(generated.changed).toBe(true);
		expect(notify).toHaveBeenCalledWith({ projectId: scope.projectId, revision: 2 });

		const command = {
			commandId: "manual-title",
			expectedRevision: generated.state.revision,
			commands: [{ kind: "patch_task" as const, taskId: "task-1", title: "Manual title", updatedAt: Date.now() }],
		};
		const manual = await service.executeClientBatch(scope, command);
		expect(manual.changed).toBe(true);
		expect(notify).toHaveBeenCalledWith({ projectId: scope.projectId, revision: 3 });
		const replay = await service.executeClientBatch(scope, command);
		expect(replay).toMatchObject({ changed: false, replayed: true });
		const noOp = await service.setGeneratedTaskTitle(scope, "task-1", taskCreatedAt, "Ignored");
		expect(noOp.changed).toBe(false);
		expect(notify).toHaveBeenCalledTimes(2);

		const projection = await observeBaseRef(service, scope, "task-1", "release");
		expect(projection.changed).toBe(true);
		expect(notify).toHaveBeenCalledWith({ projectId: scope.projectId, revision: 4 });
		await observeBaseRef(service, scope, "task-1", "release");
		expect(notify).toHaveBeenCalledTimes(3);
		unsubscribe();
		await observeBaseRef(service, scope, "task-1", "next");
		expect(notify).toHaveBeenCalledTimes(3);
	});

	it("isolates a failing observer from a committed command and other observers", async () => {
		const service = new ProjectBoardCommandService({ getAuthoritativeSessions: () => ({}) });
		service.subscribeToCommittedBoardChanges(() => {
			throw new Error("observer unavailable");
		});
		const notify = vi.fn();
		service.subscribeToCommittedBoardChanges(notify);
		await expect(service.setGeneratedTaskTitle(scope, "task-1", taskCreatedAt, "AI title")).resolves.toMatchObject({
			changed: true,
		});
		expect(notify).toHaveBeenCalledOnce();
	});
});
