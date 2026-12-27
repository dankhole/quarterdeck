import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage } from "node:http";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { TRPCError } from "@trpc/server";
import { createHTTPHandler } from "@trpc/server/adapters/standalone";
import { createCompanionRuntime } from "../companion/runtime";
import { getAgentAvailability, updateRuntimeConfig, waitForPendingAgentAvailabilityProbes } from "../config";
import {
	ConversationSourceHintStore,
	type ConversationTaskSessionResolver,
	createConversationReadService,
	resolveDefaultConversationHistoryRoots,
} from "../conversation/index.js";
import type { IRuntimeHostIntegrations, RuntimeProjectStateResponse } from "../core";
import {
	areFileSystemPathsEqual,
	buildQuarterdeckRuntimeUrl,
	createTaggedLogger,
	findCardInBoard,
	getQuarterdeckRuntimeHost,
	getQuarterdeckRuntimeOrigin,
	getQuarterdeckRuntimePort,
	getRuntimeTerminalResourceTaskId,
	isRuntimeManualTerminalTaskId,
	KeyedOperationCoordinator,
	normalizeDiagnosticErrorClass,
	QUARTERDECK_BUILD_ID,
	RECOMMENDED_PI_VERSION,
	SUPPORTED_PI_VERSIONS,
	setQuarterdeckRuntimePort,
	shouldRejectLegacyRuntimeStreamClient,
	TaskResourceOperationCoordinator,
} from "../core";
import { getRuntimeHomePath } from "../core/runtime-state-home.js";
import { WINDOWS_SHUTDOWN_LIMIT_MS } from "../core/windows-process-timing.js";
import { handleDiagnosticsHttpRequest, type RuntimeDiagnostics } from "../diagnostics";
import {
	ClaudeStructuredOwnerRegistry,
	CodexStructuredOwnerRegistry,
	createStructuredShutdownPreparation,
	StructuredOwnerRegistry,
	TaskExecutionOwnershipService,
	TaskInteractionService,
} from "../execution";
import { createNativeTerminalInputWriter } from "../execution/native-terminal-input";
import { createHookTransitionOutboxReplayer } from "../hook-transition-outbox";
import { createIntegrationsApi } from "../integrations/integrations-api-impl.js";
import { createProjectIntegrationSettingsService } from "../integrations/settings-service.js";
import { LanguageNavigationManager } from "../language-navigation/manager";
import type { GitRepositoryProbeResult } from "../projects/git-repository-probe";
import type { ProjectBoardCommandService } from "../state";
import {
	listProjectIndexEntries,
	loadProjectBoardById,
	loadProjectScopeById,
	loadProjectState,
	loadSavedProjectStateById,
	ProjectExecutionOwnershipStore,
	ProjectTaskLifecycleOperationStore,
	projectBoardReadCache,
} from "../state";
import { readProjectRelocationJournal } from "../state/project-relocation-journal";
import { readProjectBoardUnderLock } from "../state/project-state-index.js";
import { withProjectStateLock } from "../state/project-state-transaction.js";
import type { TerminalSessionManager } from "../terminal";
import { createTerminalWebSocketBridge, getPiLifecycleExtensionFingerprint } from "../terminal";
import { AutomaticTitleGenerationCoordinator } from "../title";
import {
	createHooksApi,
	createProjectApi,
	createProjectsApi,
	createRuntimeApi,
	type RuntimeTrpcContext,
	type RuntimeTrpcProjectScope,
	runtimeAppRouter,
} from "../trpc";
import { createCodeNavigationApi } from "../trpc/code-navigation-api";
import { handleSendTaskSessionInput } from "../trpc/handlers/send-task-session-input";
import { applyRuntimeMutationEffects, createTaskTitleUpdatedEffects } from "../trpc/runtime-mutation-effects";
import { CodexAccountQuotaService } from "../usage/codex-account-quota";
import { PiUsageStore } from "../usage/pi-usage-store";
import { createRuntimeWorkService } from "../work/work-components.js";
import { getWebUiDir, normalizeRequestPath, readAsset } from "./assets";
import { createAutomaticTaskTitlePostCommitListener } from "./automatic-task-title-scheduler";
import { createClaudeTaskTitleMonitor } from "./claude-task-title-monitor";
import { createHookHttpEndpoint } from "./hook-http-endpoint";
import { handleHttpRequest, handleSocketUpgrade } from "./middleware";
import { createMobileChangeSubscription } from "./mobile-change-subscription";
import { stopRuntimeOwnedProcessTrees } from "./owned-process-shutdown";
import { ProjectLocationService } from "./project-location-service";
import { normalizeProjectMetadataClientId } from "./project-metadata-visibility";
import type { ProjectRegistry } from "./project-registry";
import { createRelocationFailureResume, ProjectRelocationQuiesceGuard } from "./project-relocation-quiesce";
import { assertProjectRelocationRuntimeIsExclusive } from "./project-relocation-runtime-guard";
import type { ProjectStatePublicationScheduler } from "./project-state-publication-scheduler";
import { ProjectTaskLifecycleService } from "./project-task-lifecycle-service";
import { RuntimeClientAccess } from "./runtime-client-access";
import { handleRuntimeHostEventRequest } from "./runtime-host-event-endpoint";
import type { RuntimeHostEventLedger } from "./runtime-host-event-ledger";
import { observeRuntimeApiRequest } from "./runtime-request-diagnostics";
import type { RuntimeSessionPersistence } from "./runtime-session-persistence";
import { RuntimeStartupCleanupError } from "./runtime-startup-cleanup";
import type { RuntimeStateHub } from "./runtime-state-hub";
import { createTaskProgressPreview } from "./task-progress-preview";
import {
	assertLifecycleTaskSessionStart,
	launchPreparedTaskSession,
	prepareTaskSessionStart,
	type TaskSessionStartServiceResult,
} from "./task-session-start-service";
import { createTaskTitleService } from "./task-title-service";
import { assertManualTerminalIdsUnoccupied } from "./task-workspace-checkout";

const serverLog = createTaggedLogger("runtime-server");
const EXECUTION_OWNERSHIP_RECONCILIATION_INTERVAL_MS = 10_000;

interface DisposeTrackedProjectResult {
	terminalManager: TerminalSessionManager | null;
	projectPath: string | null;
}

export interface CreateRuntimeServerDependencies {
	beforeProcessSnapshot?: () => void;
	listenPort?: number;
	clientAccess?: RuntimeClientAccess;
	persistenceAllowed?: () => boolean;
	projectRegistry: ProjectRegistry;
	runtimeStateHub: RuntimeStateHub;
	runtimeSessionPersistence: Pick<
		RuntimeSessionPersistence,
		"persistRuntimeSessions" | "awaitRuntimeSessionsDurable" | "disposeProject" | "stopForShutdown"
	>;
	initializeProjectsForStartup?: () => Promise<void>;
	boardCommands: ProjectBoardCommandService;
	/** Committed-state publication lanes; drained across relocation and closed on shutdown. */
	projectStatePublications?: Pick<ProjectStatePublicationScheduler, "drainProject" | "releaseProject" | "close">;
	diagnostics: RuntimeDiagnostics;
	warn: (message: string) => void;
	resolveInteractiveShellCommand: () => { binary: string; args: string[] };
	hostIntegrations: IRuntimeHostIntegrations;
	hostEventLedger?: RuntimeHostEventLedger;
	resolveProjectInputPath: (inputPath: string, basePath: string) => string;
	assertPathIsDirectory: (targetPath: string) => Promise<void>;
	probeGitRepository: (path: string) => Promise<GitRepositoryProbeResult>;
	disposeProject: (
		projectId: string,
		options?: {
			stopTerminalSessions?: boolean;
		},
	) => Promise<DisposeTrackedProjectResult>;
	collectProjectWorktreeTaskIdsForRemoval: (board: RuntimeProjectStateResponse["board"]) => Set<string>;
}

export interface RuntimeServer {
	url: string;
	getQuitSummary: () => { liveProcessCount: number; pendingLaunches: boolean };
	/** Internal execution-owner boundary; intentionally not exposed through HTTP or tRPC. */
	executionOwnership: TaskExecutionOwnershipService;
	/** Internal structured interaction boundary; intentionally not exposed through HTTP or tRPC. */
	taskInteractions: TaskInteractionService;
	prepareForShutdown: (options?: { skipSessionCleanup?: boolean; persistenceAllowed?: boolean }) => Promise<void>;
	/** Fence and drain durable writers without disposing or signaling process owners. */
	stopPersistenceForShutdown: (options?: { persistenceAllowed?: boolean }) => Promise<void>;
	/** Signals owners only after the caller has captured exact-owned process trees. */
	stopTaskOwnersForShutdown: (options?: {
		skipSessionCleanup?: boolean;
		persistenceAllowed?: boolean;
	}) => Promise<void>;
	close: (options?: { persistenceAllowed?: boolean }) => Promise<void>;
}

