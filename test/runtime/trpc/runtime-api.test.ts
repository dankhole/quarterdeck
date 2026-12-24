import { resolve } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { PiModelDiscoveryError } from "../../../src/config/pi-model-discovery-error.js";
import {
	getRuntimeGlobalConfigPath,
	getRuntimeProjectConfigPath,
} from "../../../src/config/runtime-config-persistence";
import type { RuntimeBoardCard, RuntimeTaskSessionSummary } from "../../../src/core";
import {
	STORED_CLAUDE_RESUME_FAILED_WARNING,
	STORED_CODEX_RESUME_FAILED_WARNING,
	STORED_PI_RESUME_FAILED_WARNING,
} from "../../../src/terminal/resume-failure";
import { createTestRuntimeConfigState } from "../../utilities/runtime-config-factory";
import { createTestTaskSessionSummary } from "../../utilities/task-session-factory";

const modelCatalogMocks = vi.hoisted(() => ({ load: vi.fn(), loadPi: vi.fn() }));
vi.mock("../../../src/config/pi-model-catalog.js", () => ({ loadPiModelCatalog: modelCatalogMocks.loadPi }));
vi.mock("../../../src/config/codex-model-catalog", () => ({ loadCodexModelCatalog: modelCatalogMocks.load }));

const agentRegistryMocks = vi.hoisted(() => ({
	resolveAgentCommand: vi.fn(),
	buildRuntimeConfigResponse: vi.fn(),
}));

const taskWorktreeMocks = vi.hoisted(() => ({
	assertTaskWorktreeRegistration: vi.fn(async () => {}),
	assertTaskWorktreeReadyForLaunch: vi.fn(async (_path: string) => {}),
	finishTaskWorktreeSetup: vi.fn(async (_options: unknown) => {}),
	resolveTaskCwd: vi.fn(),
	resolveTaskWorkingDirectory: vi.fn((): Promise<string> => Promise.resolve("/tmp/worktree")),
	getTaskWorkingDirectory: vi.fn(),
	pathExists: vi.fn(async () => true),
}));

const projectStateMocks = vi.hoisted(() => ({
	loadProjectScopeById: vi.fn<() => Promise<{ repoPath?: string; folderOnly?: boolean } | null>>(async () => null),
	loadProjectState: vi.fn(),
}));

const taskBoardMutationMocks = vi.hoisted(() => ({
	findCardInBoard: vi.fn((_board: unknown, _taskId: string): Record<string, unknown> | null => null),
	getTaskColumnId: vi.fn(() => "review"),
}));

vi.mock("../../../src/config/agent-registry.js", () => ({
	resolveAgentCommand: agentRegistryMocks.resolveAgentCommand,
	resolveAgentCommandForLaunch: agentRegistryMocks.resolveAgentCommand,
	buildRuntimeConfigResponse: agentRegistryMocks.buildRuntimeConfigResponse,
}));

vi.mock("../../../src/workdir/task-worktree.js", () => ({
	resolveTaskCwd: taskWorktreeMocks.resolveTaskCwd,
	resolveTaskWorkingDirectory: taskWorktreeMocks.resolveTaskWorkingDirectory,
	getTaskWorkingDirectory: taskWorktreeMocks.getTaskWorkingDirectory,
	pathExists: taskWorktreeMocks.pathExists,
}));

vi.mock("../../../src/workdir/task-worktree-setup", () => ({
	assertTaskWorktreeReadyForLaunch: taskWorktreeMocks.assertTaskWorktreeReadyForLaunch,
	finishTaskWorktreeSetup: taskWorktreeMocks.finishTaskWorktreeSetup,
}));

vi.mock("../../../src/workdir/task-worktree-identity.js", () => ({
	assertTaskWorktreeRegistration: taskWorktreeMocks.assertTaskWorktreeRegistration,
	getTaskWorktreePathKey: async (path: string) => path,
}));

vi.mock("../../../src/state/project-state.js", () => ({
	loadProjectState: projectStateMocks.loadProjectState,
	loadProjectScopeById: projectStateMocks.loadProjectScopeById,
}));

vi.mock("../../../src/state/project-state-index.js", () => ({
	readProjectBoardUnderLock: async () => ({ columns: [] }),
}));
vi.mock("../../../src/state/project-state-transaction.js", () => ({
	withProjectStateLock: (_id: string, operation: () => Promise<unknown>) => operation(),
}));
vi.mock("../../../src/state/project-task-lifecycle-operation-store.js", () => ({
	hasPendingTaskLifecycleUnderLock: async () => false,
}));
vi.mock("../../../src/workdir/task-worktree-cleanup-path.js", () => ({
	resolveTaskWorktreeCleanupPath: async ({ existingPath }: { existingPath?: string }) => existingPath,
}));
vi.mock("../../../src/workdir/task-worktree-restore.js", () => ({
	getPendingTaskPatchRestore: async () => null,
}));

vi.mock("../../../src/core/task-board-mutations.js", () => ({
	findCardInBoard: taskBoardMutationMocks.findCardInBoard,
	getTaskColumnId: taskBoardMutationMocks.getTaskColumnId,
}));

import {
	getRuntimeDetailTerminalTaskId,
	RUNTIME_HOME_TERMINAL_TASK_ID,
	TaskResourceOperationCoordinator,
} from "../../../src/core";
import { startTaskSessionThroughService } from "../../../src/server/task-session-start-service";
import { type CreateRuntimeApiDependencies, createRuntimeApi } from "../../../src/trpc";

function createSummary(overrides: Partial<RuntimeTaskSessionSummary> = {}): RuntimeTaskSessionSummary {
	return createTestTaskSessionSummary({
		state: "running",
		agentId: "claude",
		sessionLaunchPath: "/tmp/worktree",
		pid: 1234,
		startedAt: Date.now(),
		updatedAt: Date.now(),
		lastOutputAt: Date.now(),
		...overrides,
	});
}

function createCard(overrides: Partial<RuntimeBoardCard> = {}): RuntimeBoardCard {
	return {
		id: "task-1",
		title: "Test task",
		prompt: "Do something",
		baseRef: "main",
		createdAt: Date.now(),
		updatedAt: Date.now(),
		...overrides,
	};
}

function emptyBoard() {
	return {
		board: {
			columns: [
				{ id: "in_progress", title: "In Progress", cards: [] },
				{ id: "review", title: "Review", cards: [] },
				{ id: "trash", title: "Trash", cards: [] },
			],
			dependencies: [],
		},
	};
}

/** Summary method names that now live on manager.store instead of manager directly. */
const STORE_METHOD_NAMES = new Set([
	"getSummary",
	"listSummaries",
	"update",
	"applySessionEvent",
	"appendCompletedResponse",
]);

/**
 * Build a fake TerminalSessionManager from a flat Record. Keys matching store
 * method names are placed under `.store`; the rest stay at the top level.
 */
const runProjectOperation: CreateRuntimeApiDependencies["runProjectOperation"] = async (_scope, operation) =>
	await operation();

