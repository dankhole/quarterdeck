import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { beforeEach, describe, expect, it, vi } from "vitest";

import type {
	RuntimeTaskLifecycleCommand,
	RuntimeTaskSessionStartRequest,
	RuntimeTaskSessionSummary,
	RuntimeWorktreeEnsureResponse,
} from "../../src/core";
import { findCardInBoard, getRuntimeDetailTerminalTaskId, getTaskColumnId } from "../../src/core";
import { lockedFileSystem } from "../../src/fs/locked-file-system";
import { ProjectTaskLifecycleService, type ProjectTaskLifecycleServiceDependencies } from "../../src/server";
import { assertLifecycleTaskSessionStart } from "../../src/server/task-session-start-service";
import {
	fingerprintTaskLifecycleCommand,
	loadProjectContext,
	loadProjectState,
	ProjectBoardCommandService,
	ProjectTaskLifecycleOperationStore,
} from "../../src/state";
import { getProjectLifecycleOperationsPath } from "../../src/state/project-state-utils";
import type * as TaskWorktreeLifecycle from "../../src/workdir/task-worktree-lifecycle";
import { archiveTaskWorktreeForTrash } from "../../src/workdir/task-worktree-lifecycle";
import { completeTaskWorktreeTrashRestore } from "../../src/workdir/task-worktree-trash-branch";
import { initGitRepository } from "../utilities/git-env";
import { observeBaseRef } from "../utilities/task-metadata-observation";
import { createTestTaskSessionSummary } from "../utilities/task-session-factory";
import { createTempDir, withTemporaryHome } from "../utilities/temp-dir";

// This suite exercises durable board/lifecycle orchestration. Worktree filesystem
// behavior has separate integration coverage; the fixtures here intentionally have no commits.
vi.mock("../../src/workdir/task-worktree-lifecycle", async (importOriginal) => ({
	...(await importOriginal<typeof TaskWorktreeLifecycle>()),
	archiveTaskWorktreeForTrash: vi.fn(async () => ({ ok: true as const, removed: false })),
	ensureTaskWorktreeIfDoesntExist: async (options: {
		cwd: string;
		taskId: string;
		baseRef: string;
		branch?: string | null;
	}) => ({
		ok: true,
		path: join(options.cwd, options.taskId),
		baseRef: options.baseRef,
		baseCommit: "abc123",
		branch: options.branch ?? null,
	}),
}));

vi.mock("../../src/workdir/task-worktree-trash-branch", () => ({
	completeTaskWorktreeTrashRestore: vi.fn(async () => {}),
	restoreTaskWorktreeBranchFromTrash: vi.fn(async () => undefined),
}));

const TASK_SPEC = {
	taskId: "task-a",
	title: null,
	prompt: "Create and start without a browser",
	baseRef: "main",
	agentId: "codex" as const,
	useWorktree: true,
	branch: "feature/task-a",
	createdAt: 100,
};

type CreateAndStartCommand = Extract<RuntimeTaskLifecycleCommand, { kind: "create_and_start" }>;
type CreateAndStartInput = Omit<CreateAndStartCommand, "kind" | "operationId"> & { commandId: string };

async function executeCreateAndStart(
	lifecycle: ProjectTaskLifecycleService,
	scope: { projectId: string; projectPath: string },
	input: CreateAndStartInput,
) {
	const { commandId, ...command } = input;
	return await lifecycle.execute(scope, {
		kind: "create_and_start",
		operationId: commandId,
		...command,
	});
}

function createDeferred(): { promise: Promise<void>; resolve: () => void } {
	let resolvePromise: (() => void) | undefined;
	const promise = new Promise<void>((resolve) => {
		resolvePromise = resolve;
	});
	if (!resolvePromise) {
		throw new Error("Deferred promise resolver was not initialized.");
	}
	return { promise, resolve: resolvePromise };
}

async function createBoardStepFixture(projectPath: string, columnId: "in_progress" | "review" | "trash") {
	const context = await loadProjectContext(projectPath, { folderOnly: true });
	const scope = { projectId: context.projectId, projectPath: context.repoPath };
	const identity = { taskId: TASK_SPEC.taskId, taskCreatedAt: TASK_SPEC.createdAt };
	const boardCommands = new ProjectBoardCommandService({ getAuthoritativeSessions: () => ({}) });
	const seed = await boardCommands.execute(scope, {
		commandId: "seed",
		expectedRevision: 0,
		command: { ...TASK_SPEC, kind: "create_task", columnId },
	});
	const intent = { ...identity, expectedRevision: seed.state.revision, operationId: "interrupted" };
	const trash = { ...intent, kind: "trash", sourceColumnId: "review" } as const;
	const stopped = { summary: null, requestedSessionInstanceId: null, didExit: true, outcome: "exited" } as const;
	const dependencies = {
		boardCommands,
		operationStore: new ProjectTaskLifecycleOperationStore(),
		startTaskSession: vi.fn(),
		stopTaskSession: vi.fn<NonNullable<ProjectTaskLifecycleServiceDependencies["stopTaskSession"]>>(
			async () => stopped,
		),
		stopTaskWorkspaceTerminals: vi.fn(async () => stopped),
		getTaskSessionSummary: vi.fn<() => RuntimeTaskSessionSummary | null>(() => null),
		loadState: vi.fn(() => loadProjectState(scope.projectPath)),
		purgeTaskWorkspace: vi.fn(async () => ({ ok: true as const, removed: true })),
		onTaskDeleted: vi.fn(async () => {}),
	};
	const write = lockedFileSystem.writeJsonFileAtomic.bind(lockedFileSystem);
	const writer = vi.spyOn(lockedFileSystem, "writeJsonFileAtomic");
	const interrupt = (file: string, count = 1, skip = 0) => {
		const failures = vi.fn(() => {
			throw new Error(`Interrupted ${file}`);
		});
		writer.mockImplementation(async (path, payload, options) => {
			if (path === join(context.statePath, file) && skip-- <= 0 && count-- > 0) failures();
			await write(path, payload, options);
		});
		return failures;
	};
	return {
		...dependencies,
		scope,
		intent,
		trash,
		interrupt,
		statePath: context.statePath,
		lifecycle: new ProjectTaskLifecycleService(dependencies),
		restart: () =>
			new ProjectTaskLifecycleService({ ...dependencies, operationStore: new ProjectTaskLifecycleOperationStore() }),
		dispose: () => writer.mockRestore(),
	};
}

async function withBoardStepFixture(
	run: (fixture: Awaited<ReturnType<typeof createBoardStepFixture>>) => Promise<void>,
	columnId: "in_progress" | "review" | "trash" = "review",
) {
	await withTemporaryHome(async () => {
		const project = createTempDir("quarterdeck-lifecycle-fault-");
		try {
			const fixture = await createBoardStepFixture(project.path, columnId);
			try {
				await run(fixture);
			} finally {
				fixture.dispose();
			}
		} finally {
			project.cleanup();
		}
	});
}

