import type { RuntimeOwnedProcessShutdownOutcome } from "../core/api/runtime-shutdown.js";
import {
	terminateNativeWindowsProcess,
	WindowsSnapshotError,
	windowsSnapshotReader,
} from "../core/windows-native-process-snapshot.js";
import { WINDOWS_TREE_DRAIN_MS } from "../core/windows-process-timing.js";
import {
	compareOwnedProcessBirth,
	type OwnedProcessSnapshot,
	OwnedProcessSnapshotSession,
	queryOwnedProcessSnapshot,
} from "./owned-process-snapshot.js";

interface RootVerifier {
	pid: number;
	matches(identity: string): boolean;
}

export interface StopRuntimeOwnedProcessTreesOptions {
	getRootPids: () => readonly number[];
	/** Captured before the first asynchronous snapshot. Automatic children cannot override a PTY mismatch. */
	getRootVerifiers?: () => readonly RootVerifier[];
	/** Stronger launch-scoped admission when available (e.g. registered ConPTY creation identity). */
	verifyRoot?: (root: OwnedProcessSnapshot) => boolean;
	/** Previously captured identities are not rediscovered from surviving parents. */
	getRetainedEvidence?: () => readonly OwnedProcessTreeEvidence[];
	/** Fence lifecycle/restart and mark Interrupted; must not signal or dispose processes. */
	stopSessions: () => void;
	hasPendingLaunches?: () => boolean;
	/** Production includes other direct runtime children (structured providers/LSPs). */
	includeRuntimeChildren?: boolean;
	runtimePid?: number;
	graceMs?: number;
	timeoutMs?: number;
	snapshot?: () => Promise<OwnedProcessSnapshot[]>;
	signal?: (pid: number, signal: "SIGTERM" | "SIGKILL") => void;
	/** One bounded, metadata-only report per settled incomplete attempt. */
	onUnconfirmed?: (report: OwnedProcessShutdownBlockers) => void;
	onObservationTiming?: (report: {
		reader: "native" | "cim" | "system";
		initialMs: number | null;
		verificationCount: number;
		verificationMs: number;
		drainMs: number;
	}) => void;
}

export interface OwnedProcessTreeEvidence {
	readonly rootPids: readonly number[];
	readonly targets: readonly OwnedProcessSnapshot[];
	readonly coverageUncertain: boolean;
}

interface OwnedProcessTreeStop {
	(stopSessions: () => void, timeoutMs?: number): Promise<RuntimeOwnedProcessShutdownOutcome>;
	getEvidence(): OwnedProcessTreeEvidence | null;
}

export interface OwnedProcessShutdownBlockers {
	reason: "snapshot_failed" | "deadline" | "coverage_gap";
	targetCount: number;
	snapshot?: {
		phase: "initial" | "verification";
		reader: "native" | "cim" | "system";
		failure: WindowsSnapshotError["failure"];
		durationMs: number;
	};
	coverageUncertain: boolean;
	blockerCount: number;
	blockers: Array<{
		pid: number;
		parentPid: number | null;
		observedParentPid: number | null;
		identityPresent: boolean;
		preciseIdentity: boolean;
		reason: "snapshot_failed" | "identity_unavailable" | "ancestry_changed" | "still_live" | "root_unverified";
	}>;
}

function sameIdentity(left: OwnedProcessSnapshot, right: OwnedProcessSnapshot): boolean {
	if (left.pid !== right.pid || left.creationIdentity !== right.creationIdentity) return false;
	// Native Windows observations can distinguish births within one CIM microsecond.
	return (
		left.birthTime?.clock !== "windows" ||
		right.birthTime?.clock !== "windows" ||
		left.birthTime.value === right.birthTime.value
	);
}

function ancestry(
	parent: OwnedProcessSnapshot | undefined,
	child: OwnedProcessSnapshot,
): "verified" | "foreign" | "unknown" {
	if (!parent) return "unknown";
	if (parent.pid === child.pid || parent.pid !== child.parentPid) return "foreign";
	const order = compareOwnedProcessBirth(parent, child);
	// A stale PPID can name a newer, unrelated process after PID reuse (notably on Windows).
	return order === null ? "unknown" : order > 0 ? "foreign" : "verified";
}

