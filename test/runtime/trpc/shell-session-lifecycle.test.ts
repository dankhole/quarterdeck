import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	getRuntimeDetailTerminalTaskId,
	getRuntimeTaskWorkspaceTerminalId,
	parseRuntimeTaskWorkspaceTerminalId,
	RUNTIME_HOME_TERMINAL_TASK_ID,
	type RuntimeBoardCard,
	type RuntimeBoardData,
	type RuntimeTaskSessionSummary,
	TaskResourceOperationCoordinator,
} from "../../../src/core";
import { handleSendTaskSessionInput } from "../../../src/trpc/handlers/send-task-session-input";
import { handleStartShellSession } from "../../../src/trpc/handlers/start-shell-session";
import { handleStopTaskSession } from "../../../src/trpc/handlers/stop-task-session";
import type * as GitUtils from "../../../src/workdir/git-utils";
import { createTestRuntimeConfigState } from "../../utilities/runtime-config-factory";
import { createTestTaskSessionSummary } from "../../utilities/task-session-factory";

const mocks = vi.hoisted(() => ({
	readProjectBoardUnderLock: vi.fn(),
	loadProjectScopeById: vi.fn(),
	hasPendingTaskLifecycleUnderLock: vi.fn(),
	ensureTaskWorktreeIfDoesntExist: vi.fn(),
	assertTaskWorktreeReadyForLaunch: vi.fn(),
	getPendingTaskPatchRestore: vi.fn(),
	readGitHeadInfo: vi.fn(),
}));
vi.mock("../../../src/state/project-state.js", () => ({ loadProjectScopeById: mocks.loadProjectScopeById }));
vi.mock("../../../src/state/project-state-index.js", () => ({
	readProjectBoardUnderLock: mocks.readProjectBoardUnderLock,
}));
vi.mock("../../../src/state/project-state-transaction.js", () => ({
	withProjectStateLock: (_id: string, operation: () => Promise<unknown>) => operation(),
}));
vi.mock("../../../src/state/project-task-lifecycle-operation-store.js", () => ({
	hasPendingTaskLifecycleUnderLock: mocks.hasPendingTaskLifecycleUnderLock,
}));
vi.mock("../../../src/workdir/git-utils.js", async (importOriginal) => ({
	...(await importOriginal<typeof GitUtils>()),
	readGitHeadInfo: mocks.readGitHeadInfo,
}));
vi.mock("../../../src/workdir/task-worktree-cleanup-path.js", () => ({
	resolveTaskWorktreeCleanupPath: async ({ existingPath }: { existingPath?: string }) =>
		existingPath ?? "/tmp/task-workspace",
}));
vi.mock("../../../src/workdir/task-worktree-identity.js", () => ({
	getTaskWorktreePathKey: async (path: string) =>
		path === "/private/tmp/task-workspace" ? "/tmp/task-workspace" : path,
}));
vi.mock("../../../src/workdir/task-worktree-restore.js", () => ({
	getPendingTaskPatchRestore: mocks.getPendingTaskPatchRestore,
	taskWorktreeEntryExists: async () => false,
}));
vi.mock("../../../src/workdir/task-worktree-lifecycle.js", () => ({
	ensureTaskWorktreeIfDoesntExist: mocks.ensureTaskWorktreeIfDoesntExist,
	getTaskWorktreePath: () => "/tmp/task-workspace",
}));
vi.mock("../../../src/workdir/task-worktree-setup.js", () => ({
	assertTaskWorktreeReadyForLaunch: mocks.assertTaskWorktreeReadyForLaunch,
}));

function deferred() {
	let resolve!: () => void;
	const promise = new Promise<void>((complete) => {
		resolve = complete;
	});
	return { promise, resolve };
}

const scope = { projectId: "project-1", projectPath: "/tmp/project-1" };
const shellTaskId = getRuntimeDetailTerminalTaskId("task-1");
const detailRequest = { taskId: shellTaskId, projectTaskId: "task-1", taskCreatedAt: 1, baseRef: "main" };
const homeRequest = { taskId: RUNTIME_HOME_TERMINAL_TASK_ID, baseRef: "main" };
const commandTaskId = getRuntimeTaskWorkspaceTerminalId("task-1", "command", "server");
const commandRequest = {
	taskId: commandTaskId,
	projectTaskId: "task-1",
	workspace: { kind: "command", tabId: "server", taskCreatedAt: 1 },
};
const savedCommand = { id: "server", label: "Serve", command: "serve --port 7000" };
const expectedCommandDigest = createHash("sha256")
	.update(JSON.stringify([savedCommand.label, savedCommand.command, "run", null]))
	.digest("hex");