function createDeps(flat: Record<string, unknown> = {}) {
	const store: Record<string, unknown> = {
		getSummary: vi.fn(() => null),
	};
	const manager: Record<string, unknown> = { store };
	for (const [key, value] of Object.entries(flat)) {
		if (STORE_METHOD_NAMES.has(key)) {
			store[key] = value;
		} else {
			manager[key] = value;
		}
	}
	const runtimeConfig = createTestRuntimeConfigState();
	return {
		runProjectOperation,
		onCodeNavigationConfigChanged: vi.fn(async () => {}),
		config: {
			getActiveRuntimeConfig: vi.fn(() => runtimeConfig),
			loadScopedRuntimeConfig: vi.fn(async () => runtimeConfig),
			setActiveRuntimeConfig: vi.fn(),
		},
		broadcaster: {
			broadcastRuntimeProjectStateUpdated: vi.fn(),
			broadcastLogLevel: vi.fn(),
		},
		getActiveProjectId: vi.fn(() => "project-1"),
		getScopedTerminalManager: vi.fn(async () => manager as never),
		taskResourceOperations: new TaskResourceOperationCoordinator(),
		resolveInteractiveShellCommand: vi.fn(),
		hostIntegrations: {
			capabilities: { nativeUiAvailable: true, hostIntegrationMode: "native" } as const,
			pickDirectory: vi.fn(),
			openPath: vi.fn(),
			openExternalUrl: vi.fn(),
			openProject: vi.fn(),
		},
	};
}

const defaultScope = {
	projectId: "project-1",
	projectPath: "/tmp/repo",
};

