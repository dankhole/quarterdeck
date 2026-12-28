import { beforeEach, describe, expect, it, vi } from "vitest";

const revertCommitMock = vi.hoisted(() => vi.fn());
vi.mock("../../../src/workdir/git-revert.js", () => ({ revertCommit: revertCommitMock }));

const worktreeMocks = vi.hoisted(() => ({
	resolveTaskCwd: vi.fn(),
	resolveTaskWorkingDirectory: vi.fn((): Promise<string> => Promise.resolve("/tmp/worktree")),
	isMissingTaskWorktreeError: vi.fn(
		(error: unknown) => error instanceof Error && error.message.startsWith("Task worktree not found for task "),
	),
	getTaskWorkingDirectory: vi.fn((): string | null => null),
	archiveTaskWorktreeForTrash: vi.fn(),
}));

const workspaceCheckoutMocks = vi.hoisted(() => ({
	resolveTaskWorkspaceLaunchPath: vi.fn(async () => "/tmp/worktree"),
}));
vi.mock("../../../src/server/task-workspace-checkout", () => ({
	loadTaskWorkspaceCheckout: async () => ({
		card: { id: "task-1", createdAt: 1, baseRef: "main" },
		folderOnly: false,
	}),
	resolveTaskWorkspaceLaunchPath: workspaceCheckoutMocks.resolveTaskWorkspaceLaunchPath,
	assertTaskWorkspaceCheckoutUnchanged: async () => {},
}));

const projectStateMocks = vi.hoisted(() => ({
	loadProjectState: vi.fn(),
	saveProjectState: vi.fn(),
	ProjectStateConflictError: class extends Error {},
}));

const gitSyncMocks = vi.hoisted(() => ({
	commitSelectedFiles: vi.fn(),
	discardGitChanges: vi.fn(),
	discardSingleFile: vi.fn(),
	getGitSyncSummary: vi.fn(),
	runGitCheckoutAction: vi.fn(),
	runGitMergeAction: vi.fn(),
	runGitRebaseAction: vi.fn(),
	resetToRef: vi.fn(),
	runGitSyncAction: vi.fn(),
}));

vi.mock("../../../src/workdir/task-worktree.js", () => ({
	archiveTaskWorktreeForTrash: worktreeMocks.archiveTaskWorktreeForTrash,
	ensureTaskWorktreeIfDoesntExist: vi.fn(),
	getTaskRepositoryInfo: vi.fn(),
	resolveTaskCwd: worktreeMocks.resolveTaskCwd,
	resolveTaskWorkingDirectory: worktreeMocks.resolveTaskWorkingDirectory,
	isMissingTaskWorktreeError: worktreeMocks.isMissingTaskWorktreeError,
	getTaskWorkingDirectory: worktreeMocks.getTaskWorkingDirectory,
	pathExists: vi.fn().mockResolvedValue(true),
}));

vi.mock("../../../src/workdir/git-cherry-pick.js", () => ({
	cherryPickCommit: vi.fn(),
}));

vi.mock("../../../src/workdir/git-conflict.js", () => ({
	abortMergeOrRebase: vi.fn(),
	continueMergeOrRebase: vi.fn(),
	getAutoMergedFileContent: vi.fn(),
	getConflictFileContent: vi.fn(),
	resolveConflictFile: vi.fn(),
	runGitMergeAction: gitSyncMocks.runGitMergeAction,
	runGitRebaseAction: gitSyncMocks.runGitRebaseAction,
}));

vi.mock("../../../src/workdir/git-probe.js", () => ({
	getGitSyncSummary: gitSyncMocks.getGitSyncSummary,
}));

vi.mock("../../../src/workdir/git-stash.js", () => ({
	stashApply: vi.fn(),
	stashDrop: vi.fn(),
	stashList: vi.fn(),
	stashPop: vi.fn(),
	stashPush: vi.fn(),
	stashShow: vi.fn(),
}));

vi.mock("../../../src/workdir/git-sync.js", () => ({
	commitSelectedFiles: gitSyncMocks.commitSelectedFiles,
	createBranchFromRef: vi.fn(),
	deleteBranch: vi.fn(),
	discardGitChanges: gitSyncMocks.discardGitChanges,
	discardSingleFile: gitSyncMocks.discardSingleFile,
	runGitCheckoutAction: gitSyncMocks.runGitCheckoutAction,
	resetToRef: gitSyncMocks.resetToRef,
	runGitSyncAction: gitSyncMocks.runGitSyncAction,
}));

vi.mock("../../../src/workdir/get-workdir-changes.js", () => ({
	createEmptyWorkdirChangesResponse: vi.fn(),
	getWorkdirChanges: vi.fn(),
	getWorkdirChangesBetweenRefs: vi.fn(),
	getWorkdirChangesFromRef: vi.fn(),
	getWorkdirFileDiff: vi.fn(),
}));

vi.mock("../../../src/state/project-state.js", () => ({
	loadProjectState: projectStateMocks.loadProjectState,
	loadProjectScopeById: vi.fn(async () => null),
	saveProjectState: projectStateMocks.saveProjectState,
	ProjectStateConflictError: projectStateMocks.ProjectStateConflictError,
}));

vi.mock("../../../src/core/task-board-mutations.js", () => ({
	findCardInBoard: vi.fn(),
	getTaskColumnId: vi.fn(() => "review"),
}));

vi.mock("../../../src/workdir/git-history.js", () => ({
	getCommitDiff: vi.fn(),
	getGitLog: vi.fn(),
	getGitRefs: vi.fn(),
}));

