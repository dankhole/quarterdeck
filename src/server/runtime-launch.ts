import type { DesktopReadyMessage, DesktopStartupMessage } from "../core/api/desktop-runtime-protocol.js";
import { QUARTERDECK_RUNTIME_PROTOCOL_VERSION } from "../core/api/runtime-protocol.js";
import type { RuntimeShutdownOutcome } from "../core/api/runtime-shutdown.js";
import {
	createRuntimeCapabilities,
	getQuarterdeckRuntimeHost,
	getQuarterdeckRuntimePort,
	type RuntimeCapabilities,
} from "../core/index.js";
import { installRuntimeProcessLaunchAdmission } from "../core/runtime-process-launch-admission.js";
import { getRuntimeHomePath, isUnderWorktreesHome } from "../state/project-state.js";
import { installRuntimeWriteAdmission, waitForRuntimeWriteQuiescence } from "../state/runtime-write-admission.js";
import { cleanupAbandonedPiPromptFiles } from "../terminal/pi-prompt-storage.js";
import { deferredTaskWorkspaceDeletes } from "../workdir/task-worktree-deferred-delete.js";
import { createDesktopRuntimeHostEffects, type DesktopHostEffectRequest } from "./desktop-runtime-host-effects.js";
import { type RuntimeHandle, startRuntime } from "./runtime-bootstrap.js";
import { RuntimeClientAccess } from "./runtime-client-access.js";
import {
	enrollDesktopClient,
	openOwnerProject,
	revokeDesktopClient,
	verifyRuntimeOwner,
	waitForReadyRuntimeOwner,
} from "./runtime-owner-client.js";
import { acquireRuntimeOwnership } from "./runtime-ownership.js";
import { assertRuntimeRecoveryAdmission } from "./runtime-recovery-admission.js";
import { RuntimeStartupCleanupError } from "./runtime-startup-cleanup.js";
import { hasGitRepository } from "./runtime-startup-paths.js";

export interface RuntimeLaunchOptions {
	quarterdeckVersion: string;
	nativeUiAvailable: boolean;
	hostSimulationConfigPath: string | null;
	skipShutdownCleanup: boolean;
	desktopStartup: DesktopStartupMessage | null;
	desktopRequestHostEffect?: DesktopHostEffectRequest;
}

export interface AdmittedRuntimeLaunch {
	kind: "owned" | "attached";
	runtime: RuntimeHandle | null;
	url: string;
	capabilities: RuntimeCapabilities;
	ready: Omit<DesktopReadyMessage, "type" | "protocolVersion" | "startupId">;
	/** A resolved full completion also proves writes are fenced and drained, even when cleanup is incomplete. */
	shutdown: (waitForCompletion?: boolean) => Promise<RuntimeShutdownOutcome>;
}

const CLEAN_SHUTDOWN: RuntimeShutdownOutcome = { status: "clean", safeToExit: true, safeToReleaseOwnership: true };

