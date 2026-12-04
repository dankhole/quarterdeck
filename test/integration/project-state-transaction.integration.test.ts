import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it, vi } from "vitest";

import { findCardInBoard, getTaskColumnId, type RuntimeProjectBoardCommandEnvelope } from "../../src/core";
import { lockedFileSystem } from "../../src/fs/locked-file-system";
import {
	ProjectBoardBaseRefEditConflictError,
	ProjectBoardCommandService,
} from "../../src/state/project-board-command-service";
import {
	loadProjectBoardSnapshotById,
	loadProjectContext,
	loadProjectState,
	saveProjectSessions,
} from "../../src/state/project-state";
import { loadProjectBoardById } from "../../src/state/project-state-index";
import { getProjectStateTransactionPath } from "../../src/state/project-state-transaction";
import { getTaskWorktreePath } from "../../src/workdir/task-worktree-lifecycle";
import { initGitRepository } from "../utilities/git-env";
import { createTestTaskSessionSummary } from "../utilities/task-session-factory";
import { createTempDir } from "../utilities/temp-dir";

const move: RuntimeProjectBoardCommandEnvelope = {
	commandId: "start:move",
	expectedRevision: 1,
	command: {
		kind: "move_task",
		taskId: "task-a",
		sourceColumnId: "review",
		targetColumnId: "in_progress",
		targetIndex: 0,
		updatedAt: 200,
	},
};

async function withProject(
	run: (fixture: {
		projectPath: string;
		projectId: string;
		statePath: string;
		service: ProjectBoardCommandService;
	}) => Promise<void>,
): Promise<void> {
	const fixture = createTempDir("quarterdeck-state-transaction-");
	vi.stubEnv("QUARTERDECK_STATE_HOME", join(fixture.path, "state"));
	try {
		const projectPath = join(fixture.path, "repo");
		mkdirSync(projectPath);
		initGitRepository(projectPath);
		const context = await loadProjectContext(projectPath);
		const service = new ProjectBoardCommandService({ getAuthoritativeSessions: () => ({}) });
		await service.execute(
			{ projectPath, projectId: context.projectId },
			{
				commandId: "seed",
				expectedRevision: 0,
				command: {
					kind: "create_task",
					taskId: "task-a",
					columnId: "review",
					prompt: "Atomic start",
					baseRef: "main",
					createdAt: 100,
				},
			},
		);
		await run({ projectPath, projectId: context.projectId, statePath: context.statePath, service });
	} finally {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
		fixture.cleanup();
	}
}

function crashWriter(projectPath: string, statePath: string, boundary: string): void {
	const child = spawnSync(
		process.execPath,
		[
			"--import",
			"tsx",
			fileURLToPath(new URL("../fixtures/state/crash-during-project-state-write.ts", import.meta.url)),
			projectPath,
			boundary,
		],
		{ encoding: "utf8", timeout: 15_000 },
	);
	expect(child.stderr).toBe("");
	expect(child.signal === "SIGKILL" || (process.platform === "win32" && child.status === 1)).toBe(true);
	// The writer is dead. Age its abandoned lock to exercise normal stale-lock recovery without a 10s wait.
	const stale = new Date(Date.now() - 60_000);
	utimesSync(`${statePath}.lock`, stale, stale);
}