const guardedCommandRequest = {
	...commandRequest,
	workspace: { ...commandRequest.workspace, expectedCommandDigest },
};

function board(columnId: "review" | "trash" | null = "review", card: Partial<RuntimeBoardCard> = {}): RuntimeBoardData {
	return {
		columns: columnId
			? [
					{
						id: columnId,
						title: columnId,
						cards: [
							{ id: "task-1", title: "Task", prompt: "", baseRef: "main", createdAt: 1, updatedAt: 1, ...card },
						],
					},
				]
			: [],
	};
}

function dependencies(taskResourceOperations = new TaskResourceOperationCoordinator()) {
	const manager = {
		store: { getSummary: vi.fn((): RuntimeTaskSessionSummary | null => null) },
		getTaskSessionProcessIdentity: vi.fn(() => ({ sessionInstanceId: "exact", agentId: null })),
		writeInput: vi.fn((taskId: string) => createTestTaskSessionSummary({ taskId, agentId: null, pid: 123 })),
		startShellSession: vi.fn(async ({ taskId }: { taskId: string }) =>
			createTestTaskSessionSummary({ taskId, agentId: null, state: "running", pid: 123 }),
		),
		stopTaskSessionAndWaitForExit: vi.fn(async () => ({
			summary: null,
			requestedSessionInstanceId: null,
			didExit: true,
			outcome: "exited" as const,
		})),
	};
	return {
		manager,
		taskResourceOperations,
		getScopedTerminalManager: vi.fn(async () => manager as never),
		resolveInteractiveShellCommand: () => ({ binary: "/bin/sh", args: [] }),
		config: { loadScopedRuntimeConfig: vi.fn(async () => createTestRuntimeConfigState({ shortcuts: [] })) },
		assignPreparedTaskWorktree: vi.fn(async () => {}),
	};
}

beforeEach(() => {
	mocks.readProjectBoardUnderLock.mockReset().mockResolvedValue(board());
	mocks.loadProjectScopeById.mockReset().mockResolvedValue({ repoPath: scope.projectPath, folderOnly: false });
	mocks.hasPendingTaskLifecycleUnderLock.mockReset().mockResolvedValue(false);
	mocks.getPendingTaskPatchRestore.mockReset().mockResolvedValue(null);
	mocks.readGitHeadInfo.mockReset().mockResolvedValue({ branch: null });
	mocks.ensureTaskWorktreeIfDoesntExist.mockReset().mockResolvedValue({ ok: true, path: "/tmp/task-workspace" });
	mocks.assertTaskWorktreeReadyForLaunch.mockReset().mockResolvedValue(undefined);
});