describe("createRuntimeApi startTaskSession", () => {
	beforeEach(() => {
		agentRegistryMocks.resolveAgentCommand.mockReset();
		agentRegistryMocks.buildRuntimeConfigResponse.mockReset();
		taskWorktreeMocks.resolveTaskCwd.mockReset();
		taskWorktreeMocks.finishTaskWorktreeSetup.mockReset().mockResolvedValue(undefined);
		projectStateMocks.loadProjectScopeById.mockReset().mockResolvedValue(null);
		projectStateMocks.loadProjectState.mockReset();
		taskBoardMutationMocks.findCardInBoard.mockReset();
		taskWorktreeMocks.pathExists.mockReset();
		taskWorktreeMocks.assertTaskWorktreeRegistration.mockReset().mockResolvedValue(undefined);

		agentRegistryMocks.resolveAgentCommand.mockReturnValue({
			agentId: "claude",
			label: "Claude Code",
			command: "claude",
			binary: "claude",
			args: [],
		});

		// Default: card not found (legacy behavior — falls through to worktree lookup).
		projectStateMocks.loadProjectState.mockResolvedValue(emptyBoard());
		taskBoardMutationMocks.findCardInBoard.mockReturnValue(null);
		taskWorktreeMocks.pathExists.mockResolvedValue(true);
	});

	it("uses persisted workingDirectory when card has one and directory exists", async () => {
		const card = createCard({ workingDirectory: "/tmp/my-worktree" });
		taskBoardMutationMocks.findCardInBoard.mockReturnValue(card);
		taskWorktreeMocks.pathExists.mockResolvedValue(true);

		const terminalManager = {
			startTaskSession: vi.fn(async () => createSummary()),
		};
		const api = createRuntimeApi(createDeps(terminalManager));

		const response = await api.startTaskSession(defaultScope, {
			taskId: "task-1",
			baseRef: "main",
			prompt: "Do something",
		});

		expect(response.ok).toBe(true);
		expect(taskWorktreeMocks.assertTaskWorktreeRegistration).toHaveBeenCalledWith("/tmp/my-worktree");
		// Should NOT have called resolveTaskCwd — used persisted path directly.
		expect(taskWorktreeMocks.resolveTaskCwd).not.toHaveBeenCalled();
		expect(terminalManager.startTaskSession).toHaveBeenCalledWith(
			expect.objectContaining({ cwd: "/tmp/my-worktree" }),
		);
	});

	it.each([false, true])("rejects a stale worktree registration before launching (handoff: %s)", async (handoff) => {
		const card = createCard({ workingDirectory: "/tmp/stale-worktree" });
		taskBoardMutationMocks.findCardInBoard.mockReturnValue(card);
		const registrationError = new Error("Git worktree registration belongs to another workspace.");
		taskWorktreeMocks.assertTaskWorktreeRegistration.mockRejectedValue(registrationError);
		const startTaskSession = vi.fn(async () => createSummary());
		const deps = createDeps({ startTaskSession });

		await expect(
			startTaskSessionThroughService(
				defaultScope,
				{ taskId: "task-1", baseRef: "main", prompt: "Resume", useWorktree: true },
				deps,
				handoff ? { requiredExistingLaunchPath: "/tmp/stale-worktree" } : {},
			),
		).rejects.toBe(registrationError);
		expect(taskWorktreeMocks.assertTaskWorktreeRegistration).toHaveBeenCalledWith("/tmp/stale-worktree");
		expect(taskWorktreeMocks.resolveTaskCwd).not.toHaveBeenCalled();
		expect(deps.getScopedTerminalManager).not.toHaveBeenCalled();
		expect(startTaskSession).not.toHaveBeenCalled();
	});

	it.each([false, true])(
		"keeps shared-checkout launches independent of worktree registration (handoff: %s)",
		async (handoff) => {
			taskBoardMutationMocks.findCardInBoard.mockReturnValue(
				createCard({ workingDirectory: defaultScope.projectPath, useWorktree: false }),
			);
			const startTaskSession = vi.fn(async () => createSummary());

			await expect(
				startTaskSessionThroughService(
					defaultScope,
					{ taskId: "task-1", baseRef: "", prompt: "Resume", useWorktree: false },
					createDeps({ startTaskSession }),
					handoff ? { requiredExistingLaunchPath: defaultScope.projectPath } : {},
				),
			).resolves.toMatchObject({ taskCwd: defaultScope.projectPath });
			expect(taskWorktreeMocks.assertTaskWorktreeRegistration).not.toHaveBeenCalled();
			expect(startTaskSession).toHaveBeenCalledWith(expect.objectContaining({ cwd: defaultScope.projectPath }));
		},
	);

	it("uses the task card agent and starting Codex options for fresh starts", async () => {
		const card = createCard({
			agentId: "codex",
			workingDirectory: "/tmp/codex-worktree",
			codexOptions: { model: "test-model", reasoningEffort: "high" },
		});
		taskBoardMutationMocks.findCardInBoard.mockReturnValue(card);
		taskWorktreeMocks.pathExists.mockResolvedValue(true);
		agentRegistryMocks.resolveAgentCommand.mockReturnValue({
			agentId: "codex",
			label: "OpenAI Codex",
			command: "codex",
			binary: "codex",
			args: [],
		});

		const terminalManager = {
			startTaskSession: vi.fn(async () => createSummary({ agentId: "codex" })),
		};
		const api = createRuntimeApi(createDeps(terminalManager));

		const response = await api.startTaskSession(defaultScope, {
			taskId: "task-1",
			baseRef: "main",
			prompt: "Do something",
		});

		expect(response.ok).toBe(true);
		expect(agentRegistryMocks.resolveAgentCommand).toHaveBeenCalledWith(
			expect.objectContaining({ selectedAgentId: "codex" }),
			{ retryTransient: true },
		);
		expect(terminalManager.startTaskSession).toHaveBeenCalledWith(
			expect.objectContaining({
				agentId: "codex",
				binary: "codex",
				codexOptions: { model: "test-model", reasoningEffort: "high" },
				claudeOptions: undefined,
			}),
		);
	});

	it("uses the task card agent and starting Pi options for fresh starts", async () => {
		const card = createCard({
			agentId: "pi",
			workingDirectory: "/tmp/pi-worktree",
			piOptions: { model: { provider: "alpha", id: "test-model" }, thinkingLevel: "off" },
		});
		taskBoardMutationMocks.findCardInBoard.mockReturnValue(card);
		taskWorktreeMocks.pathExists.mockResolvedValue(true);
		agentRegistryMocks.resolveAgentCommand.mockReturnValue({
			agentId: "pi",
			label: "Pi",
			command: "pi",
			binary: "pi",
			args: [],
		});

		const terminalManager = {
			startTaskSession: vi.fn(async () => createSummary({ agentId: "pi" })),
		};
		const api = createRuntimeApi(createDeps(terminalManager));

		const response = await api.startTaskSession(defaultScope, {
			taskId: "task-1",
			baseRef: "main",
			prompt: "Do something",
		});

		expect(response.ok).toBe(true);
		expect(agentRegistryMocks.resolveAgentCommand).toHaveBeenCalledWith(
			expect.objectContaining({ selectedAgentId: "pi" }),
			{ retryTransient: true },
		);
		expect(terminalManager.startTaskSession).toHaveBeenCalledWith(
			expect.objectContaining({
				agentId: "pi",
				binary: "pi",
				piOptions: { model: { provider: "alpha", id: "test-model" }, thinkingLevel: "off" },
				claudeOptions: undefined,
			}),
		);
	});

	it("passes starting Claude options only to Claude launches", async () => {
		const card = createCard({
			agentId: "claude",
			workingDirectory: "/tmp/claude-worktree",
			codexOptions: { model: "stale-codex-model" },
			claudeOptions: { model: "opus", effort: "high" },
		});
		taskBoardMutationMocks.findCardInBoard.mockReturnValue(card);
		taskWorktreeMocks.pathExists.mockResolvedValue(true);
		agentRegistryMocks.resolveAgentCommand.mockReturnValue({
			agentId: "claude",
			label: "Claude Code",
			command: "claude",
			binary: "claude",
			args: [],
		});

		const terminalManager = {
			startTaskSession: vi.fn(async () => createSummary()),
		};
		const api = createRuntimeApi(createDeps(terminalManager));

		const response = await api.startTaskSession(defaultScope, {
			taskId: "task-1",
			baseRef: "main",
			prompt: "Do something",
		});

		expect(response.ok).toBe(true);
		expect(terminalManager.startTaskSession).toHaveBeenCalledWith(
			expect.objectContaining({
				agentId: "claude",
				claudeOptions: { model: "opus", effort: "high" },
				codexOptions: undefined,
			}),
		);
	});

	it("passes Claude launch permission settings into the task session launch", async () => {
		const card = createCard({ agentId: "claude", workingDirectory: "/tmp/claude-worktree" });
		taskBoardMutationMocks.findCardInBoard.mockReturnValue(card);
		taskWorktreeMocks.pathExists.mockResolvedValue(true);

		const terminalManager = {
			startTaskSession: vi.fn(async () => createSummary()),
		};
		const deps = createDeps(terminalManager);
		deps.config.loadScopedRuntimeConfig.mockResolvedValue(
			createTestRuntimeConfigState({
				claudeLaunchPermissionMode: "acceptEdits",
			}),
		);
		const api = createRuntimeApi(deps);

		const response = await api.startTaskSession(defaultScope, {
			taskId: "task-1",
			baseRef: "main",
			prompt: "Do something",
		});

		expect(response.ok).toBe(true);
		expect(terminalManager.startTaskSession).toHaveBeenCalledWith(
			expect.objectContaining({
				agentId: "claude",
				claudeLaunchPermissionMode: "acceptEdits",
			}),
		);
	});

	it("passes the Codex launch permission mode into the task session launch", async () => {
		const card = createCard({ agentId: "codex", workingDirectory: "/tmp/codex-worktree" });
		taskBoardMutationMocks.findCardInBoard.mockReturnValue(card);
		taskWorktreeMocks.pathExists.mockResolvedValue(true);

		const terminalManager = {
			startTaskSession: vi.fn(async () => createSummary()),
		};
		const deps = createDeps(terminalManager);
		deps.config.loadScopedRuntimeConfig.mockResolvedValue(
			createTestRuntimeConfigState({ selectedAgentId: "codex", codexApprovalsReviewer: "dangerously_bypass" }),
		);
		const api = createRuntimeApi(deps);

		const response = await api.startTaskSession(defaultScope, {
			taskId: "task-1",
			baseRef: "main",
			prompt: "Do something",
		});

		expect(response.ok).toBe(true);
		expect(terminalManager.startTaskSession).toHaveBeenCalledWith(
			expect.objectContaining({
				codexApprovalsReviewer: "dangerously_bypass",
			}),
		);
	});

	it("falls back to worktree lookup when persisted workingDirectory does not exist on disk", async () => {
		const card = createCard({ workingDirectory: "/tmp/deleted-worktree" });
		taskBoardMutationMocks.findCardInBoard.mockReturnValue(card);
		taskWorktreeMocks.pathExists.mockResolvedValue(false);
		taskWorktreeMocks.resolveTaskCwd.mockResolvedValue("/tmp/new-worktree");

		const terminalManager = {
			startTaskSession: vi.fn(async () => createSummary()),
		};
		const api = createRuntimeApi(createDeps(terminalManager));

		const response = await api.startTaskSession(defaultScope, {
			taskId: "task-1",
			baseRef: "main",
			prompt: "Do something",
		});

		expect(response.ok).toBe(true);
		expect(taskWorktreeMocks.resolveTaskCwd).toHaveBeenCalled();
		expect(terminalManager.startTaskSession).toHaveBeenCalledWith(
			expect.objectContaining({ cwd: "/tmp/new-worktree" }),
		);
	});

	it("surfaces a warning when Claude resume recreates a trashed task worktree", async () => {
		const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const card = createCard({ workingDirectory: null, useWorktree: true });
		taskBoardMutationMocks.findCardInBoard.mockReturnValue(card);
		taskWorktreeMocks.resolveTaskCwd.mockResolvedValue("/tmp/recreated-worktree");

		const update = vi.fn((taskId: string, patch: Record<string, unknown>) =>
			createSummary({
				taskId,
				warningMessage: String(patch.warningMessage ?? ""),
				sessionLaunchPath: "/tmp/recreated-worktree",
			}),
		);
		const terminalManager = {
			startTaskSession: vi.fn(async () =>
				createSummary({
					taskId: "task-1",
					agentId: "claude",
					sessionLaunchPath: "/tmp/recreated-worktree",
				}),
			),
			getSummary: vi.fn(() =>
				createSummary({
					taskId: "task-1",
					agentId: "claude",
					sessionLaunchPath: "/tmp/old-worktree",
				}),
			),
			update,
		};
		const api = createRuntimeApi(createDeps(terminalManager));

		const response = await api.startTaskSession(defaultScope, {
			taskId: "task-1",
			baseRef: "main",
			prompt: "",
			resumeConversation: true,
			awaitReview: true,
			useWorktree: true,
		});

		expect(response.ok).toBe(true);
		expect(taskWorktreeMocks.resolveTaskCwd).toHaveBeenCalled();
		expect(update).toHaveBeenCalledWith(
			"task-1",
			expect.objectContaining({
				warningMessage: expect.stringContaining("original task worktree was deleted"),
			}),
		);
		expect(consoleWarn).toHaveBeenCalledWith(
			expect.stringContaining("[task-session-start]"),
			"resume requested after task worktree identity was lost",
			expect.objectContaining({
				taskId: "task-1",
				agentId: "claude",
			}),
		);
		expect(response.summary?.warningMessage).toContain("original task worktree was deleted");
	});

	it("does not warn when Claude trash restore has a stored session id", async () => {
		const card = createCard({ workingDirectory: null, useWorktree: true });
		taskBoardMutationMocks.findCardInBoard.mockReturnValue(card);
		taskWorktreeMocks.resolveTaskCwd.mockResolvedValue("/tmp/recreated-worktree");

		const update = vi.fn();
		const terminalManager = {
			startTaskSession: vi.fn(async () =>
				createSummary({
					taskId: "task-1",
					agentId: "claude",
					sessionLaunchPath: "/tmp/recreated-worktree",
					resumeSessionId: "claude-session-1",
				}),
			),
			getSummary: vi.fn(() =>
				createSummary({
					taskId: "task-1",
					agentId: "claude",
					state: "awaiting_review",
					reviewReason: "hook",
					sessionLaunchPath: "/tmp/old-worktree",
					resumeSessionId: "claude-session-1",
				}),
			),
			update,
		};
		const api = createRuntimeApi(createDeps(terminalManager));

		const response = await api.startTaskSession(defaultScope, {
			taskId: "task-1",
			baseRef: "main",
			prompt: "",
			resumeConversation: true,
			awaitReview: true,
			useWorktree: true,
		});

		expect(response.ok).toBe(true);
		expect(terminalManager.startTaskSession).toHaveBeenCalledWith(
			expect.objectContaining({
				agentId: "claude",
				resumeConversation: true,
				resumeSessionId: "claude-session-1",
				resumeSemanticState: expect.objectContaining({
					state: "awaiting_review",
					reviewReason: "hook",
				}),
			}),
		);
		expect(update).not.toHaveBeenCalled();
		expect(response.summary?.warningMessage).toBeNull();
	});

	it("surfaces a warning when Codex resume has no stored session id", async () => {
		agentRegistryMocks.resolveAgentCommand.mockReturnValue({
			agentId: "codex",
			label: "OpenAI Codex",
			command: "codex",
			binary: "codex",
			args: [],
		});
		const card = createCard({ workingDirectory: "/tmp/codex-worktree", useWorktree: true });
		taskBoardMutationMocks.findCardInBoard.mockReturnValue(card);
		taskWorktreeMocks.pathExists.mockResolvedValue(true);

		const update = vi.fn((taskId: string, patch: Record<string, unknown>) =>
			createSummary({
				taskId,
				agentId: "codex",
				warningMessage: String(patch.warningMessage ?? ""),
				sessionLaunchPath: "/tmp/codex-worktree",
			}),
		);
		const terminalManager = {
			startTaskSession: vi.fn(async () =>
				createSummary({
					taskId: "task-1",
					agentId: "codex",
					sessionLaunchPath: "/tmp/codex-worktree",
					resumeSessionId: null,
				}),
			),
			getSummary: vi.fn(() =>
				createSummary({
					taskId: "task-1",
					agentId: "codex",
					sessionLaunchPath: "/tmp/codex-worktree",
					resumeSessionId: null,
				}),
			),
			update,
		};
		const api = createRuntimeApi(createDeps(terminalManager));

		const response = await api.startTaskSession(defaultScope, {
			taskId: "task-1",
			baseRef: "main",
			prompt: "",
			resumeConversation: true,
			awaitReview: true,
			useWorktree: true,
		});

		expect(response.ok).toBe(true);
		expect(terminalManager.startTaskSession).toHaveBeenCalledWith(
			expect.objectContaining({
				agentId: "codex",
				resumeConversation: true,
				resumeSessionId: undefined,
			}),
		);
		expect(update).toHaveBeenCalledWith(
			"task-1",
			expect.objectContaining({
				warningMessage: expect.stringContaining("Codex resume did not have a stored session id"),
			}),
		);
		expect(response.summary?.warningMessage).toContain("Codex resume did not have a stored session id");
	});

	it("falls back to Codex --last after a stored session id already failed", async () => {
		agentRegistryMocks.resolveAgentCommand.mockReturnValue({
			agentId: "codex",
			label: "OpenAI Codex",
			command: "codex",
			binary: "codex",
			args: [],
		});
		const card = createCard({ workingDirectory: "/tmp/codex-worktree", useWorktree: true });
		taskBoardMutationMocks.findCardInBoard.mockReturnValue(card);
		taskWorktreeMocks.pathExists.mockResolvedValue(true);

		const failedSummary = createSummary({
			taskId: "task-1",
			agentId: "codex",
			state: "awaiting_review",
			reviewReason: "error",
			sessionLaunchPath: "/tmp/codex-worktree",
			resumeSessionId: "missing-session-id",
			warningMessage: "Resume failed before opening an interactive session (exit code 1).",
		});
		const update = vi.fn((taskId: string, patch: Record<string, unknown>) =>
			createSummary({
				taskId,
				agentId: "codex",
				warningMessage: String(patch.warningMessage ?? ""),
				sessionLaunchPath: "/tmp/codex-worktree",
				resumeSessionId: null,
			}),
		);
		const terminalManager = {
			startTaskSession: vi.fn(async () =>
				createSummary({
					taskId: "task-1",
					agentId: "codex",
					sessionLaunchPath: "/tmp/codex-worktree",
					resumeSessionId: null,
				}),
			),
			getSummary: vi.fn(() => failedSummary),
			update,
		};
		const api = createRuntimeApi(createDeps(terminalManager));

		const response = await api.startTaskSession(defaultScope, {
			taskId: "task-1",
			baseRef: "main",
			prompt: "",
			resumeConversation: true,
			awaitReview: true,
			useWorktree: true,
		});

		expect(response.ok).toBe(true);
		expect(terminalManager.startTaskSession).toHaveBeenCalledWith(
			expect.objectContaining({
				agentId: "codex",
				resumeConversation: true,
				resumeSessionId: undefined,
			}),
		);
		expect(update).toHaveBeenCalledWith(
			"task-1",
			expect.objectContaining({
				warningMessage: STORED_CODEX_RESUME_FAILED_WARNING,
			}),
		);
		expect(response.summary?.warningMessage).toBe(STORED_CODEX_RESUME_FAILED_WARNING);
	});

	it.each([
		{ agentId: "claude", warning: STORED_CLAUDE_RESUME_FAILED_WARNING },
		{ agentId: "pi", warning: STORED_PI_RESUME_FAILED_WARNING },
	] as const)("does not retry a $agentId stored session id that already failed", async ({ agentId, warning }) => {
		agentRegistryMocks.resolveAgentCommand.mockReturnValue({
			agentId,
			label: agentId,
			command: agentId,
			binary: agentId,
			args: [],
		});
		const card = createCard({ agentId, workingDirectory: `/tmp/${agentId}-worktree`, useWorktree: true });
		taskBoardMutationMocks.findCardInBoard.mockReturnValue(card);
		taskWorktreeMocks.pathExists.mockResolvedValue(true);

		const failedSummary = createSummary({
			taskId: "task-1",
			agentId,
			state: "awaiting_review",
			reviewReason: "error",
			sessionLaunchPath: `/tmp/${agentId}-worktree`,
			resumeSessionId: "missing-session-id",
			warningMessage: "Resume failed before opening an interactive session (exit code 1).",
		});
		const update = vi.fn((taskId: string, patch: Record<string, unknown>) =>
			createSummary({ taskId, agentId, warningMessage: String(patch.warningMessage ?? ""), resumeSessionId: null }),
		);
		const terminalManager = {
			startTaskSession: vi.fn(async () => createSummary({ taskId: "task-1", agentId, resumeSessionId: null })),
			getSummary: vi.fn(() => failedSummary),
			update,
		};
		const api = createRuntimeApi(createDeps(terminalManager));

		const response = await api.startTaskSession(defaultScope, {
			taskId: "task-1",
			baseRef: "main",
			prompt: "",
			resumeConversation: true,
			awaitReview: true,
			useWorktree: true,
		});

		expect(response.ok).toBe(true);
		expect(terminalManager.startTaskSession).toHaveBeenCalledWith(
			expect.objectContaining({ agentId, resumeConversation: true, resumeSessionId: undefined }),
		);
		expect(update).toHaveBeenCalledWith("task-1", expect.objectContaining({ warningMessage: warning }));
		expect(response.summary?.warningMessage).toBe(warning);
	});

	it("pins a bounded startup retry to the original stored Codex session id", async () => {
		agentRegistryMocks.resolveAgentCommand.mockReturnValue({
			agentId: "codex",
			label: "OpenAI Codex",
			command: "codex",
			binary: "codex",
			args: [],
		});
		const card = createCard({ workingDirectory: "/tmp/codex-worktree", useWorktree: true });
		taskBoardMutationMocks.findCardInBoard.mockReturnValue(card);
		const failedSummary = createSummary({
			taskId: "task-1",
			agentId: "codex",
			state: "awaiting_review",
			reviewReason: "error",
			resumeSessionId: null,
			warningMessage: STORED_CODEX_RESUME_FAILED_WARNING,
		});
		const startTaskSessionWithReadiness = vi.fn(async () => ({
			summary: createSummary({ agentId: "codex", resumeSessionId: "original-session-id" }),
			sessionInstanceId: "launch-2",
			startedNewSession: true,
		}));
		const deps = createDeps({
			getSummary: vi.fn(() => failedSummary),
			startTaskSessionWithReadiness,
		});

		const result = await startTaskSessionThroughService(
			defaultScope,
			{
				taskId: "task-1",
				baseRef: "main",
				prompt: "",
				resumeConversation: true,
				awaitReview: true,
				useWorktree: true,
			},
			deps,
			{
				startupRecoveryToken: "recovery-token",
				resumeSessionIdOverride: "original-session-id",
				startupRecoverySemanticState: {
					state: "awaiting_review",
					reviewReason: "hook",
					lastHookAt: 123,
					latestHookActivity: null,
				},
			},
		);

		expect(result.sessionInstanceId).toBe("launch-2");
		expect(startTaskSessionWithReadiness).toHaveBeenCalledWith(
			expect.objectContaining({
				resumeConversation: true,
				resumeSessionId: "original-session-id",
				startupRecoveryToken: "recovery-token",
				resumeSemanticState: expect.objectContaining({
					state: "awaiting_review",
					reviewReason: "hook",
					lastHookAt: 123,
					latestHookActivity: null,
				}),
			}),
		);
	});

	it("waits for an earlier task resource operation before preparing and launching", async () => {
		const taskResourceOperations = new TaskResourceOperationCoordinator();
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const blocker = taskResourceOperations.run("project-1", "task-1", async () => await gate);
		await Promise.resolve();
		const card = createCard({ workingDirectory: "/tmp/worktree" });
		taskBoardMutationMocks.findCardInBoard.mockReturnValue(card);
		const startTaskSession = vi.fn(async () => createSummary());
		const deps = { ...createDeps({ startTaskSession }), taskResourceOperations };

		const start = startTaskSessionThroughService(
			defaultScope,
			{
				taskId: "task-1",
				baseRef: "main",
				prompt: "Do something",
				useWorktree: true,
			},
			deps,
		);
		await Promise.resolve();
		expect(projectStateMocks.loadProjectState).not.toHaveBeenCalled();
		expect(startTaskSession).not.toHaveBeenCalled();

		release();
		await blocker;
		await expect(start).resolves.toMatchObject({ taskCwd: "/tmp/worktree" });
		expect(startTaskSession).toHaveBeenCalledTimes(1);
	});

	it("blocks persisted-worktree launch when setup is incomplete without automatically retrying it", async () => {
		taskBoardMutationMocks.findCardInBoard.mockReturnValue(createCard({ workingDirectory: "/tmp/worktree" }));
		taskWorktreeMocks.finishTaskWorktreeSetup.mockRejectedValue(
			new Error("Worktree setup failed. Start the task again to retry."),
		);
		const startTaskSession = vi.fn(async () => createSummary());
		await expect(
			startTaskSessionThroughService(
				defaultScope,
				{
					taskId: "task-1",
					baseRef: "main",
					prompt: "Do something",
					useWorktree: true,
				},
				createDeps({ startTaskSession }),
			),
		).rejects.toThrow("Worktree setup failed");
		expect(taskWorktreeMocks.finishTaskWorktreeSetup).toHaveBeenCalledWith(
			expect.objectContaining({
				repoPath: "/tmp/repo",
				worktreePath: "/tmp/worktree",
			}),
		);
		expect(taskWorktreeMocks.finishTaskWorktreeSetup.mock.calls[0]?.[0]).not.toHaveProperty("retrySetup", true);
		expect(startTaskSession).not.toHaveBeenCalled();
	});

	it("checks terminal runtime health before creating a task worktree", async () => {
		const runtimeFailure = new Error("terminal runtime unavailable");
		const deps = {
			...createDeps(),
			assertTerminalRuntimeAvailable: vi.fn(() => {
				throw runtimeFailure;
			}),
		};

		await expect(
			startTaskSessionThroughService(
				defaultScope,
				{
					taskId: "task-1",
					baseRef: "main",
					prompt: "Do something",
					useWorktree: true,
				},
				deps,
			),
		).rejects.toBe(runtimeFailure);
		expect(taskWorktreeMocks.resolveTaskCwd).not.toHaveBeenCalled();
		expect(projectStateMocks.loadProjectState).not.toHaveBeenCalled();
	});

	it("falls back to projectPath when non-worktree task's persisted directory is deleted", async () => {
		const card = createCard({ workingDirectory: "/tmp/deleted-dir", useWorktree: false });
		taskBoardMutationMocks.findCardInBoard.mockReturnValue(card);
		taskWorktreeMocks.pathExists.mockResolvedValue(false);

		const terminalManager = {
			startTaskSession: vi.fn(async () => createSummary()),
		};
		const api = createRuntimeApi(createDeps(terminalManager));

		const response = await api.startTaskSession(defaultScope, {
			taskId: "task-1",
			baseRef: "main",
			prompt: "Do something",
			useWorktree: false,
		});

		expect(response.ok).toBe(true);
		expect(taskWorktreeMocks.resolveTaskCwd).not.toHaveBeenCalled();
		expect(terminalManager.startTaskSession).toHaveBeenCalledWith(expect.objectContaining({ cwd: "/tmp/repo" }));
	});

	it("starts a shared-checkout task when its base branch is unresolved", async () => {
		const card = createCard({ baseRef: "", workingDirectory: null, useWorktree: false });
		taskBoardMutationMocks.findCardInBoard.mockReturnValue(card);

		const terminalManager = {
			startTaskSession: vi.fn(async () => createSummary({ sessionLaunchPath: "/tmp/repo" })),
		};
		const api = createRuntimeApi(createDeps(terminalManager));

		const response = await api.startTaskSession(defaultScope, {
			taskId: "task-1",
			baseRef: "",
			prompt: "Do something",
			useWorktree: false,
		});

		expect(response.ok).toBe(true);
		expect(taskWorktreeMocks.resolveTaskCwd).not.toHaveBeenCalled();
		expect(terminalManager.startTaskSession).toHaveBeenCalledWith(
			expect.objectContaining({
				cwd: "/tmp/repo",
				env: undefined,
			}),
		);
	});

	it("starts folder tasks in place despite a stale isolated-task request", async () => {
		projectStateMocks.loadProjectScopeById.mockResolvedValue({ folderOnly: true });
		taskBoardMutationMocks.findCardInBoard.mockReturnValue(createCard({ baseRef: "", workingDirectory: null }));
		const terminalManager = {
			startTaskSession: vi.fn(async () => createSummary({ sessionLaunchPath: "/tmp/repo" })),
		};
		const api = createRuntimeApi(createDeps(terminalManager));
		const response = await api.startTaskSession(defaultScope, {
			taskId: "task-1",
			baseRef: "",
			prompt: "Parent work",
			useWorktree: true,
		});
		expect(response.ok).toBe(true);
		expect(taskWorktreeMocks.resolveTaskCwd).not.toHaveBeenCalled();
		expect(terminalManager.startTaskSession).toHaveBeenCalledWith(expect.objectContaining({ cwd: "/tmp/repo" }));
	});

	it("still rejects an unresolved base branch for isolated tasks", async () => {
		const terminalManager = {
			startTaskSession: vi.fn(async () => createSummary()),
		};
		const api = createRuntimeApi(createDeps(terminalManager));

		const response = await api.startTaskSession(defaultScope, {
			taskId: "task-1",
			baseRef: "",
			prompt: "Do something",
			useWorktree: true,
		});

		expect(response).toEqual({
			ok: false,
			summary: null,
			error: "Select a base branch before starting this task.",
		});
		expect(projectStateMocks.loadProjectState).not.toHaveBeenCalled();
		expect(terminalManager.startTaskSession).not.toHaveBeenCalled();
	});

	it("reuses an existing worktree path before falling back to ensure (legacy card without workingDirectory)", async () => {
		// No card found — legacy behavior.
		taskBoardMutationMocks.findCardInBoard.mockReturnValue(null);
		taskWorktreeMocks.resolveTaskCwd.mockResolvedValue("/tmp/existing-worktree");

		const terminalManager = {
			startTaskSession: vi.fn(async () => createSummary()),
		};
		const api = createRuntimeApi(createDeps(terminalManager));

		const response = await api.startTaskSession(defaultScope, {
			taskId: "task-1",
			baseRef: "main",
			prompt: "Investigate startup freeze",
		});

		expect(response.ok).toBe(true);
		expect(taskWorktreeMocks.resolveTaskCwd).toHaveBeenCalledTimes(1);
		expect(taskWorktreeMocks.resolveTaskCwd).toHaveBeenCalledWith({
			cwd: "/tmp/repo",
			taskId: "task-1",
			baseRef: "main",
			ensure: true,
			branch: null,
		});
		expect(terminalManager.startTaskSession).toHaveBeenCalledWith(
			expect.objectContaining({
				cwd: "/tmp/existing-worktree",
			}),
		);
	});

	it("passes saved branch from card to resolveTaskCwd for branch-aware worktree creation", async () => {
		const card = createCard({ branch: "feat/foo" });
		taskBoardMutationMocks.findCardInBoard.mockReturnValue(card);
		taskWorktreeMocks.pathExists.mockResolvedValue(false);
		taskWorktreeMocks.resolveTaskCwd.mockResolvedValue("/tmp/branch-worktree");

		const terminalManager = {
			startTaskSession: vi.fn(async () => createSummary()),
		};
		const api = createRuntimeApi(createDeps(terminalManager));

		const response = await api.startTaskSession(defaultScope, {
			taskId: "task-1",
			baseRef: "main",
			prompt: "Implement feature",
		});

		expect(response.ok).toBe(true);
		expect(taskWorktreeMocks.resolveTaskCwd).toHaveBeenCalledTimes(1);
		expect(taskWorktreeMocks.resolveTaskCwd).toHaveBeenCalledWith({
			cwd: "/tmp/repo",
			taskId: "task-1",
			baseRef: "main",
			ensure: true,
			branch: "feat/foo",
		});
		expect(terminalManager.startTaskSession).toHaveBeenCalledWith(
			expect.objectContaining({ cwd: "/tmp/branch-worktree" }),
		);
	});

	it("ensures the worktree when no existing task cwd is available", async () => {
		taskBoardMutationMocks.findCardInBoard.mockReturnValue(null);
		taskWorktreeMocks.resolveTaskCwd.mockResolvedValueOnce("/tmp/new-worktree");

		const terminalManager = {
			startTaskSession: vi.fn(async () => createSummary()),
		};
		const api = createRuntimeApi(createDeps(terminalManager));

		const response = await api.startTaskSession(defaultScope, {
			taskId: "task-1",
			baseRef: "main",
			prompt: "Investigate startup freeze",
		});

		expect(response.ok).toBe(true);
		expect(taskWorktreeMocks.resolveTaskCwd).toHaveBeenCalledTimes(1);
		expect(taskWorktreeMocks.resolveTaskCwd).toHaveBeenCalledWith({
			cwd: "/tmp/repo",
			taskId: "task-1",
			baseRef: "main",
			ensure: true,
			branch: null,
		});
	});

	it("forwards task images to CLI task sessions", async () => {
		taskBoardMutationMocks.findCardInBoard.mockReturnValue(null);
		taskWorktreeMocks.resolveTaskCwd.mockResolvedValue("/tmp/existing-worktree");
		agentRegistryMocks.resolveAgentCommand.mockReturnValue({
			agentId: "codex",
			label: "OpenAI Codex",
			command: "codex",
			binary: "codex",
			args: [],
		});

		const terminalManager = {
			startTaskSession: vi.fn(async () => createSummary({ agentId: "codex" })),
		};
		const deps = createDeps(terminalManager);
		deps.config.loadScopedRuntimeConfig = vi.fn(async () => {
			const runtimeConfigState = createTestRuntimeConfigState();
			runtimeConfigState.selectedAgentId = "codex";
			return runtimeConfigState;
		});
		const api = createRuntimeApi(deps);

		const images = [
			{
				id: "img-1",
				data: Buffer.from("hello").toString("base64"),
				mimeType: "image/png",
				name: "diagram.png",
			},
		];

		const response = await api.startTaskSession(defaultScope, {
			taskId: "task-1",
			baseRef: "main",
			prompt: "Continue task",
			images,
		});

		expect(response.ok).toBe(true);
		expect(terminalManager.startTaskSession).toHaveBeenCalledWith(
			expect.objectContaining({
				agentId: "codex",
				images,
			}),
		);
	});
});