describe("ProjectTaskLifecycleService integration", { concurrent: false }, () => {
	beforeEach(() => {
		vi.mocked(archiveTaskWorktreeForTrash).mockClear();
		vi.mocked(completeTaskWorktreeTrashRestore).mockClear();
	});

	it("keeps converted tasks through trash and restore without creating or deleting Git worktrees", async () => {
		await withTemporaryHome(async () => {
			const fixture = createTempDir("quarterdeck-folder-lifecycle-");
			try {
				const context = await loadProjectContext(fixture.path, { folderOnly: true });
				const scope = { projectId: context.projectId, projectPath: context.repoPath };
				const boardCommands = new ProjectBoardCommandService({ getAuthoritativeSessions: () => ({}) });
				const created = await boardCommands.execute(scope, {
					commandId: "seed",
					expectedRevision: 0,
					command: { ...TASK_SPEC, kind: "create_task", columnId: "review" },
				});
				const ensureTaskWorktree = vi.fn();
				const purgeTaskWorkspace = vi.fn();
				const startTaskSession = vi.fn(
					async (_scope, request: RuntimeTaskSessionStartRequest, taskCreatedAt: number) => ({
						ok: true,
						summary: createTestTaskSessionSummary({
							taskId: request.taskId,
							taskCreatedAt,
							launchOperationId: request.launchOperationId,
							startedAt: 200,
							state: "running",
						}),
					}),
				);
				const lifecycle = new ProjectTaskLifecycleService({
					boardCommands,
					startTaskSession,
					ensureTaskWorktree,
					purgeTaskWorkspace,
				});
				const identity = { taskId: TASK_SPEC.taskId, taskCreatedAt: TASK_SPEC.createdAt };
				const trashed = await lifecycle.execute(scope, {
					...identity,
					kind: "trash",
					operationId: "trash",
					sourceColumnId: "review",
					expectedRevision: created.state.revision,
				});
				expect(trashed.ok).toBe(true);
				const restored = await lifecycle.execute(scope, {
					...identity,
					kind: "restore",
					operationId: "restore",
					expectedRevision: trashed.state.revision,
				});
				expect(restored.ok).toBe(true);
				const started = await lifecycle.execute(scope, {
					...identity,
					kind: "start",
					operationId: "start",
					expectedRevision: restored.state.revision,
				});
				expect(started.ok).toBe(true);
				expect(startTaskSession).toHaveBeenCalledWith(
					scope,
					expect.objectContaining({ useWorktree: false }),
					TASK_SPEC.createdAt,
					expect.objectContaining({ id: TASK_SPEC.taskId }),
				);
				expect(ensureTaskWorktree).not.toHaveBeenCalled();
				expect(archiveTaskWorktreeForTrash).not.toHaveBeenCalled();
				expect(purgeTaskWorkspace).not.toHaveBeenCalled();
			} finally {
				fixture.cleanup();
			}
		});
	});

	it("restores the retained workspace and automatically reopens the exact chat once", async () => {
		await withTemporaryHome(async () => {
			const fixture = createTempDir("quarterdeck-retained-trash-workspace-");
			try {
				initGitRepository(fixture.path);
				const context = await loadProjectContext(fixture.path);
				const scope = { projectId: context.projectId, projectPath: fixture.path };
				const worktreePath = join(fixture.path, "workspaces", TASK_SPEC.taskId);
				mkdirSync(worktreePath, { recursive: true });
				writeFileSync(join(worktreePath, "retained.txt"), "Complete task workspace\n");
				const sessions: Record<string, RuntimeTaskSessionSummary> = {
					[TASK_SPEC.taskId]: createTestTaskSessionSummary({
						taskId: TASK_SPEC.taskId,
						agentId: "codex",
						state: "awaiting_review",
						sessionInstanceId: "original-session",
						sessionLaunchPath: worktreePath,
						resumeSessionId: "exact-provider-conversation",
						pid: 456,
						startedAt: 200,
					}),
				};
				const boardCommands = new ProjectBoardCommandService({ getAuthoritativeSessions: () => sessions });
				const created = await boardCommands.executeBatch(scope, {
					commandId: "seed-retained-workspace",
					expectedRevision: 0,
					commands: [
						{ ...TASK_SPEC, kind: "create_task", columnId: "in_progress" },
						{
							kind: "patch_task",
							taskId: TASK_SPEC.taskId,
							workingDirectory: worktreePath,
							updatedAt: 200,
						},
					],
				});
				const stopTaskSession = vi.fn(async (_scope: typeof scope, taskId: string) => {
					const summary = sessions[taskId] ?? null;
					if (summary) {
						sessions[taskId] = { ...summary, pid: null, reviewReason: "interrupted" };
					}
					return {
						summary: sessions[taskId] ?? null,
						requestedSessionInstanceId: summary?.sessionInstanceId ?? null,
						didExit: true,
						outcome: "exited" as const,
					};
				});
				const ensureTaskWorktree = vi.fn(async () => ({
					ok: true as const,
					path: worktreePath,
					baseRef: TASK_SPEC.baseRef,
					baseCommit: "abc123",
					branch: TASK_SPEC.branch,
				}));
				const purgeTaskWorkspace = vi.fn();
				const startTaskSession = vi.fn(async () => {
					expect(completeTaskWorktreeTrashRestore).toHaveBeenCalledOnce();
					const summary = createTestTaskSessionSummary({
						...sessions[TASK_SPEC.taskId],
						sessionInstanceId: "resumed-session",
						launchOperationId: "restore-retained-workspace",
						pid: 789,
						startedAt: 300,
					});
					sessions[TASK_SPEC.taskId] = summary;
					return { ok: true, summary };
				});
				const lifecycle = new ProjectTaskLifecycleService({
					boardCommands,
					startTaskSession,
					stopTaskSession,
					getTaskSessionSummary: (_scope, taskId) => sessions[taskId] ?? null,
					ensureTaskWorktree,
					purgeTaskWorkspace,
				});
				const trashCommand: Extract<RuntimeTaskLifecycleCommand, { kind: "trash" }> = {
					kind: "trash",
					operationId: "trash-retained-workspace",
					taskId: TASK_SPEC.taskId,
					taskCreatedAt: TASK_SPEC.createdAt,
					sourceColumnId: "in_progress",
					expectedRevision: created.state.revision,
				};
				vi.mocked(archiveTaskWorktreeForTrash).mockImplementationOnce(async () => {
					expect(stopTaskSession).toHaveBeenCalledTimes(2);
					return { ok: true, removed: false };
				});
				const trashed = await lifecycle.execute(scope, trashCommand);
				const replayed = await lifecycle.execute(scope, trashCommand);

				expect(trashed.ok).toBe(true);
				expect(replayed).toEqual(trashed);
				expect(findCardInBoard(trashed.state.board, TASK_SPEC.taskId)?.workingDirectory).toBe(worktreePath);
				expect(trashed.summary).toMatchObject({
					resumeSessionId: "exact-provider-conversation",
					sessionLaunchPath: worktreePath,
					pid: null,
				});
				expect(stopTaskSession).toHaveBeenCalledTimes(2);
				expect(stopTaskSession).toHaveBeenNthCalledWith(
					2,
					scope,
					getRuntimeDetailTerminalTaskId(TASK_SPEC.taskId),
					undefined,
				);
				expect(ensureTaskWorktree).not.toHaveBeenCalled();
				expect(startTaskSession).not.toHaveBeenCalled();

				const restoreCommand: Extract<RuntimeTaskLifecycleCommand, { kind: "restore" }> = {
					kind: "restore",
					operationId: "restore-retained-workspace",
					taskId: TASK_SPEC.taskId,
					taskCreatedAt: TASK_SPEC.createdAt,
					expectedRevision: trashed.state.revision,
				};
				const restored = await lifecycle.execute(scope, restoreCommand);
				const replayedRestore = await lifecycle.execute(scope, restoreCommand);

				expect(restored.ok).toBe(true);
				expect(replayedRestore.operation).toEqual(restored.operation);
				expect(ensureTaskWorktree).toHaveBeenCalledWith(
					expect.objectContaining({
						existingPath: worktreePath,
						restoreFromTrash: false,
						reattachFromTrash: true,
					}),
				);
				expect(startTaskSession).toHaveBeenCalledExactlyOnceWith(
					scope,
					expect.objectContaining({
						launchOperationId: restoreCommand.operationId,
						resumeConversation: true,
						awaitReview: true,
						prompt: "",
						images: undefined,
					}),
					TASK_SPEC.createdAt,
					expect.objectContaining({ id: TASK_SPEC.taskId, workingDirectory: worktreePath }),
					{ agentId: "codex", resumeSessionId: "exact-provider-conversation" },
				);
				expect(restored.summary).toMatchObject({
					resumeSessionId: "exact-provider-conversation",
					sessionLaunchPath: worktreePath,
					sessionInstanceId: "resumed-session",
					pid: 789,
				});
				expect(findCardInBoard(restored.state.board, TASK_SPEC.taskId)?.workingDirectory).toBe(worktreePath);
				expect(readFileSync(join(worktreePath, "retained.txt"), "utf8")).toBe("Complete task workspace\n");
				expect(archiveTaskWorktreeForTrash).toHaveBeenCalledTimes(1);
				expect(completeTaskWorktreeTrashRestore).toHaveBeenCalledWith({
					repoPath: fixture.path,
					taskId: TASK_SPEC.taskId,
					existingPath: worktreePath,
				});
				expect(purgeTaskWorkspace).not.toHaveBeenCalled();
			} finally {
				fixture.cleanup();
			}
		});
	});

	it.each([
		{ resumeSessionId: null, warning: "no exact saved chat", launchCount: 0 },
		{ resumeSessionId: "saved-pi-chat", warning: "the chat could not be reopened", launchCount: 1 },
	])(
		"keeps a restored task in Review when the chat cannot reopen ($resumeSessionId)",
		async ({ resumeSessionId, warning, launchCount }) => {
			await withTemporaryHome(async () => {
				const fixture = createTempDir("quarterdeck-restore-chat-failure-");
				try {
					const context = await loadProjectContext(fixture.path, { folderOnly: true });
					const scope = { projectId: context.projectId, projectPath: context.repoPath };
					const summary = createTestTaskSessionSummary({
						taskId: TASK_SPEC.taskId,
						taskCreatedAt: TASK_SPEC.createdAt,
						agentId: "pi",
						state: "awaiting_review",
						reviewReason: "hook",
						startedAt: 200,
						sessionInstanceId: "stopped-pi",
						resumeSessionId,
					});
					const boardCommands = new ProjectBoardCommandService({
						getAuthoritativeSessions: () => ({ [TASK_SPEC.taskId]: summary }),
					});
					const created = await boardCommands.execute(scope, {
						commandId: "seed",
						expectedRevision: 0,
						command: { ...TASK_SPEC, kind: "create_task", columnId: "review" },
					});
					const startTaskSession = vi.fn(async () => ({
						ok: false,
						summary: null,
						error: "Pi is not available.",
					}));
					const lifecycle = new ProjectTaskLifecycleService({
						boardCommands,
						startTaskSession,
						getTaskSessionSummary: () => summary,
					});
					const trashed = await lifecycle.execute(scope, {
						kind: "trash",
						operationId: "trash",
						taskId: TASK_SPEC.taskId,
						taskCreatedAt: TASK_SPEC.createdAt,
						sourceColumnId: "review",
						expectedRevision: created.state.revision,
					});
					const restored = await lifecycle.execute(scope, {
						kind: "restore",
						operationId: "restore",
						taskId: TASK_SPEC.taskId,
						taskCreatedAt: TASK_SPEC.createdAt,
						expectedRevision: trashed.state.revision,
					});
					expect(restored).toMatchObject({ ok: true, warning: expect.stringContaining(warning) });
					expect(getTaskColumnId(restored.state.board, TASK_SPEC.taskId)).toBe("review");
					expect(startTaskSession).toHaveBeenCalledTimes(launchCount);
				} finally {
					fixture.cleanup();
				}
			});
		},
	);

	it("fails restore when the retained workspace is missing instead of creating a replacement", async () => {
		await withTemporaryHome(async () => {
			const fixture = createTempDir("quarterdeck-missing-trash-workspace-");
			try {
				initGitRepository(fixture.path);
				const context = await loadProjectContext(fixture.path);
				const scope = { projectId: context.projectId, projectPath: fixture.path };
				const missingPath = join(fixture.path, "missing-retained-workspace");
				const boardCommands = new ProjectBoardCommandService({ getAuthoritativeSessions: () => ({}) });
				const created = await boardCommands.executeBatch(scope, {
					commandId: "seed-missing-workspace",
					expectedRevision: 0,
					commands: [
						{ ...TASK_SPEC, kind: "create_task", columnId: "trash" },
						{
							kind: "patch_task",
							taskId: TASK_SPEC.taskId,
							workingDirectory: missingPath,
							updatedAt: 200,
						},
					],
				});
				const ensureTaskWorktree = vi.fn(async () => ({
					ok: false as const,
					path: null,
					baseRef: TASK_SPEC.baseRef,
					baseCommit: null,
					error: "The retained workspace is missing.",
				}));
				const startTaskSession = vi.fn();
				const lifecycle = new ProjectTaskLifecycleService({
					boardCommands,
					startTaskSession,
					ensureTaskWorktree,
				});
				const restored = await lifecycle.execute(scope, {
					kind: "restore",
					operationId: "restore-missing-workspace",
					taskId: TASK_SPEC.taskId,
					taskCreatedAt: TASK_SPEC.createdAt,
					expectedRevision: created.state.revision,
				});

				expect(restored).toMatchObject({
					ok: false,
					operation: { outcomeCode: "worktree_failed" },
					error: "The retained workspace is missing.",
				});
				expect(ensureTaskWorktree).toHaveBeenCalledWith(
					expect.objectContaining({
						existingPath: missingPath,
						restoreFromTrash: false,
					}),
				);
				expect(startTaskSession).not.toHaveBeenCalled();
				expect(getTaskColumnId(restored.state.board, TASK_SPEC.taskId)).toBe("trash");
				expect(findCardInBoard(restored.state.board, TASK_SPEC.taskId)?.workingDirectory).toBe(missingPath);
				expect(archiveTaskWorktreeForTrash).not.toHaveBeenCalled();
			} finally {
				fixture.cleanup();
			}
		});
	});

	it("surfaces branch release and restore warnings without losing the task or blocking resume", async () => {
		await withTemporaryHome(async () => {
			const fixture = createTempDir("quarterdeck-trash-branch-warning-");
			try {
				initGitRepository(fixture.path);
				const { projectId } = await loadProjectContext(fixture.path);
				const scope = { projectId, projectPath: fixture.path };
				const boardCommands = new ProjectBoardCommandService({ getAuthoritativeSessions: () => ({}) });
				const seeded = await boardCommands.execute(scope, {
					commandId: "seed-warning",
					expectedRevision: 0,
					command: { ...TASK_SPEC, kind: "create_task", columnId: "in_progress" },
				});
				const stopTaskSession = vi.fn(async () => ({
					summary: null,
					requestedSessionInstanceId: null,
					didExit: true,
					outcome: "not_running" as const,
				}));
				const archiveTaskWorktree = vi.fn(async () => ({
					ok: false,
					removed: false,
					error: "A Git operation is in progress.",
				}));
				const lifecycle = new ProjectTaskLifecycleService({
					boardCommands,
					stopTaskSession,
					archiveTaskWorktree,
					ensureTaskWorktree: async () => ({
						ok: true as const,
						path: "retained-workspace",
						baseRef: "main",
						baseCommit: "abc123",
						branch: null,
						warning: "The original branch is occupied. Continue detached.",
					}),
					startTaskSession: async () => ({
						ok: true,
						summary: createTestTaskSessionSummary({
							taskId: TASK_SPEC.taskId,
							state: "awaiting_review",
							startedAt: 300,
						}),
					}),
				});
				const trashed = await lifecycle.execute(scope, {
					kind: "trash",
					operationId: "trash-warning",
					taskId: TASK_SPEC.taskId,
					taskCreatedAt: TASK_SPEC.createdAt,
					sourceColumnId: "in_progress",
					expectedRevision: seeded.state.revision,
				});
				expect(trashed).toMatchObject({
					ok: true,
					operation: { outcomeCode: "completed_with_warning" },
					warning: expect.stringContaining("branch could not be released"),
				});
				expect(getTaskColumnId(trashed.state.board, TASK_SPEC.taskId)).toBe("trash");
				expect(archiveTaskWorktree).toHaveBeenCalledWith({
					repoPath: fixture.path,
					taskId: TASK_SPEC.taskId,
					existingPath: undefined,
					operationId: "trash-warning",
				});
				const restored = await lifecycle.execute(scope, {
					kind: "restore",
					operationId: "restore-warning",
					taskId: TASK_SPEC.taskId,
					taskCreatedAt: TASK_SPEC.createdAt,
					expectedRevision: trashed.state.revision,
				});
				expect(restored).toMatchObject({
					ok: true,
					operation: { outcomeCode: "completed_with_warning" },
					warning: expect.stringContaining("Continue detached"),
				});
				expect(completeTaskWorktreeTrashRestore).toHaveBeenCalledWith(
					expect.objectContaining({ taskId: TASK_SPEC.taskId, existingPath: "retained-workspace" }),
				);
			} finally {
				fixture.cleanup();
			}
		});
	});

	it.each(["restore guard failed", "restore detail shell failed"] as const)(
		"preserves branch ownership when restore cannot complete: %s",
		async (failure) => {
			await withTemporaryHome(async () => {
				const fixture = createTempDir("quarterdeck-restore-branch-compensation-");
				try {
					initGitRepository(fixture.path);
					const { projectId } = await loadProjectContext(fixture.path);
					const scope = { projectId, projectPath: fixture.path };
					const boardCommands = new ProjectBoardCommandService({ getAuthoritativeSessions: () => ({}) });
					const seeded = await boardCommands.execute(scope, {
						commandId: "seed-compensation",
						expectedRevision: 0,
						command: { ...TASK_SPEC, kind: "create_task", columnId: "trash" },
					});
					const stopTaskSession = vi.fn(async (_scope, taskId: string) => {
						const failed =
							failure === "restore detail shell failed" &&
							taskId === getRuntimeDetailTerminalTaskId(TASK_SPEC.taskId);
						return {
							summary: null,
							requestedSessionInstanceId: null,
							didExit: !failed,
							outcome: failed ? ("failed" as const) : ("not_running" as const),
							...(failed ? { error: "Stop failed." } : {}),
						};
					});
					const ensureTaskWorktree = vi.fn();
					const archiveTaskWorktree = vi.fn();
					const lifecycle = new ProjectTaskLifecycleService({
						boardCommands,
						stopTaskSession,
						ensureTaskWorktree,
						archiveTaskWorktree,
						runStoppedTaskWorktreeOperation: async (_scope, _taskId, action) => {
							if (failure === "restore guard failed") throw new Error("Concurrent session became active.");
							return await action();
						},
						startTaskSession: async () => ({ ok: false, summary: null, error: "Provider launch failed." }),
					});
					const result = await lifecycle.execute(scope, {
						kind: "restore",
						operationId: "restore-compensation",
						taskId: TASK_SPEC.taskId,
						taskCreatedAt: TASK_SPEC.createdAt,
						expectedRevision: seeded.state.revision,
					});
					expect(result.ok).toBe(false);
					// A guard that still reports an active session must also veto hiding it in Trash.
					expect(getTaskColumnId(result.state.board, TASK_SPEC.taskId)).toBe(
						failure === "restore guard failed" ? "review" : "trash",
					);
					expect(completeTaskWorktreeTrashRestore).not.toHaveBeenCalled();
					expect(archiveTaskWorktree).not.toHaveBeenCalled();
					expect(ensureTaskWorktree).not.toHaveBeenCalled();
				} finally {
					fixture.cleanup();
				}
			});
		},
	);

	it.each([false, true])(
		"restores saved tasks without preparing a new checkout or launching (worktree %s)",
		async (useWorktree) => {
			await withTemporaryHome(async () => {
				const { path: projectPath, cleanup } = createTempDir("quarterdeck-unstarted-");
				try {
					initGitRepository(projectPath);
					const context = await loadProjectContext(projectPath);
					const scope = { projectId: context.projectId, projectPath };
					const boardCommands = new ProjectBoardCommandService({ getAuthoritativeSessions: () => ({}) });
					const created = await boardCommands.execute(scope, {
						commandId: "create-unstarted",
						expectedRevision: 0,
						command: { ...TASK_SPEC, branch: undefined, useWorktree, kind: "create_task", columnId: "review" },
					});
					const startTaskSession = vi.fn(
						async (_scope, request: RuntimeTaskSessionStartRequest, taskCreatedAt: number) => ({
							ok: true,
							summary: createTestTaskSessionSummary({
								taskId: request.taskId,
								taskCreatedAt,
								launchOperationId: request.launchOperationId,
								startedAt: 200,
								state: "running",
							}),
						}),
					);
					const restartStructuredTaskSession = vi.fn();
					const ensureTaskWorktree = vi.fn(
						async (options: { restoreOnly?: { previouslyHadWorkspace: boolean } }) =>
							options.restoreOnly
								? { ok: true as const, path: null, baseRef: "main", baseCommit: null }
								: {
										ok: true as const,
										path: join(projectPath, "task-a"),
										baseRef: "main",
										baseCommit: "abc123",
									},
					);
					const lifecycle = new ProjectTaskLifecycleService({
						boardCommands,
						startTaskSession,
						restartStructuredTaskSession,
						ensureTaskWorktree,
					});
					const identity = { taskId: TASK_SPEC.taskId, taskCreatedAt: TASK_SPEC.createdAt };
					for (const kind of ["stop", "restart"] as const) {
						const result = await lifecycle.execute(scope, {
							...identity,
							kind,
							operationId: kind,
							expectedRevision: created.state.revision,
						});
						expect(result.operation.outcomeCode).toBe(kind === "restart" ? "invalid_transition" : "completed");
					}
					expect(restartStructuredTaskSession).not.toHaveBeenCalled();
					const trashed = await lifecycle.execute(scope, {
						...identity,
						kind: "trash",
						operationId: "trash-unstarted",
						sourceColumnId: "review",
						expectedRevision: created.state.revision,
					});
					expect(trashed.ok).toBe(true);
					const restored = await lifecycle.execute(scope, {
						...identity,
						kind: "restore",
						operationId: "restore-unstarted",
						expectedRevision: trashed.state.revision,
					});
					expect(restored.ok).toBe(true);
					expect(getTaskColumnId(restored.state.board, TASK_SPEC.taskId)).toBe("review");
					expect(startTaskSession).not.toHaveBeenCalled();
					if (useWorktree) {
						expect(ensureTaskWorktree).toHaveBeenCalledWith(
							expect.objectContaining({ restoreOnly: { previouslyHadWorkspace: false } }),
						);
					} else {
						expect(ensureTaskWorktree).not.toHaveBeenCalled();
					}
					const staleStart = await lifecycle.execute(scope, {
						...identity,
						kind: "start",
						operationId: "exact-start-before-restore",
						expectedRevision: created.state.revision,
						requireExactRevision: true,
					});
					expect(staleStart.operation.outcomeCode).toBe("revision_conflict");
					expect(startTaskSession).not.toHaveBeenCalled();
					expect(completeTaskWorktreeTrashRestore).not.toHaveBeenCalled();
					const started = await lifecycle.execute(scope, {
						...identity,
						kind: "start",
						operationId: "start-unstarted",
						expectedRevision: restored.state.revision,
					});
					expect(started.ok).toBe(true);
					expect(startTaskSession).toHaveBeenCalledOnce();
				} finally {
					cleanup();
				}
			});
		},
	);

	it.each([
		"pre-PTY failure",
		"prior provider chat",
		"uncertain teardown",
		"structured owner",
		"other task generation",
	] as const)("admits fresh Start from Review only without prior chat or ownership: %s", async (scenario) => {
		await withTemporaryHome(async () => {
			const fixture = createTempDir("quarterdeck-fresh-start-evidence-");
			try {
				const context = await loadProjectContext(fixture.path, { folderOnly: true });
				const scope = { projectId: context.projectId, projectPath: context.repoPath };
				const { taskId, createdAt: taskCreatedAt } = TASK_SPEC;
				const prior = createTestTaskSessionSummary({
					taskId,
					taskCreatedAt: scenario === "other task generation" ? taskCreatedAt - 1 : taskCreatedAt,
					state: "awaiting_review",
					reviewReason: "error",
					pid: null,
					startedAt: null,
					sessionLaunchPath: scope.projectPath,
					launchOperationId: "failed-attempt",
					sessionInstanceId: scenario === "uncertain teardown" ? "possibly-live" : null,
					resumeSessionId:
						scenario === "prior provider chat" || scenario === "other task generation" ? "provider-id" : null,
				});
				const boardCommands = new ProjectBoardCommandService({
					getAuthoritativeSessions: () => ({ [taskId]: prior }),
				});
				const created = await boardCommands.execute(scope, {
					commandId: "seed",
					expectedRevision: 0,
					command: { ...TASK_SPEC, kind: "create_task", columnId: "review" },
				});
				await expect(
					assertLifecycleTaskSessionStart(scope, { taskId, resumeConversation: false }, taskCreatedAt),
				).rejects.toThrow("In Progress");
				await expect(
					assertLifecycleTaskSessionStart(scope, { taskId, resumeConversation: true }, taskCreatedAt + 1),
				).rejects.toThrow("identity changed");
				await expect(
					assertLifecycleTaskSessionStart(scope, { taskId, resumeConversation: true }, taskCreatedAt),
				).resolves.toBeUndefined();
				const startTaskSession = vi.fn(async (_scope, request: RuntimeTaskSessionStartRequest) => {
					await assertLifecycleTaskSessionStart(scope, request, taskCreatedAt, prior);
					return {
						ok: true,
						summary: createTestTaskSessionSummary({
							taskId,
							taskCreatedAt,
							launchOperationId: request.launchOperationId,
							startedAt: 200,
						}),
					};
				});
				const lifecycle = new ProjectTaskLifecycleService({
					boardCommands,
					startTaskSession,
					getTaskSessionSummary: () => prior,
					hasTaskExecutionOwnership: async () => scenario === "structured owner",
				});
				const result = await lifecycle.execute(scope, {
					kind: "start",
					operationId: "start",
					expectedRevision: created.state.revision,
					taskId,
					taskCreatedAt,
				});
				if (scenario === "pre-PTY failure" || scenario === "other task generation") {
					expect(result.ok).toBe(true);
					expect(getTaskColumnId(result.state.board, taskId)).toBe("in_progress");
					expect(startTaskSession).toHaveBeenCalledOnce();
				} else {
					expect(result.operation.outcomeCode).toBe("invalid_transition");
					expect(getTaskColumnId(result.state.board, taskId)).toBe("review");
					expect(startTaskSession).not.toHaveBeenCalled();
				}
			} finally {
				fixture.cleanup();
			}
		});
	});

	it("does not rebase an exact-revision Start over a newer saved prompt", async () => {
		await withTemporaryHome(async () => {
			const fixture = createTempDir("quarterdeck-exact-start-revision-");
			try {
				const { projectId, repoPath: projectPath } = await loadProjectContext(fixture.path, { folderOnly: true });
				const scope = { projectId, projectPath };
				const boardCommands = new ProjectBoardCommandService({ getAuthoritativeSessions: () => ({}) });
				const seeded = await boardCommands.execute(scope, {
					commandId: "seed",
					expectedRevision: 0,
					command: { ...TASK_SPEC, kind: "create_task", columnId: "review" },
				});
				await boardCommands.execute(scope, {
					commandId: "other-edit",
					expectedRevision: seeded.state.revision,
					command: {
						kind: "update_task",
						taskId: TASK_SPEC.taskId,
						baseRef: TASK_SPEC.baseRef,
						prompt: "Other editor's prompt",
						updatedAt: 200,
					},
				});
				const startTaskSession = vi.fn();
				const lifecycle = new ProjectTaskLifecycleService({ boardCommands, startTaskSession });
				const result = await lifecycle.execute(scope, {
					kind: "start",
					operationId: "try-edited-start",
					requireExactRevision: true,
					expectedRevision: seeded.state.revision,
					taskId: TASK_SPEC.taskId,
					taskCreatedAt: TASK_SPEC.createdAt,
				});
				expect(result.operation.outcomeCode).toBe("revision_conflict");
				expect(getTaskColumnId(result.state.board, TASK_SPEC.taskId)).toBe("review");
				expect(startTaskSession).not.toHaveBeenCalled();
			} finally {
				fixture.cleanup();
			}
		});
	});

	it("publishes setup progress, prevents launch on failure, and permits a new explicit Start to retry", async () => {
		await withTemporaryHome(async () => {
			const { path: projectPath, cleanup } = createTempDir("quarterdeck-setup-lifecycle-");
			try {
				initGitRepository(projectPath);
				const context = await loadProjectContext(projectPath);
				const scope = { projectId: context.projectId, projectPath };
				const boardCommands = new ProjectBoardCommandService({ getAuthoritativeSessions: () => ({}) });
				const startTaskSession = vi.fn(
					async (_scope, request: RuntimeTaskSessionStartRequest, taskCreatedAt: number) => ({
						ok: true,
						summary: createTestTaskSessionSummary({
							taskId: request.taskId,
							taskCreatedAt,
							launchOperationId: request.launchOperationId,
							startedAt: 200,
							state: "running",
						}),
					}),
				);
				let setupFails = true;
				const retryFlags: Array<boolean | undefined> = [];
				const phases: string[] = [];
				const lifecycle = new ProjectTaskLifecycleService({
					boardCommands,
					startTaskSession,
					ensureTaskWorktree: async (options) => {
						retryFlags.push(options.retrySetup);
						await options.onSetupProgress?.("running");
						const operation = await lifecycle.getOperation(
							scope,
							setupFails ? "create-with-setup" : "retry-setup",
						);
						phases.push(operation?.operation.phase ?? "missing");
						return setupFails
							? {
									ok: false,
									path: null,
									baseRef: "main",
									baseCommit: null,
									error: "Worktree setup failed. Start the task again to retry.",
								}
							: { ok: true, path: projectPath, baseRef: "main", baseCommit: "abc", branch: null };
					},
				});
				const first = await executeCreateAndStart(lifecycle, scope, {
					commandId: "create-with-setup",
					expectedRevision: (await loadProjectState(projectPath)).revision,
					task: TASK_SPEC,
					startedAt: 150,
				});
				expect(first.ok).toBe(false);
				expect(first.error).toContain("Worktree setup failed");
				expect(startTaskSession).not.toHaveBeenCalled();
				expect(getTaskColumnId(first.state.board, TASK_SPEC.taskId)).toBe("review");
				setupFails = false;
				const retried = await lifecycle.execute(scope, {
					kind: "start",
					operationId: "retry-setup",
					taskId: TASK_SPEC.taskId,
					taskCreatedAt: TASK_SPEC.createdAt,
					expectedRevision: first.state.revision,
				});
				expect(retried.ok).toBe(true);
				expect(retryFlags).toEqual([true, true]);
				expect(phases).toEqual(["running_setup", "running_setup"]);
				expect(startTaskSession).toHaveBeenCalledOnce();
			} finally {
				cleanup();
			}
		});
	});

	it("does not authorize setup retries while recovering an interrupted lifecycle operation", async () => {
		await withTemporaryHome(async () => {
			const { path: projectPath, cleanup } = createTempDir("quarterdeck-setup-recovery-");
			try {
				initGitRepository(projectPath);
				const context = await loadProjectContext(projectPath);
				const scope = { projectId: context.projectId, projectPath };
				const operationStore = new ProjectTaskLifecycleOperationStore();
				await operationStore.begin(scope, {
					kind: "create_and_start",
					operationId: "interrupted-setup",
					expectedRevision: (await loadProjectState(projectPath)).revision,
					task: TASK_SPEC,
					startedAt: 150,
				});
				const ensureTaskWorktree = vi.fn(
					async (): Promise<RuntimeWorktreeEnsureResponse> => ({
						ok: false,
						path: null,
						baseRef: "main",
						baseCommit: null,
						error: "Setup requires an explicit retry.",
					}),
				);
				const startTaskSession = vi.fn(async () => ({ ok: false, summary: null }));
				const lifecycle = new ProjectTaskLifecycleService({
					boardCommands: new ProjectBoardCommandService({ getAuthoritativeSessions: () => ({}) }),
					startTaskSession,
					ensureTaskWorktree,
					operationStore,
				});
				await lifecycle.recover(scope);
				expect(ensureTaskWorktree).toHaveBeenCalledWith(expect.objectContaining({ retrySetup: false }));
				expect(startTaskSession).not.toHaveBeenCalled();
				expect((await lifecycle.getOperation(scope, "interrupted-setup"))?.ok).toBe(false);
			} finally {
				cleanup();
			}
		});
	});

	it("persists, starts, publishes, and safely replays create-and-start without a browser", async () => {
		await withTemporaryHome(async () => {
			const { path: sandboxRoot, cleanup } = createTempDir("quarterdeck-task-lifecycle-");
			try {
				const projectPath = join(sandboxRoot, "project-a");
				mkdirSync(projectPath, { recursive: true });
				initGitRepository(projectPath);

				const context = await loadProjectContext(projectPath);
				const initial = await loadProjectState(projectPath);
				const sessions: Record<string, RuntimeTaskSessionSummary> = {};
				const publishAuthoritativeState = vi.fn(async () => {});
				const boardCommands = new ProjectBoardCommandService({
					getAuthoritativeSessions: () => sessions,
					publishAuthoritativeState,
				});
				const startTaskSession = vi.fn(
					async (_scope, request: RuntimeTaskSessionStartRequest, taskCreatedAt: number) => {
						const stateBeforeStart = await loadProjectState(projectPath);
						expect(getTaskColumnId(stateBeforeStart.board, TASK_SPEC.taskId)).toBe("in_progress");
						const summary = createTestTaskSessionSummary({
							taskId: TASK_SPEC.taskId,
							launchOperationId: request.launchOperationId,
							taskCreatedAt,
							state: "running",
							agentId: "codex",
							sessionLaunchPath: join(projectPath, ".quarterdeck", "task-a"),
							pid: 123,
							startedAt: 200,
							updatedAt: 200,
						});
						sessions[TASK_SPEC.taskId] = summary;
						return { ok: true, summary };
					},
				);
				const postCommitEffect = vi.fn();
				boardCommands.subscribeToPostCommitEffects(postCommitEffect);
				const lifecycle = new ProjectTaskLifecycleService({
					boardCommands,
					startTaskSession,
				});
				const scope = { projectId: context.projectId, projectPath };

				const result = await executeCreateAndStart(lifecycle, scope, {
					commandId: "create-and-start-task-a",
					expectedRevision: initial.revision,
					task: TASK_SPEC,
					startedAt: 150,
					cols: 120,
					rows: 36,
				});

				expect(result.ok).toBe(true);
				expect(result.operation.outcomeCode).toBe("completed");
				expect(result.state.revision).toBe(2);
				expect(getTaskColumnId(result.state.board, TASK_SPEC.taskId)).toBe("in_progress");
				expect(result.state.sessions[TASK_SPEC.taskId]).toEqual(sessions[TASK_SPEC.taskId]);
				expect(startTaskSession).toHaveBeenCalledWith(
					scope,
					expect.objectContaining({
						taskId: TASK_SPEC.taskId,
						prompt: TASK_SPEC.prompt,
						agentId: "codex",
						baseRef: "main",
						useWorktree: true,
						cols: 120,
						rows: 36,
					}),
					TASK_SPEC.createdAt,
					expect.objectContaining({ id: TASK_SPEC.taskId, prompt: TASK_SPEC.prompt }),
				);
				expect(postCommitEffect).toHaveBeenCalledOnce();
				expect(postCommitEffect).toHaveBeenCalledWith(
					expect.objectContaining({
						scope,
						effects: [
							{
								type: "untitled_task_created",
								task: {
									taskId: TASK_SPEC.taskId,
									prompt: TASK_SPEC.prompt,
									agentId: "codex",
									createdAt: TASK_SPEC.createdAt,
								},
							},
						],
					}),
				);
				expect(publishAuthoritativeState).toHaveBeenCalledTimes(2);

				const replayBoardCommands = new ProjectBoardCommandService({
					getAuthoritativeSessions: () => sessions,
					publishAuthoritativeState,
				});
				replayBoardCommands.subscribeToPostCommitEffects(postCommitEffect);
				const replayed = await executeCreateAndStart(
					new ProjectTaskLifecycleService({
						boardCommands: replayBoardCommands,
						startTaskSession,
					}),
					scope,
					{
						commandId: "create-and-start-task-a",
						expectedRevision: initial.revision,
						task: TASK_SPEC,
						startedAt: 150,
						cols: 120,
						rows: 36,
					},
				);

				expect(replayed.ok).toBe(true);
				expect(replayed.operation.outcomeCode).toBe("completed");
				expect(replayed.state.revision).toBe(2);
				expect(startTaskSession).toHaveBeenCalledOnce();
				expect(postCommitEffect).toHaveBeenCalledOnce();
				expect(publishAuthoritativeState).toHaveBeenCalledTimes(2);
			} finally {
				cleanup();
			}
		});
	});

	it("does not schedule a title for a different task identity after create is rejected", async () => {
		await withTemporaryHome(async () => {
			const { path: sandboxRoot, cleanup } = createTempDir("quarterdeck-task-lifecycle-title-identity-");
			try {
				const projectPath = join(sandboxRoot, "project-a");
				mkdirSync(projectPath, { recursive: true });
				initGitRepository(projectPath);
				const context = await loadProjectContext(projectPath);
				const initial = await loadProjectState(projectPath);
				const boardCommands = new ProjectBoardCommandService({ getAuthoritativeSessions: () => ({}) });
				const scope = { projectId: context.projectId, projectPath };
				await boardCommands.execute(scope, {
					commandId: "create-existing-task",
					expectedRevision: initial.revision,
					command: {
						kind: "create_task",
						columnId: "review",
						taskId: TASK_SPEC.taskId,
						prompt: "Existing private prompt",
						baseRef: "main",
						createdAt: TASK_SPEC.createdAt - 1,
					},
				});
				const startTaskSession = vi.fn();
				const lifecycle = new ProjectTaskLifecycleService({
					boardCommands,
					startTaskSession,
				});

				const result = await lifecycle.execute(scope, {
					kind: "create_and_start",
					operationId: "reject-duplicate-task",
					expectedRevision: initial.revision,
					startedAt: 150,
					task: TASK_SPEC,
				});

				expect(result).toMatchObject({
					ok: false,
					operation: { outcomeCode: "revision_conflict" },
				});
				expect(startTaskSession).not.toHaveBeenCalled();
			} finally {
				cleanup();
			}
		});
	});

	it("returns a failed start to Review without deleting recoverable worktree or branch state", async () => {
		await withTemporaryHome(async () => {
			const { path: sandboxRoot, cleanup } = createTempDir("quarterdeck-task-lifecycle-failure-");
			try {
				const projectPath = join(sandboxRoot, "project-a");
				mkdirSync(projectPath, { recursive: true });
				initGitRepository(projectPath);

				const context = await loadProjectContext(projectPath);
				const initial = await loadProjectState(projectPath);
				const boardCommands = new ProjectBoardCommandService({ getAuthoritativeSessions: () => ({}) });
				const startTaskSession = vi.fn(async () => ({
					ok: false,
					summary: null,
					error: "Agent process did not start.",
				}));
				const lifecycle = new ProjectTaskLifecycleService({ boardCommands, startTaskSession });
				const scope = { projectId: context.projectId, projectPath };
				const input = {
					commandId: "failed-create-and-start",
					expectedRevision: initial.revision,
					task: TASK_SPEC,
					startedAt: 150,
				};

				const result = await executeCreateAndStart(lifecycle, scope, input);

				expect(result).toMatchObject({
					ok: false,
					operation: { outcomeCode: "session_start_failed" },
					error: "Agent process did not start.",
					state: { revision: 3 },
				});
				expect(getTaskColumnId(result.state.board, TASK_SPEC.taskId)).toBe("review");
				expect(result.state.board.columns.find((column) => column.id === "review")?.cards[0]).toMatchObject({
					id: TASK_SPEC.taskId,
					branch: TASK_SPEC.branch,
					useWorktree: true,
				});

				const replayed = await executeCreateAndStart(
					new ProjectTaskLifecycleService({
						boardCommands: new ProjectBoardCommandService({ getAuthoritativeSessions: () => ({}) }),
						startTaskSession,
					}),
					scope,
					input,
				);
				expect(replayed).toMatchObject({
					ok: false,
					operation: { outcomeCode: "session_start_failed" },
					state: { revision: 3 },
				});
				expect(getTaskColumnId(replayed.state.board, TASK_SPEC.taskId)).toBe("review");
				expect(startTaskSession).toHaveBeenCalledOnce();
			} finally {
				cleanup();
			}
		});
	});

	it("rebases create-and-start across an unrelated runtime-owned title revision", async () => {
		await withTemporaryHome(async () => {
			const { path: sandboxRoot, cleanup } = createTempDir("quarterdeck-task-lifecycle-title-rebase-");
			try {
				const projectPath = join(sandboxRoot, "project-a");
				mkdirSync(projectPath, { recursive: true });
				initGitRepository(projectPath);
				const context = await loadProjectContext(projectPath);
				const initial = await loadProjectState(projectPath);
				const scope = { projectId: context.projectId, projectPath };
				const sessions: Record<string, RuntimeTaskSessionSummary> = {};
				const boardCommands = new ProjectBoardCommandService({ getAuthoritativeSessions: () => sessions });
				const seeded = await boardCommands.execute(scope, {
					commandId: "seed-untitled-task",
					expectedRevision: initial.revision,
					command: {
						kind: "create_task",
						columnId: "review",
						taskId: "existing-task",
						prompt: "Existing task",
						baseRef: "main",
						createdAt: 99,
					},
				});
				const generatedTitle = await boardCommands.setGeneratedTaskTitle(
					scope,
					"existing-task",
					99,
					"Generated title",
					125,
				);
				const startTaskSession = vi.fn(
					async (_scope, request: RuntimeTaskSessionStartRequest, taskCreatedAt: number) => {
						const summary = createTestTaskSessionSummary({
							taskId: request.taskId,
							taskCreatedAt,
							launchOperationId: request.launchOperationId,
							state: "running",
							agentId: "codex",
							pid: 456,
							startedAt: 200,
							updatedAt: 200,
						});
						sessions[request.taskId] = summary;
						return { ok: true as const, summary };
					},
				);
				const lifecycle = new ProjectTaskLifecycleService({ boardCommands, startTaskSession });

				const result = await lifecycle.execute(scope, {
					kind: "create_and_start",
					operationId: "create-after-generated-title",
					expectedRevision: seeded.state.revision,
					startedAt: 150,
					task: TASK_SPEC,
				});

				expect(result).toMatchObject({
					ok: true,
					operation: { status: "completed", outcomeCode: "completed" },
					state: { revision: generatedTitle.state.revision + 2 },
				});
				expect(findCardInBoard(result.state.board, "existing-task")?.title).toBe("Generated title");
				expect(getTaskColumnId(result.state.board, TASK_SPEC.taskId)).toBe("in_progress");
				expect(startTaskSession).toHaveBeenCalledOnce();
			} finally {
				cleanup();
			}
		});
	});

	it("rebases the create-and-start move across consecutive runtime-owned projections", async () => {
		await withTemporaryHome(async () => {
			const { path: sandboxRoot, cleanup } = createTempDir("quarterdeck-task-lifecycle-mid-create-rebase-");
			try {
				const projectPath = join(sandboxRoot, "project-a");
				mkdirSync(projectPath, { recursive: true });
				initGitRepository(projectPath);
				const context = await loadProjectContext(projectPath);
				const initial = await loadProjectState(projectPath);
				const scope = { projectId: context.projectId, projectPath };
				const sessions: Record<string, RuntimeTaskSessionSummary> = {};
				const boardCommands = new ProjectBoardCommandService({ getAuthoritativeSessions: () => sessions });
				let moveAttemptCount = 0;
				const executeBoardCommand = vi.fn(
					async (...args: Parameters<ProjectBoardCommandService["executeLifecycleStep"]>) => {
						const [commandScope, input] = args;
						if (input.command.kind === "move_task" && input.command.taskId === TASK_SPEC.taskId) {
							moveAttemptCount += 1;
							if (moveAttemptCount === 2) {
								await observeBaseRef(boardCommands, commandScope, TASK_SPEC.taskId, "projected-base");
							}
						}
						const result = await boardCommands.executeLifecycleStep(...args);
						if (input.command.kind === "create_task" && input.command.taskId === TASK_SPEC.taskId) {
							await boardCommands.setGeneratedTaskTitle(
								commandScope,
								TASK_SPEC.taskId,
								TASK_SPEC.createdAt,
								"Generated during start",
								125,
							);
						}
						return result;
					},
				);
				const startTaskSession = vi.fn(
					async (_scope, request: RuntimeTaskSessionStartRequest, taskCreatedAt: number) => {
						const summary = createTestTaskSessionSummary({
							taskId: request.taskId,
							taskCreatedAt,
							launchOperationId: request.launchOperationId,
							state: "running",
							agentId: "codex",
							pid: 456,
							startedAt: 200,
							updatedAt: 200,
						});
						sessions[request.taskId] = summary;
						return { ok: true as const, summary };
					},
				);
				const lifecycle = new ProjectTaskLifecycleService({
					boardCommands: {
						executeLifecycleStep: executeBoardCommand,
						replayLifecycleStep: boardCommands.replayLifecycleStep.bind(boardCommands),
					},
					startTaskSession,
				});

				const result = await lifecycle.execute(scope, {
					kind: "create_and_start",
					operationId: "create-with-mid-operation-title",
					expectedRevision: initial.revision,
					startedAt: 150,
					task: TASK_SPEC,
				});

				expect(result).toMatchObject({
					ok: true,
					operation: { status: "completed", outcomeCode: "completed" },
					state: { revision: 4 },
				});
				expect(findCardInBoard(result.state.board, TASK_SPEC.taskId)?.title).toBe("Generated during start");
				expect(findCardInBoard(result.state.board, TASK_SPEC.taskId)?.baseRef).toBe("projected-base");
				expect(getTaskColumnId(result.state.board, TASK_SPEC.taskId)).toBe("in_progress");
				expect(executeBoardCommand).toHaveBeenCalledTimes(4);
				expect(startTaskSession).toHaveBeenCalledOnce();
			} finally {
				cleanup();
			}
		});
	});

	it("fails closed after exhausting bounded semantic rebase retries", async () => {
		await withTemporaryHome(async () => {
			const { path: sandboxRoot, cleanup } = createTempDir("quarterdeck-task-lifecycle-rebase-exhausted-");
			try {
				const projectPath = join(sandboxRoot, "project-a");
				mkdirSync(projectPath, { recursive: true });
				initGitRepository(projectPath);
				const context = await loadProjectContext(projectPath);
				const initial = await loadProjectState(projectPath);
				const scope = { projectId: context.projectId, projectPath };
				const boardCommands = new ProjectBoardCommandService({ getAuthoritativeSessions: () => ({}) });
				let competingTaskIndex = 0;
				const executeBoardCommand = vi.fn(
					async (...args: Parameters<ProjectBoardCommandService["executeLifecycleStep"]>) => {
						const [commandScope, input] = args;
						if (input.command.kind === "create_task" && input.command.taskId === TASK_SPEC.taskId) {
							const current = await loadProjectState(projectPath);
							const index = competingTaskIndex;
							competingTaskIndex += 1;
							await boardCommands.execute(commandScope, {
								commandId: `competing-create-${index}`,
								expectedRevision: current.revision,
								command: {
									kind: "create_task",
									columnId: "review",
									taskId: `competing-task-${index}`,
									prompt: "Concurrent edit",
									baseRef: "main",
									createdAt: 200 + index,
								},
							});
						}
						return await boardCommands.executeLifecycleStep(...args);
					},
				);
				const startTaskSession = vi.fn();
				const lifecycle = new ProjectTaskLifecycleService({
					boardCommands: {
						executeLifecycleStep: executeBoardCommand,
						replayLifecycleStep: boardCommands.replayLifecycleStep.bind(boardCommands),
					},
					startTaskSession,
				});

				const result = await lifecycle.execute(scope, {
					kind: "create_and_start",
					operationId: "exhaust-create-rebase",
					expectedRevision: initial.revision,
					startedAt: 150,
					task: TASK_SPEC,
				});

				expect(result).toMatchObject({
					ok: false,
					operation: { status: "failed", outcomeCode: "revision_conflict" },
					state: { revision: 5 },
				});
				expect(executeBoardCommand).toHaveBeenCalledTimes(5);
				expect(findCardInBoard(result.state.board, TASK_SPEC.taskId)).toBeNull();
				expect(startTaskSession).not.toHaveBeenCalled();
			} finally {
				cleanup();
			}
		});
	});

	it("rebases create-and-start across a distinct concurrent task creation", async () => {
		await withTemporaryHome(async () => {
			const { path: sandboxRoot, cleanup } = createTempDir("quarterdeck-task-lifecycle-conflict-");
			try {
				const projectPath = join(sandboxRoot, "project-a");
				mkdirSync(projectPath, { recursive: true });
				initGitRepository(projectPath);
				const context = await loadProjectContext(projectPath);
				const initial = await loadProjectState(projectPath);
				const scope = { projectId: context.projectId, projectPath };
				const sessions: Record<string, RuntimeTaskSessionSummary> = {};
				const boardCommands = new ProjectBoardCommandService({ getAuthoritativeSessions: () => sessions });
				const current = await boardCommands.execute(scope, {
					commandId: "competing-create",
					expectedRevision: initial.revision,
					command: {
						kind: "create_task",
						columnId: "review",
						taskId: "competing-task",
						prompt: "Concurrent edit",
						baseRef: "main",
						createdAt: 99,
					},
				});
				const startTaskSession = vi.fn(
					async (_scope, request: RuntimeTaskSessionStartRequest, taskCreatedAt: number) => {
						const summary = createTestTaskSessionSummary({
							taskId: request.taskId,
							taskCreatedAt,
							launchOperationId: request.launchOperationId,
							state: "running",
							agentId: "codex",
							pid: 456,
							startedAt: 200,
							updatedAt: 200,
						});
						sessions[request.taskId] = summary;
						return { ok: true as const, summary };
					},
				);
				const lifecycle = new ProjectTaskLifecycleService({ boardCommands, startTaskSession });

				const result = await lifecycle.execute(scope, {
					kind: "create_and_start",
					operationId: "stale-create-and-start",
					expectedRevision: initial.revision,
					startedAt: 150,
					task: TASK_SPEC,
				});

				expect(result).toMatchObject({
					ok: true,
					operation: { status: "completed", outcomeCode: "completed", phase: "finished" },
					state: { revision: current.state.revision + 2 },
				});
				expect(findCardInBoard(result.state.board, "competing-task")).not.toBeNull();
				expect(getTaskColumnId(result.state.board, TASK_SPEC.taskId)).toBe("in_progress");
				expect(startTaskSession).toHaveBeenCalledOnce();
			} finally {
				cleanup();
			}
		});
	});

	it("coalesces concurrent retries and rejects in-flight command ID reuse with different content", async () => {
		await withTemporaryHome(async () => {
			const { path: sandboxRoot, cleanup } = createTempDir("quarterdeck-task-lifecycle-concurrent-");
			try {
				const projectPath = join(sandboxRoot, "project-a");
				mkdirSync(projectPath, { recursive: true });
				initGitRepository(projectPath);

				const context = await loadProjectContext(projectPath);
				const initial = await loadProjectState(projectPath);
				const scope = { projectId: context.projectId, projectPath };
				const sessions: Record<string, RuntimeTaskSessionSummary> = {};
				const boardCommands = new ProjectBoardCommandService({ getAuthoritativeSessions: () => sessions });
				const startEntered = createDeferred();
				const startGate = createDeferred();
				const startTaskSession = vi.fn(
					async (_scope, request: RuntimeTaskSessionStartRequest, taskCreatedAt: number) => {
						startEntered.resolve();
						await startGate.promise;
						const summary = createTestTaskSessionSummary({
							taskId: TASK_SPEC.taskId,
							launchOperationId: request.launchOperationId,
							taskCreatedAt,
							state: "running",
							agentId: "codex",
							pid: 456,
							startedAt: 250,
							updatedAt: 250,
						});
						sessions[TASK_SPEC.taskId] = summary;
						return { ok: true, summary };
					},
				);
				const lifecycle = new ProjectTaskLifecycleService({ boardCommands, startTaskSession });
				const input = {
					commandId: "concurrent-create-and-start",
					expectedRevision: initial.revision,
					task: TASK_SPEC,
					startedAt: 150,
				};

				const first = executeCreateAndStart(lifecycle, scope, input);
				await startEntered.promise;
				const duplicate = executeCreateAndStart(lifecycle, scope, input);
				const collision = await executeCreateAndStart(lifecycle, scope, {
					...input,
					task: { ...TASK_SPEC, prompt: "Different content" },
				});
				expect(collision).toMatchObject({
					ok: false,
					operation: { outcomeCode: "identity_conflict" },
				});
				startGate.resolve();

				const [firstResult, duplicateResult] = await Promise.all([first, duplicate]);
				expect(firstResult).toEqual(duplicateResult);
				expect(firstResult.ok).toBe(true);
				expect(startTaskSession).toHaveBeenCalledOnce();
			} finally {
				cleanup();
			}
		});
	});

	it("returns busy for a different operation on the same task without blocking another task", async () => {
		await withTemporaryHome(async () => {
			const { path: sandboxRoot, cleanup } = createTempDir("quarterdeck-task-lifecycle-busy-");
			try {
				const projectPath = join(sandboxRoot, "project-a");
				mkdirSync(projectPath, { recursive: true });
				initGitRepository(projectPath);
				const context = await loadProjectContext(projectPath);
				const initial = await loadProjectState(projectPath);
				const scope = { projectId: context.projectId, projectPath };
				const firstStartEntered = createDeferred();
				const firstStartGate = createDeferred();
				const startTaskSession = vi.fn(
					async (_scope, request: RuntimeTaskSessionStartRequest, taskCreatedAt: number) => {
						if (request.taskId === TASK_SPEC.taskId) {
							firstStartEntered.resolve();
							await firstStartGate.promise;
						}
						return {
							ok: true as const,
							summary: createTestTaskSessionSummary({
								taskId: request.taskId,
								taskCreatedAt,
								launchOperationId: request.launchOperationId,
								sessionInstanceId: `session-${request.taskId}`,
								state: "running",
								agentId: "codex",
								pid: request.taskId === TASK_SPEC.taskId ? 501 : 502,
								startedAt: 500,
								updatedAt: 500,
							}),
						};
					},
				);
				const lifecycle = new ProjectTaskLifecycleService({
					boardCommands: new ProjectBoardCommandService({ getAuthoritativeSessions: () => ({}) }),
					startTaskSession,
				});
				const firstCommand: RuntimeTaskLifecycleCommand = {
					kind: "create_and_start",
					operationId: "busy-first-task",
					expectedRevision: initial.revision,
					startedAt: 200,
					task: TASK_SPEC,
				};
				const first = lifecycle.execute(scope, firstCommand);
				await firstStartEntered.promise;
				const stateWhileFirstStarts = await loadProjectState(projectPath);

				const busy = await lifecycle.execute(scope, {
					kind: "stop",
					operationId: "busy-second-operation",
					taskId: TASK_SPEC.taskId,
					taskCreatedAt: TASK_SPEC.createdAt,
					expectedRevision: stateWhileFirstStarts.revision,
				});
				const secondTask = {
					...TASK_SPEC,
					taskId: "task-b",
					branch: "feature/task-b",
					createdAt: 101,
				};
				const independent = await lifecycle.execute(scope, {
					kind: "create_and_start",
					operationId: "independent-second-task",
					expectedRevision: stateWhileFirstStarts.revision,
					startedAt: 201,
					task: secondTask,
				});

				expect(busy).toMatchObject({ ok: false, operation: { outcomeCode: "busy" } });
				expect(independent).toMatchObject({
					ok: true,
					operation: { taskId: "task-b", outcomeCode: "completed" },
				});
				firstStartGate.resolve();
				await expect(first).resolves.toMatchObject({ ok: true });
				expect(startTaskSession).toHaveBeenCalledTimes(2);
			} finally {
				cleanup();
			}
		});
	});

	it("recovers a persisted move whose session effect was interrupted before startup", async () => {
		await withTemporaryHome(async () => {
			const { path: sandboxRoot, cleanup } = createTempDir("quarterdeck-task-lifecycle-interrupted-");
			try {
				const projectPath = join(sandboxRoot, "project-a");
				mkdirSync(projectPath, { recursive: true });
				initGitRepository(projectPath);

				const context = await loadProjectContext(projectPath);
				const initial = await loadProjectState(projectPath);
				const scope = { projectId: context.projectId, projectPath };
				const boardCommands = new ProjectBoardCommandService({ getAuthoritativeSessions: () => ({}) });
				await boardCommands.execute(scope, {
					commandId: "interrupted-create-and-start:create",
					expectedRevision: initial.revision,
					command: { ...TASK_SPEC, kind: "create_task", columnId: "review" },
				});
				await boardCommands.execute(scope, {
					commandId: "interrupted-create-and-start:move",
					expectedRevision: initial.revision + 1,
					command: {
						kind: "move_task",
						taskId: TASK_SPEC.taskId,
						sourceColumnId: "review",
						targetColumnId: "in_progress",
						targetIndex: 0,
						updatedAt: 150,
					},
				});
				const startTaskSession = vi.fn();
				const lifecycle = new ProjectTaskLifecycleService({ boardCommands, startTaskSession });

				const result = await executeCreateAndStart(lifecycle, scope, {
					commandId: "interrupted-create-and-start",
					expectedRevision: initial.revision,
					task: TASK_SPEC,
					startedAt: 150,
				});

				expect(result).toMatchObject({
					ok: false,
					operation: { outcomeCode: "superseded" },
					state: { revision: 3 },
				});
				expect(getTaskColumnId(result.state.board, TASK_SPEC.taskId)).toBe("review");
				expect(startTaskSession).not.toHaveBeenCalled();
			} finally {
				cleanup();
			}
		});
	});

	it("does not attach lifecycle effects to a first-seen no-op create or a non-isolated task incorrectly", async () => {
		await withTemporaryHome(async () => {
			const { path: sandboxRoot, cleanup } = createTempDir("quarterdeck-task-lifecycle-preconditions-");
			try {
				const projectPath = join(sandboxRoot, "project-a");
				mkdirSync(projectPath, { recursive: true });
				initGitRepository(projectPath);

				const context = await loadProjectContext(projectPath);
				const initial = await loadProjectState(projectPath);
				const scope = { projectId: context.projectId, projectPath };
				const sessions: Record<string, RuntimeTaskSessionSummary> = {};
				const boardCommands = new ProjectBoardCommandService({ getAuthoritativeSessions: () => sessions });
				await boardCommands.execute(scope, {
					commandId: "seed-task-a",
					expectedRevision: initial.revision,
					command: { ...TASK_SPEC, kind: "create_task", columnId: "review" },
				});
				const startTaskSession = vi.fn(
					async (_scope, request: RuntimeTaskSessionStartRequest, taskCreatedAt: number) => {
						const summary = createTestTaskSessionSummary({
							taskId: request.taskId,
							taskCreatedAt,
							launchOperationId: request.launchOperationId,
							state: "running",
							agentId: request.agentId ?? null,
							pid: 321,
							startedAt: 300,
							updatedAt: 300,
						});
						sessions[request.taskId] = summary;
						return { ok: true, summary };
					},
				);
				const lifecycle = new ProjectTaskLifecycleService({ boardCommands, startTaskSession });

				const collision = await executeCreateAndStart(lifecycle, scope, {
					commandId: "colliding-create-and-start",
					expectedRevision: initial.revision + 1,
					task: TASK_SPEC,
					startedAt: 200,
				});
				expect(collision).toMatchObject({
					ok: false,
					operation: { outcomeCode: "invalid_transition" },
				});
				expect(startTaskSession).not.toHaveBeenCalled();

				const nonIsolatedTask = {
					...TASK_SPEC,
					taskId: "task-shared",
					branch: undefined,
					useWorktree: false,
					createdAt: 400,
				};
				const nonIsolated = await executeCreateAndStart(lifecycle, scope, {
					commandId: "create-and-start-shared",
					expectedRevision: collision.state.revision,
					task: nonIsolatedTask,
					startedAt: 450,
				});
				expect(nonIsolated.ok).toBe(true);
				expect(startTaskSession).toHaveBeenCalledOnce();
				expect(startTaskSession).toHaveBeenCalledWith(
					scope,
					expect.objectContaining({ taskId: "task-shared", useWorktree: false }),
					nonIsolatedTask.createdAt,
					expect.objectContaining({ id: "task-shared" }),
				);
			} finally {
				cleanup();
			}
		});
	});

	it.each(["board.json", "sessions.json", "meta.json"])(
		"stops the exact session once when Trash commits but installing %s fails",
		async (file) => {
			await withBoardStepFixture(async (f) => {
				const interrupted = f.interrupt(file);
				f.getTaskSessionSummary.mockReturnValue(
					createTestTaskSessionSummary({ ...f.intent, sessionInstanceId: "current-launch", pid: 123 }),
				);
				const result = await f.lifecycle.execute(f.scope, f.trash);
				expect(interrupted).toHaveBeenCalledOnce();
				expect(result).toMatchObject({
					ok: true,
					operation: { status: "completed", acceptedBoardRevision: 2 },
					state: { revision: 2 },
				});
				expect(getTaskColumnId(result.state.board, f.trash.taskId)).toBe("trash");
				await f.restart().recover(f.scope);
				expect((await f.lifecycle.execute(f.scope, f.trash)).operation).toEqual(result.operation);
				expect(f.stopTaskSession).toHaveBeenCalledExactlyOnceWith(f.scope, f.trash.taskId, "current-launch");
				expect(f.stopTaskWorkspaceTerminals).toHaveBeenCalledExactlyOnceWith(f.scope, f.trash.taskId);
				expect(f.purgeTaskWorkspace).not.toHaveBeenCalled();
				expect(f.startTaskSession).not.toHaveBeenCalled();
			});
		},
	);

	it.each(["same ID", "startup"])("keeps Trash pending through failed journal recovery until %s", async (retry) => {
		await withBoardStepFixture(async (f) => {
			// Initial install, immediate receipt lookup and the next recovery all fail.
			const interrupted = f.interrupt("board.json", 3);
			await expect(f.lifecycle.execute(f.scope, f.trash)).rejects.toThrow("Interrupted board.json");
			await f.restart().recover(f.scope);
			expect(interrupted).toHaveBeenCalledTimes(3);
			expect(await f.operationStore.listActive(f.scope)).toMatchObject([
				{ operationId: f.trash.operationId, status: "pending", phase: "board_transition", attempt: 2 },
			]);
			expect(f.stopTaskSession).not.toHaveBeenCalled();
			expect(f.stopTaskWorkspaceTerminals).not.toHaveBeenCalled();
			if (retry === "startup") await f.restart().recover(f.scope);
			const result = await f.lifecycle.execute(f.scope, f.trash);
			expect(result.operation.status).toBe("completed");
			expect(getTaskColumnId(result.state.board, f.trash.taskId)).toBe("trash");
			expect(f.stopTaskSession).toHaveBeenCalledOnce();
			expect(f.stopTaskWorkspaceTerminals).toHaveBeenCalledOnce();
			expect(await f.operationStore.listActive(f.scope)).toEqual([]);
		});
	});

	it.each(["before commit", "no-op receipt", "revision conflict"])(
		"runs no effects for a rejected Trash move (%s)",
		async (reason) => {
			await withBoardStepFixture(async (f) => {
				if (reason === "before commit") f.interrupt("state-transaction.json");
				if (reason === "no-op receipt") f.interrupt("meta.json");
				const command = {
					...f.trash,
					...(reason === "no-op receipt" ? { sourceColumnId: "in_progress" as const } : {}),
					...(reason === "revision conflict" ? { expectedRevision: 0 } : {}),
				};
				const result = await f.lifecycle.execute(f.scope, command);
				expect(result.operation).toMatchObject({
					status: "failed",
					outcomeCode:
						reason === "before commit"
							? "internal_error"
							: reason === "no-op receipt"
								? "invalid_transition"
								: "revision_conflict",
				});
				expect(getTaskColumnId(result.state.board, f.trash.taskId)).toBe("review");
				await f.restart().recover(f.scope);
				expect((await f.lifecycle.execute(f.scope, command)).operation).toEqual(result.operation);
				expect(f.stopTaskSession).not.toHaveBeenCalled();
				expect(f.stopTaskWorkspaceTerminals).not.toHaveBeenCalled();
			});
		},
	);

	it.each(["validateTask", "recordBoardAccepted", "setPhase"])(
		"recovers a committed Trash move when %s fails before stop",
		async (step) => {
			await withBoardStepFixture(async (f) => {
				if (step === "validateTask") {
					f.boardCommands.subscribeToCommittedBoardChanges(() => {
						f.loadState.mockRejectedValueOnce(new Error("Interrupted validation"));
					});
				} else {
					// Reservation and board_transition precede the acceptance and stop checkpoints.
					f.interrupt("lifecycle-operations.json", 1, step === "recordBoardAccepted" ? 2 : 3);
				}
				await expect(f.lifecycle.execute(f.scope, f.trash)).rejects.toThrow("Interrupted");
				expect(await f.operationStore.listActive(f.scope)).toHaveLength(1);
				expect(f.stopTaskSession).not.toHaveBeenCalled();
				const retry = await f.lifecycle.execute(f.scope, f.trash);
				expect(retry.operation).toMatchObject({ status: "completed", acceptedBoardRevision: 2 });
				expect(f.stopTaskSession).toHaveBeenCalledOnce();
				expect(f.stopTaskWorkspaceTerminals).toHaveBeenCalledOnce();
			});
		},
	);

	it("does not regress a terminal Trash receipt when the response snapshot fails", async () => {
		await withBoardStepFixture(async (f) => {
			f.stopTaskWorkspaceTerminals.mockImplementationOnce(async () => {
				f.loadState.mockRejectedValueOnce(new Error("Interrupted response read"));
				return { summary: null, requestedSessionInstanceId: null, didExit: true, outcome: "exited" } as const;
			});
			await expect(f.lifecycle.execute(f.scope, f.trash)).rejects.toThrow("Interrupted response read");
			expect(await f.operationStore.get(f.scope, f.trash.operationId)).toMatchObject({
				status: "completed",
				outcomeCode: "completed",
			});
			expect((await f.lifecycle.execute(f.scope, f.trash)).ok).toBe(true);
			expect(f.stopTaskSession).toHaveBeenCalledOnce();
			expect(f.stopTaskWorkspaceTerminals).toHaveBeenCalledOnce();
		});
	});

	it.each(["column", "generation", "session", "launch", "receipt", "fingerprint"])(
		"does not apply Trash effects after losing the original %s",
		async (changed) => {
			await withBoardStepFixture(async (f) => {
				f.interrupt("board.json", 2);
				await expect(f.lifecycle.execute(f.scope, f.trash)).rejects.toThrow("Interrupted");
				const current = await loadProjectState(f.scope.projectPath);
				if (changed === "receipt" || changed === "fingerprint") {
					const path = join(f.statePath, "meta.json");
					const meta = JSON.parse(readFileSync(path, "utf8")) as {
						recentBoardCommands: { commandId: string; fingerprint: string }[];
					};
					if (changed === "receipt") meta.recentBoardCommands = [];
					else {
						const move = meta.recentBoardCommands.find(
							(entry) => entry.commandId === `${f.trash.operationId}:move`,
						);
						if (!move) throw new Error("Missing move receipt");
						move.fingerprint = "0".repeat(64);
					}
					writeFileSync(path, JSON.stringify(meta));
				} else if (changed === "session" || changed === "launch") {
					f.getTaskSessionSummary.mockReturnValue(
						createTestTaskSessionSummary({
							taskId: f.trash.taskId,
							taskCreatedAt: changed === "session" ? 999 : f.trash.taskCreatedAt,
							startedAt: changed === "launch" ? Date.now() + 1000 : 123,
							sessionInstanceId: "new",
						}),
					);
				} else {
					await f.boardCommands.executeBatch(f.scope, {
						commandId: "newer-state",
						expectedRevision: current.revision,
						commands: [
							{ kind: "delete_tasks", taskIds: [f.trash.taskId] },
							{
								...TASK_SPEC,
								kind: "create_task",
								columnId: changed === "column" ? "review" : "trash",
								createdAt: changed === "generation" ? 999 : TASK_SPEC.createdAt,
							},
						],
					});
				}
				const execute = vi.spyOn(f.boardCommands, "executeLifecycleStep");
				const result = await f.lifecycle.execute(f.scope, f.trash);
				expect(result.ok).toBe(false);
				if (changed === "fingerprint") expect(result.operation.outcomeCode).toBe("identity_conflict");
				expect(execute).not.toHaveBeenCalled();
				expect(f.stopTaskSession).not.toHaveBeenCalled();
				expect(f.stopTaskWorkspaceTerminals).not.toHaveBeenCalled();
				expect(f.purgeTaskWorkspace).not.toHaveBeenCalled();
			});
		},
	);

	it.each(["review", "in_progress"] as const)(
		"returns the exact card to %s when a newer live session supersedes a committed Trash move",
		async (sourceColumnId) => {
			await withBoardStepFixture(async (f) => {
				const command = { ...f.trash, sourceColumnId };
				f.interrupt("board.json", 2);
				await expect(f.lifecycle.execute(f.scope, command)).rejects.toThrow("Interrupted");
				const [pending] = await f.operationStore.listActive(f.scope);
				if (!pending) throw new Error("Missing pending Trash operation");
				const newer = createTestTaskSessionSummary({
					taskId: command.taskId,
					taskCreatedAt: command.taskCreatedAt,
					sessionInstanceId: "newer",
					startedAt: pending.requestedAt + 1,
					pid: 123,
				});
				f.getTaskSessionSummary.mockReturnValue(newer);
				await f.restart().recover(f.scope);
				const result = await f.lifecycle.execute(f.scope, command);
				expect(result).toMatchObject({ ok: false, operation: { status: "superseded" }, summary: newer });
				expect(getTaskColumnId(result.state.board, command.taskId)).toBe(sourceColumnId);
				expect(result.state.revision).toBe(3);
				expect(f.stopTaskSession).not.toHaveBeenCalled();
				expect(f.stopTaskWorkspaceTerminals).not.toHaveBeenCalled();
				expect(f.purgeTaskWorkspace).not.toHaveBeenCalled();
			}, sourceColumnId);
		},
	);

	it.each(["stop result", "current summary"])(
		"never moves a replacement session back to Trash after Restore stop rejection (%s)",
		async (evidence) => {
			await withBoardStepFixture(async (f) => {
				const previous = createTestTaskSessionSummary({
					taskId: f.intent.taskId,
					taskCreatedAt: f.intent.taskCreatedAt,
					sessionInstanceId: "old",
					startedAt: 123,
				});
				// Keep the timestamp identical; replacement is proved by the instance, not the clock.
				const replacement = { ...previous, sessionInstanceId: "new", pid: 456 };
				f.getTaskSessionSummary.mockReturnValue(previous);
				f.stopTaskSession.mockImplementationOnce(async () => {
					if (evidence === "current summary") f.getTaskSessionSummary.mockReturnValue(replacement);
					return {
						didExit: false,
						outcome: "failed",
						requestedSessionInstanceId: "old",
						summary: evidence === "stop result" ? replacement : null,
						error: "Session was replaced.",
					};
				});
				const result = await f.lifecycle.execute(f.scope, { ...f.intent, kind: "restore" });
				expect(result.operation.outcomeCode).toBe("stop_failed");
				expect(getTaskColumnId(result.state.board, f.intent.taskId)).toBe("review");
				expect(result.state.revision).toBe(2);
				expect(f.stopTaskSession).toHaveBeenCalledExactlyOnceWith(f.scope, f.intent.taskId, "old");
				expect(f.stopTaskWorkspaceTerminals).not.toHaveBeenCalled();
				expect(f.startTaskSession).not.toHaveBeenCalled();
			}, "trash");
		},
	);

	it("compensates an interrupted Start through execute without launching on the recovered move", async () => {
		await withBoardStepFixture(async (f) => {
			f.interrupt("sessions.json");
			const start = { ...f.intent, kind: "start" } as const;
			const result = await f.lifecycle.execute(f.scope, start);
			expect(result.operation.outcomeCode).toBe("superseded");
			expect(getTaskColumnId(result.state.board, start.taskId)).toBe("review");
			await f.restart().recover(f.scope);
			expect((await f.lifecycle.execute(f.scope, start)).operation).toEqual(result.operation);
			expect(f.startTaskSession).not.toHaveBeenCalled();
		});
	});

	it.each(["restore", "restart"] as const)(
		"does not repeat an unconfirmed %s launch or stop the replacement after a failed state read",
		async (kind) => {
			const column = kind === "restore" ? "trash" : "review";
			await withBoardStepFixture(async (f) => {
				const command = { ...f.intent, kind };
				const previous = createTestTaskSessionSummary({
					taskId: f.intent.taskId,
					taskCreatedAt: f.intent.taskCreatedAt,
					agentId: "codex",
					state: "awaiting_review",
					resumeSessionId: "saved",
					sessionInstanceId: "old",
					startedAt: 200,
				});
				f.getTaskSessionSummary.mockReturnValue(previous);
				f.startTaskSession.mockImplementationOnce(async () => {
					f.loadState.mockRejectedValueOnce(new Error("Interrupted launch response"));
					return {
						ok: true,
						summary: { ...previous, sessionInstanceId: "new", launchOperationId: command.operationId },
					};
				});
				await expect(f.lifecycle.execute(f.scope, command)).rejects.toThrow("Interrupted launch response");
				expect(await f.operationStore.get(f.scope, command.operationId)).toMatchObject({
					status: "pending",
					phase: "starting_session",
				});
				const retry = await f.lifecycle.execute(f.scope, command);
				expect(retry.operation.outcomeCode).toBe(kind === "restore" ? "completed_with_warning" : "superseded");
				expect(f.startTaskSession).toHaveBeenCalledOnce();
				expect(f.stopTaskSession).toHaveBeenCalledOnce();
			}, column);
		},
	);

	it.each(["delete", "clear"] as const)("rejects %s before stopping another task generation", async (kind) => {
		await withBoardStepFixture(async (f) => {
			const { taskId, taskCreatedAt } = f.intent;
			f.getTaskSessionSummary.mockReturnValue(
				createTestTaskSessionSummary({
					taskId,
					taskCreatedAt: taskCreatedAt + 1,
					pid: 123,
					sessionInstanceId: "other",
				}),
			);
			const bulk = { ...f.intent, tasks: [{ taskId, taskCreatedAt }] };
			const outcome =
				kind === "delete"
					? (await f.lifecycle.execute(f.scope, { ...f.intent, kind })).operation
					: (await f.lifecycle.clearTrash(f.scope, bulk)).results[0];
			expect(outcome?.outcomeCode).toBe("stale_task");
			expect(f.stopTaskSession).not.toHaveBeenCalled();
			expect(f.stopTaskWorkspaceTerminals).not.toHaveBeenCalled();
			expect(f.purgeTaskWorkspace).not.toHaveBeenCalled();
			expect(f.onTaskDeleted).not.toHaveBeenCalled();
		}, "trash");
	});

	it.each(["stale", null])("honors an explicit delete target (%s)", async (sessionInstanceId) => {
		await withBoardStepFixture(async (f) => {
			const { taskId, taskCreatedAt } = f.intent;
			f.getTaskSessionSummary.mockReturnValue(
				createTestTaskSessionSummary({ taskId, taskCreatedAt, sessionInstanceId: "current", startedAt: 123 }),
			);
			const result = await f.lifecycle.execute(f.scope, { ...f.intent, kind: "delete", sessionInstanceId });
			expect(result.operation.outcomeCode).toBe("stale_task");
			expect(f.stopTaskSession).not.toHaveBeenCalled();
			expect(f.purgeTaskWorkspace).not.toHaveBeenCalled();
		}, "trash");
	});

	it.each(["observed", null])("binds Clear Trash stop to session %s", async (sessionInstanceId) => {
		await withBoardStepFixture(async (f) => {
			const { taskId, taskCreatedAt } = f.intent;
			if (sessionInstanceId) {
				f.getTaskSessionSummary.mockReturnValue(
					createTestTaskSessionSummary({ taskId, taskCreatedAt, sessionInstanceId, startedAt: 200 }),
				);
			}
			const result = await f.lifecycle.clearTrash(f.scope, { ...f.intent, tasks: [{ taskId, taskCreatedAt }] });
			expect(result.results[0]?.ok).toBe(true);
			expect(f.stopTaskSession).toHaveBeenCalledExactlyOnceWith(f.scope, taskId, sessionInstanceId);
			expect(f.purgeTaskWorkspace).toHaveBeenCalledOnce();
		}, "trash");
	});

	it("does not purge when the stopped session is replaced before delete cleanup", async () => {
		await withBoardStepFixture(async (f) => {
			const { taskId, taskCreatedAt } = f.intent;
			const previous = createTestTaskSessionSummary({
				taskId,
				taskCreatedAt,
				sessionInstanceId: "old",
				startedAt: 123,
			});
			f.getTaskSessionSummary.mockReturnValue(previous);
			f.stopTaskWorkspaceTerminals.mockImplementationOnce(async () => {
				f.getTaskSessionSummary.mockReturnValue({ ...previous, sessionInstanceId: "replacement" });
				return { summary: null, requestedSessionInstanceId: null, didExit: true, outcome: "exited" } as const;
			});
			const result = await f.lifecycle.execute(f.scope, { ...f.intent, kind: "delete" });
			expect(result.operation.outcomeCode).toBe("stale_task");
			expect(getTaskColumnId(result.state.board, taskId)).toBe("trash");
			expect(f.stopTaskSession).toHaveBeenCalledExactlyOnceWith(f.scope, taskId, "old");
			expect(f.purgeTaskWorkspace).not.toHaveBeenCalled();
			expect(f.onTaskDeleted).not.toHaveBeenCalled();
		}, "trash");
	});

	it("does not retarget an interrupted delete to a newer launch during recovery", async () => {
		await withBoardStepFixture(async (f) => {
			const command = { ...f.intent, kind: "delete" } as const;
			f.stopTaskWorkspaceTerminals.mockImplementationOnce(async () => {
				f.loadState.mockRejectedValueOnce(new Error("Interrupted cleanup guard"));
				return { summary: null, requestedSessionInstanceId: null, didExit: true, outcome: "exited" } as const;
			});
			await expect(f.lifecycle.execute(f.scope, command)).rejects.toThrow("Interrupted cleanup guard");
			const [pending] = await f.operationStore.listActive(f.scope);
			if (!pending) throw new Error("Expected pending delete");
			f.getTaskSessionSummary.mockReturnValue(
				createTestTaskSessionSummary({
					taskId: command.taskId,
					taskCreatedAt: command.taskCreatedAt,
					sessionInstanceId: "replacement",
					startedAt: pending.requestedAt + 1,
					pid: 456,
				}),
			);
			await f.restart().recover(f.scope);
			expect((await f.lifecycle.execute(f.scope, command)).operation.outcomeCode).toBe("stale_task");
			expect(f.stopTaskSession).toHaveBeenCalledExactlyOnceWith(f.scope, command.taskId, null);
			expect(f.stopTaskWorkspaceTerminals).toHaveBeenCalledOnce();
			expect(f.purgeTaskWorkspace).not.toHaveBeenCalled();
		}, "trash");
	});

	it.each(["same ID", "startup"])("retries only confirmed delete finalization on %s", async (retry) => {
		await withBoardStepFixture(async (f) => {
			const deletion = { ...f.intent, kind: "delete" } as const;
			const execute = vi.spyOn(f.boardCommands, "executeLifecycleStep");
			f.onTaskDeleted.mockRejectedValueOnce(new Error("Transient ownership cleanup failure"));
			await expect(f.lifecycle.execute(f.scope, deletion)).rejects.toThrow("Transient ownership cleanup failure");
			expect(await f.operationStore.listActive(f.scope)).toMatchObject([
				{ phase: "deleting_card", status: "pending", acceptedBoardRevision: 2 },
			]);
			expect(findCardInBoard((await f.loadState()).board, deletion.taskId)).toBeNull();
			if (retry === "startup") await f.restart().recover(f.scope);
			const result = await f.lifecycle.execute(f.scope, deletion);
			expect(result.operation).toMatchObject({ status: "completed", outcomeCode: "already_applied" });
			expect(f.stopTaskSession).toHaveBeenCalledOnce();
			expect(f.stopTaskWorkspaceTerminals).toHaveBeenCalledOnce();
			expect(f.purgeTaskWorkspace).toHaveBeenCalledOnce();
			expect(execute).toHaveBeenCalledOnce();
			expect(f.onTaskDeleted).toHaveBeenCalledTimes(2);
			expect(f.onTaskDeleted).toHaveBeenLastCalledWith(f.scope, deletion.taskId, deletion.taskCreatedAt);
		}, "trash");
	});

	it("does not repeat a purge after failing to persist the deleting_card checkpoint", async () => {
		await withBoardStepFixture(async (f) => {
			f.purgeTaskWorkspace.mockImplementationOnce(async () => {
				f.interrupt("lifecycle-operations.json");
				return { ok: true, removed: true } as const;
			});
			const deletion = { ...f.intent, kind: "delete" } as const;
			await expect(f.lifecycle.execute(f.scope, deletion)).rejects.toThrow("Interrupted");
			const retry = await f.lifecycle.execute(f.scope, deletion);
			expect(retry.operation.outcomeCode).toBe("worktree_failed");
			expect(getTaskColumnId(retry.state.board, f.trash.taskId)).toBe("trash");
			expect(f.purgeTaskWorkspace).toHaveBeenCalledOnce();
			expect(f.onTaskDeleted).not.toHaveBeenCalled();
		}, "trash");
	});

	it("recovers a committed deletion after install and receipt reads fail without repeating cleanup", async () => {
		await withBoardStepFixture(async (f) => {
			f.interrupt("meta.json", 2);
			const deletion = { ...f.intent, kind: "delete" } as const;
			await expect(f.lifecycle.execute(f.scope, deletion)).rejects.toThrow("Interrupted");
			expect(f.onTaskDeleted).not.toHaveBeenCalled();
			const result = await f.lifecycle.execute(f.scope, deletion);
			expect(result.operation.outcomeCode).toBe("already_applied");
			expect(f.stopTaskSession).toHaveBeenCalledOnce();
			expect(f.purgeTaskWorkspace).toHaveBeenCalledOnce();
			expect(f.onTaskDeleted).toHaveBeenCalledOnce();
		}, "trash");
	});

	it.each([null, "board.json", "sessions.json", "meta.json"])(
		"recovers a start interrupted before %s and compensates without launching twice",
		async (failedFile) => {
			await withTemporaryHome(async () => {
				const { path: sandboxRoot, cleanup } = createTempDir("quarterdeck-task-start-recovery-");
				try {
					const projectPath = join(sandboxRoot, "project-a");
					mkdirSync(projectPath, { recursive: true });
					initGitRepository(projectPath);
					const context = await loadProjectContext(projectPath);
					const initial = await loadProjectState(projectPath);
					const scope = { projectId: context.projectId, projectPath };
					const boardCommands = new ProjectBoardCommandService({ getAuthoritativeSessions: () => ({}) });
					const created = await boardCommands.execute(scope, {
						commandId: "seed-start-recovery",
						expectedRevision: initial.revision,
						command: { ...TASK_SPEC, kind: "create_task", columnId: "review" },
					});
					const operationStore = new ProjectTaskLifecycleOperationStore();
					const command: RuntimeTaskLifecycleCommand = {
						kind: "start",
						operationId: "recover-start-task-a",
						taskId: TASK_SPEC.taskId,
						taskCreatedAt: TASK_SPEC.createdAt,
						expectedRevision: created.state.revision,
					};
					const begun = await operationStore.begin(scope, command);
					await operationStore.update(scope, command.operationId, (operation) => ({
						...operation,
						phase: "board_transition",
					}));
					const write = lockedFileSystem.writeJsonFileAtomic.bind(lockedFileSystem);
					const fault = vi
						.spyOn(lockedFileSystem, "writeJsonFileAtomic")
						.mockImplementation(async (path, payload, options) => {
							if (failedFile && path === join(context.statePath, failedFile))
								throw new Error("Interrupted install");
							await write(path, payload, options);
						});
					const moving = boardCommands.execute(scope, {
						commandId: `${command.operationId}:move`,
						expectedRevision: command.expectedRevision,
						command: {
							kind: "move_task",
							taskId: TASK_SPEC.taskId,
							sourceColumnId: "review",
							targetColumnId: "in_progress",
							targetIndex: 0,
							updatedAt: begun.operation.requestedAt,
						},
					});

					try {
						if (failedFile) await expect(moving).rejects.toThrow("Interrupted install");
						else await moving;
					} finally {
						fault.mockRestore();
					}

					const startTaskSession = vi.fn();
					const lifecycle = new ProjectTaskLifecycleService({
						boardCommands,
						startTaskSession,
						operationStore,
					});
					await lifecycle.recover(scope);
					const recovered = await lifecycle.getOperation(scope, command.operationId);

					expect(recovered).toMatchObject({
						ok: false,
						operation: { status: "failed", outcomeCode: "superseded", phase: "finished" },
					});
					expect(getTaskColumnId(recovered?.state.board ?? initial.board, TASK_SPEC.taskId)).toBe("review");
					expect(startTaskSession).not.toHaveBeenCalled();
					expect(await operationStore.listActive(scope)).toEqual([]);
				} finally {
					cleanup();
				}
			});
		},
	);

	it.each(["board_transition", "archiving_worktree"] as const)(
		"replays branch release after a committed Trash move from %s without purging its workspace",
		async (phase) => {
			await withTemporaryHome(async () => {
				const { path: sandboxRoot, cleanup } = createTempDir("quarterdeck-task-trash-recovery-");
				try {
					const projectPath = join(sandboxRoot, "project-a");
					mkdirSync(projectPath, { recursive: true });
					initGitRepository(projectPath);
					const context = await loadProjectContext(projectPath);
					const initial = await loadProjectState(projectPath);
					const scope = { projectId: context.projectId, projectPath };
					const boardCommands = new ProjectBoardCommandService({ getAuthoritativeSessions: () => ({}) });
					const worktreePath = join(sandboxRoot, "retained-worktree");
					mkdirSync(worktreePath);
					writeFileSync(join(worktreePath, "retained.txt"), "Recoverable task workspace\n");
					const created = await boardCommands.executeBatch(scope, {
						commandId: "seed-trash-recovery",
						expectedRevision: initial.revision,
						commands: [
							{ ...TASK_SPEC, kind: "create_task", columnId: "review" },
							{
								kind: "patch_task",
								taskId: TASK_SPEC.taskId,
								workingDirectory: worktreePath,
								updatedAt: 200,
							},
						],
					});
					const operationStore = new ProjectTaskLifecycleOperationStore();
					const command: RuntimeTaskLifecycleCommand = {
						kind: "trash",
						operationId: "recover-trash-task-a",
						taskId: TASK_SPEC.taskId,
						taskCreatedAt: TASK_SPEC.createdAt,
						expectedRevision: created.state.revision,
						sourceColumnId: "review",
					};
					const begun = await operationStore.begin(scope, command);
					await operationStore.update(scope, command.operationId, (operation) => ({
						...operation,
						phase,
					}));
					await boardCommands.execute(scope, {
						commandId: `${command.operationId}:move`,
						expectedRevision: command.expectedRevision,
						command: {
							kind: "move_task",
							taskId: TASK_SPEC.taskId,
							sourceColumnId: "review",
							targetColumnId: "trash",
							targetIndex: 0,
							updatedAt: begun.operation.requestedAt,
						},
					});

					const stopTaskSession = vi.fn(async (_scope, taskId: string) => ({
						summary: null,
						requestedSessionInstanceId: null,
						didExit: true,
						outcome: "not_running" as const,
						taskId,
					}));
					const purgeTaskWorkspace = vi.fn();
					const lifecycle = new ProjectTaskLifecycleService({
						boardCommands,
						startTaskSession: vi.fn(),
						stopTaskSession,
						purgeTaskWorkspace,
						operationStore,
					});
					await lifecycle.recover(scope);
					await lifecycle.recover(scope);
					const recovered = await lifecycle.getOperation(scope, command.operationId);

					expect(recovered).toMatchObject({
						ok: true,
						operation: { status: "completed", outcomeCode: "completed" },
					});
					expect(getTaskColumnId(recovered?.state.board ?? initial.board, TASK_SPEC.taskId)).toBe("trash");
					expect(stopTaskSession).toHaveBeenCalledTimes(2);
					expect(
						findCardInBoard(recovered?.state.board ?? initial.board, TASK_SPEC.taskId)?.workingDirectory,
					).toBe(worktreePath);
					expect(readFileSync(join(worktreePath, "retained.txt"), "utf8")).toBe("Recoverable task workspace\n");
					expect(archiveTaskWorktreeForTrash).toHaveBeenCalledTimes(1);
					expect(purgeTaskWorkspace).not.toHaveBeenCalled();
				} finally {
					cleanup();
				}
			});
		},
	);

	it("does not repeat Trash effects after its move was durably compensated", async () => {
		await withTemporaryHome(async () => {
			const fixture = createTempDir("quarterdeck-compensated-trash-");
			try {
				const { projectId, repoPath: projectPath } = await loadProjectContext(fixture.path, { folderOnly: true });
				const scope = { projectId, projectPath };
				const boardCommands = new ProjectBoardCommandService({ getAuthoritativeSessions: () => ({}) });
				const seeded = await boardCommands.execute(scope, {
					commandId: "seed",
					expectedRevision: 0,
					command: { ...TASK_SPEC, kind: "create_task", columnId: "review" },
				});
				const operationStore = new ProjectTaskLifecycleOperationStore();
				const command = {
					kind: "trash",
					operationId: "interrupted-trash",
					taskId: TASK_SPEC.taskId,
					taskCreatedAt: TASK_SPEC.createdAt,
					sourceColumnId: "review",
					expectedRevision: seeded.state.revision,
				} as const;
				const { operation } = await operationStore.begin(scope, command);
				const move = await boardCommands.execute(scope, {
					commandId: `${command.operationId}:move`,
					expectedRevision: command.expectedRevision,
					command: {
						kind: "move_task",
						taskId: command.taskId,
						sourceColumnId: "review",
						targetColumnId: "trash",
						targetIndex: 0,
						updatedAt: operation.requestedAt,
					},
				});
				await operationStore.update(scope, command.operationId, (current) => ({
					...current,
					phase: "compensating",
				}));
				await boardCommands.execute(scope, {
					commandId: `${command.operationId}:compensate`,
					expectedRevision: move.state.revision,
					command: {
						kind: "move_task",
						taskId: command.taskId,
						sourceColumnId: "trash",
						targetColumnId: "review",
						targetIndex: 0,
						updatedAt: operation.requestedAt,
					},
				});
				const stopTaskSession = vi.fn();
				const archiveTaskWorktree = vi.fn();
				const lifecycle = new ProjectTaskLifecycleService({
					boardCommands,
					operationStore,
					stopTaskSession,
					archiveTaskWorktree,
					startTaskSession: vi.fn(),
				});
				await lifecycle.recover(scope);
				const result = await lifecycle.getOperation(scope, command.operationId);
				expect(result).toMatchObject({ ok: false, operation: { outcomeCode: "superseded" } });
				expect(getTaskColumnId((await loadProjectState(projectPath)).board, command.taskId)).toBe("review");
				expect(stopTaskSession).not.toHaveBeenCalled();
				expect(archiveTaskWorktree).not.toHaveBeenCalled();
			} finally {
				fixture.cleanup();
			}
		});
	});

	it("ignores legacy links and pending linked-start plans during trash and replay", async () => {
		await withTemporaryHome(async () => {
			const { path: sandboxRoot, cleanup } = createTempDir("quarterdeck-task-trash-linked-");
			try {
				const projectPath = join(sandboxRoot, "project-a");
				mkdirSync(projectPath, { recursive: true });
				initGitRepository(projectPath);
				const context = await loadProjectContext(projectPath);
				const initial = await loadProjectState(projectPath);
				const scope = { projectId: context.projectId, projectPath };
				const sessions: Record<string, RuntimeTaskSessionSummary> = {};
				const boardCommands = new ProjectBoardCommandService({ getAuthoritativeSessions: () => sessions });
				const parentTask = {
					...TASK_SPEC,
					taskId: "review-parent",
					createdAt: 201,
					useWorktree: false,
					branch: undefined,
				};
				const childTask = {
					...TASK_SPEC,
					taskId: "unstarted-child",
					createdAt: 202,
					useWorktree: false,
					branch: undefined,
				};
				let parentCreated = await boardCommands.execute(scope, {
					commandId: "seed-linked-parent",
					expectedRevision: initial.revision,
					command: { ...parentTask, kind: "create_task", columnId: "in_progress" },
				});
				parentCreated = await boardCommands.execute(scope, {
					commandId: "parent-completed",
					expectedRevision: parentCreated.state.revision,
					command: { kind: "move_task", taskId: parentTask.taskId, targetColumnId: "review", updatedAt: 201 },
				});
				const childCreated = await boardCommands.execute(scope, {
					commandId: "seed-linked-child",
					expectedRevision: parentCreated.state.revision,
					command: { ...childTask, kind: "create_task", columnId: "review" },
				});
				const startTaskSession = vi.fn(
					async (_scope, request: RuntimeTaskSessionStartRequest, taskCreatedAt: number) => {
						const summary = createTestTaskSessionSummary({
							taskId: request.taskId,
							taskCreatedAt,
							launchOperationId: request.launchOperationId,
							sessionInstanceId: `session-${request.taskId}`,
							state: "running",
							agentId: "codex",
							pid: 808,
							startedAt: 300,
							updatedAt: 300,
						});
						sessions[request.taskId] = summary;
						return { ok: true as const, summary };
					},
				);
				const lifecycle = new ProjectTaskLifecycleService({ boardCommands, startTaskSession });
				const command: RuntimeTaskLifecycleCommand = {
					kind: "trash",
					operationId: "trash-linked-parent",
					taskId: parentTask.taskId,
					taskCreatedAt: parentTask.createdAt,
					expectedRevision: childCreated.state.revision,
					sourceColumnId: "review",
				};

				writeFileSync(
					join(context.statePath, "board.json"),
					JSON.stringify({
						...childCreated.state.board,
						dependencies: [
							{ id: "old-link", fromTaskId: childTask.taskId, toTaskId: parentTask.taskId, createdAt: 203 },
						],
					}),
				);
				const operationStore = new ProjectTaskLifecycleOperationStore();
				const begun = await operationStore.begin(scope, command);
				writeFileSync(
					getProjectLifecycleOperationsPath(scope.projectId),
					JSON.stringify({
						version: 1,
						operations: [
							{
								...begun.operation,
								plannedLinkedTaskIds: [childTask.taskId],
								childOperationIds: ["legacy-linked-0"],
							},
						],
					}),
				);
				const result = await lifecycle.execute(scope, command);
				const replayed = await lifecycle.execute(scope, command);

				expect(result).toMatchObject({
					ok: true,
					operation: {
						status: "completed",
					},
				});
				expect(getTaskColumnId(result.state.board, parentTask.taskId)).toBe("trash");
				expect(getTaskColumnId(result.state.board, childTask.taskId)).toBe("review");
				expect(startTaskSession).not.toHaveBeenCalled();
				expect(replayed).toEqual(result);
				expect(startTaskSession).not.toHaveBeenCalled();
			} finally {
				cleanup();
			}
		});
	});

	it("reconciles a lost restore launch response and ignores viewport changes on retry", async () => {
		await withTemporaryHome(async () => {
			const { path: sandboxRoot, cleanup } = createTempDir("quarterdeck-task-restore-recovery-");
			try {
				const projectPath = join(sandboxRoot, "project-a");
				mkdirSync(projectPath, { recursive: true });
				initGitRepository(projectPath);
				const context = await loadProjectContext(projectPath);
				const initial = await loadProjectState(projectPath);
				const scope = { projectId: context.projectId, projectPath };
				const sessions: Record<string, RuntimeTaskSessionSummary> = {};
				const boardCommands = new ProjectBoardCommandService({ getAuthoritativeSessions: () => sessions });
				const created = await boardCommands.execute(scope, {
					commandId: "seed-restore-recovery",
					expectedRevision: initial.revision,
					command: { ...TASK_SPEC, kind: "create_task", columnId: "trash" },
				});
				const operationStore = new ProjectTaskLifecycleOperationStore();
				const command: Extract<RuntimeTaskLifecycleCommand, { kind: "restore" }> = {
					kind: "restore",
					operationId: "recover-restore-task-a",
					taskId: TASK_SPEC.taskId,
					taskCreatedAt: TASK_SPEC.createdAt,
					expectedRevision: created.state.revision,
					cols: 100,
					rows: 30,
				};
				const begun = await operationStore.begin(scope, command);
				await operationStore.update(scope, command.operationId, (operation) => ({
					...operation,
					phase: "board_transition",
				}));
				await boardCommands.execute(scope, {
					commandId: `${command.operationId}:move`,
					expectedRevision: command.expectedRevision,
					command: {
						kind: "move_task",
						taskId: TASK_SPEC.taskId,
						sourceColumnId: "trash",
						targetColumnId: "review",
						targetIndex: 0,
						updatedAt: begun.operation.requestedAt,
					},
				});

				sessions[TASK_SPEC.taskId] = createTestTaskSessionSummary({
					taskId: TASK_SPEC.taskId,
					sessionInstanceId: "restore-session",
					launchOperationId: command.operationId,
					state: "awaiting_review",
					agentId: "codex",
					pid: 987,
					startedAt: 500,
					updatedAt: 500,
				});
				const startTaskSession = vi.fn();
				const stopTaskSession = vi.fn();
				const ensureTaskWorktree = vi.fn(async () => ({
					ok: true as const,
					path: join(projectPath, ".quarterdeck", "task-a"),
					baseRef: "main",
					baseCommit: "abc123",
					branch: TASK_SPEC.branch,
				}));
				const lifecycle = new ProjectTaskLifecycleService({
					boardCommands,
					startTaskSession,
					stopTaskSession,
					getTaskSessionSummary: (_scope, taskId) => sessions[taskId] ?? null,
					ensureTaskWorktree,
					operationStore,
				});
				await lifecycle.recover(scope);
				const recovered = await lifecycle.getOperation(scope, command.operationId);
				const geometryRetry = await lifecycle.execute(scope, { ...command, cols: 48, rows: 12 });

				expect(recovered).toMatchObject({
					ok: true,
					operation: { status: "completed", outcomeCode: "already_applied" },
					summary: { sessionInstanceId: "restore-session", launchOperationId: command.operationId },
				});
				expect(geometryRetry.ok).toBe(true);
				expect(getTaskColumnId(geometryRetry.state.board, TASK_SPEC.taskId)).toBe("review");
				expect(startTaskSession).not.toHaveBeenCalled();
				expect(stopTaskSession).not.toHaveBeenCalled();
				expect(ensureTaskWorktree).not.toHaveBeenCalled();
				expect(completeTaskWorktreeTrashRestore).not.toHaveBeenCalled();
				expect(fingerprintTaskLifecycleCommand(command)).toBe(
					fingerprintTaskLifecycleCommand({ ...command, cols: 48, rows: 12 }),
				);
			} finally {
				cleanup();
			}
		});
	});

	it("does not let a stale restore failure move a newer running projection back to Trash", async () => {
		await withTemporaryHome(async () => {
			const { path: sandboxRoot, cleanup } = createTempDir("quarterdeck-task-stale-compensation-");
			try {
				const projectPath = join(sandboxRoot, "project-a");
				mkdirSync(projectPath, { recursive: true });
				initGitRepository(projectPath);
				const context = await loadProjectContext(projectPath);
				const initial = await loadProjectState(projectPath);
				const scope = { projectId: context.projectId, projectPath };
				const boardCommands = new ProjectBoardCommandService({ getAuthoritativeSessions: () => ({}) });
				const created = await boardCommands.execute(scope, {
					commandId: "seed-stale-compensation",
					expectedRevision: initial.revision,
					command: {
						...TASK_SPEC,
						kind: "create_task",
						columnId: "trash",
						useWorktree: true,
					},
				});
				const lifecycle = new ProjectTaskLifecycleService({
					boardCommands,
					startTaskSession: vi.fn(),
					stopTaskSession: async (_scope, taskId) => {
						if (taskId !== TASK_SPEC.taskId)
							return { didExit: true, outcome: "not_running", summary: null, requestedSessionInstanceId: null };
						const state = await loadProjectState(projectPath);
						await boardCommands.execute(scope, {
							commandId: "newer-running-projection",
							expectedRevision: state.revision,
							command: {
								kind: "move_task",
								taskId: TASK_SPEC.taskId,
								sourceColumnId: "review",
								targetColumnId: "in_progress",
								targetIndex: 0,
								updatedAt: 900,
							},
						});
						return { didExit: true, outcome: "not_running", summary: null, requestedSessionInstanceId: null };
					},
				});

				const result = await lifecycle.execute(scope, {
					kind: "restore",
					operationId: "stale-restore-failure",
					taskId: TASK_SPEC.taskId,
					taskCreatedAt: TASK_SPEC.createdAt,
					expectedRevision: created.state.revision,
				});

				expect(result).toMatchObject({
					ok: false,
					operation: { outcomeCode: "compensation_failed" },
				});
				expect(getTaskColumnId(result.state.board, TASK_SPEC.taskId)).toBe("in_progress");
			} finally {
				cleanup();
			}
		});
	});

	it("reconciles an interrupted Restart with its exact launched session without stopping it", async () => {
		await withTemporaryHome(async () => {
			const fixture = createTempDir("quarterdeck-restart-receipt-");
			try {
				const { projectId, repoPath: projectPath } = await loadProjectContext(fixture.path, { folderOnly: true });
				const scope = { projectId, projectPath };
				const boardCommands = new ProjectBoardCommandService({ getAuthoritativeSessions: () => ({}) });
				const seeded = await boardCommands.execute(scope, {
					commandId: "seed",
					expectedRevision: 0,
					command: { ...TASK_SPEC, kind: "create_task", columnId: "review" },
				});
				const command = {
					kind: "restart",
					operationId: "restart-with-lost-response",
					taskId: TASK_SPEC.taskId,
					taskCreatedAt: TASK_SPEC.createdAt,
					expectedRevision: seeded.state.revision,
					sessionInstanceId: "old-session",
				} as const;
				const operationStore = new ProjectTaskLifecycleOperationStore();
				await operationStore.begin(scope, command);
				await operationStore.update(scope, command.operationId, (current) => ({
					...current,
					phase: "starting_session",
				}));
				const summary = createTestTaskSessionSummary({
					taskId: command.taskId,
					taskCreatedAt: command.taskCreatedAt,
					sessionInstanceId: "new-session",
					launchOperationId: command.operationId,
					startedAt: 300,
				});
				const stopTaskSession = vi.fn();
				const startTaskSession = vi.fn();
				const lifecycle = new ProjectTaskLifecycleService({
					boardCommands,
					operationStore,
					stopTaskSession,
					startTaskSession,
					getTaskSessionSummary: () => summary,
				});
				await lifecycle.recover(scope);
				expect(await lifecycle.getOperation(scope, command.operationId)).toMatchObject({
					ok: true,
					operation: { outcomeCode: "already_applied" },
					summary,
				});
				expect(stopTaskSession).not.toHaveBeenCalled();
				expect(startTaskSession).not.toHaveBeenCalled();
			} finally {
				fixture.cleanup();
			}
		});
	});

	it("restarts In Progress work without claiming Running before provider confirmation", async () => {
		await withTemporaryHome(async () => {
			const { path: sandboxRoot, cleanup } = createTempDir("quarterdeck-task-restart-confirmation-");
			try {
				const projectPath = join(sandboxRoot, "project-a");
				mkdirSync(projectPath, { recursive: true });
				initGitRepository(projectPath);
				const context = await loadProjectContext(projectPath);
				const initial = await loadProjectState(projectPath);
				const scope = { projectId: context.projectId, projectPath };
				const boardCommands = new ProjectBoardCommandService({ getAuthoritativeSessions: () => ({}) });
				const created = await boardCommands.execute(scope, {
					commandId: "seed-restart-confirmation",
					expectedRevision: initial.revision,
					command: { ...TASK_SPEC, kind: "create_task", columnId: "in_progress", useWorktree: false },
				});
				const stopTaskSession = vi.fn(async () => ({
					summary: createTestTaskSessionSummary({
						taskId: TASK_SPEC.taskId,
						state: "awaiting_review",
						reviewReason: "interrupted",
						pid: null,
					}),
					requestedSessionInstanceId: "old-session",
					didExit: true,
					outcome: "exited" as const,
				}));
				const restartedSummary = createTestTaskSessionSummary({
					taskId: TASK_SPEC.taskId,
					state: "awaiting_review",
					reviewReason: "attention",
					pid: 456,
					sessionInstanceId: "new-session",
					startedAt: 300,
					launchOperationId: "restart-without-false-running",
				});
				const startTaskSession = vi.fn(async () => ({ ok: true, summary: restartedSummary }));
				const lifecycle = new ProjectTaskLifecycleService({
					boardCommands,
					startTaskSession,
					stopTaskSession,
					getTaskSessionSummary: () => ({
						...restartedSummary,
						pid: null,
						sessionInstanceId: "old-session",
						launchOperationId: null,
					}),
				});

				const result = await lifecycle.execute(scope, {
					kind: "restart",
					operationId: "restart-without-false-running",
					taskId: TASK_SPEC.taskId,
					taskCreatedAt: TASK_SPEC.createdAt,
					expectedRevision: created.state.revision,
					sessionInstanceId: "old-session",
				});

				expect(result.ok).toBe(true);
				expect(result.summary).toEqual(restartedSummary);
				expect(startTaskSession).toHaveBeenCalledWith(
					scope,
					expect.objectContaining({
						taskId: TASK_SPEC.taskId,
						resumeConversation: true,
						awaitReview: true,
					}),
					TASK_SPEC.createdAt,
					expect.objectContaining({ id: TASK_SPEC.taskId }),
				);
			} finally {
				cleanup();
			}
		});
	});

	it("rejects pins while deletion is waiting for session shutdown", async () => {
		await withTemporaryHome(async () => {
			const fixture = createTempDir("quarterdeck-pin-delete-race-");
			const stopped = createDeferred();
			const stopping = createDeferred();
			try {
				const context = await loadProjectContext(fixture.path, { folderOnly: true });
				const scope = { projectId: context.projectId, projectPath: context.repoPath };
				const initial = await loadProjectState(fixture.path);
				const boardCommands = new ProjectBoardCommandService({ getAuthoritativeSessions: () => ({}) });
				const created = await boardCommands.execute(scope, {
					commandId: "seed-race",
					expectedRevision: initial.revision,
					command: { ...TASK_SPEC, kind: "create_task", columnId: "trash" },
				});
				const purgeTaskWorkspace = vi.fn(async () => ({ ok: true, removed: false }));
				const lifecycle = new ProjectTaskLifecycleService({
					boardCommands,
					startTaskSession: vi.fn(),
					purgeTaskWorkspace,
					stopTaskSession: async (_scope, taskId) => {
						stopping.resolve();
						await stopped.promise;
						return {
							summary: null,
							requestedSessionInstanceId: null,
							didExit: true,
							outcome: "not_running",
							taskId,
						};
					},
				});
				const deleting = lifecycle.execute(scope, {
					kind: "delete",
					operationId: "delete-race",
					expectedRevision: created.state.revision,
					taskId: TASK_SPEC.taskId,
					taskCreatedAt: TASK_SPEC.createdAt,
				});
				await stopping.promise;
				try {
					// A separate service still sees the durable reservation; no shared in-memory lock is required.
					const otherCommands = new ProjectBoardCommandService({ getAuthoritativeSessions: () => ({}) });
					for (const kind of ["update_task", "patch_task"] as const) {
						await expect(
							otherCommands.executeClientBatch(scope, {
								commandId: `pin-race-${kind}`,
								expectedRevision: created.state.revision,
								commands: [
									{
										kind,
										taskId: TASK_SPEC.taskId,
										prompt: TASK_SPEC.prompt,
										baseRef: TASK_SPEC.baseRef,
										pinned: true,
										updatedAt: 200,
									},
								],
							}),
						).rejects.toThrow("permanent deletion is in progress");
					}
					expect(findCardInBoard((await loadProjectState(fixture.path)).board, TASK_SPEC.taskId)?.pinned).not.toBe(
						true,
					);
					expect(purgeTaskWorkspace).not.toHaveBeenCalled();
				} finally {
					stopped.resolve();
					await deleting;
				}
				expect((await deleting).ok).toBe(true);
				expect(purgeTaskWorkspace).toHaveBeenCalledTimes(1);
			} finally {
				stopped.resolve();
				fixture.cleanup();
			}
		});
	});

	it("rejects pinned trash deletion before stopping sessions or purging workspaces", async () => {
		await withTemporaryHome(async () => {
			const fixture = createTempDir("quarterdeck-pinned-trash-");
			try {
				const context = await loadProjectContext(fixture.path, { folderOnly: true });
				const scope = { projectId: context.projectId, projectPath: context.repoPath };
				const initial = await loadProjectState(fixture.path);
				const boardCommands = new ProjectBoardCommandService({ getAuthoritativeSessions: () => ({}) });
				const created = await boardCommands.execute(scope, {
					commandId: "seed-pinned",
					expectedRevision: initial.revision,
					command: { ...TASK_SPEC, kind: "create_task", columnId: "trash", pinned: true },
				});
				const stopTaskSession = vi.fn();
				const purgeTaskWorkspace = vi.fn();
				const lifecycle = new ProjectTaskLifecycleService({
					boardCommands,
					startTaskSession: vi.fn(),
					stopTaskSession,
					purgeTaskWorkspace,
				});
				const result = await lifecycle.execute(scope, {
					kind: "delete",
					operationId: "delete-pinned",
					expectedRevision: created.state.revision,
					taskId: TASK_SPEC.taskId,
					taskCreatedAt: TASK_SPEC.createdAt,
				});
				expect(result.ok).toBe(false);
				expect(result.error).toContain("Unpin");
				const bulk = await lifecycle.clearTrash(scope, {
					operationId: "clear-pinned",
					expectedRevision: created.state.revision,
					tasks: [{ taskId: TASK_SPEC.taskId, taskCreatedAt: TASK_SPEC.createdAt }],
				});
				expect(bulk.results[0]?.ok).toBe(false);
				expect(findCardInBoard((await loadProjectState(fixture.path)).board, TASK_SPEC.taskId)?.pinned).toBe(true);
				expect(stopTaskSession).not.toHaveBeenCalled();
				expect(purgeTaskWorkspace).not.toHaveBeenCalled();
			} finally {
				fixture.cleanup();
			}
		});
	});

	it("compensates Trash and blocks permanent deletion when the process stop times out", async () => {
		await withTemporaryHome(async () => {
			const { path: sandboxRoot, cleanup } = createTempDir("quarterdeck-task-stop-timeout-");
			try {
				const projectPath = join(sandboxRoot, "project-a");
				mkdirSync(projectPath, { recursive: true });
				initGitRepository(projectPath);
				const context = await loadProjectContext(projectPath);
				const initial = await loadProjectState(projectPath);
				const scope = { projectId: context.projectId, projectPath };
				const boardCommands = new ProjectBoardCommandService({ getAuthoritativeSessions: () => ({}) });
				const reviewTask = { ...TASK_SPEC, taskId: "task-review", createdAt: 101 };
				const trashTask = { ...TASK_SPEC, taskId: "task-trash", createdAt: 102 };
				const first = await boardCommands.execute(scope, {
					commandId: "seed-timeout-review",
					expectedRevision: initial.revision,
					command: { ...reviewTask, kind: "create_task", columnId: "review" },
				});
				const second = await boardCommands.execute(scope, {
					commandId: "seed-timeout-trash",
					expectedRevision: first.state.revision,
					command: { ...trashTask, kind: "create_task", columnId: "trash" },
				});
				const stopTaskSession = vi.fn(async () => ({
					summary: createTestTaskSessionSummary({
						state: "awaiting_review",
						reviewReason: "interrupted",
						pid: 456,
					}),
					requestedSessionInstanceId: "live-session",
					didExit: false,
					outcome: "timed_out" as const,
					error: "Task session did not exit before the timeout.",
				}));
				const purgeTaskWorkspace = vi.fn();
				const lifecycle = new ProjectTaskLifecycleService({
					boardCommands,
					startTaskSession: vi.fn(),
					stopTaskSession,
					getTaskSessionSummary: (_scope, taskId) =>
						createTestTaskSessionSummary({
							taskId,
							taskCreatedAt: taskId === reviewTask.taskId ? reviewTask.createdAt : trashTask.createdAt,
							sessionInstanceId: "live-session",
							pid: 456,
						}),
					purgeTaskWorkspace,
				});

				const trashed = await lifecycle.execute(scope, {
					kind: "trash",
					operationId: "trash-timeout",
					taskId: reviewTask.taskId,
					taskCreatedAt: reviewTask.createdAt,
					expectedRevision: second.state.revision,
					sourceColumnId: "review",
				});
				const stateAfterTrash = await loadProjectState(projectPath);
				const deleted = await lifecycle.execute(scope, {
					kind: "delete",
					operationId: "delete-timeout",
					taskId: trashTask.taskId,
					taskCreatedAt: trashTask.createdAt,
					expectedRevision: stateAfterTrash.revision,
					sessionInstanceId: "live-session",
				});

				expect(trashed.operation.outcomeCode).toBe("stop_timed_out");
				expect(getTaskColumnId(trashed.state.board, reviewTask.taskId)).toBe("review");
				expect(deleted.operation.outcomeCode).toBe("stop_timed_out");
				expect(findCardInBoard(deleted.state.board, trashTask.taskId)).not.toBeNull();
				expect(archiveTaskWorktreeForTrash).not.toHaveBeenCalled();
				expect(purgeTaskWorkspace).not.toHaveBeenCalled();
			} finally {
				cleanup();
			}
		});
	});

	it("finishes a delete from its receipt after a crash following card removal", async () => {
		await withTemporaryHome(async () => {
			const { path: sandboxRoot, cleanup } = createTempDir("quarterdeck-task-delete-recovery-");
			try {
				const projectPath = join(sandboxRoot, "project-a");
				mkdirSync(projectPath, { recursive: true });
				initGitRepository(projectPath);
				const context = await loadProjectContext(projectPath);
				const initial = await loadProjectState(projectPath);
				const scope = { projectId: context.projectId, projectPath };
				const boardCommands = new ProjectBoardCommandService({ getAuthoritativeSessions: () => ({}) });
				const created = await boardCommands.execute(scope, {
					commandId: "seed-delete-recovery",
					expectedRevision: initial.revision,
					command: { ...TASK_SPEC, kind: "create_task", columnId: "trash" },
				});
				const operationStore = new ProjectTaskLifecycleOperationStore();
				const command: RuntimeTaskLifecycleCommand = {
					kind: "delete",
					operationId: "recover-delete-task-a",
					taskId: TASK_SPEC.taskId,
					taskCreatedAt: TASK_SPEC.createdAt,
					expectedRevision: created.state.revision,
				};
				await operationStore.begin(scope, command);
				await operationStore.update(scope, command.operationId, (operation) => ({
					...operation,
					phase: "deleting_card",
				}));
				await boardCommands.execute(scope, {
					commandId: `${command.operationId}:delete`,
					expectedRevision: command.expectedRevision,
					command: { kind: "delete_tasks", taskIds: [TASK_SPEC.taskId] },
				});
				const stopTaskSession = vi.fn();
				const purgeTaskWorkspace = vi.fn();
				const onTaskDeleted = vi.fn(async () => {});
				const lifecycle = new ProjectTaskLifecycleService({
					boardCommands,
					startTaskSession: vi.fn(),
					stopTaskSession,
					purgeTaskWorkspace,
					onTaskDeleted,
					operationStore,
				});

				await lifecycle.recover(scope);
				const recovered = await lifecycle.getOperation(scope, command.operationId);

				expect(recovered).toMatchObject({
					ok: true,
					operation: { status: "completed", outcomeCode: "already_applied" },
				});
				expect(findCardInBoard(recovered?.state.board ?? initial.board, TASK_SPEC.taskId)).toBeNull();
				expect(onTaskDeleted).toHaveBeenCalledExactlyOnceWith(scope, TASK_SPEC.taskId, TASK_SPEC.createdAt);
				expect(stopTaskSession).not.toHaveBeenCalled();
				expect(purgeTaskWorkspace).not.toHaveBeenCalled();
			} finally {
				cleanup();
			}
		});
	});
});