function selectForest(
	rows: readonly OwnedProcessSnapshot[],
	rootPids: ReadonlySet<number>,
): { owned: OwnedProcessSnapshot[]; possible: OwnedProcessSnapshot[] } {
	const byPid = new Map(rows.map((row) => [row.pid, row]));
	const selected = new Map([...rootPids].map((pid) => [pid, true]));
	let expanded = true;
	while (expanded) {
		expanded = false;
		for (const row of rows) {
			if (selected.has(row.pid) || !selected.has(row.parentPid)) continue;
			const edge = ancestry(byPid.get(row.parentPid), row);
			if (edge === "foreign") continue;
			selected.set(row.pid, edge === "verified" && selected.get(row.parentPid) === true);
			expanded = true;
		}
	}
	return {
		owned: rows.filter((row) => selected.get(row.pid) === true),
		// Unknown edges block parent teardown and clean release, but never authorize adoption/signals.
		possible: rows.filter((row) => selected.has(row.pid)),
	};
}

async function checkedSnapshot(query: () => Promise<OwnedProcessSnapshot[]>): Promise<OwnedProcessSnapshot[]> {
	const rows = await query();
	// Never let the first row admit a root while a different row for the same
	// PID supplies its ancestry or authorizes a signal.
	if (new Set(rows.map((row) => row.pid)).size !== rows.length) throw new Error("Ambiguous process identities.");
	return rows;
}

/**
 * Windows preserves the creator PID after exit. A child first seen across that
 * boundary could be ours, but the stale PPID can never grant signal authority.
 */
function hasUncapturedWindowsOrphan(
	targets: readonly OwnedProcessSnapshot[],
	current: ReadonlyMap<number, OwnedProcessSnapshot>,
): boolean {
	const departed = new Map<number, OwnedProcessSnapshot>();
	for (const target of targets) {
		if (target.birthTime?.clock !== "windows") continue;
		const replacement = current.get(target.pid);
		if (replacement && sameIdentity(target, replacement)) continue;
		const earlier = departed.get(target.pid);
		if (!earlier || compareOwnedProcessBirth(target, earlier) === -1) departed.set(target.pid, target);
	}
	if (departed.size === 0) return false;
	for (const row of current.values()) {
		const parent = departed.get(row.parentPid);
		if (!parent || row.zombie || ancestry(parent, row) === "foreign") continue;
		const replacement = current.get(row.parentPid);
		if (replacement && compareOwnedProcessBirth(replacement, row) === -1) continue;
		if (!targets.some((target) => sameIdentity(target, row))) return true;
	}
	return false;
}

