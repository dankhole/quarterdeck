import { mkdirSync, renameSync, symlinkSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import type { RuntimeBoardData, RuntimeTaskSessionSummary } from "../../src/core";
import { installRuntimeProcessLaunchAdmission } from "../../src/core/runtime-process-launch-admission";
import { createRuntimeShutdown, shutdownRuntimeServer } from "../../src/server/shutdown-coordinator";
import { loadProjectContext, loadProjectState, loadSavedProjectStateById, saveProjectState } from "../../src/state";
import type { TerminalSessionManager } from "../../src/terminal";
import { initGitRepository } from "../utilities/git-env";
import { createTestTaskSessionSummary } from "../utilities/task-session-factory";
import { createTempDir, withTemporaryHome } from "../utilities/temp-dir";

const taskCreatedAt = 100;

function createCard(taskId: string) {
	return {
		id: taskId,
		title: null,
		prompt: `Task ${taskId}`,
		baseRef: "main",
		createdAt: taskCreatedAt,
		updatedAt: taskCreatedAt,
	};
}

function createBoard(taskIds: { inProgress?: string[]; review?: string[] }): RuntimeBoardData {
	return {
		columns: [
			{
				id: "in_progress",
				title: "In Progress",
				cards: (taskIds.inProgress ?? []).map((taskId) => createCard(taskId)),
			},
			{
				id: "review",
				title: "Review",
				cards: (taskIds.review ?? []).map((taskId) => createCard(taskId)),
			},
			{ id: "trash", title: "Trash", cards: [] },
		],
	};
}

function createSession(
	taskId: string,
	state: "running" | "awaiting_review" | "idle",
	reviewReason: RuntimeTaskSessionSummary["reviewReason"] = state === "awaiting_review" ? "hook" : null,
): RuntimeTaskSessionSummary {
	return createTestTaskSessionSummary({
		taskId,
		taskCreatedAt,
		state,
		agentId: "codex",
		sessionLaunchPath: `/tmp/${taskId}`,
		pid: state === "idle" ? null : 1234,
		startedAt: state === "idle" ? null : Date.now() - 1_000,
		updatedAt: Date.now(),
		lastOutputAt: state === "idle" ? null : Date.now(),
		reviewReason,
	});
}

function createInterruptedShellSession(taskId: string): RuntimeTaskSessionSummary {
	return createTestTaskSessionSummary({
		taskId,
		state: "awaiting_review",
		agentId: null,
		sessionLaunchPath: `/tmp/${taskId}`,
		pid: null,
		startedAt: Date.now() - 1_000,
		updatedAt: Date.now(),
		lastOutputAt: Date.now(),
		reviewReason: "interrupted",
	});
}

function createExplicitlyStoppedSession(taskId: string): RuntimeTaskSessionSummary {
	return createTestTaskSessionSummary({
		taskId,
		taskCreatedAt,
		state: "awaiting_review",
		agentId: "codex",
		sessionLaunchPath: `/tmp/${taskId}`,
		pid: null,
		startedAt: Date.now() - 1_000,
		updatedAt: Date.now(),
		lastOutputAt: Date.now(),
		reviewReason: "interrupted",
	});
}

describe("shutdown coordinator integration", { concurrent: false }, () => {
	it("persists exact provider resume identity across incomplete cleanup and retry", async () => {
		await withTemporaryHome(async () => {
			const sandbox = createTempDir("quarterdeck-shutdown-retry-");
			try {
				const projectPath = join(sandbox.path, "retry-project");
				mkdirSync(projectPath, { recursive: true });
				initGitRepository(projectPath);
				const initial = await loadProjectState(projectPath);
				const running = { ...createSession("retry-task", "running"), resumeSessionId: "exact-synthetic-resume" };
				await saveProjectState(projectPath, {
					board: createBoard({ inProgress: ["retry-task"] }),
					sessions: { "retry-task": running },
					expectedRevision: initial.revision,
				});
				const interrupted: RuntimeTaskSessionSummary = {
					...running,
					state: "awaiting_review",
					reviewReason: "interrupted",
					pid: null,
					startupRecoveryRequired: true,
					latestHookActivity: null,
				};
				const terminalManager = {
					stopReconciliation: () => {},
					markInterruptedAndStopAll: vi.fn(() => [interrupted]),
					waitForShutdownQuiescence: async () => {},
					store: { listSummaries: () => [interrupted], getSummary: () => interrupted },
				} as unknown as TerminalSessionManager;
				let attempts = 0;
				const closeRuntimeServer = vi.fn(async () => {});
				const deps = {
					projectRegistry: {
						listManagedProjects: () => [{ projectId: "retry-project", projectPath, terminalManager }],
					},
					warn: vi.fn(),
					closeRuntimeServer,
					stopOwnedProcesses: async (prepare: () => void) => {
						prepare();
						return ++attempts === 1 ? { status: "unconfirmed" as const } : { status: "stopped" as const };
					},
				};
				const shutdown = createRuntimeShutdown(deps);
				expect((await shutdown()).outcome).toMatchObject({ status: "incomplete" });
				expect(closeRuntimeServer).not.toHaveBeenCalled();
				expect((await loadProjectState(projectPath)).sessions["retry-task"]).toMatchObject({
					resumeSessionId: "exact-synthetic-resume",
					reviewReason: "interrupted",
					startupRecoveryRequired: true,
				});
				expect((await shutdown()).outcome).toMatchObject({ status: "clean" });
				expect(attempts).toBe(2);
				expect(terminalManager.markInterruptedAndStopAll).toHaveBeenCalledOnce();
				expect(closeRuntimeServer).toHaveBeenCalledOnce();
				expect((await loadProjectState(projectPath)).sessions["retry-task"]).toMatchObject({
					resumeSessionId: "exact-synthetic-resume",
					reviewReason: "interrupted",
					startupRecoveryRequired: true,
				});
			} finally {
				sandbox.cleanup();
			}
		});
	}, 30_000);

	it("keeps shutdown sessions with their indexed project when its folder is redirected to another project", async () => {
		await withTemporaryHome(async () => {
			const sandbox = createTempDir("quarterdeck-shutdown-redirect-");
			try {
				const originalPath = join(sandbox.path, "original");
				const otherPath = join(sandbox.path, "other");
				mkdirSync(originalPath);
				mkdirSync(otherPath);
				const original = await loadProjectContext(originalPath, { folderOnly: true });
				const other = await loadProjectContext(otherPath, { folderOnly: true });
				await saveProjectState(originalPath, {
					board: createBoard({ inProgress: ["task"] }),
					sessions: { task: { ...createSession("task", "running"), resumeSessionId: "original-chat" } },
				});
				const otherSaved = await saveProjectState(otherPath, {
					board: createBoard({ review: ["task"] }),
					sessions: { task: { ...createExplicitlyStoppedSession("task"), resumeSessionId: "other-chat" } },
				});
				renameSync(originalPath, join(sandbox.path, "moved"));
				symlinkSync(otherPath, originalPath, process.platform === "win32" ? "junction" : "dir");

				const shutdown = await shutdownRuntimeServer({
					projectRegistry: { listManagedProjects: () => [] },
					warn: vi.fn(),
					closeRuntimeServer: async () => {},
				});
				expect(await shutdown.completion).toMatchObject({ status: "clean" });
				expect((await loadSavedProjectStateById(original.projectId))?.sessions.task).toMatchObject({
					resumeSessionId: "original-chat",
					reviewReason: "interrupted",
					pid: null,
					startupRecoveryRequired: true,
				});
				expect((await loadSavedProjectStateById(other.projectId))?.sessions).toEqual(otherSaved.sessions);
			} finally {
				sandbox.cleanup();
			}
		});
	});

	it("preserves cards in their columns and marks sessions interrupted on shutdown", async () => {
		await withTemporaryHome(async () => {
			const { path: sandboxRoot, cleanup } = createTempDir("quarterdeck-shutdown-scope-");
			try {
				const managedProjectPath = join(sandboxRoot, "managed-project");
				const indexedProjectPath = join(sandboxRoot, "indexed-project");
				mkdirSync(managedProjectPath, { recursive: true });
				mkdirSync(indexedProjectPath, { recursive: true });
				initGitRepository(managedProjectPath);
				initGitRepository(indexedProjectPath);

				const managedInitial = await loadProjectState(managedProjectPath);
				const managedSaved = await saveProjectState(managedProjectPath, {
					board: createBoard({
						inProgress: ["managed-running", "managed-missing-session"],
						review: ["managed-idle", "managed-active-review", "managed-explicit-stopped"],
					}),
					sessions: {
						"managed-running": createSession("managed-running", "running"),
						"managed-idle": createSession("managed-idle", "idle"),
						"managed-active-review": createSession("managed-active-review", "awaiting_review"),
						"managed-explicit-stopped": createExplicitlyStoppedSession("managed-explicit-stopped"),
					},
					expectedRevision: managedInitial.revision,
				});

				const indexedInitial = await loadProjectState(indexedProjectPath);
				const indexedSaved = await saveProjectState(indexedProjectPath, {
					board: createBoard({
						inProgress: ["indexed-missing-session"],
						review: ["indexed-awaiting-review", "indexed-explicit-stopped"],
					}),
					sessions: {
						"indexed-awaiting-review": createSession("indexed-awaiting-review", "awaiting_review"),
						"indexed-explicit-stopped": {
							...createExplicitlyStoppedSession("indexed-explicit-stopped"),
							resumeSessionId: "preserved-but-stopped",
							startupRecoveryRequired: false,
						},
					},
					expectedRevision: indexedInitial.revision,
				});

				let didCloseRuntimeServer = false;
				const interruptedManagedRunning = createSession("managed-running", "awaiting_review", "interrupted");
				interruptedManagedRunning.startupRecoveryRequired = true;
				const recoverableManagedReview = createSession("managed-active-review", "awaiting_review");
				recoverableManagedReview.pid = null;
				recoverableManagedReview.startupRecoveryRequired = true;
				const interruptedHomeShell = createInterruptedShellSession("__home_terminal__");
				const interruptedDetailShell = createInterruptedShellSession("__detail_terminal__:managed-running");
				const explicitlyStoppedManaged = createExplicitlyStoppedSession("managed-explicit-stopped");
				const getManagedSummary = vi.fn((taskId: string) => {
					if (taskId === "managed-running") {
						return interruptedManagedRunning;
					}
					if (taskId === "managed-active-review") {
						return recoverableManagedReview;
					}
					if (taskId === "__home_terminal__") {
						return interruptedHomeShell;
					}
					if (taskId === "__detail_terminal__:managed-running") {
						return interruptedDetailShell;
					}
					if (taskId === "managed-idle") {
						return createSession("managed-idle", "idle");
					}
					if (taskId === "managed-explicit-stopped") {
						return explicitlyStoppedManaged;
					}
					return null;
				});
				const managedTerminalManager = {
					stopReconciliation: () => {},
					markInterruptedAndStopAll: () => [
						interruptedManagedRunning,
						recoverableManagedReview,
						interruptedHomeShell,
						interruptedDetailShell,
					],
					waitForShutdownQuiescence: async () => {},
					store: {
						listSummaries: () => [
							interruptedManagedRunning,
							recoverableManagedReview,
							interruptedHomeShell,
							interruptedDetailShell,
						],
						getSummary: getManagedSummary,
					},
				} as unknown as TerminalSessionManager;
				let releaseLaunchAdmission: (() => void) | undefined;
				const shutdown = await shutdownRuntimeServer({
					projectRegistry: {
						listManagedProjects: () => [
							{
								projectId: "managed-project",
								projectPath: managedProjectPath,
								terminalManager: managedTerminalManager,
							},
						],
					},
					warn: () => {},
					beforeProcessSnapshot: () => {
						releaseLaunchAdmission = installRuntimeProcessLaunchAdmission({
							beforeSpawn: () => {
								throw new Error("Shutdown snapshot already captured; further process launches are denied.");
							},
						});
					},
					closeRuntimeServer: async () => {
						didCloseRuntimeServer = true;
					},
					stopOwnedProcesses: async (stopSessions) => {
						stopSessions();
						return { status: "stopped" };
					},
				}).finally(() => releaseLaunchAdmission?.());

				expect(shutdown.outcome.status).toBe("clean");
				expect(didCloseRuntimeServer).toBe(true);
				expect(getManagedSummary).toHaveBeenCalledWith("managed-active-review");

				// Cards stay in their original columns — not moved to trash.
				const managedAfter = await loadProjectState(managedProjectPath);
				expect(managedAfter.revision).toBe(managedSaved.revision);
				const managedInProgress =
					managedAfter.board.columns.find((column) => column.id === "in_progress")?.cards ?? [];
				const managedReview = managedAfter.board.columns.find((column) => column.id === "review")?.cards ?? [];
				const managedTrash = managedAfter.board.columns.find((column) => column.id === "trash")?.cards ?? [];
				expect(managedInProgress.map((card) => card.id).sort()).toEqual(
					["managed-missing-session", "managed-running"].sort(),
				);
				expect(managedReview.map((card) => card.id)).toEqual([
					"managed-idle",
					"managed-active-review",
					"managed-explicit-stopped",
				]);
				expect(managedTrash).toEqual([]);

				// Running sessions are marked interrupted on shutdown.
				expect(managedAfter.sessions["managed-running"]?.state).toBe("awaiting_review");
				expect(managedAfter.sessions["managed-running"]?.reviewReason).toBe("interrupted");
				expect(managedAfter.sessions["managed-running"]?.startupRecoveryRequired).toBe(true);
				// Idle sessions are not actively working — left as-is.
				expect(managedAfter.sessions["managed-idle"]?.state).toBe("idle");
				// Active review keeps its completed-work meaning while the process handoff is persisted.
				expect(managedAfter.sessions["managed-active-review"]).toMatchObject({
					state: "awaiting_review",
					reviewReason: "hook",
					pid: null,
					startupRecoveryRequired: true,
				});
				// Explicitly stopped review sessions stay non-resumable review records.
				expect(managedAfter.sessions["managed-explicit-stopped"]?.state).toBe("awaiting_review");
				expect(managedAfter.sessions["managed-explicit-stopped"]?.reviewReason).toBe("interrupted");
				// Tasks without a pre-existing session record are unchanged.
				expect(managedAfter.sessions["managed-missing-session"]).toBeUndefined();
				// Dedicated shell summaries are runtime-only and do not survive restart.
				expect(managedAfter.sessions.__home_terminal__).toBeUndefined();
				expect(managedAfter.sessions["__detail_terminal__:managed-running"]).toBeUndefined();

				// Indexed (non-managed) projects are also preserved in place.
				const indexedAfter = await loadProjectState(indexedProjectPath);
				expect(indexedAfter.revision).toBe(indexedSaved.revision);
				const indexedInProgress =
					indexedAfter.board.columns.find((column) => column.id === "in_progress")?.cards ?? [];
				const indexedReview = indexedAfter.board.columns.find((column) => column.id === "review")?.cards ?? [];
				const indexedTrash = indexedAfter.board.columns.find((column) => column.id === "trash")?.cards ?? [];
				expect(indexedInProgress.map((card) => card.id)).toEqual(["indexed-missing-session"]);
				expect(indexedReview.map((card) => card.id)).toEqual([
					"indexed-awaiting-review",
					"indexed-explicit-stopped",
				]);
				expect(indexedAfter.sessions["indexed-explicit-stopped"]).toMatchObject({
					pid: null,
					reviewReason: "interrupted",
					resumeSessionId: "preserved-but-stopped",
				});
				expect(indexedAfter.sessions["indexed-explicit-stopped"]?.startupRecoveryRequired).not.toBe(true);
				expect(indexedTrash).toEqual([]);
				// awaiting_review with terminal review reason ("hook") is preserved.
				expect(indexedAfter.sessions["indexed-awaiting-review"]?.state).toBe("awaiting_review");
				expect(indexedAfter.sessions["indexed-missing-session"]).toBeUndefined();
			} finally {
				cleanup();
			}
		});
	}, 30_000);
});