describe("createRuntimeApi stopTaskSession", () => {
	it("preserves waitForExit and reports a confirmed exit", async () => {
		const stopTaskSessionAndWaitForExit = vi.fn(async () => ({
			summary: createSummary({ state: "awaiting_review", reviewReason: "interrupted", pid: null }),
			didExit: true,
			outcome: "exited" as const,
		}));
		const api = createRuntimeApi(createDeps({ stopTaskSessionAndWaitForExit }));

		const response = await api.stopTaskSession(defaultScope, { taskId: "task-1", waitForExit: true });

		expect(stopTaskSessionAndWaitForExit).toHaveBeenCalledWith("task-1", 3_000, undefined);
		expect(response).toMatchObject({ ok: true, didExit: true, outcome: "exited" });
	});

	it("reports a stop timeout as a failed response", async () => {
		const stopTaskSessionAndWaitForExit = vi.fn(async () => ({
			summary: createSummary({ state: "awaiting_review", reviewReason: "interrupted", pid: 1234 }),
			didExit: false,
			outcome: "timed_out" as const,
			error: "Task session did not exit before the timeout.",
		}));
		const api = createRuntimeApi(createDeps({ stopTaskSessionAndWaitForExit }));

		const response = await api.stopTaskSession(defaultScope, { taskId: "task-1", waitForExit: true });

		expect(response).toMatchObject({
			ok: false,
			didExit: false,
			outcome: "timed_out",
			error: "Task session did not exit before the timeout.",
		});
	});
});

