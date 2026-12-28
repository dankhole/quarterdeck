import {
	pruneOrphanSessionsForPersist,
	type RuntimeOwnedProcessShutdownOutcome,
	type RuntimeProjectStateResponse,
	type RuntimeShutdownIncompleteReason,
	type RuntimeShutdownOutcome,
	type RuntimeTaskSessionReviewReason,
	type RuntimeTaskSessionSummary,
} from "../core";
import { sessionSummaryMatchesTask } from "../core/api/task-indicators";
import { listProjectIndexEntries, loadSavedProjectStateById, saveProjectSessionsById } from "../state";
import type { TerminalSessionManager } from "../terminal";
import type { ProjectRegistry } from "./project-registry";

export type RuntimeFinalizedPersistenceFailure = Extract<
	RuntimeShutdownIncompleteReason,
	"persistence_failed" | "quiescence_failed"
>;

export interface RuntimeShutdownCoordinatorDependencies {
	projectRegistry: Pick<ProjectRegistry, "listManagedProjects"> & {
		stopMaintenance?: () => void;
	};
	warn: (message: string) => void;
	closeRuntimeServer: () => Promise<void>;
	/** Only non-signalling cleanup is safe while processes remain unconfirmed. */
	closeWithoutProcessConfirmation?: () => Promise<void>;
	/** Preserve original causes for failed startup, including failures after a deadline report. */
	onCleanupError?: (error: unknown) => void;
	onPhaseTiming?: (report: { preparationMs: number; persistenceMs: number; processOnlyRetry: boolean }) => void;
	/** Fence/drain automatic writers before final projection, even after failed preparation. */
	stopPersistenceForShutdown?: () => Promise<void>;
	/** No persistence authority (direct server rollback or a retry after finalized persistence). */
	persistenceAlreadyStopped?: boolean;
	/** An already interrupted and persisted session set must not be projected twice. */
	processOnlyRetry?: boolean;
	ownershipCurrent?: () => boolean;
	/** Finalized state cannot be repaired by a later process-only cleanup attempt. */
	finalizedPersistenceFailures?: readonly RuntimeFinalizedPersistenceFailure[];
	/** Reject new mutations and drain runtime producers before the final session snapshot. */
	prepareForShutdown?: () => Promise<void>;
	/** Close process launch admission only after admitted producer drains have settled. */
	beforeProcessSnapshot?: () => void;
	/** Capture exact-owned roots, prepare lifecycle without signals, then confirm descendants stopped. */
	stopOwnedProcesses?: (stopSessions: () => void) => Promise<RuntimeOwnedProcessShutdownOutcome>;
	/** State writers must also enforce this fence at their own mutation boundary. */
	persistenceAllowed?: () => boolean;
	skipSessionCleanup?: boolean;
	cleanupTimeoutMs?: number;
}

export interface RuntimeShutdownResult {
	outcome: RuntimeShutdownOutcome;
	/**
	 * Settles only after every started write, close, and owned-process cleanup has
	 * settled. A deadline report does not cancel I/O or release the lifetime lease.
	 */
	completion: Promise<RuntimeShutdownOutcome>;
}

/**
 * Persist interrupted session state without moving cards or deleting worktrees.
 * Cards stay in their current columns so the board survives a restart. Worktrees
 * are left on disk so agent conversation history (`.claude/`, etc.) is preserved
 * and `--continue` works on resume.
 */
async function persistInterruptedSessions(
	projectId: string,
	interruptedTaskIds: string[],
	options: {
		projectState: RuntimeProjectStateResponse;
		resolveSummary?: (taskId: string) => RuntimeTaskSessionSummary | null;
	},
): Promise<void> {
	if (interruptedTaskIds.length === 0) {
		return;
	}
	const projectState = options.projectState;
	const nextSessions = {
		...projectState.sessions,
	};
	const cardsById = new Map(
		projectState.board.columns.flatMap((column) => column.cards.map((card) => [card.id, card] as const)),
	);
	for (const taskId of interruptedTaskIds) {
		const card = cardsById.get(taskId);
		if (!card) continue;
		const runtimeSummary = options.resolveSummary?.(taskId) ?? null;
		if (runtimeSummary && sessionSummaryMatchesTask(card, runtimeSummary)) {
			// The runtime store already projected process shutdown while preserving
			// Review/Needs Input/Error meaning. Persist that authoritative summary
			// verbatim instead of reclassifying it from the older disk snapshot.
			nextSessions[taskId] = runtimeSummary;
			continue;
		}
		const summary = projectState.sessions[taskId] ?? null;
		if (summary && sessionSummaryMatchesTask(card, summary) && shouldInterruptSessionOnShutdown(summary)) {
			nextSessions[taskId] = {
				...summary,
				state: "awaiting_review",
				reviewReason: "interrupted",
				pid: null,
				latestHookActivity: null,
				stalledSince: null,
				startupRecoveryRequired: true,
				updatedAt: Date.now(),
			};
		}
	}
	await saveProjectSessionsById(projectId, pruneOrphanSessionsForPersist(nextSessions, projectState.board));
}

