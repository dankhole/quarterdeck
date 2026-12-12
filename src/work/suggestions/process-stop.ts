import { setTimeout as delay } from "node:timers/promises";
import { type KillProcessTree, terminateWindowsProcessTree } from "../../core/process-termination.js";
import {
	compareOwnedProcessBirth,
	type OwnedProcessSnapshot,
	queryOwnedProcessSnapshot,
} from "../../server/owned-process-snapshot.js";

export type ConfirmWorkProcessStopped = () => Promise<boolean>;

interface WorkProcessStopOptions {
	platform?: NodeJS.Platform;
	timeoutMs?: number;
	killGroup?: (pgid: number, signal: "SIGKILL" | 0) => void;
	taskkill?: KillProcessTree;
	snapshot?: () => Promise<OwnedProcessSnapshot[]>;
}

/** Race a bounded stop attempt without forgetting any in-flight termination command. */
async function withinDeadline<T>(work: Promise<T>, timeoutMs: number, fallback: T): Promise<T> {
	const timer = new AbortController();
	try {
		return await Promise.race([work, delay(timeoutMs, fallback, { signal: timer.signal })]);
	} finally {
		timer.abort();
	}
}

function selectWindowsTree(rows: readonly OwnedProcessSnapshot[], pid: number): OwnedProcessSnapshot[] | null {
	const root = rows.find((row) => row.pid === pid && row.parentPid === process.pid && row.preciseIdentity);
	if (!root?.creationIdentity) return null;
	const tree = new Map([[pid, root]]);
	let size = 0;
	while (tree.size > size) {
		size = tree.size;
		for (const row of rows) {
			const parent = tree.get(row.parentPid);
			if (!parent || tree.has(row.pid)) continue;
			const order = compareOwnedProcessBirth(parent, row);
			if (order === null) return null;
			if (order <= 0) tree.set(row.pid, row);
		}
	}
	return [...tree.values()];
}

/** A signal or closing the pipes is not a stop acknowledgement. Keep launch-scoped evidence for retries. */
export function createWorkProcessStop(
	pid: number,
	rootExited: () => boolean,
	options: WorkProcessStopOptions = {},
): ConfirmWorkProcessStopped {
	const windows = (options.platform ?? process.platform) === "win32";
	const timeoutMs = options.timeoutMs ?? (windows ? 13_000 : 3000);
	const snapshot = options.snapshot ?? queryOwnedProcessSnapshot;
	const killGroup = options.killGroup ?? ((pgid, signal) => process.kill(-pgid, signal));
	const taskkill = options.taskkill ?? terminateWindowsProcessTree;
	let inFlight: Promise<boolean> | undefined;
	let windowsKill: Promise<boolean> | undefined;
	let windowsTree: OwnedProcessSnapshot[] | null = null;
	let sent = false;
	let stopped = false;
	const poll = async (verify: () => boolean | Promise<boolean>, deadline: number): Promise<boolean> => {
		do {
			const budget = Math.max(0, deadline - performance.now());
			if (
				await withinDeadline(
					Promise.resolve()
						.then(verify)
						.catch(() => false),
					budget,
					false,
				)
			)
				return true;
			if (performance.now() >= deadline) return false;
			await delay(Math.min(40, Math.max(0, deadline - performance.now())));
		} while (performance.now() < deadline);
		return false;
	};
	const attempt = async (): Promise<boolean> => {
		const deadline = performance.now() + timeoutMs;
		if (!windows) {
			if (!sent) {
				sent = true;
				try {
					killGroup(pid, "SIGKILL");
				} catch {
					// The group may already have exited. The check below distinguishes absence from errors.
				}
			}
			return poll(() => {
				if (!rootExited()) return false;
				try {
					killGroup(pid, 0);
					return false;
				} catch (error) {
					return (error as NodeJS.ErrnoException).code === "ESRCH";
				}
			}, deadline);
		}
		if (!windowsKill) {
			if (rootExited()) return false; // The exited root cannot prove what it previously owned.
			const rows = await withinDeadline(
				snapshot().catch(() => null),
				timeoutMs,
				null,
			);
			windowsTree = rows && selectWindowsTree(rows, pid);
			if (!windowsTree || rootExited()) return false;
			windowsKill = new Promise<boolean>((resolve) => {
				try {
					taskkill(pid, "SIGKILL", (error) => resolve(!error));
				} catch {
					resolve(false);
				}
			});
		}
		// A bounded attempt may report unconfirmed, but can never report success before taskkill finishes.
		if (!(await withinDeadline(windowsKill, Math.max(0, deadline - performance.now()), false))) return false;
		return poll(async () => {
			if (!rootExited() || !windowsTree) return false;
			const now = new Map((await snapshot()).map((row) => [row.pid, row]));
			return windowsTree.every((prior) => {
				const row = now.get(prior.pid);
				return !row || (Boolean(row.creationIdentity) && prior.creationIdentity !== row.creationIdentity);
			});
		}, deadline);
	};
	return () => {
		if (stopped) return Promise.resolve(true);
		inFlight ??= attempt()
			.then((confirmed) => {
				stopped = confirmed;
				return confirmed;
			})
			.catch(() => false)
			.finally(() => {
				inFlight = undefined;
			});
		return inFlight;
	};
}
