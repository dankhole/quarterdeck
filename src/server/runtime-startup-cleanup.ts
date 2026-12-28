import type { RuntimeShutdownIncompleteReason, RuntimeShutdownOutcome } from "../core";
import { WINDOWS_SHUTDOWN_LIMIT_MS } from "../core/windows-process-timing.js";
import { type RuntimeShutdownCoordinatorDependencies, shutdownRuntimeServer } from "./shutdown-coordinator";

/** Late evidence from the same attempt, never authority to release a partially built runtime. */
export interface RuntimeStartupCleanupReport {
	readonly reasons: readonly RuntimeShutdownIncompleteReason[];
	readonly failures: readonly unknown[];
}

/** A failed startup cannot authorize another writer while owned cleanup is unconfirmed. */
export class RuntimeStartupCleanupError extends Error {
	constructor(
		readonly shutdownOutcome: RuntimeShutdownOutcome,
		cause: unknown,
		readonly completion?: Promise<RuntimeStartupCleanupReport>,
	) {
		super("Runtime startup failed and its owned resources could not be cleanly stopped.", { cause });
		this.name = "RuntimeStartupCleanupError";
	}
}

/** Report the startup failure at the existing deadline, without abandoning or restarting rollback. */
export async function rollbackRuntimeStartup(
	error: unknown,
	deps: RuntimeShutdownCoordinatorDependencies,
): Promise<never> {
	const failures: unknown[] = [];
	const { outcome, completion } = await shutdownRuntimeServer({
		...deps,
		cleanupTimeoutMs: process.platform === "win32" ? WINDOWS_SHUTDOWN_LIMIT_MS : undefined,
		onCleanupError: (failure) => failures.push(failure),
	}).catch((failure: unknown) => {
		throw new RuntimeStartupCleanupError(
			{ status: "incomplete", safeToExit: false, safeToReleaseOwnership: false, reasons: ["quiescence_failed"] },
			new AggregateError([error, ...failures, failure], "Runtime startup and cleanup failed."),
		);
	});
	if (outcome.status === "clean") throw error;
	throw new RuntimeStartupCleanupError(
		outcome,
		failures.length ? new AggregateError([error, ...failures], "Runtime startup and cleanup failed.") : error,
		completion.then(
			(settled) => ({ reasons: settled.status === "incomplete" ? settled.reasons : [], failures }),
			(failure: unknown): RuntimeStartupCleanupReport => ({
				reasons: ["quiescence_failed"],
				failures: [...failures, failure],
			}),
		),
	);
}