vi.mock("../../../src/workdir/search-workdir-files.js", () => ({
	searchWorkdirFiles: vi.fn(),
	searchFilePaths: vi.fn(),
}));

vi.mock("../../../src/title/title-generator.js", () => ({
	generateTaskTitle: vi.fn(),
	generateBranchName: vi.fn(),
}));

vi.mock("../../../src/workdir/git-utils.js", () => ({
	assertValidGitRef: vi.fn(),
	validateGitPath: vi.fn(() => true),
	getFileContentAtRef: vi.fn(),
	getGitStdout: vi.fn(),
	listFilesAtRef: vi.fn(),
}));

vi.mock("../../../src/workdir/read-workdir-file.js", () => ({
	readWorkdirFile: vi.fn(),
}));

import {
	getRuntimeDetailTerminalTaskId,
	getRuntimeTaskWorkspaceTerminalId,
	type RuntimeBoardCard,
	type RuntimeTaskSessionSummary,
	TaskResourceOperationCoordinator,
} from "../../../src/core";
import { createProjectApi } from "../../../src/trpc";
import { handleStartShellSession } from "../../../src/trpc/handlers/start-shell-session";
import {
	createTestTaskNativeWorkEvidence,
	createTestTaskOutstandingInteraction,
	createTestTaskSessionSummary,
} from "../../utilities/task-session-factory";

function createProjectDeps(overrides: Record<string, unknown> = {}) {
	return {
		terminals: {
			getTerminalManagerForProject: vi.fn(() => null),
			ensureTerminalManagerForProject: vi.fn(async () => ({}) as never),
		},
		broadcaster: {
			broadcastRuntimeProjectStateUpdated: vi.fn(),
			broadcastRuntimeProjectNotificationsUpdated: vi.fn(),
			broadcastRuntimeProjectsUpdated: vi.fn(),
			broadcastTaskTitleUpdated: vi.fn(),
			setFocusedTask: vi.fn(),
			setDocumentVisible: vi.fn(),
			requestTaskRefresh: vi.fn(),
			requestHomeRefresh: vi.fn(),
		},
		data: { buildProjectStateSnapshot: vi.fn() },
		taskResourceOperations: new TaskResourceOperationCoordinator(),
		...overrides,
	};
}

const defaultScope = {
	projectId: "project-1",
	projectPath: "/tmp/repo",
};

function deferred() {
	let resolve!: () => void;
	const promise = new Promise<void>((complete) => {
		resolve = complete;
	});
	return { promise, resolve };
}

describe("createProjectApi runGitSyncAction", () => {
	const defaultSummary = {
		currentBranch: "feature/test",
		upstreamBranch: null,
		changedFiles: 0,
		additions: 0,
		deletions: 0,
		aheadCount: 0,
		behindCount: 0,
	};

	beforeEach(() => {
		worktreeMocks.resolveTaskWorkingDirectory.mockReset();
		gitSyncMocks.runGitSyncAction.mockReset();
	});

	it("refreshes task and home metadata when task-scoped sync targets the shared checkout", async () => {
		worktreeMocks.resolveTaskWorkingDirectory.mockResolvedValue("/tmp/repo");
		gitSyncMocks.runGitSyncAction.mockResolvedValue({
			ok: true,
			action: "pull",
			summary: defaultSummary,
			output: "",
		});

		const deps = createProjectDeps();
		const api = createProjectApi(deps);

		const result = await api.runGitSyncAction(defaultScope, {
			action: "pull",
			taskScope: { taskId: "task-1", baseRef: "main" },
			branch: null,
		});

		expect(result.ok).toBe(true);
		expect(gitSyncMocks.runGitSyncAction).toHaveBeenCalledWith({
			cwd: "/tmp/repo",
			action: "pull",
			branch: null,
		});
		expect(deps.broadcaster.requestTaskRefresh).toHaveBeenCalledWith("project-1", "task-1");
		expect(deps.broadcaster.requestHomeRefresh).toHaveBeenCalledWith("project-1");
	});
});

describe("createProjectApi discardGitChanges", () => {
	beforeEach(() => {
		worktreeMocks.resolveTaskWorkingDirectory.mockReset();
		projectStateMocks.loadProjectState.mockReset();
		gitSyncMocks.discardGitChanges.mockReset();

		projectStateMocks.loadProjectState.mockResolvedValue({ board: { columns: [] } });
	});

	it("blocks discard when task CWD resolves to the shared project path", async () => {
		worktreeMocks.resolveTaskWorkingDirectory.mockResolvedValue("/tmp/repo");

		const api = createProjectApi(createProjectDeps());

		const result = await api.discardGitChanges(defaultScope, {
			taskId: "task-1",
			baseRef: "main",
		});

		expect(result.ok).toBe(false);
		expect(result.error).toMatch(/shared checkout/);
		expect(gitSyncMocks.discardGitChanges).not.toHaveBeenCalled();
	});

	it("allows discard when task CWD differs from project path", async () => {
		worktreeMocks.resolveTaskWorkingDirectory.mockResolvedValue("/tmp/worktree");
		gitSyncMocks.discardGitChanges.mockResolvedValue({
			ok: true,
			summary: {
				currentBranch: "main",
				upstreamBranch: null,
				changedFiles: 0,
				additions: 0,
				deletions: 0,
				aheadCount: 0,
				behindCount: 0,
			},
			output: "",
		});

		const api = createProjectApi(createProjectDeps());

		const result = await api.discardGitChanges(defaultScope, {
			taskId: "task-1",
			baseRef: "main",
		});

		expect(result.ok).toBe(true);
		expect(gitSyncMocks.discardGitChanges).toHaveBeenCalledWith({ cwd: "/tmp/worktree" });
	});
});