describe("createRuntimeApi startShellSession", () => {
	beforeEach(() => {
		taskWorktreeMocks.resolveTaskWorkingDirectory.mockReset();
		taskWorktreeMocks.assertTaskWorktreeReadyForLaunch.mockClear();
		projectStateMocks.loadProjectScopeById.mockResolvedValue({
			repoPath: defaultScope.projectPath,
			folderOnly: false,
		});
		taskBoardMutationMocks.findCardInBoard.mockReset().mockReturnValue(null);
	});

	it("uses the saved task checkout, not the request's base ref", async () => {
		const card = createCard({ workingDirectory: "/tmp/my-worktree", useWorktree: true });
		taskBoardMutationMocks.findCardInBoard.mockImplementation((_board, taskId) => (taskId === card.id ? card : null));

		const terminalManager = {
			startShellSession: vi.fn(async () => createSummary()),
		};
		const deps = createDeps(terminalManager);
		deps.resolveInteractiveShellCommand.mockReturnValue({ binary: "/bin/zsh", args: [] });
		const api = createRuntimeApi(deps);

		const result = await api.startShellSession(defaultScope, {
			taskId: getRuntimeDetailTerminalTaskId("task-1"),
			projectTaskId: "task-1",
			baseRef: "ignored-browser-ref",
			taskCreatedAt: card.createdAt,
		});

		expect(result.ok).toBe(true);
		expect(taskWorktreeMocks.assertTaskWorktreeReadyForLaunch).toHaveBeenCalledWith("/tmp/my-worktree");
		expect(terminalManager.startShellSession).toHaveBeenCalledWith(
			expect.objectContaining({ cwd: "/tmp/my-worktree", taskCreatedAt: card.createdAt }),
		);
	});

	it("uses project path when no projectTaskId is provided", async () => {
		const terminalManager = {
			startShellSession: vi.fn(async () => createSummary()),
		};
		const deps = createDeps(terminalManager);
		const run = vi.spyOn(deps.taskResourceOperations, "run");
		deps.resolveInteractiveShellCommand.mockReturnValue({ binary: "/bin/zsh", args: [] });
		const api = createRuntimeApi(deps);

		const result = await api.startShellSession(defaultScope, {
			taskId: RUNTIME_HOME_TERMINAL_TASK_ID,
			baseRef: "main",
		});

		expect(result.ok).toBe(true);
		expect(taskWorktreeMocks.resolveTaskWorkingDirectory).not.toHaveBeenCalled();
		expect(run).toHaveBeenCalledWith("project-1", RUNTIME_HOME_TERMINAL_TASK_ID, expect.any(Function));
		expect(terminalManager.startShellSession).toHaveBeenCalledWith(expect.objectContaining({ cwd: "/tmp/repo" }));
	});
});

