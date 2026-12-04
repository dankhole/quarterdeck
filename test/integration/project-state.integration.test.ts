import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import type { RuntimeBoardData, RuntimeTaskSessionSummary } from "../../src/core";
import type { ProjectStateConflictError } from "../../src/state";
import {
	getProjectsRootPath,
	invalidateGitRepositoryInfoCache,
	listProjectIndexEntries,
	loadProjectContext,
	loadProjectContextById,
	loadProjectScopeById,
	loadProjectState,
	pruneProjectSessionsForBoard,
	removeProjectIndexEntry,
	saveProjectSessions,
	saveProjectState,
} from "../../src/state";
import { commitAll, initGitRepository, runGit as runGitCommand } from "../utilities/git-env";
import { createTestTaskSessionSummary } from "../utilities/task-session-factory";
import { createTempDir, withTemporaryHome } from "../utilities/temp-dir";

function createBoard(title: string): RuntimeBoardData {
	return {
		columns: [
			{ id: "in_progress", title: "In Progress", cards: [] },
			{
				id: "review",
				title: "Review",
				cards: [
					{
						id: "task-1",
						colorIndex: 0,
						title: null,
						prompt: title,
						baseRef: "main",
						createdAt: Date.now(),
						updatedAt: Date.now(),
					},
				],
			},
			{ id: "trash", title: "Trash", cards: [] },
		],
	};
}

function createSessionSummary(taskId: string): RuntimeTaskSessionSummary {
	return createTestTaskSessionSummary({
		taskId,
		state: "idle",
		updatedAt: Date.now(),
	});
}

