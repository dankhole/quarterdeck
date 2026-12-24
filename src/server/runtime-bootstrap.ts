import {
	loadGlobalRuntimeConfig,
	loadRuntimeConfig,
	migrateLegacyProjectConfig,
	setAgentAvailabilityDiagnosticSink,
	waitForPendingAgentAvailabilityProbes,
} from "../config";
import {
	getQuarterdeckRuntimeHost,
	getQuarterdeckRuntimePort,
	type IRuntimeHostIntegrations,
	normalizeDiagnosticErrorClass,
	type RuntimeCapabilities,
	type RuntimeShutdownOutcome,
	setRuntimeDiagnosticLogSink,
} from "../core";
import { setLogLevel } from "../core/runtime-logger";
import { createRuntimeDiagnostics, type RuntimeDiagnostics } from "../diagnostics/runtime-diagnostics";
import { cleanupGlobalStaleLockArtifacts, cleanupProjectStaleLockArtifacts } from "../fs/lock-cleanup";
import { createHookTransitionOutboxReplayer, loadPendingHookTransitions } from "../hook-transition-outbox";
import { probeGitRepository } from "../projects/git-repository-probe";
import { resolveProjectInputPath } from "../projects/project-path";
import { listProjectIndexEntries, ProjectBoardCommandService, pruneProjectSessionsForBoard } from "../state";
import { readProjectRelocationJournal } from "../state/project-relocation-journal";
import {
	createBackup,
	listBackups,
	startPeriodicBackups,
	stopPeriodicBackups,
	waitForPendingBackups,
} from "../state/state-backup";
import type { TerminalSessionManager } from "../terminal";
import {
	inspectPtyRuntimeHealth,
	PTY_RUNTIME_REMEDIATION,
	PtyRuntimeDependencyError,
} from "../terminal/pty-runtime-health";
import { createHooksApi } from "../trpc/hooks-api";
import { getGitProcessLimiterSnapshot } from "../workdir/git-utils";
import { deferredTaskWorkspaceDeletes } from "../workdir/task-worktree-deferred-delete";
import { createRuntimeOwnedProcessShutdown } from "./owned-process-shutdown";
import {
	createCoalescingGitRepositoryProbe,
	ProjectGitValidationDiagnostics,
} from "./project-git-validation-diagnostics";
import {
	collectProjectWorktreeTaskIdsForRemoval,
	createProjectRegistry,
	type ProjectRegistry,
} from "./project-registry";
import { ProjectStatePublicationScheduler } from "./project-state-publication-scheduler";
import type { RuntimeClientAccess } from "./runtime-client-access";
import { type CreateRuntimeHostIntegrationsOptions, createRuntimeHostIntegrations } from "./runtime-host-integrations";
import { loadRuntimeHostSimulation } from "./runtime-host-simulation";
import { createRuntimeServer } from "./runtime-server";
import { RuntimeSessionPersistence } from "./runtime-session-persistence";
import { RuntimeStartupCleanupError } from "./runtime-startup-cleanup";
import { assertPathIsDirectory, pathIsDirectory } from "./runtime-startup-paths";
import { createRuntimeStateHub, type RuntimeStateHub } from "./runtime-state-hub";
import { resolveInteractiveShellCommand } from "./shell";
import {
	type RuntimeFinalizedPersistenceFailure,
	type RuntimeShutdownCoordinatorDependencies,
	shutdownRuntimeServer,
} from "./shutdown-coordinator";

export { RuntimeStartupCleanupError } from "./runtime-startup-cleanup";