describe("createProjectApi checkoutGitBranch", () => {
	function setSharedTask(columnId = "review", overrides: Partial<RuntimeBoardCard> = {}) {
		projectStateMocks.loadProjectState.mockResolvedValue({
			board: {
				columns: [
					{
						id: columnId,
						title: columnId,
						cards: [
							{
								id: "task-1",
								title: "Shared task",
								prompt: "Do the task",
								baseRef: "main",
								workingDirectory: "/tmp/repo",
								createdAt: 1,
								updatedAt: 1,
								...overrides,
							},
						],
					},
				],
			},
		});
	}

	function createApiWithSession(summary: RuntimeTaskSessionSummary | null, pendingLaunch = false) {
		return createProjectApi(
			createProjectDeps({
				terminals: {
					getTerminalManagerForProject: vi.fn(() => ({
						store: { getSummary: vi.fn(() => summary) },
						hasPendingTaskSessionLaunch: vi.fn(() => pendingLaunch),
					})),
					ensureTerminalManagerForProject: vi.fn(async () => ({}) as never),
				},
			}),
		);
	}

	function createLiveReviewSummary(overrides: Partial<RuntimeTaskSessionSummary> = {}) {
		return createTestTaskSessionSummary({
			state: "awaiting_review",
			reviewReason: "hook",
			pid: 1234,
			agentId: "codex",
			sessionInstanceId: "process-1",
			sessionLaunchPath: "/tmp/repo",
			...overrides,
		});
	}

	beforeEach(() => {
		worktreeMocks.resolveTaskWorkingDirectory.mockReset();
		projectStateMocks.loadProjectState.mockReset();
		gitSyncMocks.runGitCheckoutAction.mockReset();

		worktreeMocks.resolveTaskWorkingDirectory.mockResolvedValue("/tmp/worktree");
		projectStateMocks.loadProjectState.mockResolvedValue({ board: { columns: [] } });
		gitSyncMocks.runGitCheckoutAction.mockResolvedValue({
			ok: true,
			branch: "feature/other",
			summary: {
				currentBranch: "feature/other",
				upstreamBranch: null,
				changedFiles: 0,
				additions: 0,
				deletions: 0,
				aheadCount: 0,
				behindCount: 0,
			},
			output: "",
		});
	});

	it.each([false, true])("allows a completed shared Review task with a live PTY: %s", async (livePty) => {
		setSharedTask();
		const api = createApiWithSession(livePty ? createLiveReviewSummary() : null);

		const result = await api.checkoutGitBranch(defaultScope, { branch: "feature/other" });

		expect(result.ok).toBe(true);
		expect(gitSyncMocks.runGitCheckoutAction).toHaveBeenCalledExactlyOnceWith({
			cwd: "/tmp/repo",
			branch: "feature/other",
		});
	});

	it.each([false, true])(
		"blocks a shared running session in Review for a task-scoped checkout: %s",
		async (taskScoped) => {
			setSharedTask();
			worktreeMocks.resolveTaskWorkingDirectory.mockResolvedValue("/tmp/repo");
			const api = createApiWithSession(
				createLiveReviewSummary({
					state: "running",
					reviewReason: null,
					nativeWorkEvidence: createTestTaskNativeWorkEvidence(),
				}),
			);

			const result = await api.checkoutGitBranch(defaultScope, {
				branch: "feature/other",
				...(taskScoped ? { taskId: "task-1", baseRef: "main" } : {}),
			});

			expect(result.error).toContain("active in the shared checkout");
			expect(gitSyncMocks.runGitCheckoutAction).not.toHaveBeenCalled();
		},
	);

	it.each([
		createTestTaskOutstandingInteraction({ kind: "permission" }),
		createTestTaskOutstandingInteraction(),
		createTestTaskOutstandingInteraction({ status: "response_submitted" }),
	])("blocks a live shared Review interaction: $kind/$status", async (outstandingInteraction) => {
		setSharedTask();
		const api = createApiWithSession(createLiveReviewSummary({ outstandingInteraction }));

		const result = await api.checkoutGitBranch(defaultScope, { branch: "feature/other" });

		expect(result.ok).toBe(false);
		expect(gitSyncMocks.runGitCheckoutAction).not.toHaveBeenCalled();
	});

	it.each([
		{ summary: createLiveReviewSummary({ reviewReason: "unconfirmed" }), pendingLaunch: false },
		{ summary: createLiveReviewSummary({ pid: null, startupRecoveryRequired: true }), pendingLaunch: false },
		{ summary: null, pendingLaunch: true },
	])("blocks a shared unconfirmed, recovering, or pending launch: %j", async ({ summary, pendingLaunch }) => {
		setSharedTask();
		const api = createApiWithSession(summary, pendingLaunch);

		const result = await api.checkoutGitBranch(defaultScope, { branch: "feature/other" });

		expect(result.ok).toBe(false);
		expect(gitSyncMocks.runGitCheckoutAction).not.toHaveBeenCalled();
	});

	it.each([
		{ assignedPath: "/tmp/worktree", launchPath: "/tmp/repo", blocked: true },
		{ assignedPath: "/tmp/repo", launchPath: "/tmp/worktree", blocked: false },
	])(
		"protects the running launch checkout over stale assigned metadata: $launchPath",
		async ({ assignedPath, launchPath, blocked }) => {
			setSharedTask("review", { workingDirectory: assignedPath });
			const api = createApiWithSession(
				createLiveReviewSummary({
					state: "running",
					reviewReason: null,
					sessionLaunchPath: launchPath,
					nativeWorkEvidence: createTestTaskNativeWorkEvidence(),
				}),
			);

			const result = await api.checkoutGitBranch(defaultScope, { branch: "feature/other" });

			expect(result.ok).toBe(!blocked);
			expect(gitSyncMocks.runGitCheckoutAction).toHaveBeenCalledTimes(blocked ? 0 : 1);
		},
	);

	it("allows an assigned worktree despite a stale shared-checkout flag", async () => {
		setSharedTask("in_progress", { workingDirectory: "/tmp/worktree", useWorktree: false });

		const result = await createProjectApi(createProjectDeps()).checkoutGitBranch(defaultScope, {
			branch: "feature/other",
		});

		expect(result.ok).toBe(true);
		expect(gitSyncMocks.runGitCheckoutAction).toHaveBeenCalledOnce();
	});

	it("blocks branch switch when a task uses the shared checkout", async () => {
		projectStateMocks.loadProjectState.mockResolvedValue({
			board: {
				columns: [
					{
						id: "in_progress",
						title: "In Progress",
						cards: [
							{
								id: "task-1",
								title: "Test",
								prompt: "x",
								baseRef: "main",
								workingDirectory: "/tmp/repo",
								createdAt: 1,
								updatedAt: 1,
							},
						],
					},
				],
			},
		});

		const api = createProjectApi(createProjectDeps());

		const result = await api.checkoutGitBranch(defaultScope, { branch: "feature/other" });

		expect(result.ok).toBe(false);
		expect(result.error).toMatch(/shared checkout/);
		expect(gitSyncMocks.runGitCheckoutAction).not.toHaveBeenCalled();
	});

	it("allows branch switch when no tasks use the shared checkout", async () => {
		projectStateMocks.loadProjectState.mockResolvedValue({
			board: {
				columns: [
					{
						id: "in_progress",
						title: "In Progress",
						cards: [
							{
								id: "task-1",
								title: "Test",
								prompt: "x",
								baseRef: "main",
								workingDirectory: "/tmp/isolated-worktree",
								createdAt: 1,
								updatedAt: 1,
							},
						],
					},
				],
			},
		});
		gitSyncMocks.runGitCheckoutAction.mockResolvedValue({
			ok: true,
			branch: "feature/other",
			summary: {
				currentBranch: "feature/other",
				upstreamBranch: null,
				changedFiles: 0,
				additions: 0,
				deletions: 0,
				aheadCount: 0,
				behindCount: 0,
			},
			output: "",
		});

		const api = createProjectApi(createProjectDeps());

		const result = await api.checkoutGitBranch(defaultScope, { branch: "feature/other" });

		expect(result.ok).toBe(true);
		expect(gitSyncMocks.runGitCheckoutAction).toHaveBeenCalled();
	});

	it("allows a branch switch when Review only has a saved shared-checkout preference", async () => {
		projectStateMocks.loadProjectState.mockResolvedValue({
			board: {
				columns: [
					{
						id: "review",
						title: "Review",
						cards: [
							{
								id: "task-1",
								title: "Test",
								prompt: "x",
								baseRef: "main",
								useWorktree: false,
								createdAt: 1,
								updatedAt: 1,
							},
						],
					},
					{
						id: "trash",
						title: "Trash",
						cards: [
							{
								id: "task-2",
								title: "Trashed",
								prompt: "y",
								baseRef: "main",
								workingDirectory: "/tmp/repo",
								createdAt: 1,
								updatedAt: 1,
							},
						],
					},
				],
			},
		});
		gitSyncMocks.runGitCheckoutAction.mockResolvedValue({
			ok: true,
			branch: "feature/other",
			summary: {
				currentBranch: "feature/other",
				upstreamBranch: null,
				changedFiles: 0,
				additions: 0,
				deletions: 0,
				aheadCount: 0,
				behindCount: 0,
			},
			output: "",
		});

		const api = createProjectApi(createProjectDeps());

		const result = await api.checkoutGitBranch(defaultScope, { branch: "feature/other" });

		expect(result.ok).toBe(true);
		expect(gitSyncMocks.runGitCheckoutAction).toHaveBeenCalled();
	});

	it("refreshes task and home metadata when task checkout targets the shared checkout", async () => {
		worktreeMocks.resolveTaskWorkingDirectory.mockResolvedValue("/tmp/repo");
		gitSyncMocks.runGitCheckoutAction.mockResolvedValue({
			ok: true,
			branch: "feature/other",
			summary: {
				currentBranch: "feature/other",
				upstreamBranch: null,
				changedFiles: 0,
				additions: 0,
				deletions: 0,
				aheadCount: 0,
				behindCount: 0,
			},
			output: "",
		});

		const deps = createProjectDeps();
		const api = createProjectApi(deps);

		const result = await api.checkoutGitBranch(defaultScope, {
			branch: "feature/other",
			taskId: "task-1",
			baseRef: "main",
		});

		expect(result.ok).toBe(true);
		expect(gitSyncMocks.runGitCheckoutAction).toHaveBeenCalledWith({
			cwd: "/tmp/repo",
			branch: "feature/other",
		});
		expect(deps.broadcaster.requestTaskRefresh).toHaveBeenCalledWith("project-1", "task-1");
		expect(deps.broadcaster.requestHomeRefresh).toHaveBeenCalledWith("project-1");
	});
});

