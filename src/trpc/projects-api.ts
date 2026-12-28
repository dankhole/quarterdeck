import { realpath } from "node:fs/promises";
import type {
	IProjectDataProvider,
	IProjectResolver,
	IRuntimeBroadcaster,
	IRuntimeHostIntegrations,
	ITerminalManagerProvider,
	RuntimeBoardData,
	RuntimeProjectAddResponse,
} from "../core";
import {
	areFileSystemPathsEqual,
	parseProjectAddRequest,
	parseProjectRemoveRequest,
	parseProjectReorderRequest,
} from "../core";
import type { GitRepositoryProbeResult } from "../projects/git-repository-probe";
import type { ProjectLocationService } from "../server/project-location-service";
import {
	isUnderWorktreesHome,
	listProjectIndexEntries,
	loadProjectContext,
	loadProjectScopeById,
	loadProjectState,
	type ProjectBoardCommandService,
	removeProjectIndexEntry,
	removeProjectStateFiles,
	resolveProjectPath,
	updateProjectOrder,
} from "../state";
import { updateProjectOrganization } from "../state/project-state-index.js";
import type { TerminalSessionManager } from "../terminal";
import { ensureInitialCommit, initializeGitRepository, purgeTaskWorkspaceForDelete, readGitHeadInfo } from "../workdir";
import type { RuntimeTrpcContext } from "./app-router";
import { applyRuntimeMutationEffects, createProjectsUpdatedEffects } from "./runtime-mutation-effects";

interface DisposeProjectOptions {
	stopTerminalSessions?: boolean;
}

export interface CreateProjectsApiDependencies {
	runRegistrationMutation: <T>(operation: () => Promise<T>) => Promise<T>;
	runProjectRemoval: <T>(projectId: string, operation: () => Promise<T>) => Promise<T>;
	projectLocations: Pick<ProjectLocationService, "rename" | "locate" | "renameFolder" | "checkAvailability">;
	onProjectAdded?: (projectId: string) => void;
	onProjectRemovalFailed?: (projectId: string) => void;
	captureIntegrationCleanup?: (projectId: string) => Promise<() => Promise<void>>;
	projects: IProjectResolver;
	boardCommands: Pick<ProjectBoardCommandService, "resolveMissingTaskBaseRefs">;
	terminals: ITerminalManagerProvider;
	broadcaster: Pick<IRuntimeBroadcaster, "broadcastRuntimeProjectsUpdated" | "broadcastRuntimeProjectStateUpdated">;
	data: IProjectDataProvider;
	resolveProjectInputPath: (inputPath: string, cwd: string) => string;
	assertPathIsDirectory: (path: string) => Promise<void>;
	probeGitRepository: (path: string) => Promise<GitRepositoryProbeResult>;
	disposeProject: (
		projectId: string,
		options?: DisposeProjectOptions,
	) => Promise<{ terminalManager: TerminalSessionManager | null; projectPath: string | null }>;
	prepareProjectRemoval: (projectId: string, projectPath: string) => Promise<{ ok: boolean; error?: string }>;
	collectProjectWorktreeTaskIdsForRemoval: (board: RuntimeBoardData) => Set<string>;
	warn: (message: string) => void;
	hostIntegrations: Pick<IRuntimeHostIntegrations, "pickDirectory">;
}