/** Runtime lifecycle composition shared by process entry points; no resources start at import time. */
export interface RuntimeBootstrapOptions {
	capabilities: RuntimeCapabilities;
	simulationConfigPath?: string | null;
	quarterdeckVersion: string;
	/** Zero asks the OS to bind an available port; omitted retains the configured CLI port. */
	listenPort?: number;
	cwd?: string;
	registerCwdProject?: boolean;
	hostIntegrationOverrides?: Pick<
		CreateRuntimeHostIntegrationsOptions,
		"pickDirectory" | "openTarget" | "openProject"
	>;
	warn?: (message: string) => void;
	persistenceAllowed?: () => boolean;
	clientAccess?: RuntimeClientAccess;
	stopOwnedProcesses?: RuntimeShutdownCoordinatorDependencies["stopOwnedProcesses"];
	beforeProcessSnapshot?: () => void;
	/** Lifetime admission must finish before diagnostics or state cleanup writes anything. */
	beforeStartup?: () => Promise<void>;
	/** Inspect or retire verified prior-owned processes before startup cleanup changes their evidence. */
	beforeRecovery?: () => Promise<void>;
	/** Called only once createRuntimeServer has bound its listener. */
	onReady?: (runtime: RuntimeHandle) => void | Promise<void>;
}

export interface RuntimeHandle {
	url: string;
	getQuitSummary: () => { liveProcessCount: number; pendingLaunches: boolean };
	hostIntegrations: Pick<IRuntimeHostIntegrations, "openExternalUrl">;
	diagnostics: RuntimeDiagnostics;
	close: () => Promise<void>;
	/** Forward the coordinator's outcome; resolution alone is not proof of full quiescence. */
	shutdown: (options?: {
		skipSessionCleanup?: boolean;
		persistenceAllowed?: boolean;
	}) => ReturnType<typeof shutdownRuntimeServer>;
}

interface RuntimeBootstrapResources {
	projectRegistry?: ProjectRegistry;
	runtimeHub?: RuntimeStateHub;
	runtimeSessionPersistence?: RuntimeSessionPersistence;
	projectStatePublications?: ProjectStatePublicationScheduler;
}

async function runRuntimeStartupCleanup(warn: (message: string) => void): Promise<void> {
	// Phase 1: Clean stale lock artifacts from ~/.quarterdeck/ (before registry load).
	await cleanupGlobalStaleLockArtifacts(warn);

	// Workspaces staged by an earlier permanent delete finish deleting in the background.
	await deferredTaskWorkspaceDeletes.scheduleLeftovers().catch((error: unknown) => {
		warn(
			`Could not resume deleting staged task workspaces: ${error instanceof Error ? error.message : String(error)}`,
		);
	});

	// Phase 2: Clean stale lock artifacts from per-project directories.
	// Read the project index (now safe after phase 1 cleaned its lock files)
	// to discover project repo paths, then clean their .git/ dirs.
	try {
		const indexEntries = await listProjectIndexEntries();
		const projectPaths = indexEntries.map((entry) => entry.repoPath);
		if (projectPaths.length > 0) {
			await cleanupProjectStaleLockArtifacts(projectPaths, warn);
		}
		if (indexEntries.length > 0) {
			const migrated = await migrateLegacyProjectConfig(indexEntries);
			if (migrated > 0) {
				warn(`Migrated project config for ${migrated} project(s) from repo .quarterdeck/ to state home.`);
			}
		}
		for (const entry of indexEntries) {
			try {
				const result = await pruneProjectSessionsForBoard(entry.repoPath);
				if (result.prunedCount > 0) {
					const plural = result.prunedCount === 1 ? "summary" : "summaries";
					const backupText = result.backupPath ? ` Backup: ${result.backupPath}` : "";
					warn(
						`Pruned ${result.prunedCount} orphan session ${plural} from ${entry.projectId} sessions.json.${backupText}`,
					);
				}
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				warn(`Could not prune orphan sessions for ${entry.projectId}: ${message}`);
			}
		}
	} catch {
		// Project index may not exist yet on first run — safe to skip.
	}
}

