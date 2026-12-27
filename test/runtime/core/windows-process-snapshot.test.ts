import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const probe = vi.hoisted(() => ({
	execFile:
		vi.fn<
			(
				executable: string,
				args: string[],
				options: { encoding: string; maxBuffer: number; env: NodeJS.ProcessEnv; windowsHide: boolean },
				callback: (error: Error | null, stdout: string) => void,
			) => { pid: number; kill: () => boolean }
		>(),
	terminate: vi.fn(),
}));

vi.mock("node:child_process", () => ({ execFile: probe.execFile }));
vi.mock("../../../src/core/process-termination.js", () => ({ terminateProcessForTimeout: probe.terminate }));

import {
	queryWindowsProcessTreeSnapshot,
	runWindowsProcessSnapshot,
	WINDOWS_PROCESS_SNAPSHOT_SCRIPT,
	WINDOWS_PROCESS_TREE_PROBE_SCRIPT,
} from "../../../src/core/windows-process-snapshot.js";
import { resolveWindowsPowerShellPath } from "../../../src/core/windows-system-paths.js";

describe("Windows process snapshot leaf", () => {
	beforeEach(() => vi.clearAllMocks());
	afterEach(() => vi.useRealTimers());

	it("uses a fixed absolute noninteractive query and sends PIDs only through environment data", async () => {
		let complete: ((error: Error | null, stdout: string) => void) | undefined;
		probe.execFile.mockImplementation((_executable, _args, _options, callback) => {
			complete = callback;
			return { pid: 123, kill: () => true };
		});
		const result = runWindowsProcessSnapshot([456], true);
		const invocation = probe.execFile.mock.calls[0];
		expect(invocation?.[0]).toBe(resolveWindowsPowerShellPath());
		expect(invocation?.[1].slice(0, 6)).toEqual([
			"-NoLogo",
			"-NoProfile",
			"-NonInteractive",
			"-ExecutionPolicy",
			"Bypass",
			"-EncodedCommand",
		]);
		expect(Buffer.from(invocation?.[1][6] ?? "", "base64").toString("utf16le")).toBe(WINDOWS_PROCESS_SNAPSHOT_SCRIPT);
		const utilityImport =
			"Import-Module ([IO.Path]::Combine($PSHOME,'Modules','Microsoft.PowerShell.Utility','Microsoft.PowerShell.Utility.psd1')) -ErrorAction Stop";
		const cimImport =
			"Import-Module ([IO.Path]::Combine($PSHOME,'Modules','CimCmdlets','CimCmdlets.psd1')) -ErrorAction Stop";
		expect(WINDOWS_PROCESS_SNAPSHOT_SCRIPT).toContain(utilityImport);
		expect(WINDOWS_PROCESS_SNAPSHOT_SCRIPT).toContain(cimImport);
		expect(WINDOWS_PROCESS_SNAPSHOT_SCRIPT.indexOf(utilityImport)).toBeLessThan(
			WINDOWS_PROCESS_SNAPSHOT_SCRIPT.indexOf("ConvertFrom-Json"),
		);
		expect(WINDOWS_PROCESS_SNAPSHOT_SCRIPT.indexOf(cimImport)).toBeLessThan(
			WINDOWS_PROCESS_SNAPSHOT_SCRIPT.indexOf("Get-CimInstance"),
		);
		const [setup, loop] = WINDOWS_PROCESS_TREE_PROBE_SCRIPT.split("while ([Console]::ReadLine() -eq 'snapshot')");
		expect(setup).toContain(cimImport);
		expect(setup).toContain(utilityImport);
		expect(setup).not.toContain("Get-CimInstance");
		expect(loop).toContain("Get-CimInstance Win32_Process -Property $properties");
		expect(loop).not.toContain("Import-Module");
		expect(invocation?.[2].env.QUARTERDECK_PROCESS_IDENTITY_PIDS).toBe("[456]");
		expect(invocation?.[2].env.QUARTERDECK_PROCESS_SNAPSHOT_ALL).toBe("1");
		expect(invocation?.[2].maxBuffer).toBe(4 * 1024 * 1024);
		expect(invocation?.[2].windowsHide).toBe(true);
		complete?.(null, "[]");
		await expect(result).resolves.toEqual({ ok: true, stdout: "[]" });
	});

	it("bounds the query using the existing exact helper-process timeout policy", async () => {
		vi.useFakeTimers();
		const child = { pid: 123, kill: () => true };
		let complete: ((error: Error | null, stdout: string) => void) | undefined;
		probe.execFile.mockImplementation((_executable, _args, _options, callback) => {
			complete = callback;
			return child;
		});
		const result = runWindowsProcessSnapshot([], true, 1_500);
		await vi.advanceTimersByTimeAsync(1_499);
		expect(probe.terminate).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		expect(probe.terminate).toHaveBeenCalledWith(child);
		complete?.(new Error("synthetic timeout"), "");
		await expect(result).resolves.toEqual({ ok: false, stdout: "" });
	});

	it("preserves unknown birth identities so callers cannot authorize a kill", async () => {
		const runSnapshot = vi.fn(async () => ({
			ok: true,
			stdout: JSON.stringify([
				{ pid: 200, parentPid: 100, creationTime: "638920000000000200" },
				{ pid: 100, parentPid: 1, creationTime: null },
			]),
		}));
		await expect(queryWindowsProcessTreeSnapshot(runSnapshot)).resolves.toEqual([
			{ pid: 200, parentPid: 100, creationTime: "638920000000000200" },
			{ pid: 100, parentPid: 1, creationTime: null },
		]);
		expect(runSnapshot).toHaveBeenCalledWith([], true, 10_000);
	});

	it.each([{ pid: -1, parentPid: 1 }, { pid: 123, parentPid: -1 }, { pid: 123 }])(
		"rejects incomplete forests instead of silently hiding descendants",
		async (row) => {
			await expect(
				queryWindowsProcessTreeSnapshot(async () => ({ ok: true, stdout: JSON.stringify([row]) })),
			).rejects.toThrow("incomplete process tree");
		},
	);

	it("never treats empty or conflicting snapshots as evidence of absence or PID reuse", async () => {
		for (const rows of [
			[],
			[
				{ pid: 100, parentPid: 1, creationTime: "123" },
				{ pid: 100, parentPid: 2, creationTime: "456" },
			],
		]) {
			await expect(
				queryWindowsProcessTreeSnapshot(async () => ({ ok: true, stdout: JSON.stringify(rows) })),
			).rejects.toThrow("incomplete process tree");
		}
	});

	it("fails closed without exposing query output", async () => {
		await expect(
			queryWindowsProcessTreeSnapshot(async () => ({ ok: false, stdout: "synthetic-secret" })),
		).rejects.toThrow("Could not query Windows process trees.");
	});
});