/** One lifetime owner: retries retain the original identities and coverage gaps. */
export function createRuntimeOwnedProcessShutdown(
	options: Omit<StopRuntimeOwnedProcessTreesOptions, "stopSessions">,
): OwnedProcessTreeStop {
	const reader = () => (process.platform === "win32" ? (windowsSnapshotReader() ? "native" : "cim") : "system");
	const windowsSiblingRoots = new Set<OwnedProcessSnapshot>();
	const signal = options.signal ?? ((pid, name) => process.kill(pid, name));
	const runtimePid = options.runtimePid ?? process.pid;
	let originalRoots: Set<number> | undefined;
	let verifiers: readonly RootVerifier[] = [];
	let uncertain = false;
	let targets: OwnedProcessSnapshot[] | undefined;
	let inFlight: Promise<RuntimeOwnedProcessShutdownOutcome> | undefined;
	let stopped = false;
	let observed = new Map<number, OwnedProcessSnapshot>();
	const unverifiedRoots = new Set<number>();
	const unconfirmed = (
		reason: OwnedProcessShutdownBlockers["reason"],
		snapshot?: OwnedProcessShutdownBlockers["snapshot"],
	): RuntimeOwnedProcessShutdownOutcome => {
		const blockers: OwnedProcessShutdownBlockers["blockers"] = [];
		let blockerCount = 0;
		const append = (blocker: OwnedProcessShutdownBlockers["blockers"][number]) => {
			blockerCount++;
			if (blockers.length < 20) blockers.push(blocker);
		};
		for (const target of targets ?? []) {
			const current = observed.get(target.pid);
			if (
				!current ||
				current.zombie ||
				(target.creationIdentity && current.creationIdentity && !sameIdentity(target, current))
			)
				continue;
			append({
				pid: target.pid,
				parentPid: target.parentPid,
				observedParentPid: current.parentPid,
				identityPresent: Boolean(target.creationIdentity && current.creationIdentity),
				preciseIdentity: target.preciseIdentity,
				reason:
					reason === "snapshot_failed"
						? reason
						: !target.creationIdentity || !current.creationIdentity
							? "identity_unavailable"
							: !target.preciseIdentity && current.parentPid !== target.parentPid
								? "ancestry_changed"
								: "still_live",
			});
		}
		for (const pid of targets ? unverifiedRoots : (originalRoots ?? [])) {
			append({
				pid,
				parentPid: null,
				observedParentPid: null,
				identityPresent: false,
				preciseIdentity: false,
				reason: reason === "snapshot_failed" ? reason : "root_unverified",
			});
		}
		try {
			options.onUnconfirmed?.({
				reason,
				targetCount: targets?.length ?? 0,
				...(snapshot ? { snapshot } : {}),
				coverageUncertain: uncertain,
				blockerCount,
				blockers,
			});
		} catch {
			/* Diagnostics cannot change cleanup authority or settlement. */
		}
		return { status: "unconfirmed" };
	};
	const attempt = async (
		snapshot: () => Promise<OwnedProcessSnapshot[]>,
		stopSessions: () => void,
		timeoutOverride?: number,
	): Promise<RuntimeOwnedProcessShutdownOutcome> => {
		const requestedAt = Date.now();
		const snapshotFailure = (phase: "initial" | "verification", started: number, error: unknown) =>
			unconfirmed("snapshot_failed", {
				phase,
				reader: reader(),
				failure: error instanceof WindowsSnapshotError ? error.failure : "query_failed",
				durationMs: Math.max(0, Math.round(performance.now() - started)),
			});
		if (!originalRoots) {
			verifiers = options.getRootVerifiers?.() ?? [];
			originalRoots = new Set(options.getRootPids());
			uncertain = options.hasPendingLaunches?.() ?? false;
		}
		if (!targets) {
			const started = performance.now();
			try {
				const rows = await checkedSnapshot(snapshot);
				const currentRoots = new Set(options.getRootPids());
				if (currentRoots.size !== originalRoots.size || [...currentRoots].some((pid) => !originalRoots?.has(pid))) {
					uncertain = true;
				}
				const byPid = new Map(rows.map((row) => [row.pid, row]));
				const runtime = byPid.get(runtimePid);
				if (options.includeRuntimeChildren) {
					if (!runtime?.creationIdentity || !runtime.birthTime) uncertain = true;
					for (const row of rows) {
						if (row.parentPid !== runtimePid || ancestry(runtime, row) === "foreign") continue;
						if (row.birthTime?.clock === "windows" && !originalRoots.has(row.pid)) windowsSiblingRoots.add(row);
						originalRoots.add(row.pid);
					}
				}
				const retainedEvidence = options.getRetainedEvidence?.() ?? [];
				const retainedRoots = new Set(retainedEvidence.flatMap(({ rootPids }) => rootPids));
				const retainedTargets = retainedEvidence.flatMap(({ targets }) => targets);
				if (retainedEvidence.some(({ coverageUncertain }) => coverageUncertain)) uncertain = true;
				const verifiedRoots = new Set<number>();
				for (const pid of originalRoots) {
					const root = byPid.get(pid);
					// An absent captured root does not erase its descendants. But a
					// current root with a recycled PID must be independently admitted.
					if (!root && retainedRoots.has(pid)) continue;
					if (
						!root ||
						pid === runtimePid ||
						ancestry(runtime, root) !== "verified" ||
						verifiers.some((check) => check.pid === pid && !check.matches(root.creationIdentity)) ||
						options.verifyRoot?.(root) === false
					) {
						uncertain = true;
						unverifiedRoots.add(pid);
						continue;
					}
					verifiedRoots.add(pid);
				}
				const forest = selectForest(rows, verifiedRoots);
				targets = [...retainedTargets];
				for (const row of forest.owned) {
					if (!targets.some((target) => sameIdentity(target, row))) targets.push(row);
				}
				if (forest.possible.length !== forest.owned.length) uncertain = true;
				if (retainedTargets.length > 0 && hasUncapturedWindowsOrphan(targets, byPid)) uncertain = true;
				observed = new Map(targets.map((row) => [row.pid, row]));
			} catch (error) {
				// Without a full initial snapshot even unknown direct runtime children
				// may have orphaned. No later empty root list can repair that gap.
				uncertain = true;
				stopSessions();
				return snapshotFailure("initial", started, error);
			}
		}
		// Lifecycle semantics precede signals, but process disposal belongs here alone.
		stopSessions();
		// Targeted stops share a bounded request deadline with PTY exit acknowledgement.
		const startedAt = timeoutOverride === undefined ? Date.now() : requestedAt;
		const windowsTree = targets.some((target) => target.birthTime?.clock === "windows");
		const timeoutMs = timeoutOverride ?? options.timeoutMs ?? (windowsTree ? WINDOWS_TREE_DRAIN_MS : 4_000);
		const graceMs = options.graceMs ?? 500;
		const native = reader() === "native";
		const termSent = new Set<number>();
		const killSent = new Set<number>();
		while (true) {
			let rows: OwnedProcessSnapshot[];
			const started = performance.now();
			try {
				rows = await checkedSnapshot(snapshot);
			} catch (error) {
				return snapshotFailure("verification", started, error);
			}
			const byPid = new Map(rows.map((row) => [row.pid, row]));
			// Adopt children forked during shutdown only from still-identical owned parents.
			const liveOwned = new Set(
				targets
					.filter((target) => {
						const row = byPid.get(target.pid);
						return (
							Boolean(target.creationIdentity) &&
							row !== undefined &&
							sameIdentity(target, row) &&
							(target.preciseIdentity || row.parentPid === target.parentPid)
						);
					})
					.map((target) => target.pid),
			);
			const forest = selectForest(rows, liveOwned);
			if (forest.possible.length !== forest.owned.length) uncertain = true;
			for (const row of forest.owned) {
				if (!targets.some((target) => sameIdentity(target, row))) targets.push(row);
			}
			if (hasUncapturedWindowsOrphan(targets, byPid)) uncertain = true;
			// ConPTY hosts can be siblings of managed PTYs, not their ancestors.
			// Closing one can tear down the console before the PTY tree drains.
			// Defer automatic Windows roots without guessing an executable name.
			const deferSiblings =
				windowsSiblingRoots.size > 0 &&
				(unverifiedRoots.size > 0 ||
					targets.some((target) => {
						const current = byPid.get(target.pid);
						return (
							!windowsSiblingRoots.has(target) &&
							current &&
							!current.zombie &&
							(!current.creationIdentity || sameIdentity(target, current))
						);
					}));
			observed = new Map(
				targets.flatMap((target) => {
					const current = byPid.get(target.pid);
					return current ? [[current.pid, current] as const] : [];
				}),
			);
			let remaining = false;
			for (const target of targets) {
				const current = byPid.get(target.pid);
				if (current && (!target.creationIdentity || !current.creationIdentity)) {
					uncertain = true;
					remaining = true;
					continue;
				}
				if (!current || !sameIdentity(target, current) || current.zombie) continue;
				remaining = true;
				if (deferSiblings && windowsSiblingRoots.has(target)) continue;
				if (timeoutOverride !== undefined && Date.now() - startedAt >= timeoutMs) continue;
				// Coarse BSD birth times cannot safely authorize a reparented/recycled PID.
				if (!target.preciseIdentity && current.parentPid !== target.parentPid) {
					if (
						selectForest(rows, new Set([target.pid])).possible.some(
							(row) => !row.zombie && !targets?.some((captured) => sameIdentity(captured, row)),
						)
					)
						uncertain = true;
					continue;
				}
				// A signal is not exit confirmation. Keep parents alive until the next
				// snapshot proves every descendant stopped, including TERM-resistant ones.
				if (
					selectForest(rows, new Set([target.pid])).possible.some((row) => row.pid !== target.pid && !row.zombie)
				) {
					continue;
				}
				const force = Date.now() - startedAt >= graceMs;
				// Windows has one exact-handle operation, not escalating signals.
				const sent = native || force ? killSent : termSent;
				if (sent.has(target.pid)) continue;
				try {
					if (native) {
						const remainingMs = timeoutMs - (Date.now() - startedAt);
						if (remainingMs <= 0) return unconfirmed("deadline");
						if (target.birthTime?.clock !== "windows") {
							uncertain = true;
							continue;
						}
						// Serial, awaited and bounded by the shared deadline. Never fall
						// back to signalling a PID or launch a second helper on failure.
						sent.add(target.pid);
						await terminateNativeWindowsProcess(target.pid, target.birthTime.value, remainingMs);
					} else {
						signal(target.pid, force ? "SIGKILL" : "SIGTERM");
						sent.add(target.pid);
					}
				} catch {
					/* Absence is proved by the next snapshot, never by a failed signal. */
				}
			}
			if (!remaining) return uncertain ? unconfirmed("coverage_gap") : { status: "stopped" };
			if (Date.now() - startedAt >= timeoutMs) return unconfirmed("deadline");
			await new Promise<void>((resolve) =>
				setTimeout(resolve, Math.min(25, Math.max(0, timeoutMs - (Date.now() - startedAt)))),
			);
		}
	};
	const stop: OwnedProcessTreeStop = (stopSessions, timeoutMs) => {
		if (stopped) return Promise.resolve({ status: "stopped" });
		inFlight ??= Promise.resolve()
			.then(async () => {
				const session = new OwnedProcessSnapshotSession();
				const query = options.snapshot ?? (() => queryOwnedProcessSnapshot(session));
				const started = performance.now();
				let initialMs: number | null = null;
				let verificationMs = 0;
				let verificationCount = 0;
				const observe = async () => {
					const before = performance.now();
					try {
						return await query();
					} finally {
						const elapsed = performance.now() - before;
						if (!targets) initialMs = Math.round(elapsed);
						else {
							verificationCount++;
							verificationMs += elapsed;
						}
					}
				};
				try {
					return await attempt(observe, stopSessions, timeoutMs);
				} finally {
					await session.close();
					try {
						options.onObservationTiming?.({
							reader: reader(),
							initialMs,
							verificationCount,
							verificationMs: Math.round(verificationMs),
							drainMs: Math.round(performance.now() - started),
						});
					} catch {
						/* Observability never grants or revokes custody. */
					}
				}
			})
			.then(
				(result) => {
					stopped = result.status === "stopped";
					inFlight = undefined;
					return result;
				},
				(error: unknown) => {
					inFlight = undefined;
					throw error;
				},
			);
		return inFlight;
	};
	stop.getEvidence = () =>
		!originalRoots && !inFlight
			? null
			: {
					rootPids: [...(originalRoots ?? options.getRootPids())],
					targets: [...(targets ?? [])],
					coverageUncertain: uncertain || !targets,
				};
	return stop;
}

/** One-shot cleanup. Runtime lifetime owners must reuse the factory across retries. */
export async function stopRuntimeOwnedProcessTrees(
	options: StopRuntimeOwnedProcessTreesOptions,
): Promise<RuntimeOwnedProcessShutdownOutcome> {
	return await createRuntimeOwnedProcessShutdown(options)(options.stopSessions);
}