describe("createProjectApi deleteWorktree", () => {
	beforeEach(() => {
		worktreeMocks.archiveTaskWorktreeForTrash.mockReset();
	});

	it("preserves the legacy Trash response without reporting permanent removal", async () => {
		worktreeMocks.archiveTaskWorktreeForTrash.mockResolvedValue({ ok: true, removed: false });

		const api = createProjectApi(createProjectDeps());

		const result = await api.deleteWorktree(defaultScope, { taskId: "task-1" });

		expect(result).toEqual({ ok: true, removed: false });
		expect(worktreeMocks.archiveTaskWorktreeForTrash).toHaveBeenCalledWith({
			repoPath: "/tmp/repo",
			taskId: "task-1",
		});
	});

	it("returns error when delete fails", async () => {
		worktreeMocks.archiveTaskWorktreeForTrash.mockResolvedValue({
			ok: false,
			error: "worktree not found",
		});

		const api = createProjectApi(createProjectDeps());

		const result = await api.deleteWorktree(defaultScope, { taskId: "task-1" });

		expect(result.ok).toBe(false);
	});

	it.each([
		"task-1",
		getRuntimeDetailTerminalTaskId("task-1"),
		getRuntimeTaskWorkspaceTerminalId("task-1", "command", "server"),
	])("refuses branch release while a task or workspace terminal has lifecycle activity: %s", async (activeTaskId) => {
		const hasTaskSessionLifecycleActivity = vi.fn((taskId: string) => taskId === activeTaskId);
		const hasTaskWorkspaceTerminalActivity = vi.fn(
			(taskId: string) => taskId === "task-1" && activeTaskId !== taskId,
		);
		const api = createProjectApi(
			createProjectDeps({
				terminals: {
					getTerminalManagerForProject: vi.fn(() => ({
						hasTaskSessionLifecycleActivity,
						hasTaskWorkspaceTerminalActivity,
					})),
					ensureTerminalManagerForProject: vi.fn(async () => ({}) as never),
				},
			}),
		);

		const result = await api.deleteWorktree(defaultScope, { taskId: "task-1" });

		expect(result).toEqual({
			ok: false,
			removed: false,
			error: "Task worktree cleanup was skipped because a task session or workspace terminal is active.",
		});
		expect(hasTaskSessionLifecycleActivity).toHaveBeenCalledWith("task-1");
		expect(worktreeMocks.archiveTaskWorktreeForTrash).not.toHaveBeenCalled();
	});

	it("waits for an earlier server-side task resource operation before deleting", async () => {
		const taskResourceOperations = new TaskResourceOperationCoordinator();
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const blocker = taskResourceOperations.run("project-1", "task-1", async () => await gate);
		await Promise.resolve();
		worktreeMocks.archiveTaskWorktreeForTrash.mockResolvedValue({ ok: true });
		const api = createProjectApi(createProjectDeps({ taskResourceOperations }));

		const deletion = api.deleteWorktree(defaultScope, { taskId: "task-1" });
		await Promise.resolve();
		expect(worktreeMocks.archiveTaskWorktreeForTrash).not.toHaveBeenCalled();

		release();
		await blocker;
		await expect(deletion).resolves.toMatchObject({ ok: true });
		expect(worktreeMocks.archiveTaskWorktreeForTrash).toHaveBeenCalledTimes(1);
	});

	it("waits for detail-shell preparation and launch, then preserves its active workspace", async () => {
		const taskResourceOperations = new TaskResourceOperationCoordinator();
		const run = vi.spyOn(taskResourceOperations, "run");
		const preparing = deferred();
		const prepared = deferred();
		const launching = deferred();
		const launched = deferred();
		const shellTaskId = getRuntimeDetailTerminalTaskId("task-1");
		projectStateMocks.loadProjectState.mockResolvedValue({ board: { columns: [] } });
		let shellActive = false;
		const manager = {
			store: { getSummary: vi.fn(() => null) },
			startShellSession: vi.fn(async () => {
				launching.resolve();
				await launched.promise;
				shellActive = true;
				return createTestTaskSessionSummary({ taskId: shellTaskId });
			}),
			hasTaskSessionLifecycleActivity: vi.fn(() => false),
			hasTaskWorkspaceTerminalActivity: vi.fn((taskId: string) => shellActive && taskId === "task-1"),
		};
		workspaceCheckoutMocks.resolveTaskWorkspaceLaunchPath.mockImplementationOnce(async () => {
			preparing.resolve();
			await prepared.promise;
			return "/tmp/worktree";
		});
		const starting = handleStartShellSession(
			defaultScope,
			{ taskId: shellTaskId, projectTaskId: "task-1", taskCreatedAt: 1, baseRef: "main" },
			{
				getScopedTerminalManager: async () => manager as never,
				resolveInteractiveShellCommand: () => ({ binary: "/bin/sh", args: [] }),
				taskResourceOperations,
			},
		);
		await preparing.promise;
		const api = createProjectApi(
			createProjectDeps({
				taskResourceOperations,
				terminals: {
					getTerminalManagerForProject: () => manager,
					ensureTerminalManagerForProject: async () => manager as never,
				},
			}),
		);
		const maintenance = api.deleteWorktree(defaultScope, { taskId: "task-1" });
		expect(run).toHaveBeenCalledTimes(2);
		for (const call of run.mock.calls) expect(call.slice(0, 2)).toEqual(["project-1", "task-1"]);
		await Promise.resolve();
		expect(manager.hasTaskSessionLifecycleActivity).not.toHaveBeenCalled();
		expect(worktreeMocks.archiveTaskWorktreeForTrash).not.toHaveBeenCalled();
		prepared.resolve();
		await launching.promise;
		expect(manager.hasTaskSessionLifecycleActivity).not.toHaveBeenCalled();
		launched.resolve();
		await expect(starting).resolves.toMatchObject({ ok: true });
		await expect(maintenance).resolves.toMatchObject({
			ok: false,
			error: expect.stringContaining("workspace terminal is active"),
		});
		expect(manager.hasTaskWorkspaceTerminalActivity).toHaveBeenCalledWith("task-1");
		expect(worktreeMocks.archiveTaskWorktreeForTrash).not.toHaveBeenCalled();
	});
});