async function createRuntimeBootstrapState(
	warn: (message: string) => void,
	startupAgentCleanup: Promise<void>,
	diagnostics: RuntimeDiagnostics,
	cwd: string,
	registerCwdProject: boolean,
	resources: RuntimeBootstrapResources,
) {
	let runtimeStateHub: RuntimeStateHub | undefined;
	let sessionPersistence: RuntimeSessionPersistence | undefined;
	let registryForCallbacks: ProjectRegistry | undefined;
	// Every projects broadcast re-probes every project, so this coalesces repeat probe failures per project instead of recording one event per broadcast.
	const gitValidationDiagnostics = new ProjectGitValidationDiagnostics(diagnostics);
	const projectRegistry = await createProjectRegistry({
		cwd,
		registerCwdProject,
		loadGlobalRuntimeConfig,
		loadRuntimeConfig,
		probeGitRepository: createCoalescingGitRepositoryProbe(gitValidationDiagnostics, diagnostics, probeGitRepository),
		onProjectAvailabilityChanged: () => {
			void runtimeStateHub?.broadcastRuntimeProjectsUpdated(registryForCallbacks?.getActiveProjectId() ?? null);
		},
		onDeferredProjectSummaryReady: () => {
			void runtimeStateHub?.broadcastRuntimeProjectsUpdated(registryForCallbacks?.getActiveProjectId() ?? null);
		},
		pathIsDirectory,
		diagnostics,
		waitForStartupAgentCleanup: async () => await startupAgentCleanup,
		onTerminalManagerReady: (projectId, manager) => {
			sessionPersistence?.trackTerminalManager(projectId, manager);
			runtimeStateHub?.trackTerminalManager(projectId, manager);
		},
	});
	resources.projectRegistry = projectRegistry;
	registryForCallbacks = projectRegistry;
	const activeConfig = projectRegistry.getActiveRuntimeConfig();
	setLogLevel(activeConfig.logLevel as "debug" | "info" | "warn" | "error");
	diagnostics.registerSnapshotProvider({
		name: "backups",
		capture: async () => {
			const backups = await listBackups();
			const latest = backups[0]?.manifest ?? null;
			return {
				count: backups.length,
				latest: latest
					? {
							timestamp: latest.timestamp,
							trigger: latest.trigger,
							projectCount: latest.projectIds.length,
						}
					: null,
			};
		},
	});
	diagnostics.registerSnapshotProvider({
		name: "project_git_validation",
		capture: (scope) => gitValidationDiagnostics.getSnapshot(scope),
	});

	diagnostics.registerSnapshotProvider({
		name: "git_processes",
		capture: () => getGitProcessLimiterSnapshot(),
	});

	// Phase 4: State backup — snapshot before any mutations, then start periodic timer.
	createBackup({ trigger: "startup" })
		.then((path) => {
			if (path) {
				diagnostics.recordEvent("backup.startup_created", {}, {}, { essential: true });
				console.log(`[quarterdeck] Startup backup created: ${path}`);
			}
		})
		.catch((error: unknown) => {
			diagnostics.recordEvent(
				"backup.startup_failed",
				{ errorClass: error instanceof Error ? normalizeDiagnosticErrorClass(error.name) : "UnknownError" },
				{},
				{ level: "warn", essential: true },
			);
		});
	startPeriodicBackups(activeConfig.backupIntervalMinutes);
	let projectStatePublications: ProjectStatePublicationScheduler | undefined;
	const boardCommands = new ProjectBoardCommandService({
		getAuthoritativeSessions: async ({ projectId, projectPath }) => {
			// Final persistence reads the owned store after tracking is fenced. Ensuring
			// an existing manager would notify readiness and try to register its writer again.
			const manager =
				projectRegistry.getTerminalManagerForProject(projectId) ??
				(await projectRegistry.ensureTerminalManagerForProject(projectId, projectPath));
			return Object.fromEntries(manager.store.listSummaries().map((summary) => [summary.taskId, summary]));
		},
		// Returns at once: enrichment and broadcast run in the per-project scheduler,
		// never on the committing caller's path.
		publishAuthoritativeState: ({ projectId }, result) => {
			projectStatePublications?.schedule(projectId, result.state);
		},
	});
	sessionPersistence = new RuntimeSessionPersistence({ projectRegistry, boardCommands });
	const runtimeSessionPersistence = sessionPersistence;
	resources.runtimeSessionPersistence = runtimeSessionPersistence;
	runtimeStateHub = createRuntimeStateHub({
		projectRegistry,
		boardCommands,
		diagnostics,
	});
	const runtimeHub = runtimeStateHub;
	resources.runtimeHub = runtimeHub;
	projectStatePublications = new ProjectStatePublicationScheduler({
		prepare: (projectId, state) => projectRegistry.prepareProjectStatePublication(projectId, state),
		publish: (projectId, state) => runtimeHub.broadcastRuntimeProjectStateSnapshot(projectId, state),
		onPublicationDropped: (projectId, reason) => {
			if (reason !== "retries_exhausted") return;
			diagnostics.recordEvent(
				"project.state_publication_dropped",
				{ reason },
				{ projectId },
				{ level: "warn", essential: true },
			);
		},
	});
	const publicationScheduler = projectStatePublications;
	resources.projectStatePublications = publicationScheduler;
	for (const { projectId, terminalManager } of projectRegistry.listManagedProjects()) {
		runtimeSessionPersistence.trackTerminalManager(projectId, terminalManager);
		runtimeHub.trackTerminalManager(projectId, terminalManager);
	}
	const initializeProjectsForStartup = async (): Promise<void> => {
		await projectRegistry.initializeIndexedProjectsForStartup({
			beforeRecovery: async () => {
				// Admission inspected prior-owned processes before cleanup. Await its
				// completion before the final outbox snapshot and session recovery.
				await startupAgentCleanup;
				const startupHooksApi = createHooksApi({
					projects: projectRegistry,
					terminals: projectRegistry,
					persistSessionState: runtimeSessionPersistence.persistRuntimeSessions,
					awaitSessionStateDurable: runtimeSessionPersistence.awaitRuntimeSessionsDurable,
					diagnostics,
				});
				const startupOutboxReplayer = createHookTransitionOutboxReplayer({
					// Live hook ingest is fenced by a pending relocation journal; hold the
					// same records here so they stay pending and keep their tasks' recovery held.
					ingest: async (request) =>
						(await readProjectRelocationJournal(request.projectId))
							? { ok: false, error: "Project folder relocation is awaiting recovery." }
							: await startupHooksApi.ingest(request),
				});
				try {
					// The previous runtime is gone, so no live CLI attempt can still own a record.
					await startupOutboxReplayer.replayOnce();
					const pending = await loadPendingHookTransitions();
					const blockedTasks = Array.from(
						new Map(
							pending.map(({ request }) => [
								JSON.stringify([request.projectId, request.taskId]),
								{ projectId: request.projectId, taskId: request.taskId },
							]),
						).values(),
					);
					if (blockedTasks.length > 0) {
						warn(
							`Held automatic recovery for ${blockedTasks.length} task(s) with deferred provider hooks; their persisted Interrupted state is being retained.`,
						);
					}
					return { blockAllRecovery: false, blockedTasks };
				} catch (error) {
					warn(
						`Could not inspect persisted provider hooks before session recovery; automatic recovery is being held: ${
							error instanceof Error ? error.message : String(error)
						}`,
					);
					return { blockAllRecovery: true, blockedTasks: [] };
				} finally {
					await startupOutboxReplayer.close();
				}
			},
		});
	};

	const disposeTrackedProject = async (
		projectId: string,
		options?: {
			stopTerminalSessions?: boolean;
		},
	): Promise<{ terminalManager: TerminalSessionManager | null; projectPath: string | null }> => {
		// Fence publication before the final persistence flush so no scheduled run
		// observes (or touches the index of) a project that is being removed.
		const publicationsDrained = publicationScheduler.drainProject(projectId);
		const disposed = projectRegistry.disposeProject(projectId, {
			stopTerminalSessions: options?.stopTerminalSessions,
		});
		gitValidationDiagnostics.disposeProject(projectId);
		try {
			await Promise.all([
				publicationsDrained,
				runtimeSessionPersistence.disposeProject(projectId),
				runtimeHub.disposeProject(projectId),
			]);
		} finally {
			publicationScheduler.releaseProject(projectId);
		}
		return disposed;
	};

	return {
		projectRegistry,
		runtimeHub,
		runtimeSessionPersistence,
		boardCommands,
		projectStatePublications: publicationScheduler,
		initializeProjectsForStartup,
		diagnostics,
		disposeTrackedProject,
		warn,
		stopPeriodicBackups: () => {
			stopPeriodicBackups();
		},
	};
}

