import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, readdir } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildWindowsAdmission } from "../../desktop/scripts/windows-native-admission.mjs";
import { installWindowsSnapshotReader } from "../../src/core/windows-native-process-snapshot.js";
import { resolveWindowsPowerShellPath } from "../../src/core/windows-system-paths.js";
import { createRuntimeOwnedProcessShutdown } from "../../src/server/owned-process-shutdown.js";
import { createTempDir } from "../utilities/temp-dir.js";

const execute = promisify(execFile);
const mode = "--quarterdeck-process-snapshot";
const terminate = "--quarterdeck-terminate-process";
const options = { windowsHide: true, timeout: 5_000, maxBuffer: 4 * 1024 * 1024 };

interface Row {
	pid: number;
	parentPid: number;
	creationTime: string;
	creationTicks: string;
}

// An independent oracle, restricted to the test worker and its own children.
// Compare exactly what the old runtime persisted, not just the FILETIME epoch.
async function readCim(pids: number[]) {
	const script = [
		"$ErrorActionPreference = 'Stop'",
		"Import-Module ($PSHOME + '\\Modules\\Microsoft.PowerShell.Utility\\Microsoft.PowerShell.Utility.psd1')",
		"Import-Module ($PSHOME + '\\Modules\\CimCmdlets\\CimCmdlets.psd1')",
		`$observed = Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate -Filter '${pids.map((pid) => `ProcessId = ${pid}`).join(" OR ")}'`,
		"$rows = @(foreach ($row in $observed) { [pscustomobject]@{ pid = $row.ProcessId; parentPid = $row.ParentProcessId; creationTime = ([datetime]$row.CreationDate).ToUniversalTime().Ticks.ToString([Globalization.CultureInfo]::InvariantCulture); creationTicks = [Diagnostics.Process]::GetProcessById($row.ProcessId).StartTime.ToUniversalTime().Ticks.ToString([Globalization.CultureInfo]::InvariantCulture) } })",
		"ConvertTo-Json -InputObject $rows -Compress",
	].join("; ");
	const started = performance.now();
	const { stdout } = await execute(
		resolveWindowsPowerShellPath(),
		["-NoProfile", "-NonInteractive", "-Command", script],
		{ windowsHide: true, timeout: 15_000 },
	);
	const ms = Math.round(performance.now() - started);
	const rows = JSON.parse(stdout) as Row[];
	expect(rows.map((row) => row.pid).sort()).toEqual([...pids].sort());
	for (const row of rows) {
		const raw = BigInt(row.creationTicks);
		expect(BigInt(row.creationTime)).toBe(raw - (raw % 10n));
	}
	return { rows, ms };
}

async function snapshot(executable: string) {
	const started = performance.now();
	const request = execute(executable, [mode], options);
	const { stdout, stderr } = await request;
	const ms = Math.round(performance.now() - started);
	expect(stderr).toBe("");
	const rows = JSON.parse(stdout) as Row[];
	// A mismatch must not dump unrelated host metadata into test logs.
	const projection = rows.map(({ pid, parentPid, creationTime, creationTicks }) => ({
		pid,
		parentPid,
		creationTime,
		creationTicks,
	}));
	expect(stdout === `${JSON.stringify(projection)}\n`).toBe(true);
	const byPid = new Map(rows.map((row) => [row.pid, row]));
	expect(byPid.size).toBe(rows.length);
	expect(byPid.get(4)?.parentPid).toBe(0);
	expect(byPid.get(Number(request.child.pid))?.parentPid).toBe(process.pid);
	expect(
		rows.every(
			(row) =>
				Number.isInteger(row.pid) &&
				row.pid > 0 &&
				Number.isInteger(row.parentPid) &&
				row.parentPid >= 0 &&
				typeof row.creationTime === "string" &&
				/^[1-9]\d{16,17}0$/u.test(row.creationTime) &&
				typeof row.creationTicks === "string" &&
				row.creationTime === `${row.creationTicks.slice(0, -1)}0`,
		),
	).toBe(true);
	return { byPid, ms };
}