describe("createRuntimeApi native UI operations", () => {
	it("fails host file opening closed when native UI is unavailable", async () => {
		const deps = createDeps();
		deps.hostIntegrations.openPath.mockResolvedValue({
			ok: false,
			reason: "native_ui_unavailable",
			error: "Native UI is unavailable.",
		});
		const api = createRuntimeApi(deps);

		await expect(api.openFile(null, { filePath: getRuntimeGlobalConfigPath() })).resolves.toMatchObject({
			ok: false,
			reason: "native_ui_unavailable",
		});
	});

	it("allows the current project's settings path but does not pass arbitrary files to the host", async () => {
		const deps = createDeps();
		const api = createRuntimeApi(deps);
		const filePath = getRuntimeProjectConfigPath(defaultScope.projectId);
		await api.openFile(defaultScope, { filePath });
		expect(deps.hostIntegrations.openPath).toHaveBeenCalledExactlyOnceWith(filePath, {
			projectId: defaultScope.projectId,
		});
		for (const untrustedPath of ["C:\\Synthetic\\arbitrary.exe", getRuntimeProjectConfigPath("another-project")]) {
			await expect(api.openFile(defaultScope, { filePath: untrustedPath })).rejects.toMatchObject({
				code: "BAD_REQUEST",
			});
		}
		expect(deps.hostIntegrations.openPath).toHaveBeenCalledTimes(1);
	});
});