describe("manual shell resource admission", () => {
	it.each([
		{ taskId: "task-1", projectTaskId: "task-1", baseRef: "main" },
		{ taskId: shellTaskId, baseRef: "main" },
		{ taskId: getRuntimeDetailTerminalTaskId("other"), projectTaskId: "task-1", baseRef: "main" },
		{ ...homeRequest, projectTaskId: "task-1" },
	])("rejects mismatched shell/workspace identity: %j", async (input) => {
		const deps = dependencies();
		await expect(handleStartShellSession(scope, input, deps)).resolves.toMatchObject({ ok: false });
		expect(deps.getScopedTerminalManager).not.toHaveBeenCalled();
		expect(mocks.ensureTaskWorktreeIfDoesntExist).not.toHaveBeenCalled();
	});

	it("reports a new shell, then an existing shell to a caller with no browser session history", async () => {
		const deps = dependencies();
		const retained = createTestTaskSessionSummary({
			taskId: RUNTIME_HOME_TERMINAL_TASK_ID,
			agentId: null,
			state: "running",
			pid: 123,
			sessionInstanceId: "retained-shell-instance",
		});
		deps.manager.startShellSession.mockImplementation(async () => {
			deps.manager.store.getSummary.mockReturnValue(retained);
			return retained;
		});
		await expect(handleStartShellSession(scope, homeRequest, deps)).resolves.toMatchObject({
			ok: true,
			hadExistingSession: false,
			summary: retained,
		});
		// A new viewer sends the same request without any browser-local session map.
		await expect(handleStartShellSession(scope, homeRequest, deps)).resolves.toMatchObject({
			ok: true,
			hadExistingSession: true,
			summary: retained,
		});
	});

	it("does not report an existing shell when the launch replaces the prior instance", async () => {
		const deps = dependencies();
		deps.manager.store.getSummary.mockReturnValue(
			createTestTaskSessionSummary({
				taskId: RUNTIME_HOME_TERMINAL_TASK_ID,
				agentId: null,
				state: "running",
				pid: 123,
				sessionInstanceId: "previous-instance",
			}),
		);
		deps.manager.startShellSession.mockResolvedValue(
			createTestTaskSessionSummary({
				taskId: RUNTIME_HOME_TERMINAL_TASK_ID,
				agentId: null,
				state: "running",
				pid: 456,
				sessionInstanceId: "replacement-instance",
			}),
		);
		await expect(handleStartShellSession(scope, homeRequest, deps)).resolves.toMatchObject({
			ok: true,
			hadExistingSession: false,
		});
	});

	it.each([null, undefined])(
		"does not infer a reused instance from a legacy summary without identity: %s",
		async (sessionInstanceId) => {
			const deps = dependencies();
			const legacy = createTestTaskSessionSummary({
				taskId: RUNTIME_HOME_TERMINAL_TASK_ID,
				agentId: null,
				state: "running",
				pid: 123,
				sessionInstanceId,
			});
			deps.manager.store.getSummary.mockReturnValue(legacy);
			deps.manager.startShellSession.mockResolvedValue(legacy);
			await expect(handleStartShellSession(scope, homeRequest, deps)).resolves.toMatchObject({
				ok: true,
				hadExistingSession: false,
			});
		},
	);

	it("does not report an existing shell for an unchanged stopped conditional result", async () => {
		const deps = dependencies();
		const stopped = createTestTaskSessionSummary({
			taskId: RUNTIME_HOME_TERMINAL_TASK_ID,
			agentId: null,
			state: "awaiting_review",
			pid: null,
			reviewReason: "interrupted",
			sessionInstanceId: "stopped-instance",
		});
		deps.manager.store.getSummary.mockReturnValue(stopped);
		deps.manager.startShellSession.mockResolvedValue(stopped);
		await expect(
			handleStartShellSession(
				scope,
				{
					...homeRequest,
					expectedExitedSessionInstanceId: "stopped-instance",
				},
				deps,
			),
		).resolves.toMatchObject({ ok: true, hadExistingSession: false, summary: stopped });
	});

	it("serializes home starts from independent clients", async () => {
		const deps = dependencies();
		const starting = deferred();
		const release = deferred();
		deps.manager.startShellSession.mockImplementationOnce(async ({ taskId }) => {
			starting.resolve();
			await release.promise;
			return createTestTaskSessionSummary({ taskId, agentId: null, pid: 123 });
		});
		const first = handleStartShellSession(scope, homeRequest, deps);
		await starting.promise;
		const second = handleStartShellSession(scope, homeRequest, deps);
		await Promise.resolve();
		expect(deps.manager.startShellSession).toHaveBeenCalledTimes(1);
		release.resolve();
		await expect(first).resolves.toMatchObject({ ok: true });
		await expect(second).resolves.toMatchObject({ ok: true });
	});

	it("does not serialize shells belonging to different projects", async () => {
		const deps = dependencies();
		const starting = deferred();
		const release = deferred();
		deps.manager.startShellSession.mockImplementationOnce(async ({ taskId }) => {
			starting.resolve();
			await release.promise;
			return createTestTaskSessionSummary({ taskId, agentId: null, pid: 123 });
		});
		const first = handleStartShellSession(scope, homeRequest, deps);
		await starting.promise;
		await expect(
			handleStartShellSession({ projectId: "project-2", projectPath: "/tmp/project-2" }, homeRequest, deps),
		).resolves.toMatchObject({ ok: true });
		release.resolve();
		await first;
	});

	it("serializes detail-shell stop with its owning task's complete start", async () => {
		const deps = dependencies();
		const preparing = deferred();
		const release = deferred();
		mocks.ensureTaskWorktreeIfDoesntExist.mockImplementationOnce(async () => {
			preparing.resolve();
			await release.promise;
			return { ok: true, path: "/tmp/task-workspace" };
		});
		const starting = handleStartShellSession(scope, detailRequest, deps);
		await preparing.promise;
		const stopping = handleStopTaskSession(
			scope,
			{ taskId: shellTaskId, waitForExit: true, sessionInstanceId: "exact" },
			deps,
		);
		await Promise.resolve();
		expect(deps.manager.stopTaskSessionAndWaitForExit).not.toHaveBeenCalled();
		release.resolve();
		await expect(starting).resolves.toMatchObject({ ok: true });
		await expect(stopping).resolves.toMatchObject({ ok: true, didExit: true });
		expect(deps.manager.stopTaskSessionAndWaitForExit).toHaveBeenCalledWith(shellTaskId, undefined, "exact");
	});

	it.each(["trash", null] as const)("rejects a queued start after task cleanup: %s", async (columnId) => {
		const deps = dependencies();
		const admitted = deferred();
		const release = deferred();
		const cleanup = deps.taskResourceOperations.run(scope.projectId, "task-1", async () => {
			admitted.resolve();
			await release.promise;
			mocks.readProjectBoardUnderLock.mockResolvedValue(board(columnId));
		});
		await admitted.promise;
		const starting = handleStartShellSession(scope, detailRequest, deps);
		await Promise.resolve();
		expect(mocks.readProjectBoardUnderLock).not.toHaveBeenCalled();
		release.resolve();
		await cleanup;
		await expect(starting).resolves.toMatchObject({
			ok: false,
			error: columnId === "trash" ? expect.stringContaining("Trash") : expect.stringContaining("no longer exists"),
		});
		expect(mocks.ensureTaskWorktreeIfDoesntExist).not.toHaveBeenCalled();
		expect(deps.manager.startShellSession).not.toHaveBeenCalled();
	});

	it("preserves the exact exited-instance condition for the project home shell", async () => {
		const deps = dependencies();
		await expect(
			handleStartShellSession(
				scope,
				{
					...homeRequest,
					expectedExitedSessionInstanceId: "exited-shell-instance",
				},
				deps,
			),
		).resolves.toMatchObject({ ok: true });
		expect(deps.manager.startShellSession).toHaveBeenCalledWith(
			expect.objectContaining({
				taskId: RUNTIME_HOME_TERMINAL_TASK_ID,
				expectedExitedSessionInstanceId: "exited-shell-instance",
			}),
		);
	});

	it.each([detailRequest, commandRequest])(
		"does not restart a task terminal from an automatic recovery request",
		async (request) => {
			const deps = dependencies();
			await expect(
				handleStartShellSession(scope, { ...request, expectedExitedSessionInstanceId: "old" }, deps),
			).resolves.toMatchObject({
				ok: false,
				error: "Task terminals do not restart automatically.",
			});
			expect(deps.manager.startShellSession).not.toHaveBeenCalled();
		},
	);

	it("round-trips terminal identity without delimiter or kind collisions", () => {
		const task = 'task:["λ"]';
		const tab = 'tab:\\"';
		const terminalId = getRuntimeTaskWorkspaceTerminalId(task, "shell", tab);
		expect(parseRuntimeTaskWorkspaceTerminalId(terminalId)).toEqual({ taskId: task, kind: "shell", tabId: tab });
		expect(terminalId).not.toBe(getRuntimeTaskWorkspaceTerminalId(task, "command", tab));
		expect(terminalId).not.toBe(getRuntimeTaskWorkspaceTerminalId(task + tab, "shell", "other"));
		expect(parseRuntimeTaskWorkspaceTerminalId(terminalId.slice(0, -1))).toBeNull();
	});

	it.each([commandRequest, guardedCommandRequest])(
		"prepares the card's worktree and launches the saved command: %j",
		async (request) => {
			const deps = dependencies();
			mocks.readProjectBoardUnderLock.mockResolvedValue(board("review", { baseRef: "release", branch: "work" }));
			deps.config.loadScopedRuntimeConfig.mockResolvedValue(
				createTestRuntimeConfigState({ shortcuts: [savedCommand] }),
			);
			await expect(
				handleStartShellSession(scope, { ...request, baseRef: "client-choice", command: "do not run" }, deps),
			).resolves.toMatchObject({ ok: true, hadExistingSession: false });
			expect(deps.config.loadScopedRuntimeConfig).toHaveBeenCalledWith(scope);
			expect(mocks.ensureTaskWorktreeIfDoesntExist).toHaveBeenCalledWith({
				cwd: scope.projectPath,
				taskId: "task-1",
				baseRef: "release",
				branch: "work",
			});
			expect(deps.assignPreparedTaskWorktree).toHaveBeenCalledWith(scope, {
				taskId: "task-1",
				taskCreatedAt: 1,
				baseRef: "release",
				branch: "work",
				observedBranch: null,
				path: "/tmp/task-workspace",
			});
			expect(deps.manager.startShellSession).toHaveBeenCalledWith(
				expect.objectContaining({
					taskId: commandTaskId,
					taskCreatedAt: 1,
					cwd: "/tmp/task-workspace",
					...(process.platform === "win32"
						? { windowsCommandLine: '/d /s /c "serve --port 7000"' }
						: { args: ["-c", "serve --port 7000"] }),
				}),
			);
		},
	);

	it.each([{ command: "serve --port 7001" }, { kind: "test" as const }, { preview: { port: 7000 } }])(
		"rejects a changed saved command before any checkout or launch work: %j",
		async (changed) => {
			const deps = dependencies();
			deps.config.loadScopedRuntimeConfig.mockResolvedValue(
				createTestRuntimeConfigState({ shortcuts: [{ ...savedCommand, ...changed }] }),
			);
			await expect(handleStartShellSession(scope, guardedCommandRequest, deps)).resolves.toMatchObject({
				ok: false,
				error: expect.stringContaining("This saved command changed"),
			});
			expect(mocks.ensureTaskWorktreeIfDoesntExist).not.toHaveBeenCalled();
			expect(deps.assignPreparedTaskWorktree).not.toHaveBeenCalled();
			expect(deps.manager.startShellSession).not.toHaveBeenCalled();
		},
	);

	it.each([
		["command", "not-a-digest"],
		["shell", expectedCommandDigest],
	] as const)("rejects an invalid or non-command digest: %s", async (kind, expectedCommandDigest) => {
		const deps = dependencies();
		await expect(
			handleStartShellSession(
				scope,
				{
					...guardedCommandRequest,
					taskId: getRuntimeTaskWorkspaceTerminalId("task-1", kind, "server"),
					workspace: { ...guardedCommandRequest.workspace, kind, expectedCommandDigest },
				},
				deps,
			),
		).resolves.toMatchObject({ ok: false });
		expect(deps.getScopedTerminalManager).not.toHaveBeenCalled();
	});

	it("launches when Git discovery assigns the same freshly prepared worktree using its physical spelling", async () => {
		const deps = dependencies();
		mocks.readGitHeadInfo.mockResolvedValue({ branch: "discovered" });
		mocks.ensureTaskWorktreeIfDoesntExist.mockImplementationOnce(async () => {
			mocks.readProjectBoardUnderLock.mockResolvedValue(
				board("review", {
					workingDirectory: "/private/tmp/task-workspace",
					useWorktree: true,
					branch: "discovered",
				}),
			);
			return { ok: true, path: "/tmp/task-workspace" };
		});
		await expect(handleStartShellSession(scope, detailRequest, deps)).resolves.toMatchObject({ ok: true });
		expect(deps.manager.startShellSession).toHaveBeenCalledWith(
			expect.objectContaining({ cwd: "/tmp/task-workspace" }),
		);
	});

	it.each([
		{ workingDirectory: "/tmp/wrong-checkout", useWorktree: true },
		{ workingDirectory: "/tmp/task-workspace", useWorktree: false },
		{ workingDirectory: "/tmp/task-workspace", baseRef: "new-base" },
		{ workingDirectory: "/tmp/task-workspace", branch: "new-branch" },
	])("rejects a changed assignment or checkout intent during preparation: %j", async (edited) => {
		const deps = dependencies();
		mocks.readProjectBoardUnderLock.mockResolvedValueOnce(board());
		mocks.readProjectBoardUnderLock.mockResolvedValueOnce(board("review", edited));
		await expect(handleStartShellSession(scope, detailRequest, deps)).resolves.toMatchObject({ ok: false });
		expect(deps.manager.startShellSession).not.toHaveBeenCalled();
	});

	it("blocks a queued start after Restore moves to Review but before stop and workspace work finish", async () => {
		const deps = dependencies();
		const stopping = deferred();
		const release = deferred();
		const restoreStop = deps.taskResourceOperations.run(scope.projectId, "task-1", async () => {
			mocks.hasPendingTaskLifecycleUnderLock.mockResolvedValue(true);
			stopping.resolve();
			await release.promise;
		});
		await stopping.promise;
		const start = handleStartShellSession(scope, detailRequest, deps);
		release.resolve();
		await restoreStop;
		await expect(start).resolves.toMatchObject({
			ok: false,
			error: expect.stringContaining("pending task lifecycle"),
		});
		expect(deps.manager.startShellSession).not.toHaveBeenCalled();
	});

	it.each([false, true])("uses the project root despite a stale assignment (folder-only %s)", async (folderOnly) => {
		const deps = dependencies();
		mocks.loadProjectScopeById.mockResolvedValue({ repoPath: scope.projectPath, folderOnly });
		mocks.readProjectBoardUnderLock.mockResolvedValue(
			board("review", { workingDirectory: "/stale", useWorktree: folderOnly }),
		);
		await expect(handleStartShellSession(scope, detailRequest, deps)).resolves.toMatchObject({ ok: true });
		expect(deps.manager.startShellSession).toHaveBeenCalledWith(expect.objectContaining({ cwd: scope.projectPath }));
		expect(mocks.assertTaskWorktreeReadyForLaunch).not.toHaveBeenCalled();
	});

	it("rejects a registered checkout with pending patch restoration", async () => {
		const deps = dependencies();
		mocks.readProjectBoardUnderLock.mockResolvedValue(board("review", { workingDirectory: "/tmp/task-workspace" }));
		mocks.getPendingTaskPatchRestore.mockResolvedValue({ path: "/tmp/saved.patch", commit: "unapplied" });
		await expect(handleStartShellSession(scope, detailRequest, deps)).resolves.toMatchObject({
			ok: false,
			error: expect.stringContaining("patch restoration"),
		});
		expect(deps.manager.startShellSession).not.toHaveBeenCalled();
	});

	it("reuses a recorded non-default legacy worktree without creating a worktree or trusting the client base", async () => {
		const deps = dependencies();
		mocks.readProjectBoardUnderLock.mockResolvedValue(
			board("review", { workingDirectory: "/tmp/previous-folder-name" }),
		);
		await expect(
			handleStartShellSession(scope, { ...detailRequest, taskCreatedAt: 1, baseRef: "client-choice" }, deps),
		).resolves.toMatchObject({ ok: true });
		expect(mocks.assertTaskWorktreeReadyForLaunch).toHaveBeenCalledWith("/tmp/previous-folder-name");
		expect(mocks.ensureTaskWorktreeIfDoesntExist).not.toHaveBeenCalled();
		expect(deps.manager.startShellSession).toHaveBeenCalledWith(
			expect.objectContaining({ cwd: "/tmp/previous-folder-name", taskCreatedAt: 1 }),
		);
	});

	it("fails closed when worktree preparation fails or the card changes during preparation", async () => {
		const deps = dependencies();
		mocks.ensureTaskWorktreeIfDoesntExist.mockResolvedValueOnce({ ok: false, error: "Could not prepare worktree." });
		await expect(handleStartShellSession(scope, detailRequest, deps)).resolves.toMatchObject({
			ok: false,
			error: "Could not prepare worktree.",
		});
		mocks.readProjectBoardUnderLock.mockResolvedValueOnce(board());
		mocks.readProjectBoardUnderLock.mockResolvedValueOnce(board("review", { createdAt: 2 }));
		await expect(handleStartShellSession(scope, detailRequest, deps)).resolves.toMatchObject({
			ok: false,
			error: expect.stringContaining("task changed"),
		});
		expect(deps.manager.startShellSession).not.toHaveBeenCalled();
		expect(deps.assignPreparedTaskWorktree).not.toHaveBeenCalled();
	});

	it("reuses a live command and rejects a missing or wrong generation and an unqualified stop", async () => {
		const deps = dependencies();
		const live = createTestTaskSessionSummary({
			taskId: commandTaskId,
			taskCreatedAt: 1,
			pid: 123,
			agentId: null,
			state: "running",
			sessionInstanceId: "exact",
		});
		deps.manager.store.getSummary.mockReturnValue(live);
		await expect(handleStartShellSession(scope, guardedCommandRequest, deps)).resolves.toMatchObject({
			ok: true,
			hadExistingSession: true,
			summary: live,
		});
		expect(deps.config.loadScopedRuntimeConfig).not.toHaveBeenCalled();
		for (const taskCreatedAt of [undefined, 2]) {
			await expect(
				handleStartShellSession(
					scope,
					{ ...commandRequest, workspace: { ...commandRequest.workspace, taskCreatedAt } },
					deps,
				),
			).resolves.toMatchObject({ ok: false });
		}
		await expect(
			handleStopTaskSession(scope, { taskId: commandTaskId, waitForExit: true }, deps),
		).resolves.toMatchObject({ ok: false });
		await expect(
			handleStopTaskSession(scope, { taskId: commandTaskId, sessionInstanceId: "exact" }, deps),
		).resolves.toMatchObject({ ok: true });
		expect(deps.manager.stopTaskSessionAndWaitForExit).toHaveBeenCalledExactlyOnceWith(
			commandTaskId,
			undefined,
			"exact",
		);
		expect(deps.manager.startShellSession).not.toHaveBeenCalled();
	});

	it("requires a default detail shell generation to start and an exact instance to stop or write", async () => {
		const deps = dependencies();
		for (const taskCreatedAt of [undefined, 2]) {
			await expect(handleStartShellSession(scope, { ...detailRequest, taskCreatedAt }, deps)).resolves.toMatchObject(
				{ ok: false },
			);
		}
		expect(deps.manager.startShellSession).not.toHaveBeenCalled();
		await expect(handleStopTaskSession(scope, { taskId: shellTaskId }, deps)).resolves.toMatchObject({ ok: false });
		expect(deps.manager.stopTaskSessionAndWaitForExit).not.toHaveBeenCalled();
		const text = { taskId: shellTaskId, text: "input", intent: "write" };
		for (const sessionInstanceId of [undefined, "old"]) {
			await expect(handleSendTaskSessionInput(scope, { ...text, sessionInstanceId }, deps)).resolves.toMatchObject({
				ok: false,
			});
		}
		expect(deps.manager.writeInput).not.toHaveBeenCalled();
		await expect(
			handleSendTaskSessionInput(scope, { ...text, sessionInstanceId: "exact" }, deps),
		).resolves.toMatchObject({ ok: true });
	});

	it.each([homeRequest, detailRequest, commandRequest])(
		"does not target a legacy card colliding with the terminal ID: %j",
		async (request) => {
			const deps = dependencies();
			const stored = board();
			stored.columns[0]?.cards.push(board("review", { id: request.taskId }).columns[0].cards[0]);
			mocks.readProjectBoardUnderLock.mockResolvedValue(stored);
			await expect(handleStartShellSession(scope, request, deps)).resolves.toMatchObject({
				ok: false,
				error: expect.stringContaining("reserved terminal identity"),
			});
			await expect(
				handleStopTaskSession(scope, { taskId: request.taskId, sessionInstanceId: "exact" }, deps),
			).resolves.toMatchObject({ ok: false });
			await expect(
				handleSendTaskSessionInput(
					scope,
					{ taskId: request.taskId, sessionInstanceId: "exact", text: "input", intent: "write" },
					deps,
				),
			).resolves.toMatchObject({ ok: false });
			expect(deps.getScopedTerminalManager).not.toHaveBeenCalled();
		},
	);

	it("rejects oversized tab IDs both on start and in synthetic terminal identities", async () => {
		const deps = dependencies();
		const tabId = "x".repeat(129);
		const taskId = getRuntimeTaskWorkspaceTerminalId("task-1", "command", tabId);
		await expect(
			handleStartShellSession(
				scope,
				{ ...commandRequest, taskId, workspace: { ...commandRequest.workspace, tabId } },
				deps,
			),
		).resolves.toMatchObject({ ok: false });
		expect(parseRuntimeTaskWorkspaceTerminalId(taskId)).toBeNull();
		expect(
			parseRuntimeTaskWorkspaceTerminalId(getRuntimeTaskWorkspaceTerminalId("task-1", "command", "x".repeat(128))),
		).not.toBeNull();
	});

	it("does not launch when project admission rejects the scoped manager", async () => {
		const deps = dependencies();
		deps.getScopedTerminalManager.mockRejectedValueOnce(new Error("Project no longer exists."));
		await expect(handleStartShellSession(scope, homeRequest, deps)).resolves.toMatchObject({ ok: false });
		expect(deps.manager.startShellSession).not.toHaveBeenCalled();
	});
});