describe.skipIf(process.platform !== "win32")("native Windows process reader", () => {
	let temporary: ReturnType<typeof createTempDir>;
	let gui: string, synthetic: string, consoleTest: string, profile: string;

	beforeAll(async () => {
		temporary = createTempDir("quarterdeck-agent-lab-");
		profile = join(temporary.path, "native-profile");
		await mkdir(profile);
		const build = (name: string) => join(temporary.path, name, "installation-admission.exe");
		gui = await buildWindowsAdmission(build("gui"), { gui: true });
		synthetic = await buildWindowsAdmission(build("synthetic"), { gui: true, labProfileRoot: profile });
		consoleTest = await buildWindowsAdmission(build("console"), { test: true });
	}, 370_000);
	afterAll(async () => temporary?.cleanupAsync());

	it("matches CIM births and parents and observes exits in a fresh one-shot query", async () => {
		const children = Array.from({ length: 3 }, () =>
			spawn(process.execPath, ["-e", "setTimeout(() => {}, 45000)"], { stdio: "ignore", windowsHide: true }),
		);
		const closed = children.map((child) => once(child, "close"));
		const identities: Row[] = [];
		try {
			await Promise.all(children.map((child) => once(child, "spawn")));
			const pids = [process.pid, ...children.map((child) => Number(child.pid))];
			const cold = await snapshot(gui);
			const cim = await readCim(pids);
			for (const expected of cim.rows) {
				expect(cold.byPid.get(expected.pid)).toEqual(expected);
				if (expected.pid !== process.pid) {
					expect(expected.parentPid).toBe(process.pid);
					identities.push(expected);
				}
			}
			const repeat = await snapshot(gui);
			console.info(`Windows process snapshot: GUI ${cold.ms}ms, repeat ${repeat.ms}ms, CIM ${cim.ms}ms`);
			// The existing warm observation deadline must cover a new helper launch.
			expect(repeat.ms).toBeLessThan(1_500);
			for (const result of [repeat, await snapshot(synthetic), await snapshot(consoleTest)]) {
				for (const expected of identities) expect(result.byPid.get(expected.pid)).toEqual(expected);
			}
			expect(await readdir(profile)).toEqual([]);
		} finally {
			for (const child of children) child.kill();
			await Promise.all(closed);
		}
		const after = await snapshot(gui);
		for (const row of identities) expect(after.byPid.get(row.pid)?.creationTime).not.toBe(row.creationTime);
	}, 50_000);

	it("refuses a one-tick mismatch and terminates only the exact synthetic child through the packaged stop path", async () => {
		const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 45000)"], {
			stdio: "ignore",
			windowsHide: true,
		});
		const closed = once(child, "close");
		try {
			await once(child, "spawn");
			const pid = child.pid;
			if (!pid) throw new Error("Synthetic child did not start.");
			const row = (await snapshot(synthetic)).byPid.get(pid);
			if (!row || row.parentPid !== process.pid) throw new Error("Synthetic child identity not available.");
			const stale = (BigInt(row.creationTicks) ^ 1n).toString();
			expect(stale.slice(0, -1)).toBe(row.creationTicks.slice(0, -1));
			await expect(execute(synthetic, [terminate, String(pid), stale], options)).rejects.toMatchObject({
				code: 80,
				stdout: "",
			});
			for (const args of [
				[mode, String(pid), row.creationTicks],
				[terminate, String(pid)],
				[terminate, String(pid), row.creationTicks, "extra"],
				[terminate, `+${pid}`, row.creationTicks],
				[terminate, `0${pid}`, row.creationTicks],
				[terminate, "4294967296", row.creationTicks],
				[terminate, String(pid), `${row.creationTicks} `],
				[terminate, String(pid), "18446744073709551616"],
			])
				await expect(execute(synthetic, args, options)).rejects.toMatchObject({ code: 73, stdout: "" });
			expect((await snapshot(synthetic)).byPid.get(pid)).toEqual(row);
			installWindowsSnapshotReader(synthetic);
			let rawSignals = 0;
			const stop = createRuntimeOwnedProcessShutdown({
				getRootPids: () => [pid],
				verifyRoot: (root) =>
					root.pid === pid &&
					root.creationIdentity === row.creationTime &&
					root.birthTime?.value === BigInt(row.creationTicks),
				signal: () => {
					rawSignals++;
				},
			});
			expect(await stop(() => {})).toEqual({ status: "stopped" });
			expect(rawSignals).toBe(0);
			expect((await closed)[0]).toBe(1);
			await expect(execute(synthetic, [terminate, String(pid), row.creationTicks], options)).rejects.toMatchObject({
				code: 80,
				stdout: "",
			});
		} finally {
			if (child.exitCode === null) child.kill();
			await closed;
		}
	}, 35_000);

	it("rejects extra arguments before admission or host launch", async () => {
		await expect(execute(gui, [mode, "unexpected"], options)).rejects.toMatchObject({
			code: 73,
			stdout: "",
			stderr: expect.stringContaining("invalid process snapshot arguments"),
		});
	});

	it.each([
		["truncated", "invalid process snapshot record"],
		["offset", "invalid process snapshot record"],
		["threads", "invalid process snapshot record"],
		["duplicate", "duplicate process snapshot identifier"],
		["pid", "invalid process snapshot identifier"],
		["birth", "invalid process snapshot creation time"],
		["output", "process snapshot output exceeds limit"],
	])("rejects %s faults without returning partial evidence", async (fault, reason) => {
		await expect(
			execute(consoleTest, [mode], { ...options, env: { ...process.env, QUARTERDECK_TEST_SNAPSHOT_FAULT: fault } }),
		).rejects.toMatchObject({
			code: fault === "output" ? 73 : 78,
			stdout: "",
			stderr: expect.stringContaining(reason),
		});
	});
});