describe("createRuntimeApi openProject", () => {
	it("accepts only a typed target and derives the project path from server scope", async () => {
		const deps = createDeps();
		deps.hostIntegrations.openProject.mockResolvedValue({ ok: true, outcome: "native" });
		const api = createRuntimeApi(deps);

		await api.openProject(defaultScope, { targetId: "cursor" });

		expect(deps.hostIntegrations.openProject).toHaveBeenCalledWith("cursor", "/tmp/repo", {
			projectId: "project-1",
		});
	});

	it("rejects browser-supplied shell commands and working directories", async () => {
		const deps = createDeps();
		const api = createRuntimeApi(deps);

		await expect(
			api.openProject(defaultScope, {
				targetId: "cursor",
				command: "touch /tmp/should-not-run",
				cwd: "/tmp/untrusted",
			} as never),
		).rejects.toThrow();
		expect(deps.hostIntegrations.openProject).not.toHaveBeenCalled();
	});

	it("rejects unknown open targets", async () => {
		const deps = createDeps();
		const api = createRuntimeApi(deps);

		await expect(api.openProject(defaultScope, { targetId: "shell-command" } as never)).rejects.toThrow(
			"Invalid option",
		);
		expect(deps.hostIntegrations.openProject).not.toHaveBeenCalled();
	});
});

