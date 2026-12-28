import { spawn } from "node:child_process";
import { WindowsSnapshotError } from "../core/windows-native-process-snapshot.js";
import {
	queryWindowsProcessTreeSnapshot,
	WINDOWS_PROCESS_TREE_PROBE_SCRIPT,
	type WindowsProcessSnapshotResult,
} from "../core/windows-process-snapshot.js";
import { WINDOWS_WARM_SNAPSHOT_MS } from "../core/windows-process-timing.js";
import { resolveWindowsPowerShellPath } from "../core/windows-system-paths.js";

/**
 * One fixed metadata probe per stop attempt. Reuse PowerShell, never its results:
 * each request takes a new full CIM snapshot, including between tree levels.
 * stdin accepts only a fixed request token, not script text or process IDs.
 */
export function createWindowsOwnedProcessProbe() {
	const child = spawn(
		resolveWindowsPowerShellPath(),
		[
			"-NoLogo",
			"-NoProfile",
			"-NonInteractive",
			"-ExecutionPolicy",
			"Bypass",
			"-EncodedCommand",
			Buffer.from(WINDOWS_PROCESS_TREE_PROBE_SCRIPT, "utf16le").toString("base64"),
		],
		{
			stdio: ["pipe", "pipe", "ignore"],
			windowsHide: true,
		},
	);
	let failed = false;
	let warmed = false;
	let pending: ((result: WindowsProcessSnapshotResult) => void) | undefined;
	const fail = () => {
		failed = true;
		pending?.({ ok: false, stdout: "" });
	};
	const closed = new Promise<void>((resolve) => {
		child.once("close", () => {
			fail();
			resolve();
		});
	});
	child.on("error", fail);
	child.stdin.on("error", fail);
	child.stdout.on("error", fail);
	let response = "";
	child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
		if (!pending || response.length + chunk.length > 4 * 1024 * 1024) return fail();
		response += chunk;
		if (!response.endsWith("\n")) return;
		pending({ ok: true, stdout: response });
		response = "";
	});
	return {
		async snapshot() {
			const rows = await queryWindowsProcessTreeSnapshot(async (_pids, _all, timeoutMs) => {
				if (failed || pending || !timeoutMs) throw new Error("Windows process probe is unavailable.");
				return await new Promise<WindowsProcessSnapshotResult>((resolve, reject) => {
					// Only the first request pays for PowerShell startup and module loading.
					const timer = setTimeout(
						() => {
							reject(new WindowsSnapshotError("timeout"));
							fail();
						},
						warmed ? WINDOWS_WARM_SNAPSHOT_MS : timeoutMs,
					);
					pending = (result) => {
						clearTimeout(timer);
						pending = undefined;
						resolve(result);
					};
					child.stdin.write("snapshot\n");
				});
			});
			// The probe is a direct runtime child. It must be present in its own
			// observation, but its lifetime is owned by the open ChildProcess handle.
			const probes = rows.filter((row) => row.pid === child.pid);
			if (
				probes.length !== 1 ||
				probes[0]?.parentPid !== process.pid ||
				!rows.some((row) => row.pid === process.pid && row.creationTime)
			) {
				throw new WindowsSnapshotError("observer_missing");
			}
			warmed = true;
			return rows.filter((row) => row.pid !== child.pid);
		},
		async close() {
			// This fixed, read-only helper owns no managed work. Stop only the exact
			// spawned handle, never a PID tree, and drain it before reporting success.
			child.stdin.end();
			if (child.exitCode === null && child.signalCode === null) child.kill();
			await closed;
		},
	};
}
