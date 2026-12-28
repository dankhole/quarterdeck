import { execFile, spawn } from "node:child_process";
import type { WindowsProcessTreeSnapshot } from "./windows-process-snapshot.js";
import { WINDOWS_WARM_SNAPSHOT_MS } from "./windows-process-timing.js";

// Exit statuses are part of the native wire contract (windows-process-snapshot.h).
const INVALID_SNAPSHOT = 78;
const OBSERVER_MISSING = 79;
const TARGET_CHANGED = 80;
const FILETIME_EPOCH_TICKS = 504911232000000000n;
const DATETIME_MAX_TICKS = 3155378975999999999n;

interface NativeWindowsProcess extends WindowsProcessTreeSnapshot {
	creationTime: string;
	/** UTC .NET ticks before the CIM microsecond truncation. */
	creationTicks: string;
}

// Set only by the admitted packaged Node entry point. No environment variable,
// PATH search, current directory or renderer request selects executable code.
let reader: string | undefined;

export function installWindowsSnapshotReader(executable: string): void {
	if (!/^[A-Za-z]:\\/u.test(executable)) throw new Error("Expected an absolute Windows helper path.");
	if (reader && reader !== executable) throw new Error("The Windows snapshot reader is already pinned.");
	reader = executable;
}

export function windowsSnapshotReader(): string | undefined {
	return reader;
}

/** The executable can only be the admitted helper. Await its actual close even
 * after timeout: neither a signal request nor child exit proves target absence. */
export async function terminateNativeWindowsProcess(
	pid: number,
	creationTicks: bigint,
	remainingMs: number,
): Promise<void> {
	const executable = reader;
	if (
		process.platform !== "win32" ||
		!executable ||
		!Number.isSafeInteger(pid) ||
		pid <= 4 ||
		pid === process.pid ||
		pid > 0xffffffff ||
		creationTicks <= FILETIME_EPOCH_TICKS ||
		creationTicks > DATETIME_MAX_TICKS ||
		!Number.isFinite(remainingMs) ||
		remainingMs < 1
	)
		throw new Error("Invalid Windows process termination request.");
	await new Promise<void>((resolve, reject) => {
		const child = spawn(executable, ["--quarterdeck-terminate-process", String(pid), String(creationTicks)], {
			stdio: "ignore",
			windowsHide: true,
			shell: false,
			timeout: Math.min(WINDOWS_WARM_SNAPSHOT_MS, Math.floor(remainingMs)),
			killSignal: "SIGKILL",
		});
		let failed = false;
		child.on("error", () => {
			failed = true;
		});
		child.once("close", (code) => {
			if (!failed && (code === 0 || code === TARGET_CHANGED)) resolve();
			else reject(new Error("Windows could not confirm the exact process operation."));
		});
	});
}

export class WindowsSnapshotError extends Error {
	constructor(readonly failure: "timeout" | "query_failed" | "invalid_snapshot" | "observer_missing") {
		super("Could not verify a complete Windows process snapshot.");
	}
}

/** The native reader issues one kernel query and exits. Exclude only that exact
 * observer, after requiring it and the requesting runtime in the same result. */
export async function readNativeWindowsProcesses(
	executable: string,
	timeoutMs: number,
): Promise<NativeWindowsProcess[]> {
	const { observer, stdout } = await new Promise<{ observer: number; stdout: string }>((resolve, reject) => {
		const child = execFile(
			executable,
			["--quarterdeck-process-snapshot"],
			{
				encoding: "utf8",
				windowsHide: true,
				timeout: timeoutMs,
				maxBuffer: 4 * 1024 * 1024,
			},
			(error, stdout) => {
				if (error?.code === INVALID_SNAPSHOT) return reject(new WindowsSnapshotError("invalid_snapshot"));
				if (error?.code === OBSERVER_MISSING) return reject(new WindowsSnapshotError("observer_missing"));
				if (error || !child.pid)
					return reject(new WindowsSnapshotError(error?.killed ? "timeout" : "query_failed"));
				resolve({ observer: child.pid, stdout });
			},
		);
	});
	return parseNativeWindowsProcesses(stdout, observer, process.pid);
}

export function parseNativeWindowsProcesses(stdout: string, observer: number, runtime: number): NativeWindowsProcess[] {
	let rows: unknown;
	try {
		rows = JSON.parse(stdout);
	} catch {
		throw new WindowsSnapshotError("invalid_snapshot");
	}
	if (!Array.isArray(rows) || stdout !== `${JSON.stringify(rows)}\n`)
		throw new WindowsSnapshotError("invalid_snapshot");
	const seen = new Map<number, NativeWindowsProcess>();
	for (const row of rows) {
		if (
			!row ||
			Object.keys(row).length !== 4 ||
			!Number.isSafeInteger(row.pid) ||
			row.pid <= 0 ||
			row.pid > 0xffffffff ||
			seen.has(row.pid) ||
			!Number.isSafeInteger(row.parentPid) ||
			row.parentPid < 0 ||
			row.parentPid > 0xffffffff ||
			typeof row.creationTime !== "string" ||
			!/^[1-9]\d{16,17}0$/u.test(row.creationTime) ||
			typeof row.creationTicks !== "string" ||
			!/^[1-9]\d{17,18}$/u.test(row.creationTicks) ||
			BigInt(row.creationTime) <= FILETIME_EPOCH_TICKS ||
			BigInt(row.creationTicks) > DATETIME_MAX_TICKS ||
			row.creationTime !== `${row.creationTicks.slice(0, -1)}0`
		)
			throw new WindowsSnapshotError("invalid_snapshot");
		seen.set(row.pid, {
			pid: row.pid,
			parentPid: row.parentPid,
			creationTime: row.creationTime,
			creationTicks: row.creationTicks,
		});
	}
	const monitor = seen.get(observer);
	const caller = seen.get(runtime);
	if (
		observer === runtime ||
		monitor?.parentPid !== runtime ||
		!caller ||
		BigInt(monitor.creationTicks) < BigInt(caller.creationTicks)
	)
		throw new WindowsSnapshotError("observer_missing");
	seen.delete(observer);
	return [...seen.values()];
}