describe("createRuntimeApi Codex model catalog", () => {
	it("reuses catalogs across picker calls within one runtime while isolating projects and runtimes", async () => {
		modelCatalogMocks.load.mockReset().mockResolvedValue({ models: [] });
		const deps = createDeps();
		const api = createRuntimeApi(deps);
		await Promise.all([api.codexModels(defaultScope), api.codexModels(defaultScope)]);
		await api.codexModels(defaultScope);
		expect(modelCatalogMocks.load).toHaveBeenCalledOnce();
		expect(modelCatalogMocks.load).toHaveBeenCalledWith(
			deps.config.getActiveRuntimeConfig(),
			expect.stringMatching(/repo$/),
		);
		await api.codexModels({ projectId: "other", projectPath: "/tmp/other" });
		await createRuntimeApi(deps).codexModels(defaultScope);
		expect(modelCatalogMocks.load).toHaveBeenCalledTimes(3);
	});
});

describe("createRuntimeApi Pi model catalog", () => {
	it("shares only overlapping requests and rereads the originating project's catalog", async () => {
		const before = { models: [{ provider: "openai-codex", id: "gpt-6.1-sol" }] };
		const after = { models: [{ provider: "litellm", id: "gpt-6.2-sol" }] };
		const other = { models: [{ provider: "alpha", id: "other" }] };
		modelCatalogMocks.loadPi
			.mockReset()
			.mockResolvedValueOnce(before)
			.mockResolvedValueOnce(other)
			.mockResolvedValueOnce(after);
		const deps = createDeps();
		const api = createRuntimeApi(deps);
		await expect(
			Promise.all([
				api.piModels(defaultScope),
				api.piModels(defaultScope),
				api.piModels({ projectId: "other", projectPath: "/tmp/other" }),
			]),
		).resolves.toEqual([before, before, other]);
		await expect(api.piModels(defaultScope)).resolves.toEqual(after);
		expect(modelCatalogMocks.loadPi).toHaveBeenCalledTimes(3);
		const discoveryPool = modelCatalogMocks.loadPi.mock.calls[0]?.[1];
		expect(discoveryPool).toBeDefined();
		expect(modelCatalogMocks.loadPi).toHaveBeenNthCalledWith(1, resolve(defaultScope.projectPath), discoveryPool);
		expect(modelCatalogMocks.loadPi).toHaveBeenNthCalledWith(2, resolve("/tmp/other"), discoveryPool);
		expect(deps.config.loadScopedRuntimeConfig).not.toHaveBeenCalled();
	});

	it("keeps cached choices and thinking levels during refresh/on failure, then replaces them on empty success", async () => {
		const catalog = { models: [{ provider: "alpha", id: "chosen", thinkingLevels: ["off", "high"] }] };
		let rejectRefresh!: (error: Error) => void;
		const refresh = new Promise<typeof catalog>((_resolve, reject) => {
			rejectRefresh = reject;
		});
		modelCatalogMocks.loadPi
			.mockReset()
			.mockResolvedValueOnce(catalog)
			.mockReturnValueOnce(refresh)
			.mockResolvedValueOnce({ models: [] });
		const recordPiCatalogRefreshFailure = vi.fn();
		const api = createRuntimeApi({ ...createDeps(), diagnostics: { recordPiCatalogRefreshFailure } });
		await expect(api.piModels(defaultScope, true)).resolves.toEqual({ models: [] });
		expect(modelCatalogMocks.loadPi).not.toHaveBeenCalled();
		await expect(api.piModels(defaultScope)).resolves.toEqual(catalog);

		const pending = Promise.all([api.piModels(defaultScope), api.piModels(defaultScope)]);
		const cached = { ...catalog, usingCachedModels: true };
		await expect(api.piModels(defaultScope, true)).resolves.toEqual(cached);
		await expect(api.piModels({ ...defaultScope, projectId: "other" }, true)).resolves.toEqual({ models: [] });
		await expect(api.piModels({ ...defaultScope, projectPath: "/tmp/moved" }, true)).resolves.toEqual({ models: [] });
		rejectRefresh(new PiModelDiscoveryError("settings", "lookup"));
		const failed = { ...cached, unavailableReason: "Pi model discovery could not read or validate Pi settings." };
		await expect(pending).resolves.toEqual([failed, failed]);
		expect(recordPiCatalogRefreshFailure).toHaveBeenCalledExactlyOnceWith({
			category: "settings",
			stage: "lookup",
			durationMs: expect.any(Number),
			cachedModelsAvailable: true,
			cachedModelsUsed: true,
		});
		await expect(api.piModels(defaultScope)).resolves.toEqual({ models: [] });
		await expect(api.piModels(defaultScope, true)).resolves.toEqual({ models: [], usingCachedModels: true });
		expect(modelCatalogMocks.loadPi).toHaveBeenCalledTimes(3);
	});

	it("sanitizes unexpected failures when there is no cached catalog", async () => {
		modelCatalogMocks.loadPi.mockReset().mockRejectedValueOnce(new Error("private native detail"));
		const recordPiCatalogRefreshFailure = vi.fn();
		const api = createRuntimeApi({ ...createDeps(), diagnostics: { recordPiCatalogRefreshFailure } });
		await expect(api.piModels(defaultScope)).resolves.toEqual({
			models: [],
			unavailableReason: "Quarterdeck could not load Pi models.",
		});
		expect(recordPiCatalogRefreshFailure).toHaveBeenCalledExactlyOnceWith({
			category: "unknown",
			durationMs: expect.any(Number),
			cachedModelsAvailable: false,
			cachedModelsUsed: false,
		});
	});
});