function ownedProcessShutdown(
	projectRegistry: ProjectRegistry,
	hasAdditionalPendingLaunches?: () => boolean,
	diagnostics?: Pick<RuntimeDiagnostics, "recordEvent">,
): NonNullable<RuntimeBootstrapOptions["stopOwnedProcesses"]> {
	return createRuntimeOwnedProcessShutdown({
		getRootPids: () =>
			projectRegistry
				.listManagedProjects()
				.flatMap(({ terminalManager }) => terminalManager.getOwnedProcessRootPids()),
		getRetainedEvidence: () =>
			projectRegistry
				.listManagedProjects()
				.flatMap(({ terminalManager }) => terminalManager.getRetainedProcessTreeEvidence()),
		hasPendingLaunches: () =>
			(hasAdditionalPendingLaunches?.() ?? false) ||
			projectRegistry
				.listManagedProjects()
				.some(({ terminalManager }) => terminalManager.hasPendingOwnedProcessLaunches()),
		includeRuntimeChildren: true,
		onUnconfirmed: (report) =>
			diagnostics?.recordEvent(
				"runtime.shutdown_processes_unconfirmed",
				report,
				{},
				{ level: "warn", essential: true },
			),
	});
}

async function createRuntimeServerHandle(
	bootstrap: Awaited<ReturnType<typeof createRuntimeBootstrapState>>,
	hostLaunch: RuntimeBootstrapOptions,
): Promise<RuntimeHandle> {
	const simulation = hostLaunch.simulationConfigPath
		? await loadRuntimeHostSimulation(hostLaunch.simulationConfigPath)
		: null;
	const hostIntegrations = createRuntimeHostIntegrations({
		...hostLaunch.hostIntegrationOverrides,
		capabilities: hostLaunch.capabilities,
		warn: bootstrap.warn,
		simulator: simulation?.simulator,
	});
	let allowPersistence = true;
	const persistenceAllowed = () => allowPersistence && (hostLaunch.persistenceAllowed?.() ?? true);
	const runtimeServer = await createRuntimeServer({
		listenPort: hostLaunch.listenPort,
		clientAccess: hostLaunch.clientAccess,
		persistenceAllowed,
		beforeProcessSnapshot: hostLaunch.beforeProcessSnapshot,
		projectRegistry: bootstrap.projectRegistry,
		runtimeStateHub: bootstrap.runtimeHub,
		runtimeSessionPersistence: bootstrap.runtimeSessionPersistence,
		boardCommands: bootstrap.boardCommands,
		projectStatePublications: bootstrap.projectStatePublications,
		initializeProjectsForStartup: bootstrap.initializeProjectsForStartup,
		diagnostics: bootstrap.diagnostics,
		warn: bootstrap.warn,
		resolveInteractiveShellCommand,
		hostIntegrations,
		hostEventLedger: simulation?.ledger,
		resolveProjectInputPath,
		assertPathIsDirectory,
		probeGitRepository,
		disposeProject: bootstrap.disposeTrackedProject,
		collectProjectWorktreeTaskIdsForRemoval,
	});

	const close = async () => {
		try {
			await runtimeServer.close({ persistenceAllowed: persistenceAllowed() });
		} finally {
			setAgentAvailabilityDiagnosticSink(null);
			setRuntimeDiagnosticLogSink(null);
		}
	};

	const stopProcesses =
		hostLaunch.stopOwnedProcesses ??
		ownedProcessShutdown(
			bootstrap.projectRegistry,
			() => runtimeServer.getQuitSummary().pendingLaunches,
			bootstrap.diagnostics,
		);
	let shutdownPromise: ReturnType<typeof shutdownRuntimeServer> | null = null;
	let persistenceStopped = false;
	const finalizedPersistenceFailures = new Set<RuntimeFinalizedPersistenceFailure>();
	const shutdown: RuntimeHandle["shutdown"] = (options) => {
		if (options?.persistenceAllowed === false) {
			allowPersistence = false;
		}
		shutdownPromise ??= (async () => {
			bootstrap.stopPeriodicBackups();
			return await shutdownRuntimeServer({
				projectRegistry: bootstrap.projectRegistry,
				warn: bootstrap.warn,
				closeRuntimeServer: close,
				persistenceAlreadyStopped: persistenceStopped,
				finalizedPersistenceFailures: Array.from(finalizedPersistenceFailures),
				stopPersistenceForShutdown: () => {
					persistenceStopped = true;
					return runtimeServer.stopPersistenceForShutdown({ persistenceAllowed: persistenceAllowed() });
				},
				prepareForShutdown: async () => {
					const prepared = await Promise.allSettled([
						waitForPendingBackups(),
						runtimeServer.prepareForShutdown({
							skipSessionCleanup: options?.skipSessionCleanup ?? false,
							persistenceAllowed: persistenceAllowed(),
						}),
					]);
					const failures = prepared.filter((result) => result.status === "rejected");
					if (failures.length > 0) {
						throw new AggregateError(
							failures.map((result) => result.reason),
							"Runtime shutdown preparation failed.",
						);
					}
				},
				stopOwnedProcesses: async (stopSessions) => {
					const result = await stopProcesses(stopSessions);
					// Process termination has one owner. Dispose provider/LSP owners only
					// after every captured descendant is confirmed stopped.
					if (result.status === "stopped") {
						await runtimeServer.stopTaskOwnersForShutdown({
							skipSessionCleanup: options?.skipSessionCleanup ?? false,
							persistenceAllowed: persistenceAllowed(),
						});
					}
					return result;
				},
				beforeProcessSnapshot: hostLaunch.beforeProcessSnapshot,
				persistenceAllowed,
				skipSessionCleanup: options?.skipSessionCleanup ?? false,
				skipOrphanProcessCleanup: process.env.QUARTERDECK_AGENT_LAB === "1",
			});
		})().then(
			(result) => {
				void result.completion.then(
					(outcome) => {
						if (persistenceStopped && outcome.status === "incomplete") {
							for (const reason of outcome.reasons) {
								if (reason === "persistence_failed" || reason === "quiescence_failed") {
									finalizedPersistenceFailures.add(reason);
								}
							}
						}
						if (!outcome.safeToExit) shutdownPromise = null;
					},
					() => {
						if (persistenceStopped) finalizedPersistenceFailures.add("persistence_failed");
						shutdownPromise = null;
					},
				);
				return result;
			},
			(error: unknown) => {
				if (persistenceStopped) finalizedPersistenceFailures.add("persistence_failed");
				shutdownPromise = null;
				throw error;
			},
		);
		return shutdownPromise;
	};

	return {
		url: runtimeServer.url,
		getQuitSummary: runtimeServer.getQuitSummary,
		hostIntegrations,
		diagnostics: bootstrap.diagnostics,
		close,
		shutdown,
	};
}

