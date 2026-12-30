import { type ChildProcess, execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import {
	appendFile,
	copyFile,
	link,
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	realpath,
	rename,
	rm,
	symlink,
	unlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { buildWindowsAdmission } from "../../desktop/scripts/windows-native-admission.mjs";
import { ensurePrivateDirectory } from "../../src/core/private-directory.js";
import { resolveWindowsSystem32ExecutablePath } from "../../src/core/windows-system-paths.js";
import { acquireDesktopMutation } from "../../src/desktop-install/admission.js";
import { desktopFileSha256 } from "../../src/desktop-install/files.js";
import type { ManagedDesktopInstallationReceipt } from "../../src/desktop-install/receipt.js";
import { readRuntimeBootIdentity } from "../../src/server/runtime-boot-identity.js";

const execute = promisify(execFile);
let root: string;
let executable: string;
let production: string;
interface Lease {
	handle: string;
	birth: string;
}
async function acquire(lock: string, otherBoot = false, helper = executable): Promise<Lease> {
	const { stdout } = await execute(helper, ["--quarterdeck-acquire-mutation", lock], {
		env: { ...process.env, QUARTERDECK_TEST_OTHER_BOOT: otherBoot ? "1" : "0" },
		timeout: 10000,
		windowsHide: true,
	});
	return JSON.parse(stdout) as Lease;
}
async function release(lock: string, lease: Lease, helper = executable) {
	await execute(helper, ["--quarterdeck-release-mutation", lock, lease.handle, lease.birth], {
		timeout: 10000,
		windowsHide: true,
	});
}
async function expectBusy(lock: string, code: 73 | 74 | 75 | 76 | 77, diagnostic?: string): Promise<void> {
	let unexpected: Lease;
	try {
		unexpected = await acquire(lock);
	} catch (error) {
		expect(error).toMatchObject(diagnostic ? { code, stderr: expect.stringContaining(diagnostic) } : { code });
		return;
	}
	await release(lock, unexpected);
	throw new Error("Native mutation admission unexpectedly succeeded.");
}
function ready(child: ChildProcess): Promise<void> {
	return new Promise((accept, reject) => {
		let output = "",
			stderr = "";
		const timer = setTimeout(() => reject(new Error(`Native fixture did not become ready: ${stderr}`)), 10000);
		child.stderr?.on("data", (chunk: Buffer) => {
			stderr += chunk.toString();
		});
		child.stdout?.on("data", (chunk: Buffer) => {
			output += chunk.toString();
			if (output.includes("HELPER_READY")) {
				clearTimeout(timer);
				accept();
			}
		});
		child.once("error", (error) => {
			clearTimeout(timer);
			reject(error);
		});
		child.once("close", (code) => {
			if (!output.includes("HELPER_READY")) {
				clearTimeout(timer);
				reject(new Error(`Native fixture exited ${code}: ${output}${stderr}`));
			}
		});
	});
}

function launchSurvivor(lock: string, inheritsAdmission: boolean, watcher: "abandon" | "normal" = "normal") {
	const finish = `${lock}.finish`;
	const helper = `
const fs = require('node:fs');
${inheritsAdmission ? "fs.fstatSync(4);" : ""}
const parent = Number(process.argv[1]);
let announced = false;
// A watchdog is only a cleanup fallback; the test releases the descendant explicitly.
setTimeout(() => process.exit(1), 30_000).unref();
setInterval(() => {
	if (fs.existsSync(${JSON.stringify(finish)})) process.exit(0);
	if (announced) return;
	try {
		process.kill(parent, 0);
	} catch (error) {
		if (error.code !== 'ESRCH') throw error;
		announced = true;
		console.log('HELPER_READY');
	}
}, 25);`;
	const main = `
const child = require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(helper)}, String(process.pid)], {
	stdio: ${inheritsAdmission ? "['ignore', 'inherit', 'inherit', 'ignore', 198]" : "['ignore', 'inherit', 'inherit']"},
	detached: true,
	windowsHide: true,
});
child.unref();`;
	const child = spawn(executable, ["--quarterdeck-test-exec", lock, process.execPath, "-e", main], {
		env: { ...process.env, QUARTERDECK_TEST_WATCHER: watcher },
		stdio: ["ignore", "pipe", "pipe"],
		windowsHide: true,
	});
	const exited = new Promise<void>((accept) => child.once("exit", () => accept()));
	const closed = new Promise<void>((accept) => child.once("close", () => accept()));
	const stop = async () => {
		await writeFile(finish, "");
		await closed;
	};
	return { child, exited, stop };
}

function localReceipt(
	prefix: string,
	appPath: string,
	installId: string,
	windowsLauncherSha256: string,
): ManagedDesktopInstallationReceipt {
	const identity = {
		schemaVersion: 1 as const,
		version: "1.0.0",
		buildId: randomUUID(),
		sourceSha: "a".repeat(40),
		sourceDirty: false,
	};
	return {
		schemaVersion: 2,
		managedBy: "quarterdeck-npm",
		installId,
		version: identity.version,
		buildId: identity.buildId,
		arch: process.arch === "arm64" ? "arm64" : "x64",
		source: "local",
		appPath,
		bundleId: "io.github.dankhole.quarterdeck",
		appAsarSha256: "a".repeat(64),
		appTreeSha256: "b".repeat(64),
		windowsLauncherSha256,
		desktopLaunchProtocolVersion: 1,
		updatesEnabled: false,
		owner: {
			kind: "link",
			packageRoot: prefix,
			packageSlot: join(prefix, "node_modules/quarterdeck"),
			prefix,
			identity,
		},
		signing: { verified: false, teamId: null },
		release: null,
	};
}

// Compile the actual dispatcher branch against a disposable login profile.
// A real Node image acts as Electron; no package code, shell or live app runs.
describe.skipIf(process.platform !== "win32")("Windows generation dispatcher", () => {
	let temporary: string,
		app: string,
		metadata: string,
		dispatcher: string,
		watcher: string,
		gate: string,
		selector: string;
	let first: Awaited<ReturnType<typeof generation>>, second: typeof first;
	const options = { timeout: 10_000, windowsHide: true };
	const serialize = (value: unknown) => `${JSON.stringify(value, null, "\t")}\n`;

	async function generation(installId: string, includeNode = false) {
		const payload = join(app, "versions", installId, "app");
		const host = join(payload, "host/Quarterdeck.exe");
		const runtime = join(payload, "host/resources/runtime");
		const node = join(runtime, "bin/node.exe");
		const receipt = join(metadata, "generations", installId, "receipt.json");
		await mkdir(dirname(receipt), { recursive: true });
		await mkdir(dirname(node), { recursive: true });
		await copyFile(process.execPath, host);
		if (includeNode) await copyFile(process.execPath, node);
		await copyFile(dispatcher, join(payload, "Quarterdeck.exe"));
		await copyFile(dispatcher, join(runtime, "installation-admission.exe"));
		const isolation = join(runtime, "admission-isolation.node");
		await copyFile(join(temporary, "build/admission-isolation.node"), isolation);
		const record = localReceipt(temporary, app, installId, await desktopFileSha256(dispatcher));
		record.windowsAdmissionIsolationSha256 = await desktopFileSha256(isolation);
		await writeFile(receipt, serialize(record));
		const selection = {
			schemaVersion: 3,
			installId,
			receiptSha256: await desktopFileSha256(receipt),
			dispatcherSha256: await desktopFileSha256(dispatcher),
			hostSha256: await desktopFileSha256(host),
		};
		return { selection, payload, host, receipt, node, lock: join(metadata, `generation-${installId}.lock`) };
	}

	async function mutate(lock: string, work?: () => Promise<void>) {
		const lease = await acquire(lock, false, dispatcher);
		try {
			await work?.();
		} finally {
			await release(lock, lease, dispatcher);
		}
	}
	const select = (value: typeof first) => mutate(gate, () => writeFile(selector, serialize(value.selection)));
	const refuseLaunch = async (path = dispatcher) => {
		await expect(execute(path, ["-e", "console.log('HOST_RAN')"], options)).rejects.toMatchObject({
			code: 73,
			stdout: "",
		});
	};

	beforeAll(async () => {
		temporary = await realpath(await mkdtemp(join(tmpdir(), "quarterdeck-agent-lab-")));
		const profile = join(temporary, "native-profile");
		app = join(profile, "AppData/Local/Programs/Quarterdeck");
		metadata = join(profile, "AppData/Local/Quarterdeck/installation");
		dispatcher = join(app, "Quarterdeck.exe");
		watcher = join(app, "Quarterdeck-watch.exe");
		gate = join(metadata, "admission.lock");
		selector = join(metadata, "managed-installation.json");
		await ensurePrivateDirectory(temporary);
		await mkdir(app, { recursive: true });
		await mkdir(metadata, { recursive: true });
		await mkdir(join(profile, "StartMenu"));
		const bootstrap = await buildWindowsAdmission(join(temporary, "build/admission.exe"), {
			gui: true,
			labProfileRoot: profile,
		});
		await copyFile(bootstrap, dispatcher);
		await copyFile(bootstrap, watcher);
		first = await generation("fea80151-1f77-46b8-8602-7308b6f47ff6", true);
		second = await generation(randomUUID());
	}, 130_000);
	afterAll(async () => {
		if (temporary) await rm(temporary, { recursive: true, force: true, maxRetries: 5 });
	});

	it("accepts only canonical mutation locks and isolates legacy and generation evidence", async () => {
		expect((await readFile(dispatcher)).includes("Quarterdeck-Windows-Selector-v3")).toBe(true);
		await execute(dispatcher, ["--quarterdeck-shortcut-install"], options);
		await execute(dispatcher, ["--quarterdeck-test-check-shortcut"], options);
		await execute(dispatcher, ["--quarterdeck-shortcut-remove"], options);
		const id = first.selection.installId;
		for (const path of [
			join(app, basename(first.lock)),
			`${metadata}\\.\\${basename(first.lock)}`,
			`${first.lock}.extra`,
			join(metadata, `generation-${id.toUpperCase()}.lock`),
			join(metadata, `generation-${id.slice(0, 14)}1${id.slice(15)}.lock`),
			join(metadata, `generation-${id.slice(0, 19)}c${id.slice(20)}.lock`),
		]) {
			await expect(mutate(path)).rejects.toMatchObject({ code: 73 });
		}
		for (const [damaged, unaffected] of [
			[gate, first.lock],
			[first.lock, gate],
		]) {
			const marker = `${damaged}.launch-corrupt`;
			await writeFile(marker, "invalid evidence");
			try {
				await expect(mutate(damaged)).rejects.toMatchObject({ code: 75 });
				await mutate(unaffected);
				await mutate(second.lock);
			} finally {
				await rm(marker);
			}
		}
	});

	it("rejects malformed, noncanonical, mismatched or pending selections without executing any host", async () => {
		const value = first.selection;
		// Both generations are present. Neither may be discovered when the selector is absent or torn.
		await rm(selector, { force: true });
		await refuseLaunch();
		for (const bytes of [
			serialize(value).slice(0, -1),
			JSON.stringify(value),
			`${serialize(value)}\0`,
			serialize({ ...value, unknown: true }),
			serialize({ ...value, schemaVersion: 4 }),
			serialize({ ...value, installId: randomUUID() }),
			serialize({ ...value, installId: value.installId.toUpperCase() }),
			serialize({ ...value, receiptSha256: value.receiptSha256.toUpperCase() }),
			serialize({ ...value, receiptSha256: second.selection.receiptSha256 }),
			serialize({ ...value, dispatcherSha256: value.hostSha256 }),
			serialize({ ...value, hostSha256: value.dispatcherSha256 }),
		]) {
			await writeFile(selector, bytes);
			await refuseLaunch();
		}
		await select(first);
		const transaction = join(metadata, "transaction.json");
		await writeFile(transaction, "{}");
		try {
			await refuseLaunch();
		} finally {
			await rm(transaction);
		}
		await mutate(gate, refuseLaunch);
		await mutate(first.lock, refuseLaunch);
		await refuseLaunch(join(first.payload, "Quarterdeck.exe"));
		await refuseLaunch(watcher);
	}, 30_000);

	it("replaces inherited selector evidence with the exact bytes dispatched, even across a same-ID receipt rewrite", async () => {
		const current = await generation(randomUUID());
		await select(current);
		const original = await desktopFileSha256(selector);
		const launch = async (inherited: string) => {
			const { stdout } = await execute(dispatcher, ["-p", "process.env.QUARTERDECK_INSTALLATION_SELECTOR_SHA256"], {
				...options,
				env: { ...process.env, QUARTERDECK_INSTALLATION_SELECTOR_SHA256: inherited },
			});
			return stdout.trim();
		};
		expect(await launch("untrusted")).toBe(original);
		await mutate(gate, async () => {
			await appendFile(current.receipt, "\n");
			await writeFile(
				selector,
				serialize({ ...current.selection, receiptSha256: await desktopFileSha256(current.receipt) }),
			);
		});
		const replacement = await desktopFileSha256(selector);
		expect(replacement).not.toBe(original);
		expect(await launch(original)).toBe(replacement);
	}, 30_000);

	it("refuses helper admission for a linked reader, changed isolation module or same-ID metadata rewrite", async () => {
		const current = await generation(randomUUID(), true);
		await select(current);
		const cli = join(dirname(current.node), "../dist/cli.js");
		const module = pathToFileURL(resolve("src/desktop-install/helper-admission.ts")).href;
		await mkdir(dirname(cli), { recursive: true });
		await writeFile(join(dirname(cli), "package.json"), JSON.stringify({ type: "module" }));
		await writeFile(
			cli,
			`import { admitDesktopHelper } from ${JSON.stringify(module)};
try {
    await admitDesktopHelper();
    console.log('admitted');
} catch (error) {
    if (error.code !== 'installation_changed') throw error;
    console.log(error.code);
}`,
		);
		// Hold the real admission descriptor throughout. Rewrite only whitespace in the
		// receipt and update its selector digest, without touching the physical build.
		const script = `
const fs = require('node:fs'), cp = require('node:child_process');
const helper = () => cp.execFileSync(${JSON.stringify(current.node)}, ['--import', ${JSON.stringify(import.meta.resolve("tsx"))}, ${JSON.stringify(cli)}], {
    stdio: ['ignore', 'pipe', 'inherit', 'ignore', 198], windowsHide: true, timeout: 10000,
    env: { ...process.env, QUARTERDECK_AGENT_LAB: '1', QUARTERDECK_INSTALLATION_LOCK_FD: '4' }
}).toString().trim();
const first = helper();
const reader = ${JSON.stringify(join(current.payload, "host/resources/runtime/installation-admission.exe"))};
const alias = ${JSON.stringify(join(temporary, "reader-alias.exe"))};
fs.linkSync(reader, alias);
let linkedReader;
try { linkedReader = helper(); } finally { fs.unlinkSync(alias); }
const isolation = ${JSON.stringify(join(current.payload, "host/resources/runtime/admission-isolation.node"))};
const original = fs.readFileSync(isolation);
fs.appendFileSync(isolation, 'changed');
const changedModule = helper();
fs.writeFileSync(isolation, original);
const receipt = ${JSON.stringify(current.receipt)}, selector = ${JSON.stringify(selector)};
fs.appendFileSync(receipt, '\\n');
const selection = JSON.parse(fs.readFileSync(selector));
selection.receiptSha256 = require('node:crypto').createHash('sha256').update(fs.readFileSync(receipt)).digest('hex');
fs.writeFileSync(selector, JSON.stringify(selection, null, '\\t') + '\\n');
console.log(JSON.stringify({ first, linkedReader, changedModule, rewrittenReceipt: helper() }));`;
		const { stdout } = await execute(dispatcher, ["-e", script], { ...options, timeout: 25_000 });
		expect(JSON.parse(stdout)).toEqual({
			first: "admitted",
			linkedReader: "installation_changed",
			changedModule: "installation_changed",
			rewrittenReceipt: "installation_changed",
		});
	}, 30_000);

	it("admits an isolated descriptor even without shutdown-order evidence", async () => {
		await select(first);
		const script = join(temporary, "isolation-result.mjs");
		const module = pathToFileURL(resolve("src/desktop-install/windows-admission-isolation.ts")).href;
		const path = join(first.payload, "host/resources/runtime/admission-isolation.node");
		const digest = await desktopFileSha256(path);
		await writeFile(
			script,
			`import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { toNamespacedPath } from 'node:path';
import { isolateWindowsAdmission } from ${JSON.stringify(module)};
const path = ${JSON.stringify(path)};
const isolate = () => isolateWindowsAdmission(${JSON.stringify(first.payload)}, ${JSON.stringify(digest)}, 198);
const dlopen = process.dlopen;
let isolatedBeforeDiagnostic;
process.dlopen = (module, filename, ...args) => {
    if (filename === toNamespacedPath(path)) {
        // Drop the optional native result and observe whether isolation was already published.
        Object.defineProperty(module.exports, 'shutdownLevel', {
            configurable: true,
            set() { isolatedBeforeDiagnostic = this.isolatedFd; },
        });
    }
    return dlopen(module, filename, ...args);
};
try {
    assert.equal(await isolate(), false);
} finally {
    process.dlopen = dlopen;
}
assert.equal(isolatedBeforeDiagnostic, 198);
const native = createRequire(import.meta.url)(path);
delete native.shutdownLevel;
assert.equal(await isolate(), false);
delete native.isolatedFd;
await assert.rejects(isolate(), { code: 'installation_changed' });`,
		);
		await execute(dispatcher, ["--import", import.meta.resolve("tsx"), script], options);
	}, 20_000);

	it("refuses hard links, redirected ancestors and a mismatched stable watcher", async () => {
		await select(first);
		await mutate(first.lock);
		const alias = join(temporary, "alias");
		for (const path of [selector, first.receipt, first.host, first.lock, gate, dispatcher, watcher]) {
			await link(path, alias);
			try {
				await refuseLaunch();
			} finally {
				await unlink(alias);
			}
		}
		for (const path of [first.payload, dirname(first.receipt)]) {
			await rename(path, alias);
			await symlink(alias, path, "junction");
			try {
				await refuseLaunch();
			} finally {
				await unlink(path);
				await rename(alias, path);
			}
		}
		// Still a runnable, protocol-compatible PE: a handshake alone is insufficient.
		await appendFile(watcher, "not the dispatcher");
		try {
			await refuseLaunch();
		} finally {
			await copyFile(dispatcher, watcher);
		}
	}, 30_000);

	it.each([false, true])(
		"switches only after host and helper exit while protecting a late A lookup (launcher lost=%s)",
		async (lost) => {
			await select(first);
			const dir = await mkdtemp(join(temporary, "signals-"));
			const signal = (name: string) => writeFile(join(dir, name), "");
			const observe = (name: string) =>
				vi.waitFor(
					async () => {
						const value = await readFile(join(dir, name), "utf8");
						expect(value).not.toBe("");
						return value;
					},
					{ timeout: 10_000 },
				);
			const common = `
const fs = require('node:fs'), path = require('node:path'), cp = require('node:child_process');
const pause = new Int32Array(new SharedArrayBuffer(4)), deadline = Date.now() + 35_000;
function wait(until) {
    while (!until()) {
        if (Date.now() > deadline) process.exit(1);
        Atomics.wait(pause, 0, 0, 25);
    }
}
function flag(name) { return fs.existsSync(path.join(__dirname, name)); }
function report(name, body) { fs.writeFileSync(path.join(__dirname, name), body); }
function check(fd) {
    if (fs.fstatSync(fd, {bigint:true}).ino !== fs.statSync(process.env.QUARTERDECK_INSTALLATION_LOCK_PATH, {bigint:true}).ino) throw Error('wrong lock');
}
`;
			await writeFile(
				join(dir, "host.cjs"),
				`${common}
check(198);
const isolation = path.join(path.dirname(process.execPath), 'resources/runtime/admission-isolation.node');
require('node:assert/strict').deepStrictEqual(require(isolation), { isolatedFd: 198, shutdownLevel: 0x300 });
check(198);
report('host', JSON.stringify([process.execPath, process.env.QUARTERDECK_INSTALLATION_ID, process.cwd()]));
wait(() => flag('quit'));
process.env.PATH = path.join(path.dirname(process.execPath), 'resources/runtime/bin') + ';' + process.env.PATH;
for (const name of ['helper', 'survivor']) {
    cp.spawn(${JSON.stringify(process.execPath)}, [path.join(__dirname, name + '.cjs'), String(process.pid)], {
        detached:true, windowsHide:true, stdio:name === 'helper' ? ['ignore','ignore','ignore','ignore',198] : 'ignore',
        env: { ...process.env, QUARTERDECK_INSTALLATION_LOCK_FD: '4', ISOLATION_MODULE: isolation }
    }).unref();
}
`,
			);
			await writeFile(
				join(dir, "helper.cjs"),
				`${common}
check(4);
require('node:assert/strict').deepStrictEqual(require(process.env.ISOLATION_MODULE), { isolatedFd: 4, shutdownLevel: 0x180 });
check(4);
cp.spawn(process.execPath, [path.join(__dirname, 'nested.cjs')], {
    detached:true, windowsHide:true, stdio:'ignore'
}).unref();
wait(() => { try { process.kill(Number(process.argv[2]), 0); return false; } catch (e) { return e.code === 'ESRCH'; } });
report('helper', 'host exited');
wait(() => flag('release'));
`,
			);
			await writeFile(
				join(dir, "nested.cjs"),
				`${common}
report('nested', String(process.pid));
wait(() => flag('finish'));
`,
			);
			await writeFile(
				join(dir, "survivor.cjs"),
				`${common}
report('survivor', String(process.pid));
wait(() => flag('switched'));
report('late', cp.execFileSync('node.exe', ['-p', 'process.execPath'], {windowsHide:true, timeout:5000}));
wait(() => flag('finish'));
`,
			);
			const launch = spawn(dispatcher, [join(dir, "host.cjs")], {
				windowsHide: true,
				stdio: "ignore",
				env: { ...process.env, QUARTERDECK_INSTALLATION_ID: "stale" },
			});
			const closed = new Promise<void>((accept) => launch.once("close", () => accept()));
			try {
				expect(JSON.parse(await observe("host"))).toEqual([first.host, first.selection.installId, metadata]);
				if (lost) {
					expect(launch.kill()).toBe(true);
					await closed;
				}
				await expect(mutate(gate)).rejects.toMatchObject({ code: 76 });
				await signal("quit");
				await observe("helper"); // Explicit fd 4 outlives the admitted host.
				const pid = await observe("survivor"); // This independent descendant got no gate.
				const prefix = `${basename(first.lock)}.launch-`;
				const markers = (await readdir(metadata)).filter((name) => name.startsWith(prefix));
				expect(markers).toHaveLength(1);
				const job = markers[0].slice(prefix.length);
				await execute(dispatcher, ["--quarterdeck-test-job-member", job, pid], options);
				const nested = await observe("nested");
				await expect(mutate(gate)).rejects.toMatchObject({ code: 76 });
				await signal("release");
				await select(second);
				// Neither the desktop's nor the helper's ordinary child may keep the selector gate.
				await execute(dispatcher, ["--quarterdeck-test-job-member", job, nested], options);
				await expect(mutate(first.lock)).rejects.toMatchObject({ code: 76 });
				await mutate(second.lock);
				const { stdout } = await execute(
					dispatcher,
					["-p", "JSON.stringify([process.execPath, process.env.QUARTERDECK_INSTALLATION_ID])"],
					options,
				);
				expect(JSON.parse(stdout)).toEqual([second.host, second.selection.installId]);
				await signal("switched");
				expect((await observe("late")).trim()).toBe(first.node);
				if (!lost) expect(launch.exitCode).toBeNull();
			} finally {
				await Promise.all(["quit", "release", "switched", "finish"].map(signal));
				await closed;
			}
			if (!lost) expect(launch.exitCode).toBe(0);
			await mutate(first.lock);
			const records = (await readdir(metadata)).filter((name) => name.includes(".launch-"));
			for (const lock of [first.lock, second.lock, gate])
				expect(records.some((name) => name.startsWith(`${basename(lock)}.`))).toBe(false);
		},
		50_000,
	);

	it("losing both monitors leaves only generation evidence, not an inherited generation handle in the host", async () => {
		const abandoned = await generation(randomUUID());
		await select(abandoned);
		const finish = join(temporary, "finish-abandoned");
		const script = `
require('node:fs').fstatSync(198);
setTimeout(() => process.exit(1), 20_000).unref();
setInterval(() => { if (require('node:fs').existsSync(${JSON.stringify(finish)})) process.exit(0); }, 25);
console.log('HELPER_READY');`;
		const child = spawn(dispatcher, ["-e", script], {
			windowsHide: true,
			stdio: ["ignore", "pipe", "pipe"],
			env: { ...process.env, QUARTERDECK_TEST_WATCHER: "abandon" },
		});
		const exited = new Promise<void>((accept) => child.once("exit", () => accept()));
		const closed = new Promise<void>((accept) => child.once("close", () => accept()));
		try {
			await ready(child);
			expect(child.kill()).toBe(true);
			await exited;
			// A leaked generation handle would be busy (76), not unconfirmed (74).
			await expect(mutate(abandoned.lock)).rejects.toMatchObject({ code: 74 });
			await expect(mutate(gate)).rejects.toMatchObject({ code: 76 });
		} finally {
			await writeFile(finish, "");
			await closed;
		}
		const prefix = `${basename(abandoned.lock)}.launch-`;
		const records = (await readdir(metadata)).filter((name) => name.startsWith(prefix));
		expect(records).toHaveLength(1);
		const marker = join(metadata, records[0]);
		const evidence = await readFile(marker);
		await select(second);
		await expect(mutate(abandoned.lock)).rejects.toMatchObject({ code: 74 });
		await mutate(second.lock);
		expect(await readFile(marker)).toEqual(evidence);
	}, 30_000);
});

describe.skipIf(process.platform !== "win32")("native Windows installation admission", () => {
	beforeAll(async () => {
		const parent = resolve("desktop/.cache/test-results");
		await mkdir(parent, { recursive: true });
		root = await mkdtemp(join(parent, "windows admission 项目-"));
		await ensurePrivateDirectory(root);
		executable = join(root, "admission.exe");
		await execute(
			process.execPath,
			[resolve("desktop/scripts/windows-native-admission.mjs"), "--output", executable, "--test"],
			{ timeout: 120000, windowsHide: true },
		);
		const runtime = join(root, "host", "resources", "runtime");
		await mkdir(runtime, { recursive: true });
		await copyFile(executable, join(runtime, "installation-admission.exe"));
		production = join(root, "production.exe");
		await execute(
			process.execPath,
			[resolve("desktop/scripts/windows-native-admission.mjs"), "--output", production],
			{ timeout: 120000, windowsHide: true },
		);
	}, 130000);
	afterAll(async () => {
		if (root) await rm(root, { recursive: true, force: true });
	});
	it("retains exclusive admission in the installer after its native helper has exited", async () => {
		const lock = join(root, "mutation.lock");
		const lease = await acquire(lock);
		try {
			await expect(rm(lock)).rejects.toThrow();
			await expectBusy(lock, 76);
			await expect(release(lock, { ...lease, birth: "1" })).rejects.toThrow();
			await expectBusy(lock, 76);
		} finally {
			await release(lock, lease);
		}
		await release(lock, await acquire(lock));
	}, 30_000);
	it("releases through the shared API after the source helper is moved or removed", async () => {
		const source = join(root, "source-helper.exe");
		const moved = join(root, "moved-helper.exe");
		await copyFile(executable, source);
		const lock = join(root, "shared-api.lock");
		const releaseLease = await acquireDesktopMutation(source, lock);
		try {
			await rename(source, moved);
			await rm(moved);
			await expectBusy(lock, 76);
		} finally {
			const first = releaseLease();
			expect(releaseLease()).toBe(first);
			await first;
		}
		await releaseLease();
		await release(lock, await acquire(lock));
		expect((await readdir(root)).filter((name) => name.startsWith(".mutation-"))).toEqual([]);
	});
	it("recovers after a real installer exits without releasing its Windows lease", async () => {
		const metadata = join(root, "interrupted-installer");
		await ensurePrivateDirectory(metadata);
		const lock = join(metadata, "admission.lock");
		const module = pathToFileURL(resolve("src/desktop-install/windows-admission.ts")).href;
		const script = `import {acquireWindowsDesktopMutation} from ${JSON.stringify(module)};
await acquireWindowsDesktopMutation(${JSON.stringify(executable)}, ${JSON.stringify(lock)});
process.exit(79);`;
		await expect(
			execute(process.execPath, ["--import", import.meta.resolve("tsx"), "--input-type=module", "-e", script], {
				timeout: 25000,
				windowsHide: true,
			}),
		).rejects.toMatchObject({ code: 79 });
		const helpers = async () => (await readdir(metadata)).filter((name) => name.startsWith(".mutation-"));
		expect(await helpers()).toHaveLength(1);
		await (await acquireDesktopMutation(executable, lock))();
		expect(await helpers()).toEqual([]);
	}, 45000);
	it("refuses to hand custody to a missing or mismatched backup image", async () => {
		const app = join(root, "broken-app");
		const runtime = join(app, "host", "resources", "runtime");
		await mkdir(runtime, { recursive: true });
		const launcher = join(app, "Quarterdeck.exe");
		await copyFile(executable, launcher);
		const lock = join(root, "broken-image.lock");
		// The production binary also speaks the watcher protocol. A successful
		// handshake alone would incorrectly let this mismatched app start.
		for (const missing of [true, false]) {
			if (!missing) await copyFile(production, join(runtime, "installation-admission.exe"));
			await expect(
				execute(launcher, ["--quarterdeck-test-exec", lock, process.execPath, "--version"], {
					timeout: 10000,
					windowsHide: true,
				}),
			).rejects.toMatchObject({ code: 73, stdout: "", stderr: expect.stringContaining("descendant custody") });
			await release(lock, await acquire(lock));
		}
	});
	it("inherits a real CRT descriptor and preserves quoted Unicode and backslash arguments", async () => {
		const lock = join(root, "arguments.lock");
		const expected = ["a b", 'quote"value', "D:\\项目\\trailing\\", "$(literal) %PATH% & text", ""];
		const script = "require('node:fs').fstatSync(198); console.log(JSON.stringify(process.argv.slice(1)));";
		const { stdout } = await execute(
			executable,
			["--quarterdeck-test-exec", lock, process.execPath, "-e", script, ...expected],
			{ timeout: 10000, windowsHide: true },
		);
		expect(JSON.parse(stdout)).toEqual(expected);
	});
	it("keeps relative driver writes outside the verified host tree and the launching project", async () => {
		const metadata = join(root, "private-metadata");
		await ensurePrivateDirectory(metadata);
		const script = `if(process.cwd().toLowerCase() === ${JSON.stringify(metadata.toLowerCase())}) require('node:fs').mkdirSync('synthetic-driver-log');console.log(process.cwd())`;
		const { stdout } = await execute(
			executable,
			["--quarterdeck-test-exec", join(metadata, "admission.lock"), process.execPath, "-e", script],
			{ cwd: root, timeout: 10000, windowsHide: true },
		);
		expect(stdout.trim().toLowerCase()).toBe(metadata.toLowerCase());
		expect(await readdir(metadata)).toContain("synthetic-driver-log");
	});

	it("exposes inherited admission through the production descriptor validator", async () => {
		const lock = join(root, "descriptor.lock");
		const module = pathToFileURL(resolve("src/desktop-install/admission.ts")).href;
		const script = `import {getDesktopAdmissionDescriptor} from ${JSON.stringify(module)}; console.log(JSON.stringify(getDesktopAdmissionDescriptor()));`;
		const { stdout } = await execute(
			executable,
			[
				"--quarterdeck-test-exec",
				lock,
				process.execPath,
				"--import",
				import.meta.resolve("tsx"),
				"--input-type=module",
				"-e",
				script,
			],
			{ timeout: 10000, windowsHide: true },
		);
		expect(JSON.parse(stdout)).toEqual({ fd: 198, path: lock });
	});
	it("keeps arbitrary lock paths and test-only commands out of the production helper", async () => {
		await expect(
			execute(production, ["--quarterdeck-acquire-mutation", join(root, "foreign.lock")], {
				timeout: 10000,
				windowsHide: true,
			}),
		).rejects.toMatchObject({ code: 73 });
		await expect(
			execute(production, ["--quarterdeck-test-exec", join(root, "foreign.lock"), process.execPath, "--version"], {
				timeout: 10000,
				windowsHide: true,
			}),
		).rejects.toMatchObject({ code: 73 });
		await expect(
			execute(production, ["--quarterdeck-test-explorer"], { timeout: 10000, windowsHide: true }),
		).rejects.toMatchObject({ code: 73 });
	});
	it.each([
		["relative-target", "", ""],
		["\\\\?\\C:\\Synthetic\\not-an-app.exe", "", ""],
		["quarterdeck-test-unregistered-scheme:synthetic-target", "", ""],
		["C:\\Synthetic\\not-an-app.exe", "invalid\nargument", ""],
		["C:\\Synthetic\\not-an-app.exe", "", "relative-directory"],
	])("refuses invalid Explorer launch inputs before contacting the desktop: %s", async (target, args, cwd) => {
		await expect(
			execute(production, ["--quarterdeck-open-desktop-target", target, args, cwd], {
				timeout: 10000,
				windowsHide: true,
			}),
		).rejects.toMatchObject({
			code: 73,
			stderr: expect.stringContaining("invalid open arguments"),
		});
	});
	it("preserves the private Node IPC channel through native admission", async () => {
		const lock = join(root, "ipc.lock");
		const script = "process.send({admitted:require('node:fs').fstatSync(198).isFile()});process.disconnect();";
		const child = spawn(executable, ["--quarterdeck-test-exec", lock, process.execPath, "-e", script], {
			stdio: ["ignore", "ignore", "pipe", "ipc"],
			windowsHide: true,
		});
		const closed = new Promise<void>((accept) => child.once("close", () => accept()));
		try {
			const message = await new Promise<unknown>((accept, reject) => {
				let stderr = "";
				child.stderr?.on("data", (chunk: Buffer) => {
					stderr += chunk.toString();
				});
				const timer = setTimeout(
					() => reject(new Error(`Admitted Node IPC channel did not respond: ${stderr}`)),
					5000,
				);
				child.once("message", (value) => {
					clearTimeout(timer);
					accept(value);
				});
				child.once("error", (error) => {
					clearTimeout(timer);
					reject(error);
				});
				child.once("close", (code) => {
					clearTimeout(timer);
					reject(new Error(`Admitted IPC child exited ${code} before sending a message: ${stderr}`));
				});
			});
			expect(message).toEqual({ admitted: true });
			await closed;
			expect(child.exitCode).toBe(0);
		} finally {
			child.kill();
			await closed;
		}
	});
	it.each([
		[true, false],
		[true, true],
		[false, false],
		[false, true],
	])(
		"protects a surviving descendant (inherits admission=%s, launcher killed=%s)",
		async (inherits, killed) => {
			const lock = join(root, `survivor-${inherits}-${killed}.lock`);
			const { child, exited, stop } = launchSurvivor(lock, inherits);
			try {
				// Readiness comes from the descendant only after its admitted parent has exited.
				await ready(child);
				if (killed) {
					expect(child.kill()).toBe(true);
					await exited;
				}
				// Even without the launcher or an inherited descriptor in the command,
				// the watcher holds shared admission until the exact job drains.
				await expectBusy(lock, 76);
				if (!killed) expect(child.exitCode).toBeNull();
			} finally {
				await stop();
			}
			if (!killed) {
				expect(child.exitCode).toBe(0);
				// Normal exit must finish the watcher handoff, not leave cleanup running after the launcher exits.
				expect((await readdir(root)).some((name) => name.startsWith(`${basename(lock)}.launch-`))).toBe(false);
			}
			// On launcher loss the same boot must admit mutation once the backup drains the exact job.
			await release(lock, await acquire(lock));
		},
		30_000,
	);
	it("retains evidence after losing both monitors until a different Windows kernel is proven", async () => {
		const lock = join(root, "both-monitors-lost.lock");
		const { child, exited, stop } = launchSurvivor(lock, false, "abandon");
		try {
			await ready(child);
			expect(child.kill()).toBe(true);
			await exited;
			await expectBusy(lock, 74);
		} finally {
			await stop();
		}
		// The missing job and zero visible PIDs are not proof of a clean exit.
		await expectBusy(lock, 74);
		await release(lock, await acquire(lock, true));
		await release(lock, await acquire(lock));
	}, 30_000);
	it("finishes the same link preflight when the launcher exits before a slow managed command", async () => {
		const local = join(root, "AppData", "Local");
		const app = join(local, "Programs", "Quarterdeck");
		const metadata = join(local, "Quarterdeck", "installation");
		await mkdir(app, { recursive: true });
		await ensurePrivateDirectory(metadata);
		// The installed probe requires a selected dispatcher; an unowned launcher
		// in Programs must not be executed, even when the admission lock exists.
		const installId = randomUUID();
		const receipt = join(metadata, "generations", installId, "receipt.json");
		await mkdir(dirname(receipt), { recursive: true });
		const host = join(app, "versions", installId, "app", "host", "Quarterdeck.exe");
		await mkdir(dirname(host), { recursive: true });
		await writeFile(host, "synthetic host");
		await copyFile(executable, join(app, "Quarterdeck.exe"));
		await copyFile(executable, join(app, "Quarterdeck-watch.exe"));
		await writeFile(receipt, JSON.stringify(localReceipt(root, app, installId, await desktopFileSha256(executable))));
		const selection = {
			schemaVersion: 3,
			installId,
			receiptSha256: await desktopFileSha256(receipt),
			dispatcherSha256: await desktopFileSha256(executable),
			hostSha256: await desktopFileSha256(host),
		};
		await writeFile(join(metadata, "managed-installation.json"), `${JSON.stringify(selection, null, "\t")}\n`);
		const lock = join(metadata, "admission.lock");
		const { child, exited, stop } = launchSurvivor(lock, false);
		try {
			await ready(child);
			const module = pathToFileURL(resolve("scripts/windows-link-admission.mjs")).href;
			const script = `import {assertWindowsLinkAdmissionAvailable} from ${JSON.stringify(module)};
await assertWindowsLinkAdmissionAvailable({userHome: ${JSON.stringify(root)}});`;
			const check = execute(process.execPath, ["--input-type=module", "-e", script], {
				timeout: 20000,
				windowsHide: true,
			});
			// Release the launcher only after the first real native refusal. The
			// watcher must keep the descriptor-free command protected on retry.
			await Promise.race([
				new Promise<void>((accept) => check.child.stdout?.once("data", () => accept())),
				check.then(() => {
					throw new Error("Link preflight skipped live admission.");
				}),
			]);
			expect(child.kill()).toBe(true);
			await exited;
			await stop();
			expect((await check).stdout).toContain("Waiting for Quarterdeck");
			await release(lock, await acquire(lock));
		} finally {
			await stop();
		}
	}, 30_000);
	it("matches runtime System birth, rejects damaged proof and requires a new kernel for modern and legacy launches", async () => {
		const lock = join(root, "legacy-marker.lock");
		const { child, stop } = launchSurvivor(lock, false);
		let markerPath: string;
		let marker: Buffer;
		try {
			await ready(child);
			const names = (await readdir(root)).filter((name) => name.startsWith(`${basename(lock)}.launch-`));
			expect(names).toHaveLength(1);
			markerPath = join(root, names[0]);
			marker = await readFile(markerPath);
			expect(marker).toHaveLength(56);
			expect(marker.subarray(0, 8)).toEqual(Buffer.from("QDLAUNC\x02"));
			const birth = marker.readBigUInt64LE(24).toString(16).padStart(16, "0");
			expect((await readRuntimeBootIdentity())?.split(":")[2]).toBe(birth);
		} finally {
			await stop();
		}
		expect(child.exitCode).toBe(0);
		await release(lock, await acquire(lock));
		// No monitor remains. A flipped GUID or birth byte is damage, not a reboot.
		for (const offset of [8, 24, 32, 40]) {
			const damaged = Buffer.from(marker);
			damaged[offset] ^= 0xff;
			await writeFile(markerPath, damaged);
			await expectBusy(lock, 75);
			expect(await readFile(markerPath)).toEqual(damaged);
		}
		await writeFile(markerPath, marker);
		await expectBusy(lock, 74);
		expect(await readFile(markerPath)).toEqual(marker);
		await release(lock, await acquire(lock, true));
		await expect(readFile(markerPath)).rejects.toMatchObject({ code: "ENOENT" });
		const legacy = Buffer.from(marker.subarray(0, 24));
		legacy[7] = 1;
		await writeFile(markerPath, legacy, { flag: "wx" });
		await expectBusy(lock, 74);
		const observed = await readFile(markerPath);
		expect(observed.subarray(0, 24)).toEqual(legacy);
		expect(observed.subarray(24)).toEqual(marker.subarray(24));
		await expectBusy(lock, 74);
		await writeFile(markerPath, observed.subarray(0, 30));
		await expectBusy(lock, 75);
		await writeFile(markerPath, observed);
		await release(lock, await acquire(lock, true));
		await expect(readFile(markerPath)).rejects.toMatchObject({ code: "ENOENT" });
	}, 30_000);
	it("refuses a reparse-point ancestor and an unprotected metadata directory", async () => {
		const actual = join(root, "actual");
		await ensurePrivateDirectory(actual);
		const alias = join(root, "alias");
		await symlink(actual, alias, "junction");
		await expect(acquireDesktopMutation(executable, join(alias, "admission.lock"))).rejects.toMatchObject({
			code: "installation_changed",
		});
		await expectBusy(join(alias, "admission.lock"), 73, "parent directory: reparse point refused");
		// An unprotected parent outside the protected fixture has inherited broad access.
		const outside = await mkdtemp(join(resolve("desktop/.cache"), "unprotected-admission-"));
		try {
			await expectBusy(join(outside, "admission.lock"), 73, "protected metadata directory:");
		} finally {
			await rm(outside, { recursive: true, force: true });
		}
	});
	it("refuses hard-linked lock files", async () => {
		const lock = join(root, "linked.lock");
		await writeFile(lock, "");
		await link(lock, join(root, "second-link.lock"));
		await expectBusy(lock, 73, "installation lock: not a regular single-link file");
	});
	it("refuses an Administrators access grant even inside protected metadata", async () => {
		const lock = join(root, "administrators-access.lock");
		// Prove the parent and initial lock pass admission before changing the DACL.
		await release(lock, await acquire(lock));
		await execute(resolveWindowsSystem32ExecutablePath("icacls.exe"), [lock, "/grant", "*S-1-5-32-544:(R)"], {
			timeout: 10_000,
			windowsHide: true,
		});
		await expectBusy(
			lock,
			73,
			"installation lock: DACL grants access to a principal other than the current user or LocalSystem",
		);
	});
	it("creates an owned shortcut with Windows app identity and preserves unrelated links", async () => {
		const target = join(root, "app target 项目.exe"),
			other = join(root, "other.exe"),
			shortcut = join(root, "Quarterdeck.lnk");
		await copyFile(executable, target);
		await copyFile(executable, other);
		const shortcutOperation = (operation: string, app = target) =>
			execute(executable, ["--quarterdeck-test-shortcut", operation, app, shortcut], {
				timeout: 10000,
				windowsHide: true,
			});
		await shortcutOperation("install");
		await shortcutOperation("install");
		await shortcutOperation("check");
		await expect(shortcutOperation("install", other)).rejects.toMatchObject({ code: 73 });
		await shortcutOperation("remove", other);
		await shortcutOperation("check");
		await shortcutOperation("remove");
		await expect(shortcutOperation("check")).rejects.toMatchObject({ code: 73 });
		await shortcutOperation("remove");
	});

	it.each([
		"QuarterdeckHost.exe",
		"host/Quarterdeck.exe",
		"versions/fea80151-1f77-46b8-8602-7308b6f47ff6/app/Quarterdeck.exe",
		"versions/fea80151-1f77-46b8-8602-7308b6f47ff6/app/host/Quarterdeck.exe",
	])("repairs a Quarterdeck shortcut retargeted to %s", async (hostPath) => {
		const bootstrap = join(root, "Quarterdeck.exe");
		const host = join(root, hostPath);
		const shortcut = join(root, "Retargeted Quarterdeck.lnk");
		await copyFile(executable, bootstrap);
		await mkdir(dirname(host), { recursive: true });
		await copyFile(executable, host);
		const run = (operation: string, target: string) =>
			execute(executable, ["--quarterdeck-test-shortcut", operation, target, shortcut], {
				timeout: 10_000,
				windowsHide: true,
			});
		await run("install", host);
		await expect(run("check", bootstrap)).rejects.toMatchObject({ code: 73 });
		await run("install", bootstrap);
		await run("check", bootstrap);
		await run("remove", bootstrap);
	});

	it("does not adopt an unrelated shortcut beneath versions", async () => {
		const bootstrap = join(root, "Quarterdeck.exe");
		const target = join(root, "versions/not-an-install-id/app/Quarterdeck.exe");
		const shortcut = join(root, "Unowned Quarterdeck.lnk");
		await mkdir(dirname(target), { recursive: true });
		await copyFile(executable, target);
		await copyFile(executable, bootstrap);
		const run = (operation: string, path: string) =>
			execute(executable, ["--quarterdeck-test-shortcut", operation, path, shortcut], { windowsHide: true });
		await run("install", target);
		await expect(run("install", bootstrap)).rejects.toMatchObject({ code: 73 });
		await run("remove", bootstrap);
		await run("check", target);
	});

	it("hands updates to Explorer outside the application job or refuses on the hosted ARM64 desktop", async () => {
		let expectRefusal = false;
		if (process.env.RUNNER_ENVIRONMENT === "github-hosted" && process.arch === "arm64") {
			// The hosted ARM64 image can have a shell HWND without a desktop in the ShellWindows collection.
			// Only an independent canonical lookup may select the refusal test, never a product error.
			const { stdout } = await execute(executable, ["--quarterdeck-test-explorer"], {
				timeout: 10_000,
				windowsHide: true,
			});
			const desktop = stdout.trim();
			expect(["present registered", "present not-found"]).toContain(desktop);
			expectRefusal = desktop === "present not-found";
		}
		const directory = join(root, "update-broker");
		await ensurePrivateDirectory(directory);
		const marker = join(directory, "ready"),
			finish = join(directory, "finish"),
			done = join(directory, "done"),
			script = join(directory, "Update.ps1"),
			lock = join(directory, "admission.lock");
		const quote = (value: string) => `'${value.replaceAll("'", "''")}'`;
		// Keep PowerShell alive until the assertion finishes rather than racing a fixed sleep.
		await writeFile(
			script,
			`\uFEFF[IO.File]::WriteAllText(${quote(marker)},$PID.ToString())
$timer = [Diagnostics.Stopwatch]::StartNew()
while (-not [IO.File]::Exists(${quote(finish)})) {
    if ($timer.ElapsedMilliseconds -ge 20000) { exit 1 }
    Start-Sleep -Milliseconds 50
}
[IO.File]::WriteAllText(${quote(done)},'done')`,
		);
		// The production helper is safe to run on the refusal path. Use the fixture's SW_HIDE only for success.
		const helper = expectRefusal ? production : executable;
		const main = `
require('node:fs').fstatSync(198);
const result = require('node:child_process').spawnSync(${JSON.stringify(helper)},
    ['--quarterdeck-update-window', ${JSON.stringify(script)}], {stdio:'inherit', windowsHide:true, timeout:10000});
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
`;
		const handoff = execute(executable, ["--quarterdeck-test-exec", lock, process.execPath, "-e", main], {
			timeout: 35_000,
			windowsHide: true,
		});
		let failure: unknown;
		try {
			if (expectRefusal) {
				await expect(handoff).rejects.toMatchObject({
					code: 73,
					stderr: expect.stringContaining(
						"FindWindowSW returned S_FALSE, HRESULT 0x00000001); no worker launched.",
					),
				});
				// A fallback could start asynchronously; give it a chance to write its first receipt.
				await delay(2_000);
				await expect(readFile(marker)).rejects.toMatchObject({ code: "ENOENT" });
				await expect(readFile(done)).rejects.toMatchObject({ code: "ENOENT" });
				console.info("Hosted ARM64 Explorer handoff refused: shell window present, automation desktop not found.");
			} else {
				await handoff;
				const pid = await vi.waitFor(
					async () => {
						const value = Number(await readFile(marker, "utf8"));
						expect(Number.isInteger(value) && value > 0).toBe(true);
						return value;
					},
					{ timeout: 10_000 },
				);
				// Custody has drained and admission is exclusive while this PowerShell is still running.
				const lease = await acquire(lock);
				try {
					process.kill(pid, 0);
					await expect(readFile(done)).rejects.toMatchObject({ code: "ENOENT" });
				} finally {
					await release(lock, lease);
				}
			}
		} catch (error) {
			failure = error;
		} finally {
			try {
				await writeFile(finish, "");
				if (existsSync(marker)) {
					await vi.waitFor(async () => expect(await readFile(done, "utf8")).toBe("done"), { timeout: 10_000 });
				}
			} catch (cause) {
				failure ??= new Error("Synthetic Explorer worker cleanup was not confirmed.", { cause });
			}
		}
		if (failure) throw failure;
	}, 60_000);
});
