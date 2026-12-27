import { spawn } from "node:child_process";
import { mergeProcessEnvironment } from "../core/process-environment.js";
import {
	queryWindowsProcessTreeSnapshot,
	WINDOWS_PROCESS_SNAPSHOT_SCRIPT,
	type WindowsProcessSnapshotResult,
} from "../core/windows-process-snapshot.js";
import { resolveWindowsPowerShellPath } from "../core/windows-system-paths.js";

/**
 * One fixed metadata probe per stop attempt. Reuse PowerShell, never its results:
 * each request takes a new full CIM snapshot, including between tree levels.
 * stdin accepts only a fixed request token, not script text or process IDs.
 */
export function createWindowsOwnedProcessProbe() {
	const script = `while ([Console]::ReadLine() -eq 'snapshot') { ${WINDOWS_PROCESS_SNAPSHOT_SCRIPT} }`;
	const child = spawn(
		resolveWindowsPowerShellPath(),
		[
			"-NoLogo",
			"-NoProfile",
			"-NonInteractive",
			"-ExecutionPolicy",
			"Bypass",
			"-EncodedCommand",
			Buffer.from(script, "utf16le").toString("base64"),
		],
		{
			env: mergeProcessEnvironment(process.env, {
				QUARTERDECK_PROCESS_IDENTITY_PIDS: "[]",
				QUARTERDECK_PROCESS_SNAPSHOT_ALL: "1",
			}),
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
				return await new Promise<WindowsProcessSnapshotResult>((resolve) => {
					// Only the first request pays for PowerShell startup and module loading.
					const timer = setTimeout(fail, warmed ? 1_500 : timeoutMs);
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
				throw new Error("Windows process probe returned an incomplete snapshot.");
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