describe("createProjectApi commitSelectedFiles", () => {
	beforeEach(() => {
		worktreeMocks.resolveTaskWorkingDirectory.mockReset();
		gitSyncMocks.commitSelectedFiles.mockReset();
		gitSyncMocks.runGitSyncAction.mockReset();
		gitSyncMocks.getGitSyncSummary.mockReset();
	});

	it("resolves home cwd when no taskId", async () => {
		gitSyncMocks.commitSelectedFiles.mockResolvedValue({
			ok: true,
			commitHash: "abc1234",
			output: "",
		});

		const deps = createProjectDeps();
		const api = createProjectApi(deps);

		await api.commitSelectedFiles(defaultScope, {
			taskScope: null,
			paths: ["src/file.ts"],
			message: "test commit",
		});

		expect(gitSyncMocks.commitSelectedFiles).toHaveBeenCalledWith({
			cwd: "/tmp/repo",
			paths: ["src/file.ts"],
			message: "test commit",
		});
		expect(worktreeMocks.resolveTaskWorkingDirectory).not.toHaveBeenCalled();
	});

	it("resolves task worktree cwd", async () => {
		worktreeMocks.resolveTaskWorkingDirectory.mockResolvedValue("/tmp/worktree");
		gitSyncMocks.commitSelectedFiles.mockResolvedValue({
			ok: true,
			commitHash: "abc1234",
			output: "",
		});

		const deps = createProjectDeps();
		const api = createProjectApi(deps);

		await api.commitSelectedFiles(defaultScope, {
			taskScope: { taskId: "task-1", baseRef: "main" },
			paths: ["src/file.ts"],
			message: "test commit",
		});

		expect(worktreeMocks.resolveTaskWorkingDirectory).toHaveBeenCalledWith({
			projectPath: "/tmp/repo",
			taskId: "task-1",
			baseRef: "main",
		});
		expect(gitSyncMocks.commitSelectedFiles).toHaveBeenCalledWith({
			cwd: "/tmp/worktree",
			paths: ["src/file.ts"],
			message: "test commit",
		});
	});

	it("allows task-scoped commits in the shared checkout and refreshes task and home metadata", async () => {
		worktreeMocks.resolveTaskWorkingDirectory.mockResolvedValue("/tmp/repo");
		gitSyncMocks.commitSelectedFiles.mockResolvedValue({
			ok: true,
			commitHash: "abc1234",
			output: "",
		});

		const deps = createProjectDeps();
		const api = createProjectApi(deps);

		const result = await api.commitSelectedFiles(defaultScope, {
			taskScope: { taskId: "task-1", baseRef: "main" },
			paths: ["src/file.ts"],
			message: "test commit",
		});

		expect(result.ok).toBe(true);
		expect(gitSyncMocks.commitSelectedFiles).toHaveBeenCalledWith({
			cwd: "/tmp/repo",
			paths: ["src/file.ts"],
			message: "test commit",
		});
		expect(deps.broadcaster.requestTaskRefresh).toHaveBeenCalledWith("project-1", "task-1");
		expect(deps.broadcaster.requestHomeRefresh).toHaveBeenCalledWith("project-1");
	});

	it("refreshes home git metadata on success (home-scoped commit)", async () => {
		gitSyncMocks.commitSelectedFiles.mockResolvedValue({
			ok: true,
			commitHash: "abc1234",
			output: "",
		});

		const deps = createProjectDeps();
		const api = createProjectApi(deps);

		await api.commitSelectedFiles(defaultScope, {
			taskScope: null,
			paths: ["src/file.ts"],
			message: "test commit",
		});

		expect(deps.broadcaster.requestHomeRefresh).toHaveBeenCalledWith("project-1");
		expect(deps.broadcaster.broadcastRuntimeProjectStateUpdated).not.toHaveBeenCalled();
	});

	it.each([{ pushOk: true }, { pushOk: false, pushError: "remote rejected the push" }])(
		"keeps completed commits and refreshes metadata once after pushing: $pushOk",
		async (pushResult) => {
			worktreeMocks.resolveTaskWorkingDirectory.mockResolvedValue("/tmp/worktree");
			const commitResult = { ok: true, commitHash: "abc1234", output: "committed", ...pushResult };
			gitSyncMocks.commitSelectedFiles.mockResolvedValue(commitResult);
			const deps = createProjectDeps();
			const api = createProjectApi(deps);

			const result = await api.commitSelectedFiles(defaultScope, {
				taskScope: { taskId: "task-1", baseRef: "main" },
				paths: ["src/file.ts"],
				message: "test commit",
				pushAfterCommit: true,
			});

			expect(result).toEqual(commitResult);
			expect(gitSyncMocks.commitSelectedFiles).toHaveBeenCalledExactlyOnceWith({
				cwd: "/tmp/worktree",
				paths: ["src/file.ts"],
				message: "test commit",
				pushAfterCommit: true,
			});
			expect(gitSyncMocks.runGitSyncAction).not.toHaveBeenCalled();
			expect(gitSyncMocks.getGitSyncSummary).not.toHaveBeenCalled();
			expect(deps.broadcaster.requestTaskRefresh).toHaveBeenCalledExactlyOnceWith("project-1", "task-1");
			expect(deps.broadcaster.requestHomeRefresh).not.toHaveBeenCalled();
		},
	);

	it("returns error on git failure", async () => {
		gitSyncMocks.commitSelectedFiles.mockRejectedValue(new Error("git commit failed"));

		const api = createProjectApi(createProjectDeps());

		const result = await api.commitSelectedFiles(defaultScope, {
			taskScope: null,
			paths: ["src/file.ts"],
			message: "test commit",
		});

		expect(result).toEqual({ ok: false, output: "", error: "git commit failed" });
	});
});