export async function startRuntime(options: RuntimeBootstrapOptions): Promise<RuntimeHandle> {
	try {
		await options.beforeStartup?.();
	} catch (error) {
		options.clientAccess?.clear();
		throw error;
	}
	const warn = options.warn ?? ((message: string) => console.warn(`[quarterdeck] ${message}`));
	const diagnostics = await createRuntimeDiagnostics({
		host: getQuarterdeckRuntimeHost(),
		port: getQuarterdeckRuntimePort(),
		quarterdeckVersion: options.quarterdeckVersion,
		captureTier: process.env.QUARTERDECK_AGENT_LAB === "1" ? "agent-lab" : "flight",
	});
	setAgentAvailabilityDiagnosticSink((event) => {
		diagnostics.recordEvent(event.name, event.payload, {}, { level: event.level, essential: true });
	});
	setRuntimeDiagnosticLogSink(diagnostics);
	const resources: RuntimeBootstrapResources = {};
	let runtime: RuntimeHandle | undefined;
	let startupAgentCleanup: Promise<void> | undefined;
	try {
		diagnostics.registerSnapshotProvider({
			name: "terminal_runtime",
			capture: () => inspectPtyRuntimeHealth(),
		});
		const terminalRuntimeHealth = inspectPtyRuntimeHealth();
		if (!terminalRuntimeHealth.available) {
			diagnostics.recordEvent(
				"terminal.runtime_dependency_missing",
				{
					issue: terminalRuntimeHealth.issue,
					platform: terminalRuntimeHealth.platform,
					arch: terminalRuntimeHealth.arch,
				},
				{},
				{ level: "warn", essential: true },
			);
			warn(PTY_RUNTIME_REMEDIATION);
			throw new PtyRuntimeDependencyError(terminalRuntimeHealth);
		}

		// Native node-pty loading happens only when a PTY is spawned. Keep this
		// on-disk check before startup can prepare or recover any sessions.
		startupAgentCleanup = options.beforeRecovery?.() ?? Promise.resolve();
		await startupAgentCleanup;
		await runRuntimeStartupCleanup(warn);
		const bootstrap = await createRuntimeBootstrapState(
			warn,
			startupAgentCleanup,
			diagnostics,
			options.cwd ?? process.cwd(),
			options.registerCwdProject ?? true,
			resources,
		);
		runtime = await createRuntimeServerHandle(bootstrap, options);
		await options.onReady?.(runtime);
		return runtime;
	} catch (error) {
		stopPeriodicBackups();
		await startupAgentCleanup?.catch(() => undefined);
		let shutdownOutcome: RuntimeShutdownOutcome | undefined;
		try {
			if (runtime) {
				const cleanup = await runtime.shutdown();
				shutdownOutcome = await cleanup.completion;
			} else if (resources.projectRegistry) {
				const cleanup = await shutdownRuntimeServer({
					projectRegistry: resources.projectRegistry,
					warn,
					stopPersistenceForShutdown: async () => {
						const results = await Promise.allSettled([
							resources.runtimeSessionPersistence?.stopForShutdown({
								skipPersistence: options.persistenceAllowed?.() === false,
							}),
							resources.projectStatePublications?.close(),
						]);
						const failures = results.filter((result) => result.status === "rejected");
						if (failures.length > 0)
							throw new AggregateError(
								failures.map((result) => result.reason),
								"Partial runtime persistence shutdown failed.",
							);
					},
					prepareForShutdown: async () => {
						await Promise.all([waitForPendingBackups(), resources.projectRegistry?.waitForMaintenance?.()]);
						await waitForPendingAgentAvailabilityProbes();
					},
					stopOwnedProcesses:
						options.stopOwnedProcesses ?? ownedProcessShutdown(resources.projectRegistry, undefined, diagnostics),
					beforeProcessSnapshot: options.beforeProcessSnapshot,
					persistenceAllowed: options.persistenceAllowed,
					closeRuntimeServer: async () => {
						const closed = await Promise.allSettled([
							resources.projectStatePublications?.close(),
							resources.runtimeHub?.close(),
						]);
						const failures = closed.filter((result) => result.status === "rejected");
						if (failures.length > 0) {
							throw new AggregateError(
								failures.map((result) => result.reason),
								"Partial runtime cleanup failed.",
							);
						}
					},
				});
				shutdownOutcome = await cleanup.completion;
			} else {
				await waitForPendingBackups();
				await waitForPendingAgentAvailabilityProbes();
				options.beforeProcessSnapshot?.();
			}
		} catch {
			shutdownOutcome = {
				status: "incomplete",
				safeToExit: false,
				safeToReleaseOwnership: false,
				reasons: ["quiescence_failed"],
			};
		}
		setAgentAvailabilityDiagnosticSink(null);
		setRuntimeDiagnosticLogSink(null);
		options.clientAccess?.clear();
		await diagnostics.fail(error).catch(() => undefined);
		if (error instanceof RuntimeStartupCleanupError) throw error;
		if (shutdownOutcome?.status === "incomplete") throw new RuntimeStartupCleanupError(shutdownOutcome, error);
		throw error;
	}
}