export function createProjectsApi(deps: CreateProjectsApiDependencies): RuntimeTrpcContext["projectsApi"] {
	const api: RuntimeTrpcContext["projectsApi"] = {
		renameProject: deps.projectLocations.rename,
		locateProject: deps.projectLocations.locate,
		renameProjectFolder: deps.projectLocations.renameFolder,
		checkProjectAvailability: deps.projectLocations.checkAvailability,
		organizeProjects: async (input) => {
			const result = await updateProjectOrganization(input);
			if (result.ok)
				void applyRuntimeMutationEffects(
					deps.broadcaster,
					createProjectsUpdatedEffects(deps.projects.getActiveProjectId()),
				);
			return result;
		},
		listProjects: async (preferredProjectId) => {
			const payload = await deps.data.buildProjectsPayload(preferredProjectId);
			return {
				currentProjectId: payload.currentProjectId,
				projects: payload.projects,
				organization: payload.organization,
			};
		},
		addProject: async (preferredProjectId, input) => {
			const body = parseProjectAddRequest(input);
			const preferredProjectContext = preferredProjectId ? await loadProjectScopeById(preferredProjectId) : null;
			const resolveBasePath =
				preferredProjectContext?.repoPath ?? deps.projects.getActiveProjectPath() ?? process.cwd();
			try {
				const projectPath = await realpath(deps.resolveProjectInputPath(body.path, resolveBasePath));
				await deps.assertPathIsDirectory(projectPath);
				if (isUnderWorktreesHome(projectPath)) {
					return {
						ok: false,
						project: null,
						error: "This path is inside Quarterdeck's worktree directory and cannot be added as a project.",
					} satisfies RuntimeProjectAddResponse;
				}
				const existing = (await listProjectIndexEntries()).find((entry) =>
					areFileSystemPathsEqual(entry.repoPath, projectPath),
				);
				const folderOnly = body.folderOnly ?? existing?.folderOnly ?? false;
				let hasOwnRepository = false;
				if (!folderOnly) {
					const gitProbe = await deps.probeGitRepository(projectPath);
					if (gitProbe === "indeterminate") {
						// The probe proved nothing: offering "Initialize Git" here could
						// create a second, unwanted repository over an existing one that
						// just couldn't be confirmed right now (e.g. the runtime was busy).
						return {
							ok: false,
							project: null,
							error: "Could not check this folder's Git repository right now; the system may be busy. Try again.",
						} satisfies RuntimeProjectAddResponse;
					}
					hasOwnRepository =
						gitProbe === "repository" &&
						areFileSystemPathsEqual(await resolveProjectPath(projectPath), projectPath);
				}
				if (!folderOnly && !hasOwnRepository) {
					if (!body.initializeGit) {
						return {
							ok: false,
							project: null,
							requiresGitInitialization: true,
							error: "This folder does not have its own Git repository. Initialize one here, or add it as a folder project without Git.",
						} satisfies RuntimeProjectAddResponse;
					}
					const initResult = await initializeGitRepository(projectPath);
					if (!initResult.ok) {
						return {
							ok: false,
							project: null,
							error: initResult.error ?? "Failed to initialize git repository.",
						} satisfies RuntimeProjectAddResponse;
					}
				} else if (!folderOnly) {
					const commitResult = await ensureInitialCommit(projectPath);
					if (!commitResult.ok) {
						return {
							ok: false,
							project: null,
							error: commitResult.error ?? "Failed to ensure initial commit.",
						} satisfies RuntimeProjectAddResponse;
					}
				}
				if (existing?.folderOnly && !folderOnly) {
					const head = await readGitHeadInfo(projectPath);
					const baseRef = head.branch ?? head.headCommit;
					if (!baseRef) throw new Error("Could not resolve a Git base ref for existing tasks.");
					await deps.boardCommands.resolveMissingTaskBaseRefs(
						{ projectId: existing.projectId, projectPath },
						baseRef,
					);
				}
				const context = await loadProjectContext(projectPath, { folderOnly, groupId: body.groupId });
				deps.projects.rememberProject(context.projectId, context.repoPath);
				deps.onProjectAdded?.(context.projectId);
				const projectsAfterAdd = await listProjectIndexEntries();
				const activeProjectId = deps.projects.getActiveProjectId();
				const hasActiveProject = activeProjectId
					? projectsAfterAdd.some((project) => project.projectId === activeProjectId)
					: false;
				if (!hasActiveProject) {
					await deps.projects.setActiveProject(context.projectId);
				}
				const project = await deps.data.buildProjectSummary(context.projectId, context.repoPath);
				if (existing && Boolean(existing.folderOnly) !== folderOnly) {
					await deps.broadcaster.broadcastRuntimeProjectStateUpdated(context.projectId, context.repoPath);
				}
				void applyRuntimeMutationEffects(deps.broadcaster, createProjectsUpdatedEffects(context.projectId));
				return {
					ok: true,
					project,
				} satisfies RuntimeProjectAddResponse;
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				return {
					ok: false,
					project: null,
					error: message,
				} satisfies RuntimeProjectAddResponse;
			}
		},
		removeProject: async (_preferredProjectId, input) => {
			let releaseTerminalLaunches: (() => void) | undefined;
			let removalCommitted = false;
			try {
				const body = parseProjectRemoveRequest(input);
				const projectsBeforeRemoval = await listProjectIndexEntries();
				const projectToRemove = projectsBeforeRemoval.find((project) => project.projectId === body.projectId);
				if (!projectToRemove) {
					return {
						ok: false,
						error: `Unknown project ID: ${body.projectId}`,
					};
				}

				const taskIdsToCleanup = new Set<string>();
				try {
					const projectState = await loadProjectState(projectToRemove.repoPath);
					for (const taskId of deps.collectProjectWorktreeTaskIdsForRemoval(projectState.board)) {
						taskIdsToCleanup.add(taskId);
					}
				} catch {
					// Best effort: if board state cannot be read, skip worktree cleanup IDs.
				}
				// Project admission drains client operations. Also fence the manager's own
				// launch and recovery paths until removal either commits or fails.
				let manager = deps.terminals.getTerminalManagerForProject(body.projectId);
				releaseTerminalLaunches = manager?.suspendLaunchesForProjectMutation();
				const preparation = await deps.prepareProjectRemoval(body.projectId, projectToRemove.repoPath);
				if (!preparation.ok) {
					throw new Error(preparation.error ?? "A task execution owner could not be stopped safely.");
				}
				if (!manager) {
					// Execution-owner preparation can hydrate a previously unloaded manager.
					manager = deps.terminals.getTerminalManagerForProject(body.projectId);
					releaseTerminalLaunches = manager?.suspendLaunchesForProjectMutation();
				}
				const failed = await manager?.stopAllForProjectMutation();
				if (failed) throw new Error(failed.error ?? "Could not stop a terminal.");

				const cleanupIntegrations = await deps.captureIntegrationCleanup?.(body.projectId).catch(() => undefined);
				const removed = await removeProjectIndexEntry(body.projectId);
				if (!removed) {
					throw new Error(`Could not remove project index entry for "${body.projectId}".`);
				}
				removalCommitted = true;
				const removedActive = deps.projects.getActiveProjectId() === body.projectId;
				if (removedActive) deps.projects.clearActiveProject();
				manager?.stopReconciliation();
				manager?.markInterruptedAndStopAll({ signalProcesses: false });
				// Detach projection before deleting the files, so stop summaries
				// cannot recreate the removed project's persisted state.
				await deps.disposeProject(body.projectId, { stopTerminalSessions: false });
				await manager?.waitForShutdownQuiescence();
				await removeProjectStateFiles(body.projectId);
				// Enqueue namespaced credential and cache cleanup immediately, before
				// releasing project removal. Don't wait for the OS credential store.
				void cleanupIntegrations?.().catch(() => {});

				if (removedActive && !deps.projects.getActiveProjectId()) {
					const [fallbackProject] = await listProjectIndexEntries();
					if (fallbackProject) await deps.projects.setActiveProject(fallbackProject.projectId);
				}
				void applyRuntimeMutationEffects(
					deps.broadcaster,
					createProjectsUpdatedEffects(deps.projects.getActiveProjectId()),
				);
				if (taskIdsToCleanup.size > 0) {
					const cleanupTaskIds = Array.from(taskIdsToCleanup);
					void (async () => {
						const deletions = await Promise.all(
							cleanupTaskIds.map(async (taskId) => ({
								taskId,
								deleted: await purgeTaskWorkspaceForDelete({
									folderOnly: projectToRemove.folderOnly,
									repoPath: projectToRemove.repoPath,
									taskId,
								}),
							})),
						);
						for (const { taskId, deleted } of deletions) {
							if (deleted.ok) {
								continue;
							}
							const message = deleted.error ?? `Could not delete task worktree for task "${taskId}".`;
							deps.warn(message);
						}
					})();
				}
				return {
					ok: true,
				};
			} catch (error) {
				if (!removalCommitted) deps.onProjectRemovalFailed?.(input.projectId);
				const message = error instanceof Error ? error.message : String(error);
				return {
					ok: false,
					error: message,
				};
			} finally {
				releaseTerminalLaunches?.();
			}
		},
		pickProjectDirectory: async () => {
			return await deps.hostIntegrations.pickDirectory();
		},
		reorderProjects: async (_preferredProjectId, input) => {
			try {
				const body = parseProjectReorderRequest(input);
				await updateProjectOrder(body.projectOrder);
				void applyRuntimeMutationEffects(
					deps.broadcaster,
					createProjectsUpdatedEffects(deps.projects.getActiveProjectId()),
				);
				return { ok: true };
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				return { ok: false, error: message };
			}
		},
	};
	return {
		...api,
		addProject: (preferredProjectId, input) =>
			deps.runRegistrationMutation(() => api.addProject(preferredProjectId, input)),
		removeProject: (preferredProjectId, input) =>
			deps.runRegistrationMutation(() =>
				deps.runProjectRemoval(input.projectId, () => api.removeProject(preferredProjectId, input)),
			),
	};
}
