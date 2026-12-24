import { expect, it, vi } from "vitest";
import { TaskResourceOperationCoordinator } from "../../../src/core";
import { loadProjectContext, loadProjectScopeById } from "../../../src/state";
import type { TerminalSessionManager } from "../../../src/terminal";
import { createProjectsApi } from "../../../src/trpc/projects-api";
import { createTempDir, withTemporaryHome } from "../../utilities/temp-dir";

it("retains project launch admission after a stop failure and commits manager shutdown only on removal", async () => {
	await withTemporaryHome(async () => {
		const fixture = createTempDir("quarterdeck-remove-project-");
		try {
			const project = await loadProjectContext(fixture.path, { folderOnly: true });
			const operations = new TaskResourceOperationCoordinator();
			const phases: string[] = [];
			const release = vi.fn(() => {
				phases.push("released");
			});
			const terminal = {
				suspendLaunchesForProjectMutation: vi.fn(() => {
					phases.push("suspended");
					return release;
				}),
				stopAllForProjectMutation: vi.fn<() => Promise<{ error: string } | undefined>>(async () => ({
					error: "PTY did not exit",
				})),
				stopReconciliation: vi.fn(),
				markInterruptedAndStopAll: vi.fn(() => {
					phases.push("fenced");
				}),
				waitForShutdownQuiescence: vi.fn(async () => {}),
			};
			const unused = (): never => {
				throw new Error("Unexpected collaborator");
			};
			const resume = vi.fn();
			const dispose = vi.fn(async () => {
				expect(await loadProjectScopeById(project.projectId)).toBeNull();
				phases.push("disposed");
				return { terminalManager: null, projectPath: null };
			});
			const api = createProjectsApi({
				runRegistrationMutation: async (operation) => await operation(),
				runProjectRemoval: (projectId, operation) => operations.runProjectExclusive(projectId, operation),
				projectLocations: { rename: unused, locate: unused, renameFolder: unused, checkAvailability: unused },
				projects: {
					getActiveProjectId: () => null,
					getActiveProjectPath: () => null,
					getProjectPathById: unused,
					rememberProject: unused,
					setActiveProject: unused,
					clearActiveProject: unused,
				},
				terminals: {
					getTerminalManagerForProject: () => terminal as unknown as TerminalSessionManager,
					ensureTerminalManagerForProject: unused,
				},
				broadcaster: {
					broadcastRuntimeProjectsUpdated: async () => {},
					broadcastRuntimeProjectStateUpdated: unused,
				},
				data: { buildProjectStateSnapshot: unused, buildProjectSummary: unused, buildProjectsPayload: unused },
				boardCommands: { resolveMissingTaskBaseRefs: unused },
				resolveProjectInputPath: unused,
				assertPathIsDirectory: unused,
				probeGitRepository: unused,
				prepareProjectRemoval: async () => ({ ok: true }),
				onProjectRemovalFailed: resume,
				disposeProject: dispose,
				collectProjectWorktreeTaskIdsForRemoval: () => new Set(),
				warn: unused,
				hostIntegrations: { pickDirectory: unused },
			});
			const request = { projectId: project.projectId };
			await expect(api.removeProject(null, request)).resolves.toEqual({ ok: false, error: "PTY did not exit" });
			expect(await loadProjectScopeById(project.projectId)).not.toBeNull();
			expect(terminal.markInterruptedAndStopAll).not.toHaveBeenCalled();
			expect(dispose).not.toHaveBeenCalled();
			expect(resume).toHaveBeenCalledWith(project.projectId);
			expect(phases).toEqual(["suspended", "released"]);
			await expect(operations.runProject(project.projectId, async () => "admitted")).resolves.toBe("admitted");

			terminal.stopAllForProjectMutation.mockResolvedValue(undefined);
			await expect(api.removeProject(null, request)).resolves.toEqual({ ok: true });
			expect(phases.slice(2)).toEqual(["suspended", "fenced", "disposed", "released"]);
			expect(terminal.markInterruptedAndStopAll).toHaveBeenCalledExactlyOnceWith({ signalProcesses: false });
		} finally {
			fixture.cleanup();
		}
	});
});