/** Review reasons whose semantic meaning must survive shutdown unchanged. */
const TERMINAL_REVIEW_REASONS = new Set<RuntimeTaskSessionReviewReason>([
	"hook",
	"exit",
	"error",
	"attention",
	"interrupted",
	"stalled",
]);

function shouldInterruptSessionOnShutdown(summary: RuntimeTaskSessionSummary): boolean {
	if (summary.reviewReason === "interrupted") {
		// An unavailable or unhydrated project's disk state can also describe an
		// intentional Stop. A conversation ID alone is not an open-chat handoff.
		return summary.pid !== null || summary.startupRecoveryRequired === true;
	}
	if (summary.state === "running") {
		return true;
	}
	if (summary.state === "awaiting_review") {
		// Terminal review reasons are already non-resumable — don't overwrite.
		return !TERMINAL_REVIEW_REASONS.has(summary.reviewReason);
	}
	return false;
}

function collectShutdownInterruptedTaskIds(
	interruptedSummaries: RuntimeTaskSessionSummary[],
	terminalManager: TerminalSessionManager,
): string[] {
	const taskIds = new Set(interruptedSummaries.map((summary) => summary.taskId));
	for (const summary of terminalManager.store.listSummaries()) {
		if (!shouldInterruptSessionOnShutdown(summary)) {
			continue;
		}
		taskIds.add(summary.taskId);
	}
	return Array.from(taskIds);
}

/** Consider work-column cards; only actual session records can be interrupted. */
function collectWorkColumnTaskIds(projectState: RuntimeProjectStateResponse): string[] {
	const taskIds: string[] = [];
	for (const column of projectState.board.columns) {
		if (column.id === "trash") {
			continue;
		}
		for (const card of column.cards) {
			taskIds.push(card.id);
		}
	}
	return taskIds;
}

async function persistShutdownSessions(
	deps: RuntimeShutdownCoordinatorDependencies,
	managedProjects: ReturnType<ProjectRegistry["listManagedProjects"]>,
	interruptedSummaries: Map<TerminalSessionManager, RuntimeTaskSessionSummary[]>,
	recordFailure: (reason: RuntimeShutdownIncompleteReason, message: string, error: unknown) => void,
): Promise<void> {
	const interruptedByProject: Array<{
		projectId: string;
		interruptedTaskIds: string[];
		projectState: RuntimeProjectStateResponse;
		resolveSummary?: (taskId: string) => RuntimeTaskSessionSummary | null;
	}> = [];
	const managedProjectIds = new Set<string>();
	const persistenceAllowed = () => deps.persistenceAllowed?.() ?? true;

	for (const { projectId, terminalManager } of managedProjects) {
		if (!persistenceAllowed()) return;
		const interrupted = interruptedSummaries.get(terminalManager) ?? [];
		const interruptedTaskIds = new Set(collectShutdownInterruptedTaskIds(interrupted, terminalManager));
		managedProjectIds.add(projectId);
		try {
			const projectState = await loadSavedProjectStateById(projectId);
			if (!projectState) throw new Error("Saved project state is unavailable.");
			for (const taskId of collectWorkColumnTaskIds(projectState)) {
				interruptedTaskIds.add(taskId);
			}
			interruptedByProject.push({
				projectId,
				interruptedTaskIds: Array.from(interruptedTaskIds),
				projectState,
				resolveSummary: (taskId) => terminalManager.store.getSummary(taskId),
			});
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			recordFailure(
				"persistence_failed",
				`Could not load project state for ${projectId} during shutdown cleanup. ${message}`,
				error,
			);
		}
	}
	if (!persistenceAllowed()) return;
	let indexedProjects: Awaited<ReturnType<typeof listProjectIndexEntries>> = [];
	try {
		indexedProjects = await listProjectIndexEntries();
	} catch (error) {
		recordFailure(
			"persistence_failed",
			`Could not load the project index during shutdown cleanup. ${String(error)}`,
			error,
		);
	}
	for (const indexed of indexedProjects) {
		if (!persistenceAllowed()) return;
		if (managedProjectIds.has(indexed.projectId)) {
			continue;
		}
		try {
			const projectState = await loadSavedProjectStateById(indexed.projectId);
			if (!projectState) throw new Error("Saved project state is unavailable.");
			// Over-collects — tasks without a pre-existing session record are
			// silently skipped by persistInterruptedSessions's `if (summary)` guard.
			const interruptedTaskIds = collectWorkColumnTaskIds(projectState);
			if (interruptedTaskIds.length === 0) {
				continue;
			}
			interruptedByProject.push({
				projectId: indexed.projectId,
				interruptedTaskIds,
				projectState,
			});
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			recordFailure(
				"persistence_failed",
				`Could not load project state for ${indexed.projectId} during shutdown cleanup. ${message}`,
				error,
			);
		}
	}
	// allSettled retains the lifetime of sibling writes after the first failure.
	await Promise.allSettled(
		interruptedByProject.map(async (entry) => {
			if (!persistenceAllowed()) return;
			try {
				await persistInterruptedSessions(entry.projectId, entry.interruptedTaskIds, {
					projectState: entry.projectState,
					resolveSummary: entry.resolveSummary,
				});
			} catch (error) {
				recordFailure(
					"persistence_failed",
					`Could not persist interrupted sessions for ${entry.projectId}. ${String(error)}`,
					error,
				);
			}
		}),
	);
}

