import { type ChildProcess, execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { WINDOWS_COLD_SNAPSHOT_MS, WINDOWS_SHUTDOWN_LIMIT_MS } from "../../src/core/windows-process-timing.js";
import { stopRuntimeOwnedProcessTrees } from "../../src/server/owned-process-shutdown.js";
import { OwnedProcessSnapshotSession, queryOwnedProcessSnapshot } from "../../src/server/owned-process-snapshot.js";
import { createTempDir } from "../utilities/temp-dir";

// Separate before/after observations are cold Windows probes outside the stop budget.
const treeTestTimeoutMs =
	process.platform === "win32" ? WINDOWS_SHUTDOWN_LIMIT_MS + 2 * WINDOWS_COLD_SNAPSHOT_MS : 10_000;

function startProcess(script: string): ChildProcess {
	return spawn(process.execPath, ["-e", script], { stdio: ["ignore", "pipe", "pipe"] });
}

function startParentWithChild(ignoreTerm = false): ChildProcess {
	const script = `
		${ignoreTerm ? "process.on('SIGTERM', () => {});" : ""}
		process.on('disconnect', () => process.exit(0));
		console.log('ready');
		setTimeout(() => {}, 60_000);
	`;
	return startProcess(`
		const { spawn } = require("node:child_process");
		const child = spawn(process.execPath, ["-e", ${JSON.stringify(script)}],
			{ stdio: ["ignore", "pipe", "ignore", "ipc"] });
		child.stdout.once("data", () => console.log(child.pid));
		setInterval(() => {}, 1000);
	`);
}

async function dispose(child: ChildProcess): Promise<void> {
	if (child.exitCode !== null || child.signalCode !== null) return;
	const exited = once(child, "exit");
	child.kill("SIGKILL");
	await exited;
}

async function waitForPidExit(pid: number): Promise<void> {
	const deadline = Date.now() + 2_000;
	while ((await queryOwnedProcessSnapshot()).some((row) => row.pid === pid && !row.zombie)) {
		if (Date.now() >= deadline) throw new Error("Synthetic descendant remained live after cleanup.");
		await delay(10);
	}
}

describe("exact-owned synthetic process shutdown", { timeout: treeTestTimeoutMs }, () => {
	it("confirms owned parent/child exit while preserving an unrelated identical executable", async () => {
		const unrelated = startProcess("console.log('ready'); setInterval(() => {}, 1000)");
		const owned = startParentWithChild();
		try {
			if (!unrelated.stdout || !owned.stdout || !owned.pid) throw new Error("Synthetic process did not start.");
			await Promise.all([once(unrelated.stdout, "data"), once(owned.stdout, "data")]);
			const ownedPid = owned.pid;
			const before = await queryOwnedProcessSnapshot();
			const descendant = before.find((entry) => entry.parentPid === ownedPid);
			expect(descendant).toBeDefined();
			const result = await stopRuntimeOwnedProcessTrees({
				getRootPids: () => [ownedPid],
				stopSessions: () => {},
				graceMs: 100,
			});
			expect(result).toEqual({ status: "stopped" });
			const after = await queryOwnedProcessSnapshot();
			expect(after.some((entry) => entry.pid === ownedPid && !entry.zombie)).toBe(false);
			expect(after.some((entry) => entry.pid === descendant?.pid && !entry.zombie)).toBe(false);
			expect(after.some((entry) => entry.pid === unrelated.pid && !entry.zombie)).toBe(true);
		} finally {
			await Promise.all([dispose(owned), dispose(unrelated)]);
		}
	});

	it("keeps a real parent alive until its descendant is confirmed gone", async () => {
		const owned = startParentWithChild(true);
		// Observe the same fresh-per-level snapshots as production without paying
		// for a new cold PowerShell process at each observation.
		const session = new OwnedProcessSnapshotSession();
		let descendantPid: number | undefined;
		try {
			if (!owned.stdout || !owned.pid) throw new Error("Synthetic parent did not start.");
			const [ready] = await once(owned.stdout, "data");
			descendantPid = Number(String(ready).trim());
			expect(Number.isSafeInteger(descendantPid) && descendantPid > 0).toBe(true);
			const rootPid = owned.pid;
			let lastSnapshot: Awaited<ReturnType<typeof queryOwnedProcessSnapshot>> = [];
			const signals: Array<[number, string]> = [];
			const result = await stopRuntimeOwnedProcessTrees({
				getRootPids: () => [rootPid],
				stopSessions: () => {},
				graceMs: 500,
				snapshot: async () => {
					lastSnapshot = await queryOwnedProcessSnapshot(session);
					if (lastSnapshot.some((row) => row.pid === descendantPid && !row.zombie)) {
						expect(lastSnapshot.some((row) => row.pid === rootPid && !row.zombie)).toBe(true);
					}
					return lastSnapshot;
				},
				signal: (pid, name) => {
					if (pid === rootPid)
						expect(lastSnapshot.some((row) => row.pid === descendantPid && !row.zombie)).toBe(false);
					signals.push([pid, name]);
					process.kill(pid, name);
				},
			});
			expect(result).toEqual({ status: "stopped" });
			// Snapshot latency can exhaust the grace period before the first signal;
			// Windows also terminates a process on SIGTERM rather than invoking its handler.
			// The portable invariant is descendant-before-parent, not a fixed signal sequence.
			const parentSignalIndex = signals.findIndex(([pid]) => pid === rootPid);
			expect(parentSignalIndex).toBeGreaterThan(0);
			expect(signals.slice(0, parentSignalIndex).every(([pid]) => pid === descendantPid)).toBe(true);
		} finally {
			// Closing the exact parent's IPC channel retires a surviving fixture
			// child on failure. Never signal a potentially recycled PID in teardown.
			await dispose(owned);
			await session.close();
			if (descendantPid !== undefined) await waitForPidExit(descendantPid);
		}
	});

	it("escalates an exact-owned root that ignores TERM", async () => {
		const owned = startProcess("process.on('SIGTERM',()=>{});console.log('ready');setInterval(()=>{},1000)");
		try {
			if (!owned.stdout || !owned.pid) throw new Error("Synthetic process did not start.");
			const ownedPid = owned.pid;
			await once(owned.stdout, "data");
			expect(
				await stopRuntimeOwnedProcessTrees({
					getRootPids: () => [ownedPid],
					stopSessions: () => {},
					graceMs: 25,
				}),
			).toEqual({ status: "stopped" });
		} finally {
			await dispose(owned);
		}
	});

	it.runIf(process.platform === "win32")(
		"drains a real bundled ConPTY tree before its runtime siblings with fresh Windows observations",
		async () => {
			// Never enable includeRuntimeChildren on the Vitest worker. The isolated
			// runtime has only synthetic children; all expire even on test failure.
			const command = `
				const depth = Number(process.env.TEST_DEPTH);
				if (depth > 0) {
					require('node:child_process').spawn(process.execPath, ['-e', process.env.TEST_SCRIPT], {
						env: { ...process.env, TEST_DEPTH: String(depth - 1) }, stdio: 'inherit', windowsHide: true,
					});
				} else console.log('TREE_READY');
				setTimeout(() => {}, 20000);
			`;
			const fixture = `
				const assert = require('node:assert/strict');
				const { createRuntimeOwnedProcessShutdown } = require('./src/server/owned-process-shutdown.ts');
				const script = ${JSON.stringify(command)};
				const root = require('node-pty').spawn(process.execPath, ['-e', script], {
					cwd: process.cwd(), useConptyDll: true, env: { ...process.env, TEST_SCRIPT: script, TEST_DEPTH: '4' },
				});
				const ready = new Promise((resolve, reject) => {
					let output = '';
					root.onData(data => {
						output += data;
						if (output.includes('TREE_READY')) resolve();
					});
					root.onExit(() => reject(new Error('ConPTY exited before readiness.')));
				});
				ready.then(async () => {
					const pid = root.pid;
					const signals = [];
					const shutdown = createRuntimeOwnedProcessShutdown({
						includeRuntimeChildren: true,
						getRootPids: () => [pid],
						signal: (target, name) => {
							signals.push(target);
							process.kill(target, name);
						},
					});
					assert.equal((await shutdown(() => {})).status, 'stopped');
					const targets = shutdown.getEvidence().targets;
					const chain = [pid];
					for (let depth = 0; depth < 4; depth++) {
						chain.push(targets.find(row => row.parentPid === chain.at(-1)).pid);
					}
					assert.deepEqual(signals.slice(0, chain.length), chain.reverse());
				}).then(() => process.exit(0), error => { console.error(error); process.exit(1); });
			`;
			await promisify(execFile)(process.execPath, ["--import", "tsx", "-e", fixture], { timeout: 25_000 });
		},
		30_000,
	);

	it.skipIf(process.platform !== "darwin")(
		"confirms a reparented BSD descendant after it exits",
		async () => {
			const sandbox = createTempDir("quarterdeck-owned-reparent-");
			const exitMarker = join(sandbox.path, "exit-descendant");
			const descendantScript = `
			const { existsSync } = require("node:fs");
			setInterval(() => {
				if (existsSync(process.argv[1])) process.exit(0);
			}, 10);
			process.send("ready");
			process.disconnect();
		`;
			const owned = startProcess(`
			const { spawn } = require("node:child_process");
			const child = spawn(process.execPath, ["-e", ${JSON.stringify(descendantScript)}, ${JSON.stringify(exitMarker)}], {
				stdio: ["ignore", "ignore", "ignore", "ipc"],
			});
			child.once("message", () => console.log(child.pid));
			setInterval(() => {}, 1000);
		`);
			let descendantPid: number | undefined;
			try {
				if (!owned.stdout || !owned.pid) throw new Error("Synthetic process did not start.");
				const [ready] = await once(owned.stdout, "data");
				descendantPid = Number(String(ready).trim());
				expect(Number.isSafeInteger(descendantPid) && descendantPid > 0).toBe(true);
				const ownedPid = owned.pid;
				const parentExit = once(owned, "exit");
				let snapshots = 0;
				let observedReparenting = false;
				const signals: number[] = [];
				const result = await stopRuntimeOwnedProcessTrees({
					getRootPids: () => [ownedPid],
					stopSessions: () => {
						owned.kill("SIGTERM");
					},
					signal: (pid) => signals.push(pid),
					timeoutMs: 2_000,
					snapshot: async () => {
						if (++snapshots === 1) {
							const rows = await queryOwnedProcessSnapshot();
							expect(rows.find((row) => row.pid === descendantPid)?.parentPid).toBe(ownedPid);
							return rows;
						}
						if (observedReparenting) return await queryOwnedProcessSnapshot();
						await parentExit;
						const rows = await queryOwnedProcessSnapshot();
						const descendant = rows.find((row) => row.pid === descendantPid);
						if (!descendant || descendant.parentPid === ownedPid)
							throw new Error("Synthetic descendant did not reparent.");
						expect(descendant.preciseIdentity).toBe(false);
						observedReparenting = true;
						// Keep the real descendant alive until its changed ancestry was observed.
						await writeFile(exitMarker, "exit");
						return rows;
					},
				});
				expect(observedReparenting).toBe(true);
				expect(result).toEqual({ status: "stopped" });
				expect(signals).toEqual([]);
				expect((await queryOwnedProcessSnapshot()).some((row) => row.pid === descendantPid && !row.zombie)).toBe(
					false,
				);
			} finally {
				await writeFile(exitMarker, "exit");
				await dispose(owned);
				if (descendantPid !== undefined) await waitForPidExit(descendantPid);
				sandbox.cleanup();
			}
		},
		10_000,
	);
});