export function createRuntimeConversationTaskSessionResolver(
	projectRegistry: Pick<ProjectRegistry, "resolveTaskSessionSummary" | "getTerminalManagerForProject">,
	options: { requireTrustedLaunch?: boolean } = {},
): ConversationTaskSessionResolver {
	return {
		resolveTaskSession: async (projectId, taskId) => {
			const summary = await projectRegistry.resolveTaskSessionSummary(projectId, taskId);
			if (!summary) return null;
			// The shared title reader needs Pi's exact current native launch to validate
			// its hook-reported file. Historical Claude/Codex reads retain their existing
			// resolver contract; mobile separately requires launch-trusted profile roots.
			const active =
				summary.agentId === "pi" || options.requireTrustedLaunch
					? projectRegistry.getTerminalManagerForProject(projectId)?.getTaskSessionProcessIdentity(taskId)
					: null;
			const matching =
				active?.sessionInstanceId === summary.sessionInstanceId &&
				active?.pid === summary.pid &&
				active?.agentId === summary.agentId &&
				summary.pid != null;
			const launchPath = summary.sessionLaunchPath;
			if (!options.requireTrustedLaunch)
				return {
					projectId,
					taskId,
					agentId: summary.agentId,
					providerSessionId: summary.resumeSessionId ?? null,
					...(summary.agentId === "pi"
						? {
								sessionInstanceId: matching ? active.sessionInstanceId : null,
								sessionLaunchPath: matching ? launchPath : null,
							}
						: {}),
				};
			let trustedHistoryRoots: readonly string[] = [];
			if (matching && launchPath && (summary.agentId === "claude" || summary.agentId === "codex")) {
				// The current native launch owns these profile values. Never fall back to
				// runtime-wide defaults if an inactive task's profile cannot be proven.
				const roots = resolveDefaultConversationHistoryRoots({
					homeDirectory: active.profileEnvironment.HOME
						? resolve(launchPath, active.profileEnvironment.HOME)
						: homedir(),
					environment: { ...process.env, ...active.profileEnvironment },
				});
				trustedHistoryRoots = (summary.agentId === "claude" ? roots.claude : roots.codex).map((root) =>
					resolve(launchPath, root),
				);
			}
			return {
				projectId,
				taskId,
				agentId: summary.agentId,
				providerSessionId: summary.resumeSessionId ?? null,
				// Pi additionally checks this identity against its exact authenticated hook hint.
				sessionInstanceId: matching ? active.sessionInstanceId : null,
				sessionLaunchPath: matching ? launchPath : null,
				trustedHistoryRoots,
			};
		},
	};
}

function readProjectIdFromRequest(request: IncomingMessage, requestUrl: URL): string | null {
	const headerValue = request.headers["x-quarterdeck-project-id"];
	const headerProjectId = Array.isArray(headerValue) ? headerValue[0] : headerValue;
	if (typeof headerProjectId === "string") {
		const normalized = headerProjectId.trim();
		if (normalized) {
			return normalized;
		}
	}
	const queryProjectId = requestUrl.searchParams.get("projectId");
	if (typeof queryProjectId === "string") {
		const normalized = queryProjectId.trim();
		if (normalized) {
			return normalized;
		}
	}
	return null;
}

// Shared production composition for task titles, authenticated hook hints, and
// the launch-trusted mobile reader. Keep the mobile path on this same owner.
export function createRuntimeConversationReaders(
	projectRegistry: Pick<ProjectRegistry, "resolveTaskSessionSummary" | "getTerminalManagerForProject">,
) {
	const hints = new ConversationSourceHintStore();
	return {
		hints,
		conversationReads: createConversationReadService({
			sessions: createRuntimeConversationTaskSessionResolver(projectRegistry),
			hints,
		}),
		mobileConversationReads: createConversationReadService({
			sessions: createRuntimeConversationTaskSessionResolver(projectRegistry, { requireTrustedLaunch: true }),
			hints,
		}),
	};
}