function shutdownOutcome(reasons: Set<RuntimeShutdownIncompleteReason>): RuntimeShutdownOutcome {
	return reasons.size === 0
		? { status: "clean", safeToExit: true, safeToReleaseOwnership: true }
		: { status: "incomplete", safeToExit: false, safeToReleaseOwnership: false, reasons: Array.from(reasons) };
}

export async function shutdownRuntimeServer(
	deps: RuntimeShutdownCoordinatorDependencies,
): Promise<RuntimeShutdownResult> {
	const reasons = new Set<RuntimeShutdownIncompleteReason>(deps.finalizedPersistenceFailures);
	const recordFailure = (reason: RuntimeShutdownIncompleteReason, message: string, error?: unknown) => {
		reasons.add(reason);
		if (error !== undefined) deps.onCleanupError?.(error);
		deps.warn(message);
	};
	const checkOwnership = () => {
		const allowed = deps.processOnlyRetry
			? (deps.ownershipCurrent?.() ?? deps.persistenceAllowed?.() ?? true)
			: (deps.persistenceAllowed?.() ?? true);
		if (!allowed) reasons.add("ownership_lost");
		return allowed;
	};
	const timeoutMs = deps.cleanupTimeoutMs ?? 7_000;
	let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
	const deadline = new Promise<RuntimeShutdownOutcome>((resolve) => {
		deadlineTimer = setTimeout(() => {
			checkOwnership();
			deps.warn(`Shutdown cleanup timed out after ${timeoutMs}ms. Ownership remains held until cleanup settles.`);
			resolve(shutdownOutcome(new Set([...reasons, "deadline"])));
		}, timeoutMs);
	});
	let managedProjects: ReturnType<ProjectRegistry["listManagedProjects"]> = [];
	const interruptedSummaries = new Map<TerminalSessionManager, RuntimeTaskSessionSummary[]>();
	const quiescence: Promise<void>[] = [];
	let sessionsStopped = false;
	const stopSessions = () => {
		if (sessionsStopped || deps.processOnlyRetry) return;
		sessionsStopped = true;
		for (const { terminalManager } of managedProjects) {
			try {
				interruptedSummaries.set(
					terminalManager,
					terminalManager.markInterruptedAndStopAll({ signalProcesses: false }),
				);
				quiescence.push(
					terminalManager.waitForShutdownQuiescence().catch((error) => {
						recordFailure(
							"quiescence_failed",
							`Managed session shutdown preparation failed. ${String(error)}`,
							error,
						);
					}),
				);
			} catch (error) {
				recordFailure(
					"quiescence_failed",
					`Could not stop managed sessions during shutdown. ${String(error)}`,
					error,
				);
			}
		}
	};
	const started = performance.now();
	let preparationMs = 0;
	let persistenceStarted: number | undefined;
	const preparation = (async () => {
		try {
			deps.projectRegistry.stopMaintenance?.();
		} catch (error) {
			recordFailure("quiescence_failed", `Could not stop runtime maintenance. ${String(error)}`, error);
		}
		try {
			await deps.prepareForShutdown?.();
		} catch (error) {
			recordFailure("quiescence_failed", `Could not prepare runtime shutdown. ${String(error)}`, error);
		}
	})();
	const ownedProcesses = (async () => {
		await preparation;
		preparationMs = Math.round(performance.now() - started);
		// A producer admitted before ingress closed may register a manager or
		// spawn a helper while draining. Snapshot the settled set, never an
		// enumeration captured concurrently with that drain.
		try {
			managedProjects = deps.projectRegistry.listManagedProjects();
			deps.beforeProcessSnapshot?.();
		} catch (error) {
			recordFailure("quiescence_failed", `Could not fence runtime process launches. ${String(error)}`, error);
		}
		// Reconciliation must not retire or replace an owner during the asynchronous
		// tree snapshot. Session interruption still belongs to the post-capture callback.
		for (const { terminalManager } of managedProjects) {
			try {
				terminalManager.stopReconciliation();
			} catch (error) {
				recordFailure("quiescence_failed", `Could not stop session reconciliation. ${String(error)}`, error);
			}
		}
		if (deps.skipSessionCleanup) return;
		try {
			const attempt = deps.stopOwnedProcesses?.(stopSessions);
			if (!attempt) stopSessions();
			const result = await attempt;
			if (result?.status === "unconfirmed" || (!result && managedProjects.length > 0)) {
				recordFailure(
					"processes_unconfirmed",
					"Shutdown could not confirm termination of all owned process trees.",
				);
			}
		} catch (error) {
			recordFailure("processes_unconfirmed", `Owned process shutdown failed. ${String(error)}`, error);
		} finally {
			stopSessions();
		}
	})();
	const cleanup = (async () => {
		try {
			await ownedProcesses;
			await Promise.all(quiescence);
		} finally {
			persistenceStarted = performance.now();
			// A previously admitted automatic writer must not overwrite the final
			// interrupted-session projection. Drain it before even reading that
			// projection, including when the process owner could not finish.
			if (!deps.persistenceAlreadyStopped) {
				try {
					await deps.stopPersistenceForShutdown?.();
				} catch (error) {
					recordFailure("persistence_failed", `Runtime persistence shutdown failed. ${String(error)}`, error);
				}
			}
		}
		if (deps.skipSessionCleanup) {
			reasons.add("session_cleanup_skipped");
			return;
		}
		if (!checkOwnership() || reasons.has("quiescence_failed") || deps.persistenceAlreadyStopped) return;
		await persistShutdownSessions(deps, managedProjects, interruptedSummaries, recordFailure);
		checkOwnership();
	})().catch((error) => {
		recordFailure("persistence_failed", `Runtime shutdown cleanup failed. ${String(error)}`, error);
	});
	// Preparation fences ingress synchronously. A deadline reports incomplete
	// while cleanup continues; it must never trigger owner signals before the
	// admitted producer drain and exact process snapshot have completed.
	const close = (async () => {
		await cleanup;
		try {
			deps.onPhaseTiming?.({
				preparationMs,
				persistenceMs: persistenceStarted === undefined ? 0 : Math.round(performance.now() - persistenceStarted),
				processOnlyRetry: deps.processOnlyRetry === true,
			});
		} catch {
			/* Diagnostics must never prevent resource cleanup. */
		}
		// Owner disposal may signal roots. Never race it against unconfirmed
		// descendants or discard the live owners needed by a later retry.
		const closeServer = reasons.has("processes_unconfirmed")
			? deps.closeWithoutProcessConfirmation
			: deps.closeRuntimeServer;
		try {
			await closeServer?.();
		} catch (error) {
			recordFailure("server_close_failed", `Runtime server close failed. ${String(error)}`, error);
		}
	})();
	const completion = (async () => {
		await Promise.allSettled([cleanup, ownedProcesses, close]);
		checkOwnership();
		if (deadlineTimer !== undefined) clearTimeout(deadlineTimer);
		return shutdownOutcome(reasons);
	})();
	return { outcome: await Promise.race([completion, deadline]), completion };
}