describe("createProjectApi discardFile", () => {
	const defaultSummary = {
		currentBranch: "feature/test",
		upstreamBranch: null,
		changedFiles: 0,
		additions: 0,
		deletions: 0,
		aheadCount: 0,
		behindCount: 0,
	};

	beforeEach(() => {
		worktreeMocks.resolveTaskWorkingDirectory.mockReset();
		gitSyncMocks.discardSingleFile.mockReset();
	});

	it("resolves cwd and calls discardSingleFile", async () => {
		worktreeMocks.resolveTaskWorkingDirectory.mockResolvedValue("/tmp/worktree");
		gitSyncMocks.discardSingleFile.mockResolvedValue({
			ok: true,
			summary: defaultSummary,
			output: "",
		});

		const deps = createProjectDeps();
		const api = createProjectApi(deps);

		const result = await api.discardFile(defaultScope, {
			taskScope: { taskId: "task-1", baseRef: "main" },
			path: "src/file.ts",
			fileStatus: "modified",
		});

		expect(result.ok).toBe(true);
		expect(gitSyncMocks.discardSingleFile).toHaveBeenCalledWith({
			cwd: "/tmp/worktree",
			path: "src/file.ts",
			fileStatus: "modified",
		});
	});

	it("blocks shared-checkout tasks", async () => {
		worktreeMocks.resolveTaskWorkingDirectory.mockResolvedValue("/tmp/repo");

		const api = createProjectApi(createProjectDeps());

		const result = await api.discardFile(defaultScope, {
			taskScope: { taskId: "task-1", baseRef: "main" },
			path: "src/file.ts",
			fileStatus: "modified",
		});

		expect(result.ok).toBe(false);
		expect(result.error).toMatch(/shared checkout/);
		expect(gitSyncMocks.discardSingleFile).not.toHaveBeenCalled();
	});

	it("refreshes task git metadata on success (task-scoped discard)", async () => {
		worktreeMocks.resolveTaskWorkingDirectory.mockResolvedValue("/tmp/worktree");
		gitSyncMocks.discardSingleFile.mockResolvedValue({
			ok: true,
			summary: defaultSummary,
			output: "",
		});

		const deps = createProjectDeps();
		const api = createProjectApi(deps);

		await api.discardFile(defaultScope, {
			taskScope: { taskId: "task-1", baseRef: "main" },
			path: "src/file.ts",
			fileStatus: "modified",
		});

		expect(deps.broadcaster.requestTaskRefresh).toHaveBeenCalledWith("project-1", "task-1");
		expect(deps.broadcaster.broadcastRuntimeProjectStateUpdated).not.toHaveBeenCalled();
	});
});