export async function createRuntimeServer(deps: CreateRuntimeServerDependencies): Promise<RuntimeServer> {
	if (deps.hostEventLedger && deps.hostIntegrations.capabilities.hostIntegrationMode !== "simulated") {
		throw new Error("The Agent Lab host-event endpoint requires simulated host integrations.");
	}
	// Direct source/test construction must fail closed too; only explicit desktop enrollment admits clients.
	const clientAccess =
		deps.clientAccess ??
		new RuntimeClientAccess({
			generation: randomUUID(),
			management: { getPublicDescriptor: () => null, verifyManagementToken: () => false },
		});
	const startupCleanup: Array<() => void | Promise<void>> = [];
	const startupPreparation: Array<() => void | Promise<void>> = [];
	let shuttingDown = false;
	let startupStructuredOwners: StructuredOwnerRegistry | undefined;
	let startupCodeNavigation: LanguageNavigationManager | undefined;
	let startupProcessesConfirmed = false;
	try {
		startupCleanup.push(() => clientAccess.clear());
		const webUiDir = getWebUiDir();
		const taskResourceOperations = new TaskResourceOperationCoordinator();
		const projectRegistrationOperations = new KeyedOperationCoordinator();
		const runRegistrationMutation = <T>(operation: () => Promise<T>): Promise<T> => {
			if (shuttingDown) return Promise.reject(new Error("Runtime is shutting down."));
			return projectRegistrationOperations.run("projects", operation);
		};
		deps.projectRegistry.setProjectOperationRunner((projectId, operation) => {
			if (shuttingDown) return Promise.reject(new Error("Runtime is shutting down."));
			return taskResourceOperations.runProject(projectId, operation);
		});
		const assertProjectScope = async (
			scope: RuntimeTrpcProjectScope,
			options?: Parameters<RuntimeTrpcContext["runProjectOperation"]>[2],
		): Promise<void> => {
			const current = await loadProjectScopeById(scope.projectId);
			if (!current) throw new TRPCError({ code: "NOT_FOUND", message: "Project no longer exists." });
			if (!areFileSystemPathsEqual(current.repoPath, scope.projectPath)) {
				throw new TRPCError({ code: "CONFLICT", message: "The project folder changed. Refresh and try again." });
			}
			if (!options?.allowUnavailable) {
				// Scope checks run on every hook and request; they reuse the short Git
				// probe window. Launch admission performs its own fresh check.
				const availability = await deps.projectRegistry.checkProjectAvailability(scope.projectId, "cached");
				if (availability.status !== "available") {
					throw new TRPCError({
						code: "PRECONDITION_FAILED",
						message: "Folder unavailable. Locate the project folder or check again.",
					});
				}
			}
		};
		const runProjectOperation: RuntimeTrpcContext["runProjectOperation"] = async (scope, operation, options) => {
			if (shuttingDown) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Runtime is shutting down." });
			return await taskResourceOperations.runProject(scope.projectId, async () => {
				await assertProjectScope(scope, options);
				return await operation();
			});
		};
		startupCleanup.push(async () => {
			await Promise.all([taskResourceOperations.waitForIdle(), projectRegistrationOperations.waitForIdle()]);
		});
		startupPreparation.push(async () => {
			await Promise.all([taskResourceOperations.waitForIdle(), projectRegistrationOperations.waitForIdle()]);
		});
		deps.boardCommands.setProjectOperationRunner((scope, operation) =>
			runProjectOperation(scope, operation, { allowUnavailable: true }),
		);
		const automaticTitleGeneration = new AutomaticTitleGenerationCoordinator();
		startupCleanup.push(() => automaticTitleGeneration.close());
		startupPreparation.push(() => automaticTitleGeneration.close());
		const {
			hints: conversationSourceHints,
			conversationReads,
			mobileConversationReads,
		} = createRuntimeConversationReaders(deps.projectRegistry);
		const mobileChanges = createMobileChangeSubscription({
			projectRegistry: deps.projectRegistry,
			boardCommands: deps.boardCommands,
		});
		const progressPreviews = createTaskProgressPreview({
			hints: conversationSourceHints,
			isCurrentStore: (projectId, store) =>
				deps.projectRegistry
					.listManagedProjects()
					.some((project) => project.projectId === projectId && project.terminalManager.store === store),
		});
		startupCleanup.push(() => progressPreviews.close());
		startupPreparation.push(() => progressPreviews.close());
		const executionOwnershipStore = new ProjectExecutionOwnershipStore();
		const codexStructuredOwners = new CodexStructuredOwnerRegistry({
			clientVersion: deps.diagnostics.quarterdeckVersion,
		});
		const claudeStructuredOwners = new ClaudeStructuredOwnerRegistry();
		const structuredOwners = new StructuredOwnerRegistry(codexStructuredOwners, claudeStructuredOwners);
		startupStructuredOwners = structuredOwners;
		startupCleanup.push(async () => {
			if (!startupProcessesConfirmed) return;
			const unconfirmed = await structuredOwners.stopAll();
			if (unconfirmed > 0) throw new Error("Structured provider shutdown remained unconfirmed.");
		});

		try {
			await readFile(join(webUiDir, "index.html"));
		} catch {
			throw new Error("Could not find renderer assets. Run `npm run build` to generate and package the renderer.");
		}
		const codeNavigation = new LanguageNavigationManager({ diagnostics: deps.diagnostics });
		startupCodeNavigation = codeNavigation;
		startupCleanup.push(async () => {
			if (startupProcessesConfirmed) await codeNavigation.close();
		});
		const codeNavigationApi = createCodeNavigationApi(codeNavigation, deps.projectRegistry);
		const integrationSettings = createProjectIntegrationSettingsService();
		const { api: integrationsApi, status: integrationStatuses } = createIntegrationsApi({
			settings: integrationSettings,
			runProjectOperation,
			withBoard: (projectId, read) =>
				taskResourceOperations.runProject(projectId, async () => {
					if (shuttingDown || !(await loadProjectScopeById(projectId))) return null;
					return await withProjectStateLock(projectId, async () =>
						read(await readProjectBoardUnderLock(projectId)),
					);
				}),
		});
		startupPreparation.push(() => integrationStatuses.dispose(false));
		const workApi = createRuntimeWorkService({
			stateHome: getRuntimeHomePath(),
			publishNotification: deps.runtimeStateHub.publishWorkNotification,
			resolveProjectPath: async (projectId) => (await loadProjectScopeById(projectId))?.repoPath ?? null,
			listProjectTasks: async (projectId) => {
				if (!(await loadProjectScopeById(projectId))) return null;
				const board = await loadProjectBoardById(projectId);
				return new Map(
					board.columns.flatMap((column) => column.cards.map((card) => [card.id, card.createdAt] as const)),
				);
			},
		});
		startupPreparation.push(() => workApi.close(false));
		const disposeWorkDiagnostics = deps.diagnostics.registerSnapshotProvider({
			name: "work",
			capture: (scope) => (scope.projectId === null ? workApi.getDiagnosticsSnapshot() : null),
		});
		startupCleanup.push(disposeWorkDiagnostics);
		const disposeCodeNavigationDiagnostics = deps.diagnostics.registerSnapshotProvider({
			name: "code_navigation",
			capture: (scope) => codeNavigation.getSnapshot(scope.projectId ?? undefined),
		});

		startupCleanup.push(disposeCodeNavigationDiagnostics);

		const resolveProjectScopeFromRequest = async (
			request: IncomingMessage,
			requestUrl: URL,
		): Promise<{
			requestedProjectId: string | null;
			projectScope: RuntimeTrpcProjectScope | null;
		}> => {
			const requestedProjectId = readProjectIdFromRequest(request, requestUrl);
			if (!requestedProjectId) {
				return {
					requestedProjectId: null,
					projectScope: null,
				};
			}
			const knownProjectPath = deps.projectRegistry.getProjectPathById(requestedProjectId);
			if (knownProjectPath) {
				return {
					requestedProjectId,
					projectScope: {
						projectId: requestedProjectId,
						projectPath: knownProjectPath,
					},
				};
			}
			const requestedProjectScope = await loadProjectScopeById(requestedProjectId);
			if (!requestedProjectScope) {
				return {
					requestedProjectId,
					projectScope: null,
				};
			}
			deps.projectRegistry.rememberProject(requestedProjectScope.projectId, requestedProjectScope.repoPath);
			return {
				requestedProjectId,
				projectScope: {
					projectId: requestedProjectScope.projectId,
					projectPath: requestedProjectScope.repoPath,
				},
			};
		};

		const getScopedTerminalManager = async (scope: RuntimeTrpcProjectScope): Promise<TerminalSessionManager> =>
			deps.projectRegistry.getTerminalManagerForProject(scope.projectId) ??
			(await deps.projectRegistry.ensureTerminalManagerForProject(scope.projectId, scope.projectPath));
		const prepareNativeResume = async (input: {
			scope: RuntimeTrpcProjectScope;
			taskId: string;
			operationId: string;
			providerSessionId: string;
			provider: "codex" | "claude";
			requiredExistingLaunchPath: string;
		}) => {
			const state = await loadProjectState(input.scope.projectPath);
			const card = findCardInBoard(state.board, input.taskId);
			if (!card) throw new Error("Task no longer exists.");
			return await prepareTaskSessionStart(
				input.scope,
				{
					taskId: card.id,
					launchOperationId: input.operationId,
					prompt: "",
					agentId: input.provider,
					resumeConversation: true,
					awaitReview: true,
					baseRef: card.baseRef,
					useWorktree: card.useWorktree,
				},
				{ config: deps.projectRegistry, getScopedTerminalManager },
				{
					resumeSessionIdOverride: input.providerSessionId,
					requiredExistingLaunchPath: input.requiredExistingLaunchPath,
				},
			);
		};
		const executionOwnership = new TaskExecutionOwnershipService({
			store: executionOwnershipStore,
			structuredOwners,
			getTerminalManager: getScopedTerminalManager,
			prepareNativeResume,
			taskResourceOperations,
			diagnostics: deps.diagnostics,
			assertDurableHistoryAvailable: async (scope, taskId) => {
				const result = await conversationReads.readRecent({ projectId: scope.projectId, taskId, maxMessages: 1 });
				return result.status === "available" || result.status === "degraded";
			},
		});
		const taskInteractions = new TaskInteractionService({
			store: executionOwnershipStore,
			structuredOwners,
			ownership: executionOwnership,
			taskResourceOperations,
		});
		const stopCurrentOwner = async (
			scope: RuntimeTrpcProjectScope,
			taskId: string,
			sessionInstanceId?: string | null,
		) => {
			const manager = deps.projectRegistry.getTerminalManagerForProject(scope.projectId);
			if (manager) {
				if (isRuntimeManualTerminalTaskId(taskId)) {
					return await manager.stopTaskSessionAndWaitForExit(taskId, undefined, sessionInstanceId ?? undefined);
				}
				return await executionOwnership.stopCurrentOwner(scope, taskId, sessionInstanceId);
			}
			const saved = await loadSavedProjectStateById(scope.projectId);
			const summary = saved?.sessions[taskId] ?? null;
			if (sessionInstanceId !== undefined && (summary?.sessionInstanceId ?? null) !== sessionInstanceId) {
				return {
					summary,
					requestedSessionInstanceId: sessionInstanceId,
					didExit: false,
					outcome: "failed" as const,
					error: "The requested session changed before it could be stopped.",
				};
			}
			return {
				summary,
				requestedSessionInstanceId: sessionInstanceId ?? null,
				didExit: true,
				outcome: "not_running" as const,
			};
		};
		// A relocation that fails after quiesce has no refresh. Resume the project's
		// read paths for its saved location; launches stay gated by availability
		// (a pending journal remains "relocation pending" until Locate finishes it).
		// Relay grants are desktop-wide, not bound to the location of a selected project.
		// Project mutations still take exclusive admission for that project's own operations.
		const runProjectChange = <T>(projectId: string, operation: () => Promise<T>) =>
			taskResourceOperations.runProjectExclusive(projectId, operation);
		const relocationQuiesce = new ProjectRelocationQuiesceGuard(
			runProjectChange,
			createRelocationFailureResume({
				releaseFences: (projectId) => {
					try {
						codeNavigation.restoreProject(projectId);
					} finally {
						deps.projectRegistry.resumeProjectObservation(projectId);
						deps.projectStatePublications?.releaseProject(projectId);
					}
				},
				loadScope: loadProjectScopeById,
				reattachManager: async (projectId, repoPath) => {
					if (deps.projectRegistry.getTerminalManagerForProject(projectId)) {
						await deps.projectRegistry.ensureTerminalManagerForProject(projectId, repoPath);
					}
				},
				refreshHub: (projectId, repoPath) => deps.runtimeStateHub.refreshProject(projectId, repoPath),
			}),
			(projectId, error) => {
				deps.diagnostics.recordEvent(
					"project.relocation_resume_failed",
					{ errorClass: error instanceof Error ? normalizeDiagnosticErrorClass(error.name) : "UnknownError" },
					{ projectId },
					{ level: "warn", essential: true },
				);
			},
		);
		const projectLocations = new ProjectLocationService({
			runRegistrationMutation,
			operations: relocationQuiesce,
			registry: deps.projectRegistry,
			boardCommands: deps.boardCommands,
			assertRuntimeExclusive: () => assertProjectRelocationRuntimeIsExclusive(deps.diagnostics.runtimeInstanceId),
			stopProject: async (scope) => {
				// Quiesce begins here: fence background availability re-probes and
				// committed-state publication before any owner is stopped, so neither
				// observes or touches the project index while its location changes.
				relocationQuiesce.markQuiesced(scope.projectId);
				deps.projectRegistry.suspendProjectObservation(scope.projectId);
				await deps.projectStatePublications?.drainProject(scope.projectId);
				const manager = deps.projectRegistry.getTerminalManagerForProject(scope.projectId);
				// Startup cleanup has already retired old-runtime processes. A manager is
				// present whenever this runtime owns native, structured, or shell execution.
				if (!manager) return;
				const prepared = await executionOwnership.prepareProjectRemoval(scope);
				if (!prepared.ok) throw new Error(prepared.error ?? "Task execution could not be stopped.");
				manager.stopReconciliation();
				const taskIds = manager.store.listSummaries().map((summary) => summary.taskId);
				manager.markInterruptedAndStopAll();
				await manager.waitForShutdownQuiescence();
				for (const taskId of taskIds) {
					const stopped = await manager.stopTaskSessionAndWaitForExit(taskId);
					if (!stopped.didExit)
						throw new Error(stopped.error ?? "A terminal did not stop. The folder was not changed.");
				}
				await deps.runtimeSessionPersistence.persistRuntimeSessions(scope.projectId);
			},
			suspendProject: async (projectId) => {
				relocationQuiesce.markQuiesced(projectId);
				deps.projectRegistry.suspendProjectObservation(projectId);
				const publicationsDrained = deps.projectStatePublications?.drainProject(projectId);
				await codeNavigation.stopProject(projectId);
				await workApi
					.clearProjectRoutes(projectId)
					.catch(() => deps.warn("Could not clear Work routing for the relocated project."));
				// The hub also purges retained project metadata for the old location.
				await deps.runtimeStateHub.suspendProject(projectId);
				await deps.runtimeSessionPersistence.disposeProject(projectId);
				await publicationsDrained;
			},
			refreshProject: async (projectId, projectPath) => {
				relocationQuiesce.markRefreshed(projectId);
				codeNavigation.restoreProject(projectId);
				deps.projectRegistry.resumeProjectObservation(projectId);
				deps.projectStatePublications?.releaseProject(projectId);
				await deps.runtimeStateHub.refreshProject(projectId, projectPath);
			},
			publishProjects: () =>
				deps.runtimeStateHub.broadcastRuntimeProjectsUpdated(deps.projectRegistry.getActiveProjectId()),
			warn: deps.warn,
		});
		await projectLocations.recoverPendingProjects();
		await deps.initializeProjectsForStartup?.();
		deps.projectRegistry.setProjectRemovalPreparationHandler(async (projectId, projectPath) => {
			const result = await executionOwnership.prepareProjectRemoval({ projectId, projectPath });
			if (result.ok) await codeNavigation.stopProject(projectId);
			return result;
		});
		const nativeOwnershipHooks = {
			assertNativeStartAllowed: async (scope: RuntimeTrpcProjectScope, taskId: string) =>
				await executionOwnership.assertNativeStartAllowed(scope, taskId),
			onTaskSessionStarted: async (scope: RuntimeTrpcProjectScope, result: TaskSessionStartServiceResult) => {
				if (!result.summary.resumeSessionId) return;
				await executionOwnership
					.observeNativeOwner(scope, result.summary.taskId, result.terminalManager)
					.catch((error) => {
						serverLog.warn("native execution ownership observation failed", {
							projectId: scope.projectId,
							taskId: result.summary.taskId,
							errorClass: error instanceof Error ? normalizeDiagnosticErrorClass(error.name) : "UnknownError",
						});
					});
			},
		};
		let executionOwnershipReconciliation: Promise<void> | null = null;
		const scheduleExecutionOwnershipReconciliation = (): void => {
			if (executionOwnershipReconciliation) return;
			executionOwnershipReconciliation = (async () => {
				let entries: Awaited<ReturnType<typeof listProjectIndexEntries>>;
				try {
					entries = await listProjectIndexEntries();
				} catch (error) {
					serverLog.warn("structured ownership reconciliation index read failed", {
						errorClass: error instanceof Error ? normalizeDiagnosticErrorClass(error.name) : "UnknownError",
					});
					return;
				}
				for (const entry of entries) {
					await taskResourceOperations
						.runProject(entry.projectId, async () => {
							const current = await loadProjectScopeById(entry.projectId);
							if (!current || !areFileSystemPathsEqual(current.repoPath, entry.repoPath)) return;
							await executionOwnership.reconcileProjectLaunchPaths({
								projectId: entry.projectId,
								projectPath: entry.repoPath,
							});
						})
						.catch((error) => {
							serverLog.warn("structured ownership reconciliation failed", {
								projectId: entry.projectId,
								errorClass: error instanceof Error ? normalizeDiagnosticErrorClass(error.name) : "UnknownError",
							});
						});
				}
			})().finally(() => {
				executionOwnershipReconciliation = null;
			});
		};
		let executionOwnershipReconciliationTimer: NodeJS.Timeout | null = null;
		startupCleanup.push(async () => {
			if (executionOwnershipReconciliationTimer) clearInterval(executionOwnershipReconciliationTimer);
			await executionOwnershipReconciliation;
		});
		startupPreparation.push(async () => {
			if (executionOwnershipReconciliationTimer) clearInterval(executionOwnershipReconciliationTimer);
			await executionOwnershipReconciliation;
		});
		const taskTitles = createTaskTitleService({
			boardCommands: deps.boardCommands,
			conversationReads,
			loadBoard: loadProjectBoardById,
			getSessionReader: async (scope) => {
				const manager = await getScopedTerminalManager(scope);
				return (taskId) => manager.store.getSummary(taskId);
			},
			publishTitleUpdated: ({ projectId, taskId, title }) =>
				applyRuntimeMutationEffects(
					deps.runtimeStateHub,
					createTaskTitleUpdatedEffects({ projectId, taskId, title, autoGenerated: true }),
				),
		});
		const claudeTitles = createClaudeTaskTitleMonitor({
			listManagedProjects: () => deps.projectRegistry.listManagedProjects(),
			// A 2 s poll per project: reuse the committed board instead of taking the
			// project lock that hook ingest needs. Adoption revalidates under the lock.
			loadBoard: (projectId) => projectBoardReadCache.loadBoard(projectId),
			boardCommands: deps.boardCommands,
			hints: conversationSourceHints,
			publishTitleUpdated: ({ projectId, taskId, title }) =>
				applyRuntimeMutationEffects(
					deps.runtimeStateHub,
					createTaskTitleUpdatedEffects({ projectId, taskId, title, autoGenerated: true }),
				),
		});
		startupCleanup.push(() => claudeTitles.close());
		startupPreparation.push(() => claudeTitles.close());
		const disposeAutomaticTitleListener = deps.boardCommands.subscribeToPostCommitEffects(
			createAutomaticTaskTitlePostCommitListener({
				automaticTitleGeneration,
				boardCommands: deps.boardCommands,
				diagnostics: deps.diagnostics,
				publishError: ({ projectId, message }) => deps.runtimeStateHub.broadcastProjectError(projectId, message),
				publishTitleUpdated: ({ projectId, taskId, title }) =>
					applyRuntimeMutationEffects(
						deps.runtimeStateHub,
						createTaskTitleUpdatedEffects({ projectId, taskId, title, autoGenerated: true }),
					),
			}),
		);
		startupCleanup.push(disposeAutomaticTitleListener);
		startupPreparation.push(disposeAutomaticTitleListener);
		const operationStore = new ProjectTaskLifecycleOperationStore();
		const hasTaskExecutionOwnership = async (scope: RuntimeTrpcProjectScope, taskId: string): Promise<boolean> => {
			const manager = await getScopedTerminalManager(scope);
			return (
				manager.hasTaskSessionLifecycleActivity(taskId) ||
				Boolean(structuredOwners.get(scope.projectId, taskId)) ||
				Boolean(await executionOwnership.getOwnership(scope, taskId))
			);
		};
		const assertManagedTaskStartAllowed = async (
			scope: RuntimeTrpcProjectScope,
			taskId: string,
			taskCreatedAt: number,
			resumeConversation: boolean,
		): Promise<void> => {
			await executionOwnership.assertNativeStartAllowed(scope, taskId);
			if (!resumeConversation && (await hasTaskExecutionOwnership(scope, taskId))) {
				throw new Error("This task already has an execution owner or an active launch.");
			}
			const manager = await getScopedTerminalManager(scope);
			await assertLifecycleTaskSessionStart(
				scope,
				{ taskId, resumeConversation },
				taskCreatedAt,
				manager.store.getSummary(taskId),
			);
		};
		const taskLifecycle = new ProjectTaskLifecycleService({
			operationStore,
			boardCommands: deps.boardCommands,
			diagnostics: deps.diagnostics,
			runStoppedTaskWorktreeOperation: async (scope, taskId, operation) =>
				await taskResourceOperations.run(scope.projectId, taskId, async () => {
					const manager = await getScopedTerminalManager(scope);
					if (
						manager.hasTaskSessionLifecycleActivity(taskId) ||
						manager.hasTaskWorkspaceTerminalActivity(taskId) ||
						structuredOwners.get(scope.projectId, taskId)
					) {
						throw new Error(
							"Task branch maintenance was skipped because a task session or workspace terminal is active.",
						);
					}
					return await operation();
				}),
			hasTaskExecutionOwnership,
			runTaskStartOperation: async (scope, task, resumeConversation, operation) =>
				await taskResourceOperations.run(scope.projectId, task.id, async () => {
					await assertManagedTaskStartAllowed(scope, task.id, task.createdAt, resumeConversation);
					return await operation();
				}),
			// The caller already holds the task resource reservation across workspace
			// preparation. Do not reacquire it through the generic start wrapper.
			startTaskSession: async (scope, input, taskCreatedAt, acceptedLaunchCard, exactResumeTarget) => {
				const prepared = await prepareTaskSessionStart(
					scope,
					input,
					{ config: deps.projectRegistry, getScopedTerminalManager },
					{ lifecycleTaskCreatedAt: taskCreatedAt, acceptedLaunchCard, exactResumeTarget },
				);
				await assertManagedTaskStartAllowed(scope, input.taskId, taskCreatedAt, input.resumeConversation === true);
				const result = await launchPreparedTaskSession(prepared);
				await nativeOwnershipHooks.onTaskSessionStarted(scope, result);
				return { ok: true, summary: result.summary };
			},
			stopTaskSession: async (scope, taskId, sessionInstanceId) => {
				return await taskResourceOperations.run(scope.projectId, getRuntimeTerminalResourceTaskId(taskId), () =>
					stopCurrentOwner(scope, taskId, sessionInstanceId),
				);
			},
			stopTaskWorkspaceTerminals: async (scope, taskId) => {
				return await taskResourceOperations.run(scope.projectId, taskId, async () => {
					const manager = deps.projectRegistry.getTerminalManagerForProject(scope.projectId);
					const terminalIds = manager?.listTaskWorkspaceTerminalIds(taskId) ?? [];
					if (terminalIds.length > 0) await assertManualTerminalIdsUnoccupied(scope.projectId, terminalIds);
					const results = manager
						? await Promise.all(terminalIds.map((id) => manager.stopTaskSessionAndWaitForExit(id)))
						: [];
					return (
						results.find((result) => !result.didExit) ?? {
							summary: null,
							requestedSessionInstanceId: null,
							didExit: true,
							outcome: "not_running" as const,
						}
					);
				});
			},
			restartStructuredTaskSession: async (scope, task, operationId, expectedSessionInstanceId) =>
				await taskResourceOperations.run(scope.projectId, task.id, async () => {
					await assertLifecycleTaskSessionStart(
						scope,
						{ taskId: task.id, resumeConversation: true },
						task.createdAt,
					);
					const ownership = await executionOwnership.getOwnership(scope, task.id);
					if (!ownership || ownership.state === "native_tui") return null;
					const owner = structuredOwners.get(scope.projectId, task.id);
					const ownerMatches =
						owner?.context.ownerSessionInstanceId === ownership.ownerSessionInstanceId &&
						owner.context.ownerGeneration === ownership.ownerGeneration;
					const replayed =
						ownerMatches &&
						owner?.hasWriteAuthority() &&
						ownership.ownerProcess?.launchOperationId === operationId;
					if (
						(owner && !ownerMatches) ||
						(!replayed &&
							expectedSessionInstanceId !== undefined &&
							expectedSessionInstanceId !== ownership.ownerSessionInstanceId)
					) {
						return { ok: false, summary: null, error: "The structured session changed before Restart." };
					}
					return await executionOwnership.restartStructuredOwner(scope, task.id, operationId);
				}),
			onTaskDeleted: async (scope, taskId, taskCreatedAt) => {
				await taskResourceOperations.run(scope.projectId, taskId, async () => {
					deps.projectRegistry
						.getTerminalManagerForProject(scope.projectId)
						?.forgetStoppedTaskWorkspaceTerminals(taskId, taskCreatedAt);
					// The legacy execution journal is keyed by task ID, not card generation.
					// Never clear it once a replacement card can own that key.
					if (!findCardInBoard(await loadProjectBoardById(scope.projectId), taskId)) {
						await executionOwnership.removeTask(scope, taskId);
					}
				});
				void workApi
					.removeTaskLinks(scope.projectId, taskId, taskCreatedAt)
					.catch(() => deps.warn("Could not remove a deleted task’s Work links."));
			},
			getTaskSessionSummary: async (scope, taskId) => {
				const manager = await getScopedTerminalManager(scope);
				return manager.store.getSummary(taskId);
			},
			loadState: async (scope) => await deps.projectRegistry.buildProjectStateSnapshot(scope.projectId),
		});
		// Constructing the companion can enable its relay immediately. Keep it offline
		// while the listener serves only provider hooks for startup recovery.
		let companion: RuntimeTrpcContext["companion"];
		const companionOptions: Parameters<typeof createCompanionRuntime>[0] = {
			preference: {
				enabled: deps.projectRegistry.getActiveRuntimeConfig().remoteCompanionEnabled,
				save: async (enabled) => {
					await updateRuntimeConfig(null, { remoteCompanionEnabled: enabled }, (_previous, next) => {
						// Publish only this committed global field, under the same lock as other
						// config saves. The active project may have changed while acquiring it.
						deps.projectRegistry.setActiveRuntimeConfig({
							...deps.projectRegistry.getActiveRuntimeConfig(),
							remoteCompanionEnabled: next.remoteCompanionEnabled,
						});
					});
				},
			},
			mobileLaunchCatalog: {
				getDefaultAgentId: async (scope) =>
					(await deps.projectRegistry.loadScopedRuntimeConfig(scope)).selectedAgentId,
				codexModels: async (scope, explicit) =>
					explicit ? runtimeApi.codexModels(scope) : runtimeApi.peekCodexModels(scope),
				piModels: async (scope, explicit) => runtimeApi.piModels(scope, !explicit),
			},
			loadProject: loadProjectScopeById,
			listProjects: listProjectIndexEntries,
			runProjectOperation,
			loadState: deps.projectRegistry.buildProjectStateSnapshot,
			loadActivityState: deps.projectRegistry.loadActivityState,
			peekTaskUncommittedChanges: deps.runtimeStateHub.peekTaskUncommittedChanges,
			conversationReads: mobileConversationReads,
			subscribeMobileChanges: mobileChanges.subscribe,
			boardCommands: deps.boardCommands,
			lifecycle: taskLifecycle,
			getTerminalManager: getScopedTerminalManager,
			liveSettings: (target, change, beforeDispatch) =>
				taskResourceOperations.run(target.projectId, target.taskId, async () => {
					const scope = { projectId: target.projectId, projectPath: target.projectPath };
					await executionOwnership.assertNativeStartAllowed(scope, target.taskId);
					return hookHttpEndpoint.channel.piLiveSettings.control(target, change, beforeDispatch);
				}),
			sendInput: async (scope, input, assertGrant) =>
				await handleSendTaskSessionInput(
					scope,
					input.intent === "submit" ? { ...input, replyToSessionInstanceId: input.sessionInstanceId } : input,
					{
						getScopedTerminalManager,
						taskResourceOperations,
						allowMobileWorkingReply: true,
						beforeWrite: assertGrant,
						assertNativeInputAllowed: async (inputScope, taskId) =>
							await executionOwnership.assertNativeStartAllowed(inputScope, taskId),
					},
				),
			isClosing: () => shuttingDown,
		};
		let ready = false;
		const unguardedHooksApi = createHooksApi({
			projects: deps.projectRegistry,
			terminals: deps.projectRegistry,
			persistSessionState: deps.runtimeSessionPersistence.persistRuntimeSessions,
			awaitSessionStateDurable: deps.runtimeSessionPersistence.awaitRuntimeSessionsDurable,
			diagnostics: deps.diagnostics,
			conversationSourceHints,
			observeProgress: progressPreviews.observe,
			onNativeProviderSessionObserved: async ({ scope, taskId, manager }) => {
				await executionOwnership.observeNativeOwner(scope, taskId, manager);
			},
		});
		const hooksApi: RuntimeTrpcContext["hooksApi"] = {
			ingest: async (input) => {
				const scope = await loadProjectScopeById(input.projectId);
				if (!scope) return { ok: false, error: "Project no longer exists." };
				try {
					// Like terminal input, hooks report already-running provider work and
					// change only runtime state, so they skip the folder/Git availability
					// probe. That probe spawns Git and is serialized per project; running it
					// for every hook queued bursts (and their retries) behind one another.
					// Project admission and the relocation journal still fence relocation.
					return await runProjectOperation(
						{ projectId: input.projectId, projectPath: scope.repoPath },
						async () => {
							if (await readProjectRelocationJournal(input.projectId)) {
								return { ok: false, error: "Project folder relocation is awaiting recovery." };
							}
							return await unguardedHooksApi.ingest(input);
						},
						{ allowUnavailable: true },
					);
				} catch (error) {
					return { ok: false, error: error instanceof Error ? error.message : String(error) };
				}
			},
		};
		const piUsage = new PiUsageStore();
		const codexQuota = new CodexAccountQuotaService();
		startupPreparation.push(() => codexQuota.close());
		const getUsageTerminalManager = (projectId: string) =>
			shuttingDown ? null : deps.projectRegistry.getTerminalManagerForProject(projectId);
		const hookHttpEndpoint = createHookHttpEndpoint({
			ingest: hooksApi.ingest,
			observePiUsage: (identity, observation) => {
				// Best-effort metrics are neither hook activity nor durable state. Only the
				// exact current Pi launch can publish a snapshot, even with a valid token.
				const manager = getUsageTerminalManager(identity.projectId);
				const active = manager?.getTaskSessionProcessIdentity(identity.taskId);
				if (active?.agentId === "pi" && active.sessionInstanceId === identity.sessionInstanceId) {
					piUsage.observe(identity, observation);
				}
			},
		});
		startupCleanup.push(() => hookHttpEndpoint.withdraw());
		const hookTransitionOutboxReplayer = createHookTransitionOutboxReplayer({
			ingest: hooksApi.ingest,
			onReplayPassCompleted: ({ pendingTasks }) => {
				// A later periodic pass releases deferred launches after ownership has settled.
				if (!ready || shuttingDown) return;
				void deps.projectRegistry.releaseDeferredStartupRecoveries(pendingTasks).catch((error) => {
					serverLog.warn("deferred startup recovery release failed", {
						error: error instanceof Error ? error.message : String(error),
					});
				});
			},
		});
		startupCleanup.push(() => hookTransitionOutboxReplayer.close());
		startupPreparation.push(() => hookTransitionOutboxReplayer.close());
		const disposeHookOutboxDiagnosticProvider = deps.diagnostics.registerSnapshotProvider({
			name: "hook_outbox",
			capture: (scope) => hookTransitionOutboxReplayer.getDiagnosticSnapshot(scope),
		});
		startupCleanup.push(disposeHookOutboxDiagnosticProvider);
		const disposePiSupportDiagnosticProvider = deps.diagnostics.registerSnapshotProvider({
			name: "pi_support",
			capture: async () => {
				const availability = await getAgentAvailability("pi", {
					allowStale: false,
					forceRefresh: true,
					reuseCachedFailure: false,
				});
				let extensionFingerprint: string | null = null;
				try {
					extensionFingerprint = getPiLifecycleExtensionFingerprint();
				} catch {
					// Doctor reports the missing asset without exposing filesystem details.
				}
				return {
					supportedVersion: RECOMMENDED_PI_VERSION,
					supportedVersions: SUPPORTED_PI_VERSIONS,
					detectedVersion: availability.detectedVersion ?? null,
					installed: availability.installed,
					reason: availability.reason,
					transient: availability.transient,
					extensionAvailable: extensionFingerprint !== null,
					extensionFingerprint,
				};
			},
		});
		startupCleanup.push(disposePiSupportDiagnosticProvider);
		const runtimeApi = createRuntimeApi({
			diagnostics: deps.diagnostics,
			runProjectOperation,
			onCodeNavigationConfigChanged: () => codeNavigation.reset(),
			config: {
				getActiveRuntimeConfig: deps.projectRegistry.getActiveRuntimeConfig,
				loadScopedRuntimeConfig: deps.projectRegistry.loadScopedRuntimeConfig,
				setActiveRuntimeConfig: (config) => {
					deps.projectRegistry.setActiveRuntimeConfig(config);
					workApi.setEnabled(config.workEnabled);
				},
			},
			broadcaster: deps.runtimeStateHub,
			getActiveProjectId: deps.projectRegistry.getActiveProjectId,
			getScopedTerminalManager,
			taskResourceOperations,
			resolveInteractiveShellCommand: deps.resolveInteractiveShellCommand,
			assignPreparedTaskWorktree: (scope, input) => deps.boardCommands.assignPreparedTaskWorktree(scope, input),
			hostIntegrations: deps.hostIntegrations,
			conversationSourceHints,
			taskUsage: {
				getTerminalManager: getUsageTerminalManager,
				readPi: (identity) => piUsage.read(identity),
				readCodex: (identity, cwd) => {
					if (!identity.binary || !identity.codexQuotaLaunchContext) {
						return Promise.resolve({ state: "unavailable", observedAt: null, windows: [] });
					}
					return codexQuota.read({
						binary: identity.binary,
						cwd,
						profileEnvironment: identity.profileEnvironment,
						launchContext: identity.codexQuotaLaunchContext,
					});
				},
			},
			taskLifecycle,
			...nativeOwnershipHooks,
			assertNativeInputAllowed: async (scope, taskId) =>
				await executionOwnership.assertNativeStartAllowed(scope, taskId),
			stopTaskSession: async (scope, taskId, sessionInstanceId) =>
				await stopCurrentOwner(scope, taskId, sessionInstanceId),
		});
		startupPreparation.push(() => runtimeApi.closePiModelDiscovery());
		const createTrpcContext = async (req: IncomingMessage): Promise<RuntimeTrpcContext> => {
			const requestUrl = new URL(req.url ?? "/", "http://localhost");
			const scope = await resolveProjectScopeFromRequest(req, requestUrl);
			const rawClientId = req.headers["x-quarterdeck-client-id"];
			const runtimeClientId = normalizeProjectMetadataClientId(
				Array.isArray(rawClientId) ? rawClientId[0] : rawClientId,
			);
			return {
				companion,
				runProjectOperation,
				requestedProjectId: scope.requestedProjectId,
				projectScope: scope.projectScope,
				projectStateForClient: deps.projectRegistry.projectStateForClient,
				runtimeClientId,
				codeNavigationApi,
				integrationsApi,
				workApi,
				runtimeApi,
				projectApi: createProjectApi({
					taskTitles,
					terminals: deps.projectRegistry,
					broadcaster: deps.runtimeStateHub,
					data: deps.projectRegistry,
					boardCommands: deps.boardCommands,
					diagnostics: deps.diagnostics,
					taskResourceOperations,
				}),
				projectsApi: createProjectsApi({
					runRegistrationMutation,
					runProjectRemoval: runProjectChange,
					projectLocations,
					onProjectAdded: (projectId) => codeNavigation.restoreProject(projectId),
					onProjectRemovalFailed: (projectId) => codeNavigation.restoreProject(projectId),
					captureIntegrationCleanup: async (projectId) => {
						// The state directory (including integrations.json) is removed before cleanup.
						const snapshot = await integrationSettings
							.captureCredentialCleanupSnapshot(projectId)
							.catch(() => null);
						return async () => {
							await Promise.allSettled([
								integrationStatuses.forgetProject(projectId),
								workApi
									.clearProjectRoutes(projectId, true)
									.catch(() => deps.warn("Could not clear Work routing for the removed project.")),
								...(snapshot ? [integrationSettings.forgetProject(projectId, snapshot)] : []),
							]);
						};
					},
					boardCommands: deps.boardCommands,
					projects: deps.projectRegistry,
					terminals: deps.projectRegistry,
					broadcaster: deps.runtimeStateHub,
					data: deps.projectRegistry,
					resolveProjectInputPath: deps.resolveProjectInputPath,
					assertPathIsDirectory: deps.assertPathIsDirectory,
					probeGitRepository: deps.probeGitRepository,
					disposeProject: deps.disposeProject,
					prepareProjectRemoval: deps.projectRegistry.prepareProjectRemoval,
					collectProjectWorktreeTaskIdsForRemoval: deps.collectProjectWorktreeTaskIdsForRemoval,
					warn: deps.warn,
					hostIntegrations: deps.hostIntegrations,
				}),
				hooksApi,
			};
		};

		const trpcHttpHandler = createHTTPHandler({
			basePath: "/api/trpc/",
			router: runtimeAppRouter,
			createContext: async ({ req }) => await createTrpcContext(req),
		});

		deps.runtimeStateHub.configureNotificationPresentation?.(clientAccess.generation);
		const server = createServer(async (req, res) => {
			try {
				if (shuttingDown) {
					res.writeHead(503, { "Content-Type": "text/plain; charset=utf-8" });
					res.end("Runtime is shutting down.");
					return;
				}
				if (!ready) {
					const path = req.url?.split("?", 1)[0];
					if (req.method !== "POST" || (path !== "/api/trpc/hooks.ingest" && path !== "/api/hooks/notify")) {
						res.writeHead(503, { Connection: "close" });
						res.end("Runtime is starting.");
						return;
					}
				}
				if (handleHttpRequest(req, res, true).end) {
					return;
				}

				const requestUrl = new URL(req.url ?? "/", "http://localhost");
				const pathname = normalizeRequestPath(requestUrl.pathname);
				requestUrl.pathname = pathname;
				if (
					await clientAccess.handleHttpRequest(req, res, requestUrl, async (projectPath) => {
						const context = await createTrpcContext(req);
						const result = await context.projectsApi.addProject(null, { path: projectPath });
						if (!result.ok || !result.project) throw new Error("Project could not be opened.");
						return { projectId: result.project.id };
					})
				) {
					return;
				}
				observeRuntimeApiRequest(req, res, pathname, deps.diagnostics);
				if (await hookHttpEndpoint.handle(req, res, requestUrl)) {
					return;
				}
				if (
					deps.hostEventLedger &&
					(await handleRuntimeHostEventRequest(req, res, requestUrl, deps.hostEventLedger))
				) {
					return;
				}
				if (await handleDiagnosticsHttpRequest(req, res, requestUrl, deps.diagnostics)) {
					return;
				}
				if (pathname === "/api/trpc" || pathname.startsWith("/api/trpc/")) {
					await trpcHttpHandler(req, res);
					return;
				}
				if (pathname.startsWith("/api/")) {
					res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
					res.end('{"error":"Not found"}');
					return;
				}

				// Only desktop-admitted requests can reach Electron's shared renderer assets.
				const asset = await readAsset(webUiDir, pathname);
				res.writeHead(200, { "Content-Type": asset.contentType, "Cache-Control": "no-store" });
				res.end(req.method === "HEAD" ? undefined : asset.content);
			} catch {
				res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
				res.end("Not Found");
			}
		});
		startupCleanup.push(async () => {
			await new Promise<void>((resolveClose, rejectClose) =>
				server.close((error) => {
					if (error && !("code" in error && error.code === "ERR_SERVER_NOT_RUNNING")) rejectClose(error);
					else resolveClose();
				}),
			);
		});
		server.on("upgrade", (request, socket, head) => {
			if (!ready || shuttingDown) {
				(request as IncomingMessage & { __quarterdeckUpgradeHandled?: boolean }).__quarterdeckUpgradeHandled = true;
				socket.destroy();
				return;
			}
			if (handleSocketUpgrade(request, socket, true).end) {
				(request as IncomingMessage & { __quarterdeckUpgradeHandled?: boolean }).__quarterdeckUpgradeHandled = true;
				return;
			}
			let requestUrl: URL;
			try {
				requestUrl = new URL(request.url ?? "/", getQuarterdeckRuntimeOrigin());
			} catch {
				socket.destroy();
				return;
			}
			requestUrl.pathname = normalizeRequestPath(requestUrl.pathname);
			if (clientAccess.handleSocketUpgrade(request, socket, requestUrl)) {
				(request as IncomingMessage & { __quarterdeckUpgradeHandled?: boolean }).__quarterdeckUpgradeHandled = true;
				return;
			}
			(request as IncomingMessage & { __quarterdeckUpgradeAdmitted?: boolean }).__quarterdeckUpgradeAdmitted = true;
			if (requestUrl.pathname !== "/api/runtime/ws") {
				return;
			}
			(request as IncomingMessage & { __quarterdeckUpgradeHandled?: boolean }).__quarterdeckUpgradeHandled = true;
			const notificationOnly =
				requestUrl.searchParams.get("notificationOnly") === "true" &&
				requestUrl.searchParams.get("notificationPresentation") === "desktop" &&
				clientAccess.isDesktopSocketAdmitted(request);
			const requestedProjectId = notificationOnly ? null : requestUrl.searchParams.get("projectId")?.trim() || null;
			const clientId = requestUrl.searchParams.get("clientId")?.trim() || null;
			const browserBuildId = requestUrl.searchParams.get("browserBuildId");
			if (!notificationOnly && shouldRejectLegacyRuntimeStreamClient(QUARTERDECK_BUILD_ID, browserBuildId)) {
				deps.diagnostics.recordEvent(
					"browser.runtime_stream_rejected",
					{
						reason: "missing_browser_build_identity",
						runtimeBuildId: QUARTERDECK_BUILD_ID,
					},
					clientId ? { clientId } : {},
					{ level: "warn", essential: true },
				);
				deps.warn("Rejected a legacy browser runtime stream without build identity. Refresh the Quarterdeck page.");
				const body = JSON.stringify({
					error: "Quarterdeck was rebuilt. Refresh this page to load the matching browser application.",
				});
				socket.end(
					[
						"HTTP/1.1 409 Conflict",
						"Connection: close",
						"Cache-Control: no-store",
						"Content-Type: application/json; charset=utf-8",
						`Content-Length: ${Buffer.byteLength(body)}`,
						"",
						body,
					].join("\r\n"),
				);
				return;
			}
			const isDocumentVisible = requestUrl.searchParams.get("documentVisible") !== "false";
			deps.runtimeStateHub.handleUpgrade(request, socket, head, {
				requestedProjectId,
				clientId,
				isDocumentVisible,
				notificationOnly,
			});
		});
		const terminalWebSocketBridge = createTerminalWebSocketBridge({
			server,
			diagnostics: deps.diagnostics,
			resolveTerminalManager: (projectId) => deps.projectRegistry.getTerminalManagerForProject(projectId),
			assertManualTerminalAvailable: async (projectId, taskId) => {
				await assertManualTerminalIdsUnoccupied(projectId, [taskId]);
				if (shuttingDown) throw new Error("Runtime is shutting down.");
			},
			shouldRecoverStaleSession: async (projectId, taskId) => {
				if (structuredOwners.get(projectId, taskId)) return false;
				const projectPath = deps.projectRegistry.getProjectPathById(projectId);
				if (!projectPath) return false;
				const ownership = await executionOwnership.getOwnership({ projectId, projectPath }, taskId);
				return ownership === null || ownership.state === "native_tui";
			},
			createTaskInputWriter: ({ projectId, taskId, taskCreatedAt, terminalManager }) => {
				const projectPath = deps.projectRegistry.getProjectPathById(projectId);
				const manager = deps.projectRegistry.getTerminalManagerForProject(projectId);
				if (!projectPath || !manager || manager !== terminalManager) {
					return { write: async () => null, dispose: () => {} };
				}
				const scope = { projectId, projectPath };
				const writer = createNativeTerminalInputWriter({
					scope,
					taskId,
					manager,
					authorization: executionOwnershipStore.createNativeInputAuthorization(scope, taskId),
					taskResourceOperations,
					hasStructuredOwner: () => Boolean(structuredOwners.get(projectId, taskId)),
					beforeWrite: async () => {
						// The native writer already owns project admission and task order.
						// Avoid asynchronous checks before reserving that exact PTY's input.
						await assertProjectScope(scope, { allowUnavailable: true });
						if (await readProjectRelocationJournal(projectId)) {
							throw new Error("Project folder relocation is awaiting recovery.");
						}
						if (taskCreatedAt !== undefined && manager.getTaskCreatedAt(taskId) !== taskCreatedAt) {
							throw new Error("Task generation changed before terminal input could be written.");
						}
					},
				});
				return {
					write: (data) => {
						if (shuttingDown) {
							return Promise.reject(
								new TRPCError({ code: "PRECONDITION_FAILED", message: "Runtime is shutting down." }),
							);
						}
						return writer.write(data);
					},
					dispose: () => writer.dispose(),
				};
			},
			stopTaskSession: async ({ projectId, taskId }) => {
				await taskResourceOperations.run(projectId, getRuntimeTerminalResourceTaskId(taskId), async () => {
					const projectPath = deps.projectRegistry.getProjectPathById(projectId);
					if (!projectPath) throw new Error("Project is not available.");
					if (isRuntimeManualTerminalTaskId(taskId)) await assertManualTerminalIdsUnoccupied(projectId, [taskId]);
					const stopped = await stopCurrentOwner({ projectId, projectPath }, taskId);
					if (!stopped.didExit && stopped.outcome !== "not_running") {
						throw new Error(stopped.error ?? "Task execution owner did not stop.");
					}
				});
			},
			isTerminalIoWebSocketPath: (pathname) => normalizeRequestPath(pathname) === "/api/terminal/io",
			isTerminalControlWebSocketPath: (pathname) => normalizeRequestPath(pathname) === "/api/terminal/control",
		});
		startupCleanup.push(() => terminalWebSocketBridge.close());
		server.on("upgrade", (request, socket) => {
			const handled = (request as IncomingMessage & { __quarterdeckUpgradeHandled?: boolean })
				.__quarterdeckUpgradeHandled;
			if (handled) {
				return;
			}
			socket.destroy();
		});

		await new Promise<void>((resolveListen, rejectListen) => {
			server.once("error", rejectListen);
			server.listen(deps.listenPort ?? getQuarterdeckRuntimePort(), getQuarterdeckRuntimeHost(), () => {
				server.off("error", rejectListen);
				resolveListen();
			});
		});

		const address = server.address();
		if (!address || typeof address === "string") {
			throw new Error("Failed to start local server.");
		}
		const serverPort = typeof address === "object" ? address.port : null;
		if (serverPort === null) throw new Error("Failed to resolve local server port.");
		setQuarterdeckRuntimePort(serverPort);
		// Launches before this point, or on a non-loopback bind, keep command hooks. The
		// origin comes from the bound literal address, not the configured host name.
		hookHttpEndpoint.publish({ address: address.address, port: serverPort });
		// A pending structured-to-native handoff awaits a launch-scoped hook. Its
		// replacement must reach both direct delivery and replay before that wait.
		hookTransitionOutboxReplayer.start();
		const ownershipRecoveryEntries = await listProjectIndexEntries();
		for (const entry of ownershipRecoveryEntries) {
			if ((await deps.projectRegistry.checkProjectAvailability(entry.projectId, "cached")).status !== "available")
				continue;
			await executionOwnership
				.recoverProject({ projectId: entry.projectId, projectPath: entry.repoPath })
				.catch((error) => {
					serverLog.warn("structured ownership startup recovery failed", {
						projectId: entry.projectId,
						errorClass: error instanceof Error ? normalizeDiagnosticErrorClass(error.name) : "UnknownError",
					});
				});
		}
		const recoveryEntries = await listProjectIndexEntries();
		const recoveryResults = await Promise.allSettled(
			recoveryEntries.map(async (entry) => {
				if ((await deps.projectRegistry.checkProjectAvailability(entry.projectId, "cached")).status !== "available")
					return;
				await taskResourceOperations.runProject(entry.projectId, () =>
					taskLifecycle.recover({ projectId: entry.projectId, projectPath: entry.repoPath }),
				);
			}),
		);
		for (const [index, result] of recoveryResults.entries()) {
			if (result.status === "fulfilled") {
				continue;
			}
			serverLog.warn("task lifecycle startup recovery failed for project", {
				projectId: recoveryEntries[index]?.projectId ?? null,
				error: result.reason instanceof Error ? result.reason.message : String(result.reason),
			});
		}
		await deps.diagnostics.markReady(getQuarterdeckRuntimeHost(), serverPort);
		const { management, shutdown: closeCompanion } = createCompanionRuntime(companionOptions);
		companion = management;
		startupCleanup.push(closeCompanion);
		startupPreparation.push(closeCompanion);
		ready = true;
		executionOwnershipReconciliationTimer = setInterval(
			scheduleExecutionOwnershipReconciliation,
			EXECUTION_OWNERSHIP_RECONCILIATION_INTERVAL_MS,
		);
		executionOwnershipReconciliationTimer.unref();
		serverLog.warn("server started", { port: serverPort, pid: process.pid });
		const activeProjectId = deps.projectRegistry.getActiveProjectId();
		const url = activeProjectId
			? buildQuarterdeckRuntimeUrl(`/${encodeURIComponent(activeProjectId)}`)
			: getQuarterdeckRuntimeOrigin();

		const prepareTaskOwnersForShutdown = createStructuredShutdownPreparation({
			stopReconciliation: () => {
				if (executionOwnershipReconciliationTimer) {
					clearInterval(executionOwnershipReconciliationTimer);
					executionOwnershipReconciliationTimer = null;
				}
			},
			waitForReconciliation: async () => {
				await executionOwnershipReconciliation;
			},
			stopOwners: async () => {
				const failures: unknown[] = [];
				try {
					const entries = await listProjectIndexEntries();
					for (const entry of entries) {
						if (deps.persistenceAllowed?.() === false) break;
						try {
							await executionOwnership.shutdownProject({
								projectId: entry.projectId,
								projectPath: entry.repoPath,
							});
						} catch (error) {
							failures.push(error);
						}
					}
				} catch (error) {
					failures.push(error);
				}
				try {
					const unconfirmedOwnerCount = await structuredOwners.stopAll();
					if (unconfirmedOwnerCount > 0)
						failures.push(new Error("Structured execution owner shutdown remained unconfirmed."));
				} catch (error) {
					failures.push(error);
				}
				if (failures.length > 0) throw new AggregateError(failures, "Execution owner shutdown failed.");
			},
		});
		let preparation: Promise<void> | null = null;
		let shutdownPolicy: Parameters<RuntimeServer["prepareForShutdown"]>[0];
		const prepareForShutdown: RuntimeServer["prepareForShutdown"] = (options) => {
			shuttingDown = true;
			hookHttpEndpoint.withdraw();
			structuredOwners.fenceLaunches();
			codeNavigation.fenceLaunches();
			deps.projectRegistry.stopMaintenance();
			disposeAutomaticTitleListener();
			if (executionOwnershipReconciliationTimer) {
				clearInterval(executionOwnershipReconciliationTimer);
				executionOwnershipReconciliationTimer = null;
			}
			if (preparation) return preparation;
			shutdownPolicy = options;
			preparation = (async () => {
				const producerResults = await Promise.allSettled([
					closeCompanion(),
					hookTransitionOutboxReplayer.close(),
					progressPreviews.close(),
					integrationStatuses.dispose(
						options?.persistenceAllowed !== false && deps.persistenceAllowed?.() !== false,
					),
					workApi.close(options?.persistenceAllowed !== false && deps.persistenceAllowed?.() !== false),
					claudeTitles.close(),
					runtimeApi.closePiModelDiscovery(),
					codexQuota.close(),
					automaticTitleGeneration.close(),
					deps.projectRegistry.waitForMaintenance?.(),
					executionOwnershipReconciliation,
				]);
				await Promise.all([taskResourceOperations.waitForIdle(), projectRegistrationOperations.waitForIdle()]);
				// Drained requests may have committed and scheduled publications; close after them.
				await deps.projectStatePublications?.close();
				// A drained request may have scheduled a detached stale refresh.
				await waitForPendingAgentAvailabilityProbes();
				const failures = producerResults.filter((result) => result.status === "rejected");
				if (failures.length > 0)
					throw new AggregateError(
						failures.map((result) => result.reason),
						"Runtime producer shutdown failed.",
					);
			})();
			return preparation;
		};
		let persistenceStop: Promise<void> | null = null;
		const stopPersistenceForShutdown: RuntimeServer["stopPersistenceForShutdown"] = (options) => {
			persistenceStop ??= (async () => {
				const results = await Promise.allSettled([
					deps.runtimeSessionPersistence.stopForShutdown({
						skipPersistence: options?.persistenceAllowed === false || deps.persistenceAllowed?.() === false,
					}),
					deps.projectStatePublications?.close(),
				]);
				const failures = results.filter((result) => result.status === "rejected");
				if (failures.length > 0)
					throw new AggregateError(
						failures.map((result) => result.reason),
						"Runtime persistence shutdown failed.",
					);
			})();
			return persistenceStop;
		};
		let ownerStop: Promise<void> | null = null;
		const stopTaskOwnersForShutdown: RuntimeServer["stopTaskOwnersForShutdown"] = (options) => {
			ownerStop ??= (async () => {
				const prepared = await Promise.allSettled([prepareForShutdown(options)]);
				const policy = shutdownPolicy ?? options;
				const persistenceAllowed =
					!persistenceStop && policy?.persistenceAllowed !== false && deps.persistenceAllowed?.() !== false;
				const ownerResults = await Promise.allSettled([
					codeNavigation.close(),
					prepareTaskOwnersForShutdown({ skipSessionCleanup: policy?.skipSessionCleanup || !persistenceAllowed }),
					!persistenceAllowed
						? (async () => {
								const unconfirmed = await structuredOwners.stopAll();
								if (unconfirmed > 0)
									throw new Error("Structured execution owner shutdown remained unconfirmed.");
							})()
						: Promise.resolve(),
				]);
				const failures = [...prepared, ...ownerResults].filter((result) => result.status === "rejected");
				if (failures.length > 0)
					throw new AggregateError(
						failures.map((result) => result.reason),
						"Runtime owner shutdown failed.",
					);
			})();
			return ownerStop;
		};

		claudeTitles.start();
		workApi.setEnabled(deps.projectRegistry.getActiveRuntimeConfig().workEnabled);
		return {
			url,
			getQuitSummary: () => ({
				liveProcessCount: new Set([
					...deps.projectRegistry
						.listManagedProjects()
						.flatMap(({ terminalManager }) => terminalManager.getOwnedProcessRootPids()),
					...structuredOwners.getOwnedProcessRootPids(),
				]).size,
				pendingLaunches:
					structuredOwners.hasPendingLaunches() ||
					deps.projectRegistry
						.listManagedProjects()
						.some(({ terminalManager }) => terminalManager.hasPendingOwnedProcessLaunches()),
			}),
			executionOwnership,
			taskInteractions,
			prepareForShutdown,
			stopPersistenceForShutdown,
			stopTaskOwnersForShutdown,
			close: async (options) => {
				const closeErrors: unknown[] = [];
				const runCloseStep = async (step: () => void | Promise<void>): Promise<void> => {
					try {
						await step();
					} catch (error) {
						closeErrors.push(error);
					}
				};

				// Fence ingress synchronously before waiting on any producer.
				await runCloseStep(async () => await prepareForShutdown(options));
				await runCloseStep(async () => await stopTaskOwnersForShutdown(options));
				await runCloseStep(() => disposeAutomaticTitleListener());
				await runCloseStep(() => automaticTitleGeneration.close());
				await runCloseStep(() => progressPreviews.close());
				await runCloseStep(() => claudeTitles.close());
				await runCloseStep(async () => await hookTransitionOutboxReplayer.close());
				await runCloseStep(() => disposeHookOutboxDiagnosticProvider());
				await runCloseStep(() => disposePiSupportDiagnosticProvider());
				await runCloseStep(() => disposeCodeNavigationDiagnostics());
				await runCloseStep(async () => await stopPersistenceForShutdown(options));
				await runCloseStep(() => clientAccess.clear());
				await runCloseStep(async () => await deps.projectStatePublications?.close());
				await runCloseStep(async () => await deps.runtimeStateHub.close());
				await runCloseStep(async () => await terminalWebSocketBridge.close());
				await runCloseStep(
					async () =>
						await new Promise<void>((resolveClose, rejectClose) => {
							server.close((error) => {
								if (error) {
									rejectClose(error);
									return;
								}
								resolveClose();
							});
						}),
				);
				await runCloseStep(() => deps.projectRegistry.setProjectRemovalPreparationHandler(null));

				if (closeErrors.length > 0) {
					await deps.diagnostics
						.markFailed(new AggregateError(closeErrors, "One or more runtime shutdown steps failed."))
						.catch(() => undefined);
				}
				await runCloseStep(async () => await deps.diagnostics.close());
				if (closeErrors.length > 0) {
					throw new AggregateError(closeErrors, "One or more runtime shutdown steps failed.");
				}
			},
		};
	} catch (error) {
		shuttingDown = true;
		startupStructuredOwners?.fenceLaunches();
		startupCodeNavigation?.fenceLaunches();
		const cleanup = (async () => {
			const failures: unknown[] = [];
			try {
				deps.projectRegistry.stopMaintenance();
				deps.projectRegistry.setProjectRemovalPreparationHandler(null);
			} catch (cleanupError) {
				failures.push(cleanupError);
			}
			const prepared = await Promise.allSettled(
				startupPreparation.map((prepare) => Promise.resolve().then(prepare)),
			);
			failures.push(...prepared.filter((result) => result.status === "rejected").map((result) => result.reason));
			await waitForPendingAgentAvailabilityProbes();
			try {
				deps.beforeProcessSnapshot?.();
			} catch (cleanupError) {
				failures.push(cleanupError);
			}
			const managers = deps.projectRegistry.listManagedProjects().map(({ terminalManager }) => terminalManager);
			for (const manager of managers) {
				try {
					manager.stopReconciliation();
				} catch (cleanupError) {
					failures.push(cleanupError);
				}
			}
			let sessionsPrepared = false;
			const prepareStartupSessions = () => {
				if (sessionsPrepared) return;
				sessionsPrepared = true;
				for (const manager of managers) {
					try {
						manager.markInterruptedAndStopAll({ signalProcesses: false });
					} catch (cleanupError) {
						failures.push(cleanupError);
					}
				}
			};
			try {
				const stopped = await stopRuntimeOwnedProcessTrees({
					getRootPids: () => [
						...managers.flatMap((manager) => manager.getOwnedProcessRootPids()),
						...(startupStructuredOwners?.getOwnedProcessRootPids() ?? []),
					],
					getRootVerifiers: () => managers.flatMap((manager) => manager.getOwnedProcessRootVerifiers()),
					getRetainedEvidence: () => managers.flatMap((manager) => manager.getRetainedProcessTreeEvidence()),
					hasPendingLaunches: () =>
						(startupStructuredOwners?.hasPendingLaunches() ?? false) ||
						managers.some((manager) => manager.hasPendingOwnedProcessLaunches()),
					includeRuntimeChildren: true,
					stopSessions: prepareStartupSessions,
				});
				startupProcessesConfirmed = stopped.status === "stopped";
				if (!startupProcessesConfirmed)
					failures.push(new Error("Startup-owned process shutdown remained unconfirmed."));
			} catch (cleanupError) {
				failures.push(cleanupError);
			} finally {
				prepareStartupSessions();
			}
			for (const dispose of startupCleanup.reverse()) {
				try {
					await dispose();
				} catch (cleanupError) {
					failures.push(cleanupError);
				}
			}
			try {
				await deps.projectRegistry.waitForMaintenance?.();
			} catch (cleanupError) {
				failures.push(cleanupError);
			}
			return failures;
		})();
		let timeout: NodeJS.Timeout | undefined;
		const failures = await Promise.race([
			cleanup,
			new Promise<unknown[]>((resolve) => {
				timeout = setTimeout(
					() => resolve([new Error("Runtime startup cleanup deadline exceeded.")]),
					process.platform === "win32" ? WINDOWS_SHUTDOWN_LIMIT_MS : 7_000,
				);
			}),
		]).catch((cleanupError: unknown) => [cleanupError]);
		if (timeout) clearTimeout(timeout);
		if (failures.length > 0) {
			throw new RuntimeStartupCleanupError(
				{
					status: "incomplete",
					safeToExit: false,
					safeToReleaseOwnership: false,
					reasons: ["quiescence_failed"],
				},
				new AggregateError([error, ...failures], "Runtime startup and cleanup failed."),
			);
		}
		throw error;
	}
}
