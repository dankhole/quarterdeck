import { mkdirSync, readFileSync, renameSync, symlinkSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";
import { createConversationReadService } from "../../src/conversation";
import { findCardInBoard, type RuntimeProjectBoardCommandBatchEnvelope, runtimeBoardDataSchema } from "../../src/core";
import { taskColorSeed } from "../../src/core/task-card-colors";
import { createTaskTitleService } from "../../src/server/task-title-service";
import {
	loadProjectContext,
	loadProjectState,
	loadSavedProjectStateById,
	ProjectBoardCommandIdentityConflictError,
	ProjectBoardCommandService,
	ProjectBoardLifecycleCommandRequiredError,
	ProjectStateConflictError,
	ProjectTaskLifecycleOperationStore,
	saveProjectState,
} from "../../src/state";
import * as projectStateIndex from "../../src/state/project-state-index";
import type { TaskTitleGenerationResult } from "../../src/title";
import { createReviewBoard } from "../utilities/board-factory";
import { initGitRepository } from "../utilities/git-env";
import { observeBaseRef } from "../utilities/task-metadata-observation";
import { createTestTaskSessionSummary } from "../utilities/task-session-factory";
import { createTempDir, withTemporaryHome } from "../utilities/temp-dir";

describe("ProjectBoardCommandService integration", { concurrent: false }, () => {
	it("never retargets a command, receipt or projection when an acquired owner's folder redirects to a peer", async () => {
		await withTemporaryHome(async () => {
			const root = process.env.HOME as string;
			const task = { taskId: "task", prompt: "Shared task ID", baseRef: "main", createdAt: 1 };
			const create = {
				commandId: "open:create",
				expectedRevision: 0,
				command: { kind: "create_task", columnId: "review", ...task },
			} as const;
			const seed = async (name: string) => {
				const path = join(root, name);
				mkdirSync(path);
				const { projectId, repoPath } = await loadProjectContext(path, { folderOnly: true });
				const scope = { projectId, projectPath: repoPath };
				const sessions = {
					task: createTestTaskSessionSummary({
						taskId: task.taskId,
						taskCreatedAt: task.createdAt,
						resumeSessionId: `${name}-chat`,
					}),
				};
				const service = new ProjectBoardCommandService({ getAuthoritativeSessions: () => sessions });
				const { state } = await service.execute(scope, create);
				return { scope, state };
			};
			const a = await seed("project-a");
			const b = await seed("project-b");
			expect(a.state.revision).toBe(b.state.revision);
			expect(a.state.sessions).not.toEqual(b.state.sessions);
			const { operation } = await new ProjectTaskLifecycleOperationStore().begin(a.scope, {
				kind: "create_and_start",
				operationId: "open",
				expectedRevision: 0,
				startedAt: 2,
				task,
			});
			const readSessionsUnderLock = vi.fn(() => ({
				task: { ...a.state.sessions.task, warningMessage: "New A session" },
			}));
			const publishAuthoritativeState = vi.fn();
			const service = new ProjectBoardCommandService({
				acquireSessionSource: vi
					.fn(async () => ({ readSessionsUnderLock }))
					.mockImplementationOnce(async () => {
						// A's manager and remembered path remain current. Only the directory changes.
						renameSync(a.scope.projectPath, join(root, "moved"));
						symlinkSync(
							b.scope.projectPath,
							a.scope.projectPath,
							process.platform === "win32" ? "junction" : "dir",
						);
						return { readSessionsUnderLock };
					}),
				publishAuthoritativeState,
			});
			await expect(
				service.execute(a.scope, {
					commandId: "edit-a",
					expectedRevision: a.state.revision,
					command: { kind: "patch_task", taskId: task.taskId, title: "A only", updatedAt: 3 },
				}),
			).rejects.toThrow("Project location changed");
			expect((await loadProjectContext(a.scope.projectPath)).projectId).toBe(b.scope.projectId);
			// Even identical valid receipts must not expose B's state or authorize lifecycle effects.
			for (const projectPath of [a.scope.projectPath, b.scope.projectPath]) {
				const target = { projectId: a.scope.projectId, projectPath };
				await expect(service.execute(target, create)).rejects.toThrow("Project location changed");
				await expect(service.replayLifecycleStep(target, create, operation, "create")).rejects.toThrow(
					"Project location changed",
				);
			}
			expect(readSessionsUnderLock).not.toHaveBeenCalled();
			expect(publishAuthoritativeState).not.toHaveBeenCalled();
			expect(await loadSavedProjectStateById(a.scope.projectId)).toEqual(a.state);
			expect(await loadSavedProjectStateById(b.scope.projectId)).toEqual(b.state);

			// By-ID writers must still drain to A without following the redirected folder.
			await service.reconcileRuntimeSessions(a.scope);
			await service.setGeneratedTaskTitle(a.scope, task.taskId, task.createdAt, "A only");
			await observeBaseRef(service, a.scope, task.taskId, "next");
			const saved = await loadSavedProjectStateById(a.scope.projectId);
			expect(saved?.sessions.task).toMatchObject({
				resumeSessionId: "project-a-chat",
				warningMessage: "New A session",
			});
			expect(saved && findCardInBoard(saved.board, task.taskId)).toMatchObject({ title: "A only", baseRef: "next" });
			expect(await loadSavedProjectStateById(b.scope.projectId)).toEqual(b.state);
		});
	});

	it("persists legacy color assignments before deleting a colliding older task", async () => {
		await withTemporaryHome(async () => {
			const { path: sandboxRoot, cleanup } = createTempDir("quarterdeck-legacy-colors-");
			try {
				const projectPath = join(sandboxRoot, "project");
				mkdirSync(projectPath, { recursive: true });
				initGitRepository(projectPath);
				const context = await loadProjectContext(projectPath);
				const initial = await loadProjectState(projectPath);
				// Find IDs with the same preferred color so removing the older card would
				// recolor the survivor if backfilled assignments were not persisted.
				const olderId = "legacy-0";
				const survivorId = Array.from({ length: 1000 }, (_, index) => `legacy-${index + 1}`).find(
					(id) => taskColorSeed(id) === taskColorSeed(olderId),
				);
				expect(survivorId).toBeDefined();
				if (!survivorId) throw new Error("Missing collision fixture");
				await saveProjectState(projectPath, {
					expectedRevision: initial.revision,
					sessions: {},
					board: {
						columns: [
							{
								id: "trash",
								title: "Trash",
								cards: [olderId, survivorId].map((id, index) => ({
									id,
									title: null,
									prompt: "Legacy task",
									baseRef: "main",
									createdAt: index + 1,
									updatedAt: index + 1,
								})),
							},
						],
					},
				});
				const before = await loadProjectState(projectPath);
				const color = findCardInBoard(before.board, survivorId)?.colorIndex;
				expect(color).toBeDefined();
				expect(color).not.toBe(taskColorSeed(survivorId));
				const service = new ProjectBoardCommandService({ getAuthoritativeSessions: () => ({}) });
				await service.execute(
					{ projectId: context.projectId, projectPath },
					{
						commandId: "delete-older",
						expectedRevision: before.revision,
						command: { kind: "delete_tasks", taskIds: [olderId] },
					},
				);
				const persisted = runtimeBoardDataSchema.parse(
					JSON.parse(readFileSync(join(context.statePath, "board.json"), "utf8")),
				);
				expect(findCardInBoard(persisted, survivorId)?.colorIndex).toBe(color);
				const reloaded = await loadProjectState(projectPath);
				expect(findCardInBoard(reloaded.board, survivorId)?.colorIndex).toBe(color);
				expect(findCardInBoard(reloaded.board, olderId)).toBeNull();
			} finally {
				cleanup();
			}
		});
	});
	it("persists a prepared command with no browser client or UI writer", async () => {
		await withTemporaryHome(async () => {
			const { path: sandboxRoot, cleanup } = createTempDir("quarterdeck-board-command-");
			try {
				const projectPath = join(sandboxRoot, "project-a");
				mkdirSync(projectPath, { recursive: true });
				initGitRepository(projectPath);

				const context = await loadProjectContext(projectPath);
				const initial = await loadProjectState(projectPath);
				const getAuthoritativeSessions = vi.fn(() => ({
					"task-a": createTestTaskSessionSummary({ taskId: "task-a", state: "idle" }),
					orphan: createTestTaskSessionSummary({ taskId: "orphan", state: "idle" }),
				}));
				const service = new ProjectBoardCommandService({ getAuthoritativeSessions });

				const result = await service.execute(
					{ projectId: context.projectId, projectPath },
					{
						commandId: "create-task-a",
						expectedRevision: initial.revision,
						command: {
							createdAt: 100,
							agentId: "codex",
							codexOptions: { model: "test-model", reasoningEffort: "high" },
							baseRef: "main",
							prompt: "Create without a browser",
							taskId: "task-a",
							columnId: "review",
							kind: "create_task",
						},
					},
				);

				expect(result.changed).toBe(true);
				expect(result.acceptedChange).toBe(true);
				expect(result.replayed).toBe(false);
				expect(result.state.revision).toBe(1);
				expect(result.state.board.columns.find((column) => column.id === "review")?.cards[0]).toMatchObject({
					id: "task-a",
					prompt: "Create without a browser",
					colorIndex: expect.any(Number),
					codexOptions: { model: "test-model", reasoningEffort: "high" },
					createdAt: 100,
					updatedAt: 100,
				});
				expect(Object.keys(result.state.sessions)).toEqual(["task-a"]);
				expect(getAuthoritativeSessions).toHaveBeenCalledOnce();
				const persistedMeta = readFileSync(join(context.statePath, "meta.json"), "utf8");
				expect(persistedMeta).toContain("create-task-a");
				expect(persistedMeta).not.toContain("Create without a browser");

				const loaded = await loadProjectState(projectPath);
				expect(loaded.revision).toBe(1);
				expect(loaded.board).toEqual(result.state.board);
				expect(Object.keys(loaded.sessions)).toEqual(["task-a"]);

				const restartedService = new ProjectBoardCommandService({ getAuthoritativeSessions });
				const replayed = await restartedService.execute(
					{ projectId: context.projectId, projectPath },
					{
						commandId: "create-task-a",
						expectedRevision: initial.revision,
						command: {
							kind: "create_task",
							columnId: "review",
							taskId: "task-a",
							prompt: "Create without a browser",
							baseRef: "main",
							agentId: "codex",
							codexOptions: { model: "test-model", reasoningEffort: "high" },
							createdAt: 100,
						},
					},
				);
				expect(replayed).toMatchObject({
					changed: false,
					acceptedChange: true,
					replayed: true,
					state: { revision: 1 },
				});

				const compatibilitySave = await saveProjectState(projectPath, {
					board: loaded.board,
					sessions: loaded.sessions,
					expectedRevision: loaded.revision,
				});
				const replayedAfterCompatibilitySave = await new ProjectBoardCommandService({
					getAuthoritativeSessions,
				}).execute(
					{ projectId: context.projectId, projectPath },
					{
						commandId: "create-task-a",
						expectedRevision: initial.revision,
						command: {
							kind: "create_task",
							columnId: "review",
							taskId: "task-a",
							prompt: "Create without a browser",
							baseRef: "main",
							agentId: "codex",
							codexOptions: { model: "test-model", reasoningEffort: "high" },
							createdAt: 100,
						},
					},
				);
				expect(replayedAfterCompatibilitySave).toMatchObject({
					changed: false,
					replayed: true,
					state: { revision: compatibilitySave.revision },
				});
			} finally {
				cleanup();
			}
		});
	});

	it("persists Pi model/thinking and fences changed thinking in replay receipts across a service restart", async () => {
		await withTemporaryHome(async () => {
			const { path: projectPath, cleanup } = createTempDir("quarterdeck-pi-model-");
			try {
				initGitRepository(projectPath);
				const context = await loadProjectContext(projectPath);
				const initial = await loadProjectState(projectPath);
				const envelope = {
					commandId: "create-pi-task",
					expectedRevision: initial.revision,
					command: {
						kind: "create_task" as const,
						columnId: "review" as const,
						taskId: "pi-task",
						agentId: "pi" as const,
						piOptions: { model: { provider: "alpha", id: "chosen-model" }, thinkingLevel: "off" as const },
						prompt: "Pi task",
						baseRef: "main",
						createdAt: 100,
					},
				};
				const scope = { projectId: context.projectId, projectPath };
				const service = new ProjectBoardCommandService({ getAuthoritativeSessions: () => ({}) });
				await service.execute(scope, envelope);
				const reloaded = await loadProjectState(projectPath);
				expect(findCardInBoard(reloaded.board, "pi-task")?.piOptions).toEqual(envelope.command.piOptions);
				const persisted = runtimeBoardDataSchema.parse(
					JSON.parse(readFileSync(join(context.statePath, "board.json"), "utf8")),
				);
				expect(findCardInBoard(persisted, "pi-task")?.piOptions).toEqual(envelope.command.piOptions);
				const restarted = new ProjectBoardCommandService({ getAuthoritativeSessions: () => ({}) });
				expect(await restarted.execute(scope, envelope)).toMatchObject({ replayed: true, changed: false });
				for (const thinkingLevel of [undefined, "high"] as const) {
					await expect(
						restarted.execute(scope, {
							...envelope,
							command: {
								...envelope.command,
								piOptions: { ...envelope.command.piOptions, thinkingLevel },
							},
						}),
					).rejects.toBeInstanceOf(ProjectBoardCommandIdentityConflictError);
				}
			} finally {
				cleanup();
			}
		});
	});

	it("persists task links and replays their receipts without restoring a replaced link", async () => {
		await withTemporaryHome(async () => {
			const { path: projectPath, cleanup } = createTempDir("quarterdeck-task-links-");
			try {
				initGitRepository(projectPath);
				const context = await loadProjectContext(projectPath);
				const initial = await loadProjectState(projectPath);
				const scope = { projectId: context.projectId, projectPath };
				const service = new ProjectBoardCommandService({ getAuthoritativeSessions: () => ({}) });
				const jiraLink = {
					linkId: "jira-first",
					url: "https://jira.example.test/browse/TEST-1",
					host: "jira.example.test",
					key: "TEST-1",
					linkedAt: 101,
				};
				const pullRequestLink = {
					linkId: "pr-first",
					url: "https://github.com/example/repo/pull/1",
					provider: "github" as const,
					host: "github.com",
					namespace: "example",
					repo: "repo",
					number: 1,
					linkedAt: 101,
				};
				const linkCommand = {
					kind: "set_task_links" as const,
					taskId: "linked-task",
					expectedTaskCreatedAt: 100,
					pullRequestLink: { expectedLinkId: null, value: pullRequestLink },
					jiraLink: { expectedLinkId: null, value: jiraLink },
					updatedAt: 101,
				};
				const create = {
					kind: "create_task" as const,
					columnId: "review" as const,
					taskId: linkCommand.taskId,
					prompt: "Task",
					baseRef: "main",
					createdAt: 100,
				};
				const add: RuntimeProjectBoardCommandBatchEnvelope = {
					commandId: "add-links",
					expectedRevision: initial.revision,
					commands: [create, linkCommand],
				};
				const linked = await service.executeClientBatch(scope, add);
				expect(findCardInBoard(linked.state.board, linkCommand.taskId)).toMatchObject({
					pullRequestLink,
					jiraLink,
				});

				const replacement = { ...pullRequestLink, linkId: "pr-second", linkedAt: 102 };
				const replaced = await service.executeClientBatch(scope, {
					commandId: "replace-link",
					expectedRevision: linked.state.revision,
					commands: [
						{
							kind: "set_task_links",
							taskId: linkCommand.taskId,
							pullRequestLink: { expectedLinkId: pullRequestLink.linkId, value: replacement },
							updatedAt: 102,
						},
					],
				});
				const reloaded = await loadProjectState(projectPath);
				expect(findCardInBoard(reloaded.board, linkCommand.taskId)).toMatchObject({
					pullRequestLink: replacement,
					jiraLink,
				});
				const restarted = new ProjectBoardCommandService({ getAuthoritativeSessions: () => ({}) });
				const replay = await restarted.executeClientBatch(scope, add);
				expect(replay).toMatchObject({
					replayed: true,
					changed: false,
					acceptedChange: true,
					state: { revision: replaced.state.revision },
				});
				expect(findCardInBoard(replay.state.board, linkCommand.taskId)).toMatchObject({
					pullRequestLink: replacement,
					jiraLink,
				});
				await expect(
					restarted.executeClientBatch(scope, {
						...add,
						commands: [create, { ...linkCommand, jiraLink: { expectedLinkId: null, value: null } }],
					}),
				).rejects.toBeInstanceOf(ProjectBoardCommandIdentityConflictError);
			} finally {
				cleanup();
			}
		});
	});

	it("serializes competing commands and rejects the stale expected revision", async () => {
		await withTemporaryHome(async () => {
			const { path: sandboxRoot, cleanup } = createTempDir("quarterdeck-board-command-race-");
			try {
				const projectPath = join(sandboxRoot, "project-a");
				mkdirSync(projectPath, { recursive: true });
				initGitRepository(projectPath);

				const initial = await loadProjectState(projectPath);
				const service = new ProjectBoardCommandService({ getAuthoritativeSessions: () => ({}) });
				const scope = { projectId: "project-a", projectPath };
				const results = await Promise.allSettled([
					service.execute(scope, {
						commandId: "create-task-a",
						expectedRevision: initial.revision,
						command: {
							kind: "create_task",
							columnId: "review",
							taskId: "task-a",
							prompt: "Task A",
							baseRef: "main",
							createdAt: 100,
						},
					}),
					service.execute(scope, {
						commandId: "create-task-b",
						expectedRevision: initial.revision,
						command: {
							kind: "create_task",
							columnId: "review",
							taskId: "task-b",
							prompt: "Task B",
							baseRef: "main",
							createdAt: 100,
						},
					}),
				]);

				const fulfilled = results.filter((result) => result.status === "fulfilled");
				const rejected = results.filter((result) => result.status === "rejected");
				expect(fulfilled).toHaveLength(1);
				expect(rejected).toHaveLength(1);
				expect(rejected[0]).toMatchObject({ reason: expect.any(ProjectStateConflictError) });

				const loaded = await loadProjectState(projectPath);
				expect(loaded.revision).toBe(1);
				expect(loaded.board.columns.find((column) => column.id === "review")?.cards).toHaveLength(1);
			} finally {
				cleanup();
			}
		});
	});

	it("validates sessions once before journal validation for changes and no-op receipts", async () => {
		await withTemporaryHome(async () => {
			const directory = createTempDir("quarterdeck-command-sessions-");
			const parse = vi.spyOn(projectStateIndex, "parseProjectStateSavePayload");
			try {
				const { projectId, repoPath: projectPath } = await loadProjectContext(directory.path, { folderOnly: true });
				const sessions = {
					kept: createTestTaskSessionSummary({ taskId: "kept", state: "idle", reviewReason: "error" }),
					orphan: createTestTaskSessionSummary({ taskId: "orphan" }),
				};
				const service = new ProjectBoardCommandService({ getAuthoritativeSessions: () => sessions });
				const commands = [
					{
						kind: "create_task",
						taskId: "kept",
						columnId: "review",
						prompt: "Task",
						baseRef: "main",
						createdAt: 1,
					},
					{ kind: "move_task", taskId: "missing", targetColumnId: "review", updatedAt: 2 },
				] as const;
				for (const [expectedRevision, command] of commands.entries()) {
					parse.mockClear();
					const result = await service.execute(
						{ projectId, projectPath },
						{ commandId: command.kind, expectedRevision, command },
					);
					const sessionParses = parse.mock.calls.filter(
						([payload]) => payload !== null && typeof payload === "object" && "sessions" in payload,
					);
					expect(sessionParses).toHaveLength(1);
					expect(result.changed).toBe(command.kind === "create_task");
					expect(result.state.sessions).toEqual({ kept: { ...sessions.kept, reviewReason: null } });
					expect((await loadProjectState(projectPath)).sessions).toEqual(result.state.sessions);
					expect(sessions.kept.reviewReason).toBe("error");
				}
			} finally {
				parse.mockRestore();
				directory.cleanup();
			}
		});
	});

	it("durably records a no-op command once", async () => {
		await withTemporaryHome(async () => {
			const { path: sandboxRoot, cleanup } = createTempDir("quarterdeck-board-command-noop-");
			try {
				const projectPath = join(sandboxRoot, "project-a");
				mkdirSync(projectPath, { recursive: true });
				initGitRepository(projectPath);

				const initial = await loadProjectState(projectPath);
				const service = new ProjectBoardCommandService({ getAuthoritativeSessions: () => ({}) });
				const result = await service.execute(
					{ projectId: "project-a", projectPath },
					{
						commandId: "move-missing-task",
						expectedRevision: initial.revision,
						command: {
							kind: "move_task",
							taskId: "missing",
							targetColumnId: "review",
							updatedAt: 100,
						},
					},
				);

				expect(result.changed).toBe(false);
				expect(result.acceptedChange).toBe(false);
				expect(result.replayed).toBe(false);
				expect(result.state.revision).toBe(initial.revision + 1);

				const replayed = await new ProjectBoardCommandService({
					getAuthoritativeSessions: () => ({}),
				}).execute(
					{ projectId: "project-a", projectPath },
					{
						commandId: "move-missing-task",
						expectedRevision: initial.revision,
						command: {
							kind: "move_task",
							taskId: "missing",
							targetColumnId: "review",
							updatedAt: 100,
						},
					},
				);
				expect(replayed.replayed).toBe(true);
				expect(replayed.acceptedChange).toBe(false);
				expect(replayed.state.revision).toBe(initial.revision + 1);
			} finally {
				cleanup();
			}
		});
	});

	it("replays an accepted command when authoritative publication fails after commit", async () => {
		await withTemporaryHome(async () => {
			const { path: sandboxRoot, cleanup } = createTempDir("quarterdeck-board-command-publish-");
			try {
				const projectPath = join(sandboxRoot, "project-a");
				mkdirSync(projectPath, { recursive: true });
				initGitRepository(projectPath);

				const context = await loadProjectContext(projectPath);
				const initial = await loadProjectState(projectPath);
				const scope = { projectId: context.projectId, projectPath };
				const input = {
					commandId: "create-before-publish-failure",
					expectedRevision: initial.revision,
					command: {
						kind: "create_task" as const,
						columnId: "review" as const,
						taskId: "task-a",
						prompt: "Persist before publish",
						baseRef: "main",
						createdAt: 100,
					},
				};
				const publishAuthoritativeState = vi
					.fn(async () => {})
					.mockRejectedValueOnce(new Error("publisher unavailable"))
					.mockResolvedValue(undefined);
				const service = new ProjectBoardCommandService({
					getAuthoritativeSessions: () => ({}),
					publishAuthoritativeState,
				});

				const first = await service.execute(scope, input);
				expect(first).toMatchObject({
					changed: true,
					acceptedChange: true,
					replayed: false,
					state: { revision: initial.revision + 1 },
				});
				const committed = await loadProjectState(projectPath);
				expect(committed.revision).toBe(initial.revision + 1);
				expect(
					committed.board.columns.flatMap((column) => column.cards).find((card) => card.id === "task-a")?.prompt,
				).toBe("Persist before publish");

				const replayed = await new ProjectBoardCommandService({
					getAuthoritativeSessions: () => ({}),
					publishAuthoritativeState,
				}).execute(scope, input);
				expect(replayed).toMatchObject({
					changed: false,
					acceptedChange: true,
					replayed: true,
					state: { revision: initial.revision + 1 },
				});
				expect(publishAuthoritativeState).toHaveBeenCalledTimes(2);
			} finally {
				cleanup();
			}
		});
	});

	it("requests publication without awaiting it on command and runtime projection paths", async () => {
		await withTemporaryHome(async () => {
			const { path: sandboxRoot, cleanup } = createTempDir("quarterdeck-board-command-publish-async-");
			try {
				const projectPath = join(sandboxRoot, "project-a");
				mkdirSync(projectPath, { recursive: true });
				initGitRepository(projectPath);

				const context = await loadProjectContext(projectPath);
				const initial = await loadProjectState(projectPath);
				const scope = { projectId: context.projectId, projectPath };
				const order: string[] = [];
				// Publication that never settles would hang every caller if it were awaited.
				const publishAuthoritativeState = vi.fn((_scope: unknown, result: { state: { revision: number } }) => {
					order.push(`publish:${result.state.revision}`);
					return new Promise<void>(() => {});
				});
				const service = new ProjectBoardCommandService({
					getAuthoritativeSessions: () => ({}),
					publishAuthoritativeState,
				});
				service.subscribeToPostCommitEffects((event) => {
					order.push(`post-commit:${event.revision}`);
				});

				const created = await service.execute(scope, {
					commandId: "create-without-awaiting-publication",
					expectedRevision: initial.revision,
					command: {
						kind: "create_task",
						columnId: "review",
						taskId: "task-a",
						prompt: "Publish asynchronously",
						baseRef: "main",
						createdAt: 100,
					},
				});
				expect(created.acceptedChange).toBe(true);
				expect(order).toEqual([`publish:${created.state.revision}`, `post-commit:${created.state.revision}`]);

				const projected = await observeBaseRef(service, scope, "task-a", "feature");
				expect(projected.changed).toBe(true);
				expect(publishAuthoritativeState).toHaveBeenCalledTimes(2);
				expect(publishAuthoritativeState).toHaveBeenLastCalledWith(scope, projected);

				const throwingService = new ProjectBoardCommandService({
					getAuthoritativeSessions: () => ({}),
					publishAuthoritativeState: () => {
						throw new Error("synchronous publisher failure");
					},
				});
				await expect(observeBaseRef(throwingService, scope, "task-a", "main")).resolves.toMatchObject({
					changed: true,
				});
			} finally {
				cleanup();
			}
		});
	});

	it("rejects reusing a command ID with different content", async () => {
		await withTemporaryHome(async () => {
			const { path: sandboxRoot, cleanup } = createTempDir("quarterdeck-board-command-identity-");
			try {
				const projectPath = join(sandboxRoot, "project-a");
				mkdirSync(projectPath, { recursive: true });
				initGitRepository(projectPath);

				const initial = await loadProjectState(projectPath);
				const service = new ProjectBoardCommandService({ getAuthoritativeSessions: () => ({}) });
				const scope = { projectId: "project-a", projectPath };
				await service.execute(scope, {
					commandId: "create-task",
					expectedRevision: initial.revision,
					command: {
						kind: "create_task",
						columnId: "review",
						taskId: "task-a",
						prompt: "Task A",
						baseRef: "main",
						createdAt: 100,
					},
				});

				await expect(
					new ProjectBoardCommandService({ getAuthoritativeSessions: () => ({}) }).execute(scope, {
						commandId: "create-task",
						expectedRevision: initial.revision,
						command: {
							kind: "create_task",
							columnId: "review",
							taskId: "task-b",
							prompt: "Different task",
							baseRef: "main",
							createdAt: 101,
						},
					}),
				).rejects.toBeInstanceOf(ProjectBoardCommandIdentityConflictError);
			} finally {
				cleanup();
			}
		});
	});

	it("persists runtime session projection and later session-only updates without a browser", async () => {
		await withTemporaryHome(async () => {
			const { path: sandboxRoot, cleanup } = createTempDir("quarterdeck-runtime-projection-");
			try {
				const projectPath = join(sandboxRoot, "project-a");
				mkdirSync(projectPath, { recursive: true });
				initGitRepository(projectPath);
				const context = await loadProjectContext(projectPath);
				const initial = await loadProjectState(projectPath);
				let summary = createTestTaskSessionSummary({
					taskId: "task-a",
					state: "running",
					sessionLaunchPath: join(sandboxRoot, "task-a-worktree"),
					updatedAt: 200,
				});
				const publishAuthoritativeState = vi.fn(async () => {});
				const service = new ProjectBoardCommandService({
					getAuthoritativeSessions: () => ({ "task-a": summary }),
					publishAuthoritativeState,
				});
				const scope = { projectId: context.projectId, projectPath };
				const created = await service.executeBatch(scope, {
					commandId: "create-and-move",
					expectedRevision: initial.revision,
					commands: [
						{
							kind: "create_task",
							columnId: "review",
							taskId: "task-a",
							prompt: "Run without a browser",
							baseRef: "main",
							createdAt: 100,
						},
						{
							kind: "move_task",
							taskId: "task-a",
							sourceColumnId: "review",
							targetColumnId: "in_progress",
							updatedAt: 200,
						},
					],
				});

				summary = { ...summary, state: "awaiting_review", reviewReason: "hook", updatedAt: 300 };
				const projected = await service.reconcileRuntimeSessions(scope);
				expect(projected.changed).toBe(true);
				expect(projected.state.revision).toBe(created.state.revision + 1);
				expect(projected.state.board.columns.find((column) => column.id === "review")?.cards[0]).toMatchObject({
					id: "task-a",
					workingDirectory: summary.sessionLaunchPath,
					useWorktree: true,
				});

				summary = { ...summary, warningMessage: "New warning", updatedAt: 400 };
				const sessionOnly = await service.reconcileRuntimeSessions(scope);
				expect(sessionOnly.changed).toBe(false);
				expect(sessionOnly.state.revision).toBe(projected.state.revision);
				const reloaded = await loadProjectState(projectPath);
				expect(reloaded.sessions["task-a"]?.warningMessage).toBe("New warning");
				expect(publishAuthoritativeState).toHaveBeenCalledTimes(2);
			} finally {
				cleanup();
			}
		});
	});

	it("emits untitled-task effects only from accepted create commits and replays them for recovery", async () => {
		await withTemporaryHome(async () => {
			const { path: sandboxRoot, cleanup } = createTempDir("quarterdeck-board-post-commit-");
			try {
				const projectPath = join(sandboxRoot, "project-a");
				mkdirSync(projectPath, { recursive: true });
				initGitRepository(projectPath);
				const context = await loadProjectContext(projectPath);
				const initial = await loadProjectState(projectPath);
				const scope = { projectId: context.projectId, projectPath };
				const service = new ProjectBoardCommandService({ getAuthoritativeSessions: () => ({}) });
				const listener = vi.fn();
				service.subscribeToPostCommitEffects(listener);
				const input = {
					commandId: "create-title-candidates",
					expectedRevision: initial.revision,
					commands: [
						{
							kind: "create_task" as const,
							columnId: "review" as const,
							taskId: "untitled",
							agentId: "codex" as const,
							prompt: "Generate a title",
							baseRef: "main",
							createdAt: 100,
						},
						{
							kind: "create_task" as const,
							columnId: "review" as const,
							taskId: "already-titled",
							title: "Existing title",
							prompt: "Keep this title",
							baseRef: "main",
							createdAt: 101,
						},
					],
				};

				const created = await service.executeBatch(scope, input);
				expect(listener).toHaveBeenCalledWith({
					scope,
					commandId: input.commandId,
					revision: created.state.revision,
					replayed: false,
					effects: [
						{
							type: "untitled_task_created",
							task: { taskId: "untitled", prompt: "Generate a title", createdAt: 100, agentId: "codex" },
						},
					],
				});

				await service.executeBatch(scope, input);
				expect(listener).toHaveBeenLastCalledWith(
					expect.objectContaining({
						replayed: true,
						effects: [expect.objectContaining({ type: "untitled_task_created" })],
					}),
				);
				expect(listener).toHaveBeenCalledTimes(2);
			} finally {
				cleanup();
			}
		});
	});

	it("persists generated titles under the runtime lock without overwriting a manual title or replacement task", async () => {
		await withTemporaryHome(async () => {
			const { path: sandboxRoot, cleanup } = createTempDir("quarterdeck-runtime-title-");
			try {
				const projectPath = join(sandboxRoot, "project-a");
				mkdirSync(projectPath, { recursive: true });
				initGitRepository(projectPath);
				const context = await loadProjectContext(projectPath);
				const initial = await loadProjectState(projectPath);
				const publishAuthoritativeState = vi.fn(async () => {});
				const service = new ProjectBoardCommandService({
					getAuthoritativeSessions: () => ({}),
					publishAuthoritativeState,
				});
				const scope = { projectId: context.projectId, projectPath };
				const created = await service.execute(scope, {
					commandId: "create-untitled-task",
					expectedRevision: initial.revision,
					command: {
						kind: "create_task",
						columnId: "review",
						taskId: "task-a",
						prompt: "Title me",
						baseRef: "main",
						createdAt: 100,
					},
				});
				const replacementMismatch = await service.setGeneratedTaskTitle(
					scope,
					"task-a",
					99,
					"Wrong task title",
					150,
				);
				expect(replacementMismatch.changed).toBe(false);
				expect(replacementMismatch.state.revision).toBe(created.state.revision);

				const generated = await service.setGeneratedTaskTitle(scope, "task-a", 100, "Generated", 200);
				expect(generated).toMatchObject({ changed: true, acceptedChange: true });
				expect(
					generated.state.board.columns.flatMap((column) => column.cards).find((card) => card.id === "task-a")
						?.title,
				).toBe("Generated");

				const manual = await service.execute(scope, {
					commandId: "manual-title",
					expectedRevision: generated.state.revision,
					command: {
						kind: "patch_task",
						taskId: "task-a",
						title: "Manual",
						updatedAt: 300,
					},
				});
				const staleGenerator = await service.setGeneratedTaskTitle(scope, "task-a", 100, "Late generated", 400);

				expect(staleGenerator.changed).toBe(false);
				expect(staleGenerator.state.revision).toBe(manual.state.revision);
				expect(
					staleGenerator.state.board.columns.flatMap((column) => column.cards).find((card) => card.id === "task-a")
						?.title,
				).toBe("Manual");
				expect(manual.state.revision).toBe(created.state.revision + 2);
				expect(publishAuthoritativeState).toHaveBeenCalledTimes(3);
			} finally {
				cleanup();
			}
		});
	});

	it("rejects a regenerated title after a same-wording manual rename of a legacy card", async () => {
		await withTemporaryHome(async () => {
			const { path: projectPath, cleanup } = createTempDir("quarterdeck-legacy-rename-");
			try {
				initGitRepository(projectPath);
				const context = await loadProjectContext(projectPath);
				const scope = { projectId: context.projectId, projectPath };
				const board = createReviewBoard("task-a", "Review task transfers");
				const card = findCardInBoard(board, "task-a");
				if (!card) throw new Error("Missing test card");
				const title = "Task Transfers";
				card.title = title;
				await saveProjectState(projectPath, { board, sessions: {} });
				const before = await loadProjectState(projectPath);
				expect(findCardInBoard(before.board, "task-a")?.titleAutoGenerated).toBeUndefined();
				const boardCommands = new ProjectBoardCommandService({ getAuthoritativeSessions: () => ({}) });
				let resolveModel!: (result: TaskTitleGenerationResult) => void;
				const model = new Promise<TaskTitleGenerationResult>((resolve) => {
					resolveModel = resolve;
				});
				const generateTitle = vi.fn(() => model);
				const publishTitleUpdated = vi.fn();
				const regeneration = createTaskTitleService({
					boardCommands,
					conversationReads: createConversationReadService({ sessions: { resolveTaskSession: async () => null } }),
					loadBoard: async () => (await loadProjectState(projectPath)).board,
					getSessionReader: async () => () => null,
					publishTitleUpdated,
					generateTitle,
				});
				const pending = regeneration.regenerate(scope, "task-a");
				await vi.waitFor(() => expect(generateTitle).toHaveBeenCalledOnce());
				const manual = await boardCommands.execute(scope, {
					commandId: "manual-legacy-same-title",
					expectedRevision: before.revision,
					command: { kind: "patch_task", taskId: "task-a", title, updatedAt: card.updatedAt + 1 },
				});
				expect(manual.changed).toBe(true);
				resolveModel({ title: "Overdue Task Transfers" });
				await expect(pending).resolves.toEqual({ ok: false, title: null });
				const after = await loadProjectState(projectPath);
				expect(after.revision).toBe(manual.state.revision);
				expect(findCardInBoard(after.board, "task-a")).toMatchObject({ title, titleAutoGenerated: false });
				expect(publishTitleUpdated).not.toHaveBeenCalled();
			} finally {
				cleanup();
			}
		});
	});

	it.each([undefined, false])("keeps title provenance (%s) and rejects stale refreshes", async (provenance) => {
		const initialTitle = provenance === undefined ? "  Opening request  " : "Opening request";
		const expectedAutoGenerated = provenance ?? null;
		await withTemporaryHome(async () => {
			const { path: sandboxRoot, cleanup } = createTempDir("quarterdeck-title-provenance-");
			try {
				const projectPath = join(sandboxRoot, "project-a");
				mkdirSync(projectPath, { recursive: true });
				initGitRepository(projectPath);
				const context = await loadProjectContext(projectPath);
				const initial = await loadProjectState(projectPath);
				const scope = { projectId: context.projectId, projectPath };
				const service = new ProjectBoardCommandService({ getAuthoritativeSessions: () => ({}) });
				await saveProjectState(projectPath, {
					expectedRevision: initial.revision,
					sessions: {},
					board: {
						columns: [
							{
								id: "review",
								title: "Review",
								cards: [
									{
										id: "task-a",
										title: initialTitle,
										titleAutoGenerated: provenance,
										prompt: "Thread evolves",
										baseRef: "main",
										createdAt: 100,
										updatedAt: 100,
									},
								],
							},
							{ id: "trash", title: "Trash", cards: [] },
						],
					},
				});
				const created = await loadProjectState(projectPath);
				const mismatchedProvenance = await service.setGeneratedTaskTitle(
					scope,
					"task-a",
					100,
					"Broader objective",
					200,
					{
						expectedTitle: initialTitle,
						expectedAutoGenerated: true,
					},
				);
				expect(mismatchedProvenance.changed).toBe(false);
				expect(mismatchedProvenance.state.revision).toBe(created.revision);

				const isCurrent = vi.fn(() => true);
				const sameTitle = await service.setGeneratedTaskTitle(scope, "task-a", 100, "Opening request", 200, {
					expectedTitle: initialTitle,
					expectedAutoGenerated,
					isCurrent,
				});
				expect(isCurrent).toHaveBeenCalledOnce();
				expect(sameTitle).toMatchObject({
					changed: false,
					acceptedChange: false,
					state: { revision: created.revision },
				});
				const reloaded = await loadProjectState(projectPath);
				const unchanged = findCardInBoard(reloaded.board, "task-a");
				expect(reloaded.revision).toBe(created.revision);
				expect(unchanged).toMatchObject({ title: initialTitle, updatedAt: 100 });
				expect(unchanged?.titleAutoGenerated).toBe(provenance);

				const superseded = await service.setGeneratedTaskTitle(scope, "task-a", 100, "Outdated direction", 300, {
					expectedTitle: initialTitle,
					expectedAutoGenerated,
					isCurrent: () => false,
				});
				expect(superseded.changed).toBe(false);

				const refreshed = await service.setGeneratedTaskTitle(scope, "task-a", 100, "Broader objective", 300, {
					expectedTitle: initialTitle,
					expectedAutoGenerated,
				});
				expect(refreshed.changed).toBe(true);
				expect(findCardInBoard(refreshed.state.board, "task-a")).toMatchObject({
					title: "Broader objective",
					titleAutoGenerated: true,
				});
				const sameGenerated = await service.setGeneratedTaskTitle(scope, "task-a", 100, "Broader objective", 400, {
					expectedTitle: "Broader objective",
					expectedAutoGenerated: true,
				});
				expect(sameGenerated.changed).toBe(false);
				expect(sameGenerated.state.revision).toBe(refreshed.state.revision);

				// Delay an already-started refresh until a same-wording manual rename has committed.
				let release: () => void = () => {};
				const waiting = new Promise<void>((resolve) => {
					release = resolve;
				});
				const delayedService = new ProjectBoardCommandService({
					acquireSessionSource: async () => {
						await waiting;
						return { readSessionsUnderLock: () => ({}) };
					},
				});
				const pending = delayedService.setGeneratedTaskTitle(scope, "task-a", 100, "Late title", 500, {
					expectedTitle: "Broader objective",
					expectedAutoGenerated: true,
				});
				const manual = await service.execute(scope, {
					commandId: "manual-same-title",
					expectedRevision: refreshed.state.revision,
					command: { kind: "patch_task", taskId: "task-a", title: "Broader objective", updatedAt: 400 },
				});
				release();
				const stale = await pending;
				expect(stale.changed).toBe(false);
				expect(stale.state.revision).toBe(manual.state.revision);
				expect(findCardInBoard((await loadProjectState(projectPath)).board, "task-a")).toMatchObject({
					title: "Broader objective",
					titleAutoGenerated: false,
				});
				const cleared = await service.execute(scope, {
					commandId: "manual-clear-title",
					expectedRevision: manual.state.revision,
					command: { kind: "patch_task", taskId: "task-a", title: null, updatedAt: 600 },
				});
				const lateInitial = await service.setGeneratedTaskTitle(scope, "task-a", 100, "Initial title", 700);
				expect(lateInitial.changed).toBe(false);
				expect(lateInitial.state.revision).toBe(cleared.state.revision);
				const regenerated = await service.setGeneratedTaskTitle(scope, "task-a", 100, "Restored title", 800, {
					expectedTitle: null,
					expectedAutoGenerated: false,
				});
				const trashed = await service.execute(scope, {
					commandId: "trash-before-refresh",
					expectedRevision: regenerated.state.revision,
					command: { kind: "move_task", taskId: "task-a", targetColumnId: "trash", updatedAt: 900 },
				});
				expect(trashed.changed).toBe(true);
				const afterTrash = await service.setGeneratedTaskTitle(scope, "task-a", 100, "Late refresh", 1000, {
					expectedTitle: "Restored title",
					expectedAutoGenerated: true,
					isCurrent: (lockedBoard) =>
						!lockedBoard.columns.some(
							(column) => column.id === "trash" && column.cards.some((card) => card.id === "task-a"),
						),
				});
				expect(afterTrash.changed).toBe(false);
				expect(afterTrash.state.revision).toBe(trashed.state.revision);
			} finally {
				cleanup();
			}
		});
	});

	it("rejects lifecycle-managed transitions at the generic client boundary", async () => {
		await withTemporaryHome(async () => {
			const { path: sandboxRoot, cleanup } = createTempDir("quarterdeck-board-client-boundary-");
			try {
				const projectPath = join(sandboxRoot, "project-a");
				mkdirSync(projectPath, { recursive: true });
				initGitRepository(projectPath);
				const context = await loadProjectContext(projectPath);
				const initial = await loadProjectState(projectPath);
				const scope = { projectId: context.projectId, projectPath };
				const service = new ProjectBoardCommandService({ getAuthoritativeSessions: () => ({}) });
				const created = await service.executeClientBatch(scope, {
					commandId: "client-create",
					expectedRevision: initial.revision,
					commands: [
						{
							kind: "create_task",
							columnId: "review",
							taskId: "task-a",
							prompt: "Safe generic edit",
							baseRef: "main",
							createdAt: 100,
						},
					],
				});

				await expect(
					service.executeClientBatch(scope, {
						commandId: "client-managed-create-and-place",
						expectedRevision: created.state.revision,
						commands: [
							{
								kind: "create_task",
								columnId: "in_progress",
								taskId: "task-b",
								prompt: "Bypass lifecycle",
								baseRef: "main",
								createdAt: 200,
							},
						],
					}),
				).rejects.toBeInstanceOf(ProjectBoardLifecycleCommandRequiredError);
				await expect(
					service.executeClientBatch(scope, {
						commandId: "client-managed-start",
						expectedRevision: created.state.revision,
						commands: [
							{
								kind: "move_task",
								taskId: "task-a",
								sourceColumnId: "review",
								targetColumnId: "in_progress",
								updatedAt: 200,
							},
						],
					}),
				).rejects.toBeInstanceOf(ProjectBoardLifecycleCommandRequiredError);
				await expect(
					service.executeClientBatch(scope, {
						commandId: "client-start-without-source",
						expectedRevision: created.state.revision,
						commands: [{ kind: "move_task", taskId: "task-a", targetColumnId: "in_progress", updatedAt: 200 }],
					}),
				).rejects.toBeInstanceOf(ProjectBoardLifecycleCommandRequiredError);
				await expect(
					service.executeClientBatch(scope, {
						commandId: "client-managed-delete",
						expectedRevision: created.state.revision,
						commands: [{ kind: "delete_tasks", taskIds: ["task-a"] }],
					}),
				).rejects.toBeInstanceOf(ProjectBoardLifecycleCommandRequiredError);

				const loaded = await loadProjectState(projectPath);
				expect(loaded.revision).toBe(created.state.revision);
				expect(loaded.board.columns.find((column) => column.id === "review")?.cards[0]?.id).toBe("task-a");
			} finally {
				cleanup();
			}
		});
	});
});