describe("project state transactions", () => {
	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
	});

	it.each(["unassigned", "unprojected checkout", "established chat", "stale base"] as const)(
		"guards the saved Review base-ref edit under the project lock (%s)",
		async (state) => {
			await withProject(async ({ projectPath, projectId, service }) => {
				const scope = { projectPath, projectId };
				if (state === "unprojected checkout") {
					mkdirSync(getTaskWorktreePath(projectPath, "task-a"), { recursive: true });
				}
				if (state === "established chat") {
					await saveProjectSessions(projectPath, {
						"task-a": createTestTaskSessionSummary({
							taskId: "task-a",
							taskCreatedAt: 100,
							resumeSessionId: "saved-conversation",
						}),
					});
				}
				const promptEdit = {
					kind: "update_task",
					taskId: "task-a",
					expectedTaskCreatedAt: 100,
					sourceColumnId: "review",
					prompt: "Revised prompt",
					updatedAt: 200,
				} as const;
				const save = service.execute(scope, {
					commandId: "guarded-base-ref-edit",
					expectedRevision: 1,
					command: {
						...promptEdit,
						unassignedBaseRefChange: { expected: state === "stale base" ? "old-base" : "main", value: "release" },
					},
				});
				if (state === "unassigned") {
					const result = await save;
					expect(result.state.revision).toBe(2);
					expect(findCardInBoard(result.state.board, "task-a")).toMatchObject({
						baseRef: "release",
						prompt: "Revised prompt",
					});
				} else {
					await expect(save).rejects.toBeInstanceOf(ProjectBoardBaseRefEditConflictError);
					const snapshot = await loadProjectState(projectPath);
					expect(snapshot.revision).toBe(1);
					expect(findCardInBoard(snapshot.board, "task-a")).toMatchObject({
						baseRef: "main",
						prompt: "Atomic start",
					});
					const result = await service.execute(scope, {
						commandId: "prompt-only-edit",
						expectedRevision: 1,
						command: promptEdit,
					});
					expect(findCardInBoard(result.state.board, "task-a")).toMatchObject({
						baseRef: "main",
						prompt: "Revised prompt",
					});
				}
			});
		},
	);

	it.each(["state-transaction.json", "board.json", "sessions.json", "meta.json"])(
		"recovers a process crash after %s with the board, sessions, revision and replay receipt together",
		async (boundary) =>
			await withProject(async ({ projectPath, projectId, statePath, service }) => {
				crashWriter(projectPath, statePath, boundary);
				expect(existsSync(getProjectStateTransactionPath(projectId))).toBe(true);
				const loaded = await loadProjectState(projectPath);
				expect(loaded.revision).toBe(2);
				expect(getTaskColumnId(loaded.board, "task-a")).toBe("in_progress");
				expect(loaded.sessions["task-a"]?.updatedAt).toBe(200);
				expect(existsSync(getProjectStateTransactionPath(projectId))).toBe(false);
				const replay = await service.execute({ projectId, projectPath }, move);
				expect(replay).toMatchObject({
					replayed: true,
					acceptedChange: true,
					changed: false,
					state: { revision: 2 },
				});
				expect(await loadProjectBoardSnapshotById(projectId)).toEqual({ board: loaded.board, revision: 2 });
			}),
	);

	it("leaves the previous state intact if writing the journal fails", async () =>
		await withProject(async (fixture) => {
			const before = await loadProjectState(fixture.projectPath);
			vi.spyOn(lockedFileSystem, "writeJsonFileAtomic").mockRejectedValueOnce(new Error("disk full"));
			await expect(fixture.service.execute(fixture, move)).rejects.toThrow("disk full");
			expect(await loadProjectState(fixture.projectPath)).toEqual(before);
			expect(existsSync(getProjectStateTransactionPath(fixture.projectId))).toBe(false);
		}));

	it.each(["backlog", "review"] as const)(
		"recovers a legacy %s transaction without retired card fields",
		async (columnId) =>
			await withProject(async (fixture) => {
				const before = await loadProjectState(fixture.projectPath);
				const meta = JSON.parse(readFileSync(join(fixture.statePath, "meta.json"), "utf8"));
				const sessions = { "task-a": createTestTaskSessionSummary({ taskId: "task-a", updatedAt: 300 }) };
				const legacyBoard = {
					...before.board,
					columns: before.board.columns.map((column) =>
						column.id === "review"
							? {
									...column,
									id: columnId,
									title: columnId === "backlog" ? "Backlog" : "Review",
									cards: column.cards.map((card) =>
										columnId === "review" ? { ...card, unstarted: true } : card,
									),
								}
							: column,
					),
				};
				writeFileSync(
					getProjectStateTransactionPath(fixture.projectId),
					JSON.stringify({ version: 1, board: legacyBoard, sessions, meta }),
				);
				const recovered = await loadProjectState(fixture.projectPath);
				expect(recovered.revision).toBe(before.revision);
				expect(getTaskColumnId(recovered.board, "task-a")).toBe("review");
				expect(findCardInBoard(recovered.board, "task-a")).toEqual(findCardInBoard(before.board, "task-a"));
				expect(recovered.sessions).toEqual(sessions);
				expect(readFileSync(join(fixture.statePath, "board.json"), "utf8")).not.toContain('"unstarted"');
				expect(JSON.parse(readFileSync(join(fixture.statePath, "meta.json"), "utf8"))).toEqual(meta);
				expect(existsSync(getProjectStateTransactionPath(fixture.projectId))).toBe(false);
				expect(await loadProjectBoardById(fixture.projectId)).toEqual(recovered.board);
			}),
	);

	it("finishes an interrupted transaction before a sessions-only save", async () =>
		await withProject(async (fixture) => {
			crashWriter(fixture.projectPath, fixture.statePath, "board.json");
			const sessions = { "task-a": createTestTaskSessionSummary({ taskId: "task-a", updatedAt: 300 }) };
			await saveProjectSessions(fixture.projectPath, sessions);
			const loaded = await loadProjectState(fixture.projectPath);
			expect(loaded.revision).toBe(2);
			expect(getTaskColumnId(loaded.board, "task-a")).toBe("in_progress");
			expect(loaded.sessions).toEqual(sessions);
			expect((await fixture.service.execute(fixture, move)).replayed).toBe(true);
		}));

	it.each([false, true])(
		"migrates completed responses inside a pending legacy journal (canonical empty list: %s)",
		async (hasCanonicalResponses) =>
			await withProject(async (fixture) => {
				const before = await loadProjectState(fixture.projectPath);
				const meta = JSON.parse(readFileSync(join(fixture.statePath, "meta.json"), "utf8"));
				const { completedResponses: _responses, ...session } = createTestTaskSessionSummary({ taskId: "task-a" });
				const responses = [
					{ text: "First completed response", capturedAt: 10, sessionIndex: 0 },
					{ text: "Latest completed response", capturedAt: 20, sessionIndex: 3 },
				];
				writeFileSync(
					getProjectStateTransactionPath(fixture.projectId),
					JSON.stringify({
						version: 1,
						board: before.board,
						sessions: {
							"task-a": {
								...session,
								conversationSummaries: responses,
								displaySummary: "AI-polished synopsis",
								displaySummaryGeneratedAt: 30,
								...(hasCanonicalResponses ? { completedResponses: [] } : {}),
							},
						},
						meta,
					}),
				);

				const recovered = await loadProjectState(fixture.projectPath);
				expect(recovered.sessions["task-a"]?.completedResponses).toEqual(hasCanonicalResponses ? [] : responses);
				expect(recovered.revision).toBe(before.revision);
				expect(existsSync(getProjectStateTransactionPath(fixture.projectId))).toBe(false);
				const persisted = JSON.parse(readFileSync(join(fixture.statePath, "sessions.json"), "utf8"));
				expect(persisted["task-a"]).toEqual(recovered.sessions["task-a"]);
				expect(persisted["task-a"]).not.toHaveProperty("conversationSummaries");
				expect(persisted["task-a"]).not.toHaveProperty("displaySummary");
				expect(persisted["task-a"]).not.toHaveProperty("displaySummaryGeneratedAt");
			}),
	);

	it("fails closed on an invalid journal instead of exposing partial files", async () =>
		await withProject(async (fixture) => {
			writeFileSync(getProjectStateTransactionPath(fixture.projectId), '{"version":1}');
			await expect(loadProjectState(fixture.projectPath)).rejects.toThrow();
			await expect(loadProjectBoardById(fixture.projectId)).rejects.toThrow();
			await expect(saveProjectSessions(fixture.projectPath, {})).rejects.toThrow();
			expect(JSON.parse(readFileSync(join(fixture.statePath, "meta.json"), "utf8")).revision).toBe(1);
		}));

	it("holds full-state and board-only readers until all files have committed", async () =>
		await withProject(async (fixture) => {
			let releaseWrite!: () => void;
			let reachedPartialWrite!: () => void;
			const paused = new Promise<void>((resolve) => {
				reachedPartialWrite = resolve;
			});
			const resume = new Promise<void>((resolve) => {
				releaseWrite = resolve;
			});
			const write = lockedFileSystem.writeJsonFileAtomic.bind(lockedFileSystem);
			vi.spyOn(lockedFileSystem, "writeJsonFileAtomic").mockImplementation(async (path, payload, options) => {
				await write(path, payload, options);
				if (path === join(fixture.statePath, "board.json")) {
					reachedPartialWrite();
					await resume;
				}
			});
			const writing = fixture.service.execute(fixture, move);
			await paused;
			let readsFinished = 0;
			const readingState = loadProjectState(fixture.projectPath).then((state) => {
				readsFinished++;
				return state;
			});
			const readingBoard = loadProjectBoardById(fixture.projectId).then((board) => {
				readsFinished++;
				return board;
			});
			const readingSnapshot = loadProjectBoardSnapshotById(fixture.projectId).then((snapshot) => {
				readsFinished++;
				return snapshot;
			});
			try {
				await new Promise((resolve) => setTimeout(resolve, 100));
				expect(readsFinished).toBe(0);
			} finally {
				releaseWrite();
			}
			await writing;
			const [state, board, snapshot] = await Promise.all([readingState, readingBoard, readingSnapshot]);
			expect(state.revision).toBe(2);
			expect(getTaskColumnId(state.board, "task-a")).toBe("in_progress");
			expect(board).toEqual(state.board);
			expect(snapshot).toEqual({ board, revision: 2 });
		}));
});