describe.each([
	{ operation: "merge", git: gitSyncMocks.runGitMergeAction, target: { branch: "feature" } },
	{ operation: "rebase", git: gitSyncMocks.runGitRebaseAction, target: { onto: "feature" } },
	{ operation: "reset", git: gitSyncMocks.resetToRef, target: { ref: "feature" } },
] as const)("createProjectApi $operation checkout admission", ({ operation, git, target }) => {
	function run(api: ReturnType<typeof createProjectApi>, taskScoped: boolean) {
		const scope = taskScoped ? { taskId: "task-1", baseRef: "main" } : {};
		if (operation === "merge") return api.mergeBranch(defaultScope, { ...scope, ...target });
		if (operation === "rebase") return api.rebaseBranch(defaultScope, { ...scope, ...target });
		return api.resetToRef(defaultScope, { ...scope, ...target });
	}

	it.each([
		{ route: "Home", column: "review", blocked: true },
		{ route: "shared task", column: "review", blocked: true },
		{ route: "shared task", column: "in_progress", blocked: true },
		{ route: "isolated task", column: "in_progress", blocked: false },
		{ route: "shared task", column: "trash", blocked: false },
		{ route: "Home", column: "trash", blocked: false },
	])("$route with a shared sibling in $column", async ({ route, column, blocked }) => {
		const cwd = route === "isolated task" ? "/tmp/worktree" : defaultScope.projectPath;
		worktreeMocks.resolveTaskWorkingDirectory.mockReset().mockResolvedValue(cwd);
		projectStateMocks.loadProjectState.mockResolvedValue({
			board: { columns: [{ id: column, cards: [{ id: "sibling", workingDirectory: defaultScope.projectPath }] }] },
		});
		git.mockReset().mockResolvedValue({ ok: true });
		const deps = createProjectDeps();
		const api = createProjectApi(deps);
		const result = await run(api, route !== "Home");

		expect(worktreeMocks.resolveTaskWorkingDirectory).toHaveBeenCalledTimes(route === "Home" ? 0 : 1);
		expect(result.ok).toBe(!blocked);
		if (blocked) {
			expect(result.error).toContain(`Cannot ${operation} while a task in the shared checkout`);
			expect(git).not.toHaveBeenCalled();
		} else {
			expect(git).toHaveBeenCalledExactlyOnceWith({ cwd, ...target });
		}
		expect(deps.broadcaster.requestTaskRefresh).toHaveBeenCalledTimes(!blocked && route !== "Home" ? 1 : 0);
		expect(deps.broadcaster.requestHomeRefresh).toHaveBeenCalledTimes(!blocked && route === "shared task" ? 1 : 0);
		expect(deps.broadcaster.broadcastRuntimeProjectStateUpdated).toHaveBeenCalledTimes(
			!blocked && route === "Home" ? 1 : 0,
		);
	});

	it.each([
		{ activity: "running", column: "review", assignedShared: false, launchShared: true, blocked: true },
		{ activity: "running", column: "review", assignedShared: true, launchShared: false, blocked: true },
		{ activity: "running", column: "backlog", assignedShared: false, launchShared: true, blocked: true },
		{ activity: "pending", column: "backlog", assignedShared: true, launchShared: false, blocked: true },
		{ activity: "recovering", column: "backlog", assignedShared: false, launchShared: true, blocked: true },
		{ activity: "terminal", column: "review", assignedShared: false, launchShared: true, blocked: true },
		{ activity: "terminal", column: "review", assignedShared: false, launchShared: false, blocked: false },
		{ activity: "persisted", column: "review", assignedShared: false, launchShared: true, blocked: true },
		{ activity: "previous task", column: "review", assignedShared: false, launchShared: true, blocked: false },
	])("$activity in $column (shared assignment=$assignedShared, shared launch=$launchShared)", async (fixture) => {
		const { activity, column, assignedShared, launchShared, blocked } = fixture;
		const workingDirectory = assignedShared ? defaultScope.projectPath : "/tmp/worktree";
		const card = { id: "sibling", createdAt: 2, workingDirectory };
		const terminalId = getRuntimeTaskWorkspaceTerminalId(card.id, "command", "build");
		const summary = createTestTaskSessionSummary({
			taskId: activity === "terminal" ? terminalId : card.id,
			taskCreatedAt: activity === "previous task" ? 1 : card.createdAt,
			sessionLaunchPath: launchShared ? defaultScope.projectPath : "/tmp/worktree",
			startupRecoveryRequired: activity === "recovering",
			...(activity === "running" || activity === "previous task"
				? { state: "running", pid: 1234, nativeWorkEvidence: createTestTaskNativeWorkEvidence() }
				: {}),
		});
		projectStateMocks.loadProjectState.mockResolvedValue({
			board: { columns: [{ id: column, cards: [card] }] },
			sessions: activity === "persisted" ? { [card.id]: summary } : {},
		});
		const manager = {
			store: {
				getSummary: (id: string) =>
					id === summary.taskId && activity !== "pending" && activity !== "persisted" ? summary : null,
			},
			hasPendingTaskSessionLaunch: (id: string) => activity === "pending" && id === card.id,
			listTaskWorkspaceTerminalIds: () => [terminalId],
			hasTaskSessionLifecycleActivity: (id: string) => activity === "terminal" && id === terminalId,
		};
		const api = createProjectApi(createProjectDeps({ terminals: { getTerminalManagerForProject: () => manager } }));
		worktreeMocks.resolveTaskWorkingDirectory.mockResolvedValue(defaultScope.projectPath);
		git.mockReset().mockResolvedValue({ ok: true });
		for (const taskScoped of [false, true]) {
			const result = await run(api, taskScoped);
			expect(result.ok).toBe(!blocked);
			if (blocked) expect(result.error).toContain("shared checkout");
		}
		expect(git).toHaveBeenCalledTimes(blocked ? 0 : 2);
	});
});

