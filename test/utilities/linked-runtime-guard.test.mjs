import { spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { assertLinkedRuntimeIsStopped, findActiveRuntimePids } from "../../scripts/linked-runtime-guard.mjs";
import { RuntimeDiagnosticInstance } from "../../src/diagnostics/runtime-instance";

const ticks = "638000000000000010";
// These two births are indistinguishable as JavaScript numbers.
const reused = "638000000000000020";
const pid = process.pid;
const row = { pid, ticks: reused };
const response = (...rows) => ({ status: 0, stdout: JSON.stringify(rows) });

let stateHome;
async function record(name, overrides = {}) {
	const root = join(stateHome, "diagnostics", "instances", name);
	await mkdir(root, { recursive: true });
	await writeFile(join(root, "runtime.json"), JSON.stringify({
		platform: "windows", pid, status: "ready", creationIdentity: `windows:${ticks}`, ...overrides,
	}));
}

beforeEach(async () => {
	stateHome = await mkdtemp(join(tmpdir(), "quarterdeck-linked-runtime-"));
});

afterEach(async () => {
	await rm(stateHome, { recursive: true, force: true });
});

describe("linked runtime process identity", () => {
	it("compares exact births for each descriptor, without rounding or matching by PID alone", async () => {
		const probeWindowsBirths = vi.fn(() => response(row));
		const options = { platform: "win32", probeWindowsBirths };
		await record("stale", { processKind: "desktop" });
		await record("also-stale", { status: "starting" });
		expect(await findActiveRuntimePids(stateHome, options)).toEqual([]);
		expect(probeWindowsBirths).toHaveBeenCalledOnce();
		const [command, , probe] = probeWindowsBirths.mock.calls[0];
		expect(command).toMatch(/\\System32\\WindowsPowerShell\\v1\.0\\powershell\.exe$/iu);
		expect(probe.env.QUARTERDECK_BIRTH_FILTER).toBe(`ProcessId = ${pid}`);
		await record("current", { creationIdentity: `windows:${reused}` });
		expect(await findActiveRuntimePids(stateHome, options)).toEqual([pid]);
		await record("current", { creationIdentity: undefined });
		expect(await findActiveRuntimePids(stateHome, options)).toEqual([pid]);
	});

	it("never infers birth from age, a different platform or an invalid identity", async () => {
		const probeWindowsBirths = vi.fn(() => response(row));
		for (const overrides of [
			{ creationIdentity: undefined, startedAt: "2000-01-01T00:00:00Z" },
			{ creationIdentity: "windows:10" },
			{ creationIdentity: Number(ticks) },
			{ platform: "linux" },
		]) {
			await record("legacy", overrides);
			expect(await findActiveRuntimePids(stateHome, { platform: "win32", probeWindowsBirths })).toEqual([pid]);
		}
		await record("legacy");
		expect(await findActiveRuntimePids(stateHome, { platform: "darwin", probeWindowsBirths })).toEqual([pid]);
		expect(probeWindowsBirths).not.toHaveBeenCalled();
	});

	it.each([
		["failure", { ...response(row), status: 1 }],
		["timeout", { ...response(row), error: new Error("timeout") }],
		["missing", response()],
		["wrong PID", response({ ...row, pid: pid + 1 })],
		["duplicate", response(row, { pid, ticks })],
		["rounded", response({ pid, ticks: Number(reused) })],
		["invalid", response({ pid, ticks: "0" })],
		["truncated", { status: 0, stdout: "[" }],
	])("keeps a live PID on %s probe evidence", async (_reason, result) => {
		await record("runtime");
		expect(await findActiveRuntimePids(stateHome, { platform: "win32", probeWindowsBirths: () => result })).toEqual([pid]);
	});

	it("waits through ready and stopping until a fresh check confirms Quit", async () => {
		await record("runtime");
		const wait = vi.fn()
			.mockImplementationOnce(() => record("runtime", { status: "stopping" }))
			.mockImplementationOnce(() => record("runtime", { status: "stopped" }));
		await assertLinkedRuntimeIsStopped(stateHome, {
			platform: "win32", stateHome, linkedCheckout: stateHome, wait, probeWindowsBirths: () => response({ pid, ticks }),
		});
		expect(wait).toHaveBeenCalledTimes(2);
	});

	it("still refuses after bounded retries when a live PID cannot be disambiguated", async () => {
		await record("runtime", { creationIdentity: undefined });
		const wait = vi.fn();
		await expect(assertLinkedRuntimeIsStopped(stateHome, {
			platform: "win32", stateHome, linkedCheckout: stateHome, wait,
		})).rejects.toThrow(`PID ${pid}`);
		expect(wait).toHaveBeenCalledTimes(4);
	});

	it("runs without node_modules or dist and agrees with the recorder's native Windows birth", async () => {
		for (const script of ["linked-runtime-guard.mjs", "npm-command.mjs", "process-environment.mjs"]) {
			await copyFile(new URL(`../../scripts/${script}`, import.meta.url), join(stateHome, script));
		}
		const instance = await RuntimeDiagnosticInstance.create({
			stateHome, processKind: "desktop", host: null, port: null, quarterdeckVersion: "test",
		});
		await instance.markReady(null, null);
		const check = () => {
			const result = spawnSync(process.execPath, ["--input-type=module", "-e", `
				import { findActiveRuntimePids } from './linked-runtime-guard.mjs';
				console.log(JSON.stringify(await findActiveRuntimePids(process.cwd())));
			`], { cwd: stateHome, encoding: "utf8", windowsHide: true, timeout: 10_000 });
			expect(result.status, result.stderr).toBe(0);
			return JSON.parse(result.stdout);
		};
		expect(check()).toEqual([pid]);
		if (process.platform === "win32") {
			const descriptor = instance.getDescriptor();
			expect(descriptor.creationIdentity).toMatch(/^windows:[1-9]\d{17}$/u);
			await writeFile(instance.descriptorPath, JSON.stringify({ ...descriptor, creationIdentity: `windows:${ticks}` }));
			expect(check()).toEqual([]);
		}
	}, 30_000);
});