/** The only ordinary CLI/desktop launch path that can create a writable runtime. */
export async function startAdmittedRuntime(options: RuntimeLaunchOptions): Promise<AdmittedRuntimeLaunch> {
	let ownershipLost = false;
	let stopOnLoss: (() => Promise<RuntimeShutdownOutcome>) | null = null;
	const capabilities = createRuntimeCapabilities(
		options.hostSimulationConfigPath ? "simulated" : options.nativeUiAvailable ? "native" : "unavailable",
	);
	const admission = await acquireRuntimeOwnership({
		stateHome: getRuntimeHomePath(),
		quarterdeckVersion: options.quarterdeckVersion,
		capabilities: {
			transportVersion: 1,
			desktopProxy: true,
			desktopBridgeVersion: 1,
		},
		onOwnershipLost: () => {
			ownershipLost = true;
			void stopOnLoss?.().then(
				() => {
					process.exitCode = 1;
				},
				() => {
					process.exitCode = 1;
				},
			);
		},
	});
	if (admission.kind === "occupied") {
		process.env.QUARTERDECK_STATE_HOME = admission.owner.claim.canonicalStateHome;
		const descriptor = await waitForReadyRuntimeOwner(admission.owner);
		const origin = await verifyRuntimeOwner(descriptor, options.desktopStartup !== null);
		let path = "/";
		if (
			(!options.desktopStartup || options.hostSimulationConfigPath) &&
			!isUnderWorktreesHome(process.cwd()) &&
			(await hasGitRepository(process.cwd()))
		) {
			path = `/${encodeURIComponent(await openOwnerProject(descriptor, process.cwd()))}`;
		}
		if (options.desktopStartup) await enrollDesktopClient(descriptor, options.desktopStartup.clientToken);
		let detach: Promise<RuntimeShutdownOutcome> | null = null;
		return {
			kind: "attached",
			runtime: null,
			url: `${origin}${path}`,
			capabilities,
			ready: {
				runtimeOrigin: origin,
				runtimeGeneration: descriptor.generation,
				instanceId: descriptor.generation,
				diagnosticInstanceId: null,
				browserProtocolVersion: descriptor.runtimeProtocolVersion,
				packageVersion: descriptor.quarterdeckVersion,
				desktopBridgeVersion: 1,
				desktopTransportVersion: 1,
				ownership: "attached",
			},
			shutdown: () => {
				detach ??= (async () => {
					if (options.desktopStartup) {
						// Detachment must not stop the independently owned runtime. A
						// failed revocation cannot keep an otherwise resource-free relay alive.
						await revokeDesktopClient(descriptor, options.desktopStartup.clientToken).catch(() => undefined);
					}
					return CLEAN_SHUTDOWN;
				})();
				return detach;
			},
		};
	}

	const { lease } = admission;
	let processLaunchesAllowed = true;
	let writesAllowed = true;
	process.env.QUARTERDECK_STATE_HOME = lease.canonicalStateHome;
	installRuntimeWriteAdmission({
		canonicalStateHome: lease.canonicalStateHome,
		isCurrent: () => writesAllowed && lease.isCurrent(),
	});
	installRuntimeProcessLaunchAdmission({
		beforeSpawn: () => {
			if (!processLaunchesAllowed) throw new Error("Runtime process launches have stopped.");
			lease.assertCurrent();
			lease.markProcessCustodyDirty();
		},
	});
	const access = new RuntimeClientAccess({ generation: lease.generation, management: lease });
	if (options.desktopStartup) access.registerDesktopClient(options.desktopStartup.clientToken);
	const fenceAndDrain = async () => {
		processLaunchesAllowed = false;
		writesAllowed = false;
		deferredTaskWorkspaceDeletes.abort();
		await deferredTaskWorkspaceDeletes.whenIdle();
		await waitForRuntimeWriteQuiescence(lease.canonicalStateHome);
	};
	// Partial construction cannot prove safe release. Once the handle exists,
	// even failed readiness publication goes through the ordinary lifetime owner.
	const running = await startRuntime({
		admittedProcess: lease.getClaim().process,
		quarterdeckVersion: options.quarterdeckVersion,
		capabilities,
		simulationConfigPath: options.hostSimulationConfigPath,
		clientAccess: access,
		listenPort: options.desktopStartup ? 0 : undefined,
		registerCwdProject: !options.desktopStartup || options.hostSimulationConfigPath !== null,
		hostIntegrationOverrides:
			options.desktopStartup && !options.hostSimulationConfigPath && options.desktopRequestHostEffect
				? createDesktopRuntimeHostEffects(options.desktopRequestHostEffect, lease.generation)
				: undefined,
		ownershipCurrent: () => !ownershipLost && lease.isCurrent(),
		persistenceAllowed: () => writesAllowed && !ownershipLost && lease.isCurrent(),
		beforeProcessSnapshot: () => {
			// Already admitted producers may need children while draining. Once
			// drained, no new child may escape the authoritative shutdown snapshot.
			processLaunchesAllowed = false;
		},
		beforeStartup: async () => lease.assertCurrent(),
		beforeRecovery: async () => {
			await assertRuntimeRecoveryAdmission({
				stateHome: lease.canonicalStateHome,
				currentGeneration: lease.generation,
				bootIdentity: lease.bootIdentity,
			});
			lease.assertCurrent();
			await cleanupAbandonedPiPromptFiles(lease.canonicalStateHome);
		},
	}).catch(async (error: unknown) => {
		access.clear();
		if (error instanceof RuntimeStartupCleanupError && error.completion) {
			// Report the deadline now. The CLI joins this same cleanup before exit;
			// final session writes still need the lease until then.
			const completion = error.completion.finally(fenceAndDrain);
			void completion.catch(() => undefined);
			throw new RuntimeStartupCleanupError(error.shutdownOutcome, error.cause, completion);
		}
		await fenceAndDrain();
		throw error;
	});
	let ready = false;
	let shutdownPromise: ReturnType<RuntimeHandle["shutdown"]> | null = null;
	let finalOutcome: RuntimeShutdownOutcome | null = null;
	let releaseOnly: RuntimeShutdownOutcome | null = null;
	const publishRelease = async (result: RuntimeShutdownOutcome): Promise<RuntimeShutdownOutcome> => {
		// Cleanup and write drainage have completed. Only the lease may validate
		// and publish a retry; never restart persistence or revive admission.
		releaseOnly = result;
		try {
			await lease.release();
		} catch {
			return {
				status: "incomplete",
				safeToExit: false,
				safeToReleaseOwnership: false,
				reasons: [ownershipLost ? "ownership_lost" : "persistence_failed"],
			};
		}
		finalOutcome = result;
		return result;
	};
	const finish = async (result: RuntimeShutdownOutcome): Promise<RuntimeShutdownOutcome> => {
		// Settled incomplete shutdown must be safe for parent disconnect too:
		// fence future mutations and drain admitted filesystem work independently
		// of process cleanup success. Retries never reopen this admission.
		await fenceAndDrain();
		if (ownershipLost || !lease.isCurrent()) {
			return { status: "incomplete", safeToExit: false, safeToReleaseOwnership: false, reasons: ["ownership_lost"] };
		}
		return result.safeToReleaseOwnership ? publishRelease(result) : result;
	};
	const beginShutdown = (): ReturnType<RuntimeHandle["shutdown"]> => {
		if (!shutdownPromise) {
			// Publish the shared promise before calling lease code: discovering a
			// lost lease may synchronously re-enter this path through its callback.
			shutdownPromise = Promise.resolve()
				.then(async () => {
					if (releaseOnly) return { outcome: releaseOnly, completion: publishRelease(releaseOnly) };
					access.clear();
					if (!ownershipLost) {
						try {
							await lease.markStopping();
						} catch {
							// Descriptor publication is observation, not cleanup authority.
							// I/O failure or lease loss must still drain the runtime.
							running.diagnostics.recordEvent(
								"runtime.ownership_stopping_publication_failed",
								{},
								{},
								{ level: "warn", essential: true },
							);
						}
					}
					const result = await running.shutdown({
						skipSessionCleanup: ready && options.skipShutdownCleanup,
						persistenceAllowed: !ownershipLost,
					});
					return { outcome: result.outcome, completion: result.completion.then(finish) };
				})
				.then((result) => {
					const completion = result.completion.finally(() => {
						// A bounded deadline is still in flight; only settled failures
						// may start another attempt against the same process owner.
						if (!finalOutcome) shutdownPromise = null;
					});
					void completion.catch(() => undefined);
					return { outcome: result.outcome, completion };
				})
				.catch((error: unknown) => {
					shutdownPromise = null;
					throw error;
				});
		}
		return shutdownPromise;
	};
	const shutdown = async (waitForCompletion = false): Promise<RuntimeShutdownOutcome> => {
		if (finalOutcome) return finalOutcome;
		const result = await beginShutdown();
		if (result.outcome.safeToExit || waitForCompletion) return await result.completion;
		return finalOutcome ?? result.outcome;
	};
	let url: URL;
	try {
		url = new URL(running.url);
		await lease.markReady({ host: getQuarterdeckRuntimeHost(), port: getQuarterdeckRuntimePort() });
		if (ownershipLost) throw new Error("Runtime ownership was lost during startup.");
		ready = true;
	} catch (error) {
		// Listening did not establish readiness. Preserve the startup failure
		// before normal rollback closes the recorder.
		await running.diagnostics.markFailed(error, "startup").catch(() => undefined);
		const rollbackFailure = async (cleanupError: unknown): Promise<never> => {
			await fenceAndDrain();
			await running.diagnostics.close().catch(() => undefined);
			throw new RuntimeStartupCleanupError(
				{ status: "incomplete", safeToExit: false, safeToReleaseOwnership: false, reasons: ["quiescence_failed"] },
				new AggregateError([error, cleanupError], "Runtime startup and rollback failed."),
			);
		};
		const rollback = await beginShutdown().catch(rollbackFailure);
		const settled = rollback.completion.catch(rollbackFailure);
		if (rollback.outcome.status === "incomplete" && rollback.outcome.reasons.includes("deadline")) {
			// Notify the parent now; the CLI still joins this exact finalizer, which
			// can release only on a later confirmed clean completion.
			const completion = settled.then(async (result) => {
				if (!result.safeToReleaseOwnership) await running.diagnostics.close().catch(() => undefined);
				return { reasons: result.status === "incomplete" ? result.reasons : [], failures: [] };
			});
			void completion.catch(() => undefined);
			throw new RuntimeStartupCleanupError(rollback.outcome, error, completion);
		}
		const outcome = await settled;
		if (!outcome.safeToReleaseOwnership) {
			await running.diagnostics.close().catch(() => undefined);
			throw new RuntimeStartupCleanupError(outcome, error);
		}
		throw error;
	}
	stopOnLoss = () => shutdown(true);
	return {
		kind: "owned",
		runtime: running,
		url: running.url,
		capabilities,
		ready: {
			runtimeOrigin: url.origin,
			runtimeGeneration: lease.generation,
			instanceId: lease.generation,
			diagnosticInstanceId: running.diagnostics.runtimeInstanceId,
			browserProtocolVersion: QUARTERDECK_RUNTIME_PROTOCOL_VERSION,
			packageVersion: options.quarterdeckVersion,
			desktopBridgeVersion: 1,
			desktopTransportVersion: 1,
			ownership: "owned",
		},
		shutdown,
	};
}
