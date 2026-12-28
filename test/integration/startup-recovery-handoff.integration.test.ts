import { afterEach, expect, it, vi } from "vitest";
import * as config from "../../src/config";
import { createProjectRegistry, type ProjectRegistry } from "../../src/server/project-registry";
import { shutdownRuntimeServer } from "../../src/server/shutdown-coordinator";
import { loadProjectContext, loadSavedProjectStateById, saveProjectState } from "../../src/state";
import { createEmptyBoard } from "../../src/state/project-state-index";
import type { SpawnPtySessionRequest } from "../../src/terminal";
import * as adapters from "../../src/terminal/agent-session-adapters";
import { createDefaultMockConfig } from "../utilities/runtime-config-factory";
import { createTestTaskSessionSummary } from "../utilities/task-session-factory";
import { createTempDir, withTemporaryHome } from "../utilities/temp-dir";

const spawn = vi.hoisted(() => vi.fn());
vi.mock("../../src/terminal/pty-session", () => ({ PtySession: { spawn } }));

afterEach(() => {
	vi.restoreAllMocks();
	spawn.mockReset();
});

async function testInterruptedHandoff(phase: "before launch" | "during retry delay") {
	await withTemporaryHome(async () => {
		const project = createTempDir("startup-handoff-");
		const registries: ProjectRegistry[] = [];
		let releaseCleanup!: () => void;
		const cleanup = new Promise<void>((resolve) => {
			releaseCleanup = resolve;
		});
		try {
			const { projectId, repoPath } = await loadProjectContext(project.path, { folderOnly: true });
			const board = createEmptyBoard();
			const card = {
				id: "recover",
				title: null,
				prompt: "Never resubmit this task",
				baseRef: "main",
				createdAt: 1,
				updatedAt: 1,
				useWorktree: false,
			};
			board.columns[0].cards = [card];
			const handoff = createTestTaskSessionSummary({
				taskId: card.id,
				taskCreatedAt: card.createdAt,
				state: "awaiting_review",
				reviewReason: "interrupted",
				agentId: "codex",
				resumeSessionId: "saved-chat",
				sessionInstanceId: "previous-launch",
				startupRecoveryRequired: true,
			});
			await saveProjectState(repoPath, { board, sessions: { recover: handoff } });
			const settings = createDefaultMockConfig({ selectedAgentId: "claude" });
			const openRegistry = async () => {
				const registry = await createProjectRegistry({
					cwd: project.path,
					registerCwdProject: false,
					loadGlobalRuntimeConfig: async () => settings,
					loadRuntimeConfig: async () => settings,
					probeGitRepository: async () => "not_repository",
					pathIsDirectory: async () => true,
					waitForStartupAgentCleanup: () => cleanup,
				});
				registries.push(registry);
				return registry;
			};
			const resolve = vi.spyOn(config, "resolveAgentCommandForLaunch").mockImplementation(async (settings) => ({
				agentId: settings.selectedAgentId,
				binary: "synthetic",
				command: "synthetic",
				label: "Synthetic",
				args: [],
			}));
			const prepare = vi.spyOn(adapters, "prepareAgentLaunch").mockResolvedValue({ args: [], env: {} });
			spawn.mockImplementation((request: SpawnPtySessionRequest) => ({
				pid: 12345,
				wasInterrupted: () => false,
				stop: () => request.onExit?.({ exitCode: null }),
			}));
			const first = await openRegistry();
			const pending = first.resumeInterruptedSessions(projectId, repoPath);
			await vi.waitFor(
				() =>
					expect(first.getTerminalManagerForProject(projectId)?.hasPendingTaskSessionLaunch(card.id)).toBe(true),
				{ timeout: 5_000 },
			);
			const firstManager = first.getTerminalManagerForProject(projectId);
			if (phase === "during retry delay") {
				releaseCleanup();
				await vi.waitFor(() => expect(firstManager?.store.getSummary(card.id)?.pid).toBe(12345), {
					timeout: 5_000,
				});
				const request: SpawnPtySessionRequest = spawn.mock.calls[0][0];
				request.onExit?.({ exitCode: 1 });
				await new Promise<void>((resolve) => setImmediate(resolve));
				expect(firstManager?.hasPendingTaskSessionLaunch(card.id)).toBe(true);
				expect(firstManager?.getOwnedProcessRootPids()).toEqual([]);
			}
			const shutdown = await shutdownRuntimeServer({
				projectRegistry: first,
				warn: vi.fn(),
				prepareForShutdown: async () => {
					// The coordinator closes first. Let the cancelled job finish before
					// shutdown takes the manager snapshot, as on failed ready publication.
					releaseCleanup();
					await first.waitForMaintenance?.();
					if (phase === "before launch") await pending;
				},
				stopOwnedProcesses: async (stop) => {
					stop();
					return { status: "stopped" };
				},
				closeRuntimeServer: async () => {},
			});
			expect(shutdown.outcome.status).toBe("clean");
			await pending;
			const expectedStarts = phase === "before launch" ? 0 : 1;
			expect(resolve).toHaveBeenCalledTimes(expectedStarts);
			expect(spawn).toHaveBeenCalledTimes(expectedStarts);
			expect((await loadSavedProjectStateById(projectId))?.sessions.recover).toMatchObject({
				state: "awaiting_review",
				reviewReason: "interrupted",
				pid: null,
				startupRecoveryRequired: true,
				agentId: "codex",
				resumeSessionId: "saved-chat",
			});
			spawn.mockClear();
			prepare.mockClear();

			const next = await openRegistry();
			const launched = next.resumeInterruptedSessions(projectId, repoPath);
			await vi.waitFor(() => expect(spawn).toHaveBeenCalledOnce(), { timeout: 5_000 });
			expect(prepare).toHaveBeenCalledExactlyOnceWith(
				expect.objectContaining({
					agentId: "codex",
					resumeSessionId: "saved-chat",
					resumeConversation: true,
					prompt: "",
					images: undefined,
				}),
			);
			const manager = next.getTerminalManagerForProject(projectId);
			manager?.observeTaskSessionLaunchHook(card.id, {
				sessionId: "saved-chat",
				sessionInstanceId: prepare.mock.calls[0][0].hookSessionInstanceId,
			});
			await expect(launched).resolves.toBe(1);
			expect(manager?.store.getSummary(card.id)).toMatchObject({
				pid: 12345,
				reviewReason: "interrupted",
				startupRecoveryRequired: false,
			});
		} finally {
			releaseCleanup();
			for (const registry of registries) {
				registry.stopMaintenance();
				await registry.waitForMaintenance?.();
				for (const { terminalManager } of registry.listManagedProjects()) {
					terminalManager.stopReconciliation();
					terminalManager.markInterruptedAndStopAll();
				}
			}
			project.cleanup();
		}
	});
}

it.each(["before launch", "during retry delay"] as const)(
	"persists the exact Interrupted handoff when shutdown cancels recovery %s",
	testInterruptedHandoff,
	15_000,
);