describe("createProjectApi revertCommit", () => {
	beforeEach(() => revertCommitMock.mockReset());
	it("rejects a task scope resolving to an active shared checkout", async () => {
		worktreeMocks.resolveTaskWorkingDirectory.mockResolvedValue("/tmp/repo");
		projectStateMocks.loadProjectState.mockResolvedValue({
			board: { columns: [{ id: "review", cards: [{ id: "task-1", workingDirectory: "/tmp/repo" }] }] },
		});
		const deps = createProjectDeps();
		const result = await createProjectApi(deps).revertCommit(defaultScope, {
			commitHash: "a".repeat(40),
			expectedHead: "b".repeat(40),
			expectedBranch: "main",
			taskScope: { taskId: "task-1", baseRef: "main" },
		});
		expect(result.error).toContain("shared checkout");
		expect(revertCommitMock).not.toHaveBeenCalled();
	});
	it.each([true, false])("refreshes scoped metadata after success or retained conflicts (success=%s)", async (ok) => {
		worktreeMocks.resolveTaskWorkingDirectory.mockResolvedValue("/tmp/worktree");
		const conflictState = {
			operation: "revert",
			sourceBranch: null,
			currentStep: null,
			totalSteps: null,
			conflictedFiles: ["file.txt"],
			autoMergedFiles: [],
		};
		revertCommitMock.mockResolvedValue({
			ok,
			commitHash: "a".repeat(40),
			output: "",
			...(ok ? {} : { conflictState }),
		});
		const deps = createProjectDeps();
		const api = createProjectApi(deps);
		const input = {
			commitHash: "a".repeat(40),
			expectedHead: "b".repeat(40),
			expectedBranch: "feature",
			taskScope: { taskId: "task-1", baseRef: "main" },
		};
		const result = await api.revertCommit(defaultScope, input);
		expect(result.ok).toBe(ok);
		expect(revertCommitMock).toHaveBeenCalledWith({ cwd: "/tmp/worktree", ...input });
		expect(deps.broadcaster.requestTaskRefresh).toHaveBeenCalledWith("project-1", "task-1");
		expect(deps.broadcaster.requestHomeRefresh).not.toHaveBeenCalled();
	});
});