describe("project-state integration", { concurrent: false }, () => {
	it("does not recreate a removed project during an existing-project state read", async () => {
		await withTemporaryHome(async () => {
			const { path, cleanup } = createTempDir("quarterdeck-removed-state-read-");
			try {
				initGitRepository(path);
				const context = await loadProjectContext(path);
				expect(await removeProjectIndexEntry(context.projectId)).toBe(true);
				await expect(loadProjectState(path, { autoCreateIfMissing: false })).rejects.toThrow("not added");
				expect(await listProjectIndexEntries()).toEqual([]);
			} finally {
				cleanup();
			}
		});
	});

	it("converts an existing repository to a folder while retaining its board and stable identity", async () => {
		await withTemporaryHome(async () => {
			const { path, cleanup } = createTempDir("quarterdeck-folder-conversion-");
			try {
				initGitRepository(path);
				const original = await loadProjectContext(path);
				await saveProjectState(path, { board: createBoard("Parent planning task"), sessions: {} });
				const before = await loadProjectState(path);
				const folder = await loadProjectContext(path, { folderOnly: true });
				expect(folder.projectId).toBe(original.projectId);
				const after = await loadProjectState(path);
				expect(after.board).toEqual(before.board);
				expect(after.revision).toBe(before.revision);
				expect(after.git.folderOnly).toBe(true);
				expect((await loadProjectContextById(original.projectId))?.folderOnly).toBe(true);
				expect(existsSync(join(path, ".git"))).toBe(true);
				await loadProjectContext(path, { folderOnly: false });
				expect((await loadProjectState(path)).board).toEqual(before.board);
			} finally {
				cleanup();
			}
		});
	});

	it("folds disk-only Backlog into Review and drops retired card fields", async () => {
		await withTemporaryHome(async () => {
			const { path: projectPath, cleanup } = createTempDir("quarterdeck-backlog-migration-");
			try {
				initGitRepository(projectPath);
				const context = await loadProjectContext(projectPath);
				const card = {
					id: "queued",
					colorIndex: 0,
					title: "Queued",
					prompt: "Later",
					baseRef: "main",
					createdAt: 1,
					updatedAt: 1,
				};
				mkdirSync(context.statePath, { recursive: true });
				writeFileSync(
					join(context.statePath, "board.json"),
					JSON.stringify({
						columns: [
							{ id: "backlog", title: "Backlog", cards: [card] },
							{ id: "in_progress", title: "In Progress", cards: [] },
							{ id: "review", title: "Review", cards: [{ ...card, id: "finished", unstarted: false }] },
							{ id: "trash", title: "Trash", cards: [{ ...card, id: "trashed", unstarted: true }] },
						],
						dependencies: [{ id: "dependency", fromTaskId: "queued", toTaskId: "finished", createdAt: 1 }],
					}),
				);
				const loaded = await loadProjectState(projectPath);
				expect(loaded.board).not.toHaveProperty("dependencies");
				expect(loaded.board.columns.map((column) => column.id)).toEqual(["in_progress", "review", "trash"]);
				const cards = loaded.board.columns.find((column) => column.id === "review")?.cards;
				expect(cards).toEqual([{ ...card, id: "finished" }, card]);
				expect(loaded.board.columns.find((column) => column.id === "trash")?.cards).toEqual([
					{ ...card, id: "trashed" },
				]);
				expect(loaded.revision).toBe(0);
				await saveProjectState(projectPath, {
					board: loaded.board,
					sessions: loaded.sessions,
					expectedRevision: loaded.revision,
				});
				expect(readFileSync(join(context.statePath, "board.json"), "utf8")).not.toContain('"backlog"');
				expect(readFileSync(join(context.statePath, "board.json"), "utf8")).not.toContain('"dependencies"');
				expect(readFileSync(join(context.statePath, "board.json"), "utf8")).not.toContain('"unstarted"');
			} finally {
				cleanup();
			}
		});
	});

	it("migrates retained completed responses when reading legacy sessions and saves only canonical fields", async () => {
		await withTemporaryHome(async () => {
			const { path: projectPath, cleanup } = createTempDir("quarterdeck-response-migration-");
			try {
				initGitRepository(projectPath);
				const context = await loadProjectContext(projectPath);
				await saveProjectState(projectPath, { board: createBoard("Keep response history"), sessions: {} });
				const { completedResponses: _responses, ...session } = createSessionSummary("task-1");
				const completedResponses = [
					{ text: "First completed response", capturedAt: 10, sessionIndex: 0 },
					{ text: "Latest completed response", capturedAt: 20, sessionIndex: 4 },
				];
				writeFileSync(
					join(context.statePath, "sessions.json"),
					JSON.stringify({
						"task-1": {
							...session,
							conversationSummaries: completedResponses,
							displaySummary: "AI-polished synopsis",
							displaySummaryGeneratedAt: 30,
						},
					}),
				);

				const loaded = await loadProjectState(projectPath);
				expect(loaded.sessions["task-1"]?.completedResponses).toEqual(completedResponses);
				expect(loaded.sessions["task-1"]).not.toHaveProperty("conversationSummaries");
				expect(loaded.sessions["task-1"]).not.toHaveProperty("displaySummary");
				expect(loaded.sessions["task-1"]).not.toHaveProperty("displaySummaryGeneratedAt");
				await saveProjectSessions(projectPath, loaded.sessions);
				const persisted = JSON.parse(readFileSync(join(context.statePath, "sessions.json"), "utf8"));
				expect(persisted["task-1"]).toEqual(loaded.sessions["task-1"]);
			} finally {
				cleanup();
			}
		});
	});

	it("persists revision numbers and rejects stale writes", async () => {
		await withTemporaryHome(async () => {
			const { path: sandboxRoot, cleanup } = createTempDir("quarterdeck-project-");
			try {
				const projectPath = join(sandboxRoot, "project-a");
				mkdirSync(projectPath, { recursive: true });
				initGitRepository(projectPath);

				const initial = await loadProjectState(projectPath);
				expect(initial.revision).toBe(0);

				const firstSave = await saveProjectState(projectPath, {
					board: createBoard("Task One"),
					sessions: {},
					expectedRevision: initial.revision,
				});
				expect(firstSave.revision).toBe(1);
				expect(firstSave.board.columns.find((column) => column.id === "review")?.cards[0]?.prompt).toBe("Task One");

				const secondSave = await saveProjectState(projectPath, {
					board: createBoard("Task Two"),
					sessions: {},
					expectedRevision: firstSave.revision,
				});
				expect(secondSave.revision).toBe(2);
				expect(secondSave.board.columns.find((column) => column.id === "review")?.cards[0]?.prompt).toBe(
					"Task Two",
				);

				await expect(
					saveProjectState(projectPath, {
						board: createBoard("Stale Task"),
						sessions: {},
						expectedRevision: firstSave.revision,
					}),
				).rejects.toMatchObject({
					name: "ProjectStateConflictError",
					currentRevision: secondSave.revision,
				} satisfies Partial<ProjectStateConflictError>);

				const loadedAfterConflict = await loadProjectState(projectPath);
				expect(loadedAfterConflict.revision).toBe(2);
				expect(loadedAfterConflict.board.columns.find((column) => column.id === "review")?.cards[0]?.prompt).toBe(
					"Task Two",
				);
			} finally {
				cleanup();
			}
		});
	});

	it("persists sessions without rewriting board state or bumping the board revision", async () => {
		await withTemporaryHome(async () => {
			const { path: sandboxRoot, cleanup } = createTempDir("quarterdeck-project-sessions-");
			try {
				const projectPath = join(sandboxRoot, "project-a");
				mkdirSync(projectPath, { recursive: true });
				initGitRepository(projectPath);

				const initial = await loadProjectState(projectPath);
				const saved = await saveProjectState(projectPath, {
					board: createBoard("Task One"),
					sessions: {
						"task-1": createSessionSummary("task-1"),
					},
					expectedRevision: initial.revision,
				});

				await saveProjectSessions(projectPath, {
					"task-1": createTestTaskSessionSummary({
						taskId: "task-1",
						state: "awaiting_review",
						reviewReason: "interrupted",
						pid: null,
						updatedAt: Date.now(),
					}),
				});

				const loaded = await loadProjectState(projectPath);
				expect(loaded.revision).toBe(saved.revision);
				expect(loaded.board).toEqual(saved.board);
				expect(loaded.sessions["task-1"]?.state).toBe("awaiting_review");
				expect(loaded.sessions["task-1"]?.reviewReason).toBe("interrupted");
			} finally {
				cleanup();
			}
		});
	});

	it("prunes disk session summaries whose task cards are no longer on the board", async () => {
		await withTemporaryHome(async () => {
			const { path: sandboxRoot, cleanup } = createTempDir("quarterdeck-project-prune-sessions-");
			try {
				const projectPath = join(sandboxRoot, "project-a");
				mkdirSync(projectPath, { recursive: true });
				initGitRepository(projectPath);

				const initial = await loadProjectState(projectPath);
				const saved = await saveProjectState(projectPath, {
					board: createBoard("Task One"),
					sessions: {
						"task-1": createSessionSummary("task-1"),
						"deleted-task": createTestTaskSessionSummary({
							taskId: "deleted-task",
							state: "awaiting_review",
							reviewReason: "hook",
							pid: 12345,
						}),
						__home_terminal__: createTestTaskSessionSummary({
							taskId: "__home_terminal__",
							state: "running",
							pid: 23456,
						}),
					},
					expectedRevision: initial.revision,
				});

				const result = await pruneProjectSessionsForBoard(projectPath);

				expect(result).toMatchObject({
					beforeCount: 3,
					afterCount: 1,
					prunedCount: 2,
				});
				expect(result.prunedTaskIds.sort()).toEqual(["__home_terminal__", "deleted-task"].sort());
				expect(result.backupPath).toMatch(/sessions\.json\.pruned-/);
				if (!result.backupPath) {
					throw new Error("Expected sessions prune backup path.");
				}
				expect(existsSync(result.backupPath)).toBe(true);
				expect(readFileSync(result.backupPath, "utf8")).toContain("deleted-task");

				const loaded = await loadProjectState(projectPath);
				expect(loaded.revision).toBe(saved.revision);
				expect(loaded.board).toEqual(saved.board);
				expect(Object.keys(loaded.sessions)).toEqual(["task-1"]);
			} finally {
				cleanup();
			}
		});
	});

	it("lists and removes project index entries across multiple projects", async () => {
		await withTemporaryHome(async () => {
			const { path: sandboxRoot, cleanup } = createTempDir("quarterdeck-projects-");
			try {
				const projectAPath = join(sandboxRoot, "alpha");
				const projectBPath = join(sandboxRoot, "beta");
				mkdirSync(projectAPath, { recursive: true });
				mkdirSync(projectBPath, { recursive: true });
				initGitRepository(projectAPath);
				initGitRepository(projectBPath);

				const contextA = await loadProjectContext(projectAPath);
				const contextB = await loadProjectContext(projectBPath);

				const entries = await listProjectIndexEntries();
				expect(entries).toHaveLength(2);
				expect(entries.map((entry) => entry.projectId).sort()).toEqual(
					[contextA.projectId, contextB.projectId].sort(),
				);

				expect(await loadProjectScopeById(contextA.projectId)).toMatchObject({
					projectId: contextA.projectId,
					repoPath: contextA.repoPath,
					statePath: contextA.statePath,
				});
				expect(await loadProjectContextById(contextA.projectId)).not.toBeNull();
				expect(await removeProjectIndexEntry(contextA.projectId)).toBe(true);
				expect(await loadProjectScopeById(contextA.projectId)).toBeNull();
				expect(await loadProjectContextById(contextA.projectId)).toBeNull();
				expect(await removeProjectIndexEntry(contextA.projectId)).toBe(false);

				const entriesAfterRemoval = await listProjectIndexEntries();
				expect(entriesAfterRemoval).toHaveLength(1);
				expect(entriesAfterRemoval[0]?.projectId).toBe(contextB.projectId);
			} finally {
				cleanup();
			}
		});
	});

	it("caches repository git info and refreshes it after explicit invalidation", async () => {
		await withTemporaryHome(async () => {
			const { path: sandboxRoot, cleanup } = createTempDir("quarterdeck-project-git-info-cache-");
			try {
				const projectPath = join(sandboxRoot, "project-a");
				mkdirSync(projectPath, { recursive: true });
				initGitRepository(projectPath);
				writeFileSync(join(projectPath, "README.md"), "# Project A\n", "utf8");
				commitAll(projectPath, "initial commit");

				const initial = await loadProjectContext(projectPath);
				expect(initial.git.currentBranch).toBe("main");
				expect(initial.git.branches).toContain("main");

				runGitCommand(projectPath, ["branch", "feature/cache-test"]);

				const cached = await loadProjectContext(projectPath);
				expect(cached.git.branches).toEqual(initial.git.branches);

				invalidateGitRepositoryInfoCache(initial.repoPath);
				const refreshed = await loadProjectContext(projectPath);
				expect(refreshed.git.branches).toContain("feature/cache-test");
			} finally {
				invalidateGitRepositoryInfoCache();
				cleanup();
			}
		});
	});

	it("keeps all project index entries when projects are added concurrently", async () => {
		await withTemporaryHome(async () => {
			const { path: sandboxRoot, cleanup } = createTempDir("quarterdeck-projects-concurrent-");
			try {
				const projectAPath = join(sandboxRoot, "alpha");
				const projectBPath = join(sandboxRoot, "beta");
				mkdirSync(projectAPath, { recursive: true });
				mkdirSync(projectBPath, { recursive: true });
				initGitRepository(projectAPath);
				initGitRepository(projectBPath);

				const [contextA, contextB] = await Promise.all([
					loadProjectContext(projectAPath),
					loadProjectContext(projectBPath),
				]);

				const entries = await listProjectIndexEntries();
				expect(entries).toHaveLength(2);
				expect(entries.map((entry) => entry.projectId).sort()).toEqual(
					[contextA.projectId, contextB.projectId].sort(),
				);
			} finally {
				cleanup();
			}
		});
	});

	it("creates readable project ids from folder names with random suffix on collisions", async () => {
		await withTemporaryHome(async () => {
			const { path: sandboxRoot, cleanup } = createTempDir("quarterdeck-project-id-format-");
			try {
				const projectAPath = join(sandboxRoot, "one", "vscrui");
				const projectBPath = join(sandboxRoot, "two", "vscrui");
				const projectCPath = join(sandboxRoot, "three", "My Cool Repo");
				mkdirSync(projectAPath, { recursive: true });
				mkdirSync(projectBPath, { recursive: true });
				mkdirSync(projectCPath, { recursive: true });
				initGitRepository(projectAPath);
				initGitRepository(projectBPath);
				initGitRepository(projectCPath);

				const contextA = await loadProjectContext(projectAPath);
				const contextB = await loadProjectContext(projectBPath);
				const contextC = await loadProjectContext(projectCPath);

				expect(contextA.projectId).toBe("vscrui");
				expect(contextB.projectId).toMatch(/^vscrui-[a-z0-9]{4}$/);
				expect(contextB.projectId).not.toBe(contextA.projectId);
				expect(contextC.projectId).toBe("my-cool-repo");

				const contextAAgain = await loadProjectContext(projectAPath);
				expect(contextAAgain.projectId).toBe(contextA.projectId);
			} finally {
				cleanup();
			}
		});
	});

	it("can require an existing project without auto-creating project entries", async () => {
		await withTemporaryHome(async () => {
			const { path: sandboxRoot, cleanup } = createTempDir("quarterdeck-project-autocreate-");
			try {
				const projectPath = join(sandboxRoot, "gamma");
				mkdirSync(projectPath, { recursive: true });
				initGitRepository(projectPath);

				await expect(
					loadProjectContext(projectPath, {
						autoCreateIfMissing: false,
					}),
				).rejects.toThrow("is not added to Quarterdeck yet");

				const created = await loadProjectContext(projectPath);
				expect(created.repoPath).toBeTruthy();

				const existing = await loadProjectContext(projectPath, {
					autoCreateIfMissing: false,
				});
				expect(existing.projectId).toBe(created.projectId);
			} finally {
				cleanup();
			}
		});
	});

	it("fails loudly when persisted board data is malformed", async () => {
		await withTemporaryHome(async () => {
			const { path: sandboxRoot, cleanup } = createTempDir("quarterdeck-malformed-board-");
			try {
				const projectPath = join(sandboxRoot, "project-bad-board");
				mkdirSync(projectPath, { recursive: true });
				initGitRepository(projectPath);

				const context = await loadProjectContext(projectPath);
				mkdirSync(context.statePath, { recursive: true });
				writeFileSync(
					join(context.statePath, "board.json"),
					JSON.stringify(
						{
							columns: [
								{ id: "in_progress", title: "In Progress", cards: [] },
								{
									id: "review",
									title: "Review",
									cards: [
										{
											prompt: "Missing ID and baseRef",
											createdAt: Date.now(),
											updatedAt: Date.now(),
										},
									],
								},
								{ id: "trash", title: "Trash", cards: [] },
							],
						},
						null,
						2,
					),
					"utf8",
				);

				await expect(loadProjectState(projectPath)).rejects.toThrow("board.json");
				await expect(loadProjectState(projectPath)).rejects.toThrow(/id|baseRef/);
			} finally {
				cleanup();
			}
		});
	});

	it("loads legacy persisted startup mode fields without re-emitting them", async () => {
		await withTemporaryHome(async () => {
			const { path: sandboxRoot, cleanup } = createTempDir("quarterdeck-legacy-startup-mode-");
			try {
				const projectPath = join(sandboxRoot, "project-legacy-startup-mode");
				mkdirSync(projectPath, { recursive: true });
				initGitRepository(projectPath);

				const context = await loadProjectContext(projectPath);
				mkdirSync(context.statePath, { recursive: true });
				const legacyBoard = createBoard("Legacy task");
				const legacyCardField = ["start", "In", "Plan", "Mode"].join("");
				const legacySessionModeValue = ["pl", "an"].join("");
				writeFileSync(
					join(context.statePath, "board.json"),
					JSON.stringify(
						{
							...legacyBoard,
							columns: legacyBoard.columns.map((column) =>
								column.id === "review"
									? {
											...column,
											cards: column.cards.map((card) => ({
												...card,
												[legacyCardField]: true,
											})),
										}
									: column,
							),
						},
						null,
						2,
					),
					"utf8",
				);
				writeFileSync(
					join(context.statePath, "sessions.json"),
					JSON.stringify(
						{
							"task-1": {
								...createSessionSummary("task-1"),
								mode: legacySessionModeValue,
							},
						},
						null,
						2,
					),
					"utf8",
				);

				const state = await loadProjectState(projectPath);
				const card = state.board.columns.find((column) => column.id === "review")?.cards[0];
				expect(card?.prompt).toBe("Legacy task");
				expect(legacyCardField in (card as Record<string, unknown>)).toBe(false);
				const session = state.sessions["task-1"];
				expect(session?.state).toBe("idle");
				expect("mode" in (session as Record<string, unknown>)).toBe(false);
			} finally {
				cleanup();
			}
		});
	});

	it("migrates legacy session projectPath into sessionLaunchPath before saving sessions.json", async () => {
		await withTemporaryHome(async () => {
			const { path: sandboxRoot, cleanup } = createTempDir("quarterdeck-legacy-session-launch-path-");
			try {
				const projectPath = join(sandboxRoot, "project-legacy-session-launch-path");
				const legacyLaunchPath = join(sandboxRoot, "legacy-launch-path");
				mkdirSync(projectPath, { recursive: true });
				initGitRepository(projectPath);

				const context = await loadProjectContext(projectPath);
				mkdirSync(context.statePath, { recursive: true });
				const sessionsPath = join(context.statePath, "sessions.json");
				const legacySession = {
					...createSessionSummary("task-1"),
					projectPath: legacyLaunchPath,
				} as Record<string, unknown>;
				delete legacySession.sessionLaunchPath;
				writeFileSync(
					join(context.statePath, "board.json"),
					JSON.stringify(createBoard("Legacy launch path task"), null, 2),
					"utf8",
				);
				writeFileSync(
					sessionsPath,
					JSON.stringify(
						{
							"task-1": legacySession,
						},
						null,
						2,
					),
					"utf8",
				);

				const state = await loadProjectState(projectPath);
				expect(state.warnings).toBeUndefined();
				expect(state.sessions["task-1"]?.sessionLaunchPath).toBe(legacyLaunchPath);

				const repairedSessions = JSON.parse(readFileSync(sessionsPath, "utf8")) as Record<
					string,
					Record<string, unknown>
				>;
				expect(repairedSessions["task-1"]?.sessionLaunchPath).toBe(legacyLaunchPath);
				expect("projectPath" in (repairedSessions["task-1"] ?? {})).toBe(false);
			} finally {
				cleanup();
			}
		});
	});

	it("drops invalid session entries, backs up the original file, and repairs sessions.json", async () => {
		await withTemporaryHome(async () => {
			const { path: sandboxRoot, cleanup } = createTempDir("quarterdeck-malformed-sessions-");
			try {
				const projectPath = join(sandboxRoot, "project-bad-sessions");
				mkdirSync(projectPath, { recursive: true });
				initGitRepository(projectPath);

				const context = await loadProjectContext(projectPath);
				mkdirSync(context.statePath, { recursive: true });
				const sessionsPath = join(context.statePath, "sessions.json");
				writeFileSync(
					join(context.statePath, "board.json"),
					JSON.stringify(createBoard("Valid board"), null, 2),
					"utf8",
				);
				writeFileSync(
					sessionsPath,
					JSON.stringify(
						{
							"task-good": createSessionSummary("task-good"),
							"task-bad": {
								...createSessionSummary("task-bad"),
								state: "not-a-valid-state",
							},
						},
						null,
						2,
					),
					"utf8",
				);

				const state = await loadProjectState(projectPath);
				expect(Object.keys(state.sessions)).toEqual(["task-good"]);
				expect(state.warnings).toEqual([
					expect.objectContaining({
						kind: "sessions_corruption",
						droppedCount: 1,
					}),
				]);
				const backupPath = state.warnings?.[0]?.backupPath;
				expect(backupPath).toMatch(/sessions\.json\.corrupt-/);
				if (!backupPath) {
					throw new Error("Expected corrupt sessions backup path.");
				}
				expect(existsSync(backupPath)).toBe(true);
				expect(readFileSync(backupPath, "utf8")).toContain("not-a-valid-state");

				const repairedSessions = JSON.parse(readFileSync(sessionsPath, "utf8")) as Record<string, unknown>;
				expect(Object.keys(repairedSessions)).toEqual(["task-good"]);

				const loadedAgain = await loadProjectState(projectPath);
				expect(Object.keys(loadedAgain.sessions)).toEqual(["task-good"]);
				expect(loadedAgain.warnings).toEqual(state.warnings);
				const backupFiles = readdirSync(context.statePath).filter((entry) =>
					entry.startsWith("sessions.json.corrupt-"),
				);
				expect(backupFiles).toHaveLength(1);

				await saveProjectState(projectPath, {
					board: loadedAgain.board,
					sessions: loadedAgain.sessions,
					expectedRevision: loadedAgain.revision,
				});
				const loadedAfterSave = await loadProjectState(projectPath);
				expect(loadedAfterSave.warnings).toBeUndefined();
			} finally {
				cleanup();
			}
		});
	});

	it("still throws when sessions.json outer shape is invalid", async () => {
		await withTemporaryHome(async () => {
			const { path: sandboxRoot, cleanup } = createTempDir("quarterdeck-sessions-nonobject-");
			try {
				const projectPath = join(sandboxRoot, "project-non-object-sessions");
				mkdirSync(projectPath, { recursive: true });
				initGitRepository(projectPath);

				const context = await loadProjectContext(projectPath);
				mkdirSync(context.statePath, { recursive: true });
				writeFileSync(
					join(context.statePath, "board.json"),
					JSON.stringify(createBoard("Valid board"), null, 2),
					"utf8",
				);
				writeFileSync(join(context.statePath, "sessions.json"), JSON.stringify(["not", "an", "object"]), "utf8");

				await expect(loadProjectState(projectPath)).rejects.toThrow("sessions.json");
			} finally {
				cleanup();
			}
		});
	});

	it("fails loudly when persisted project index data is malformed", async () => {
		await withTemporaryHome(async () => {
			mkdirSync(getProjectsRootPath(), { recursive: true });
			writeFileSync(
				join(getProjectsRootPath(), "index.json"),
				JSON.stringify(
					{
						version: 1,
						entries: {
							"project-a": {
								projectId: "project-a",
							},
						},
						repoPathToId: {},
					},
					null,
					2,
				),
				"utf8",
			);

			await expect(listProjectIndexEntries()).rejects.toThrow("index.json");
			await expect(listProjectIndexEntries()).rejects.toThrow("repoPath");
		});
	});
});
