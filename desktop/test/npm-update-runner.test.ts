import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
	chmod,
	copyFile,
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	realpath,
	rename,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ensurePrivateDirectory } from "../../src/core/private-directory.js";
import { resolveWindowsPowerShellPath } from "../../src/core/windows-system-paths.js";
import { desktopFileSha256 } from "../../src/desktop-install/files.js";
import type { DesktopInstallation } from "../../src/desktop-install/index.js";
import { desktopGlobalPackageSlot } from "../../src/desktop-install/layout.js";
import {
	createWindowsSelection,
	windowsPayloadPath,
	windowsReceiptPath,
	windowsSelectorSha256,
} from "../../src/desktop-install/windows-selection.js";
import {
	NpmUpdatePreparationError,
	type NpmUpdatePreparationServices,
	type PreparedNpmUpdate,
	prepareNpmUpdate,
} from "../src/npm-update-runner.js";
import * as updateWorker from "../src/npm-update-worker.js";
import {
	cleanupNpmUpdateDirectory,
	identifyUpdateFile,
	NpmUpdateChannel,
	npmUpdateArguments,
	npmUpdateRequestSchema,
	npmUpdateRetryCommand,
	updateEnvironment,
} from "../src/npm-update-worker.js";
import { updateControlPath } from "../src/update-platform.js";

let suite: string;
let workerPath: string;
const fixtures: string[] = [];
const children: ChildProcess[] = [];
const prepared: PreparedNpmUpdate[] = [];
const rawServers: Server[] = [];

beforeAll(async () => {
	suite = await realpath(await mkdtemp(join(process.platform === "darwin" ? "/private/tmp" : tmpdir(), "qd-ut-")));
	workerPath = join(suite, "standalone-worker.mjs");
	await build({
		entryPoints: [fileURLToPath(new URL("../src/npm-update-worker-entry.ts", import.meta.url))],
		outfile: workerPath,
		bundle: true,
		format: "esm",
		platform: "node",
		target: "node22",
		logLevel: "silent",
		// Replace only the OS gate in this private test bundle. The worker must
		// acquire it after Electron exits and recheck all real fixture files inside.
		plugins: [
			{
				name: "synthetic-update-admission",
				setup(plugin) {
					plugin.onResolve({ filter: /\/windows-admission\.js$/ }, () => ({ path: "gate", namespace: "fixture" }));
					plugin.onLoad({ filter: /.*/, namespace: "fixture" }, () => ({
						contents: `
						import { existsSync, writeFileSync, readFileSync, unlinkSync } from "node:fs";
						import { dirname, join } from "node:path";
						export async function acquireWindowsDesktopMutation(launcher, lock) {
							const root = dirname(lock);
							if (lock !== join(root, 'admission.lock') || launcher !== join(dirname(root), 'Programs', 'Quarterdeck', 'Quarterdeck.exe')) throw new Error('Wrong admission target');
							writeFileSync(join(root, 'probed'), 'true');
							if (existsSync(join(root, 'busy'))) throw new Error('Admission occupied');
							if (existsSync(join(root, 'start-transaction'))) writeFileSync(join(root, 'transaction.json'), '{}');
							if (existsSync(join(root, 'switch'))) writeFileSync(join(root, 'managed-installation.json'), readFileSync(join(root, 'switch')));
							return async () => {
								writeFileSync(join(root, 'released'), 'true');
								const selector = join(root, 'managed-installation.json');
								if (existsSync(join(root, 'switch-at-release'))) writeFileSync(selector, readFileSync(join(root, 'next')));
								if (existsSync(join(root, 'uninstall-at-release'))) unlinkSync(selector);
							};
						}
					`,
					}));
				},
			},
		],
	});
	// Load the real npm lifecycle adapter from synthetic npm. Stub only the
	// installer effects, including its second, independent selection check.
	await build({
		entryPoints: [fileURLToPath(new URL("../../src/npm-install.ts", import.meta.url))],
		outfile: join(suite, "hook.mjs"),
		bundle: true,
		format: "esm",
		platform: "node",
		target: "node22",
		plugins: [
			{
				name: "synthetic-installation",
				setup(plugin) {
					plugin.onResolve({ filter: /\/desktop-install\/(index|legacy)\.js$/ }, () => ({
						path: "installer",
						namespace: "fixture",
					}));
					plugin.onLoad({ filter: /.*/, namespace: "fixture" }, () => ({
						contents: `
						import { copyFileSync, existsSync, readFileSync } from "node:fs";
						import { randomUUID } from "node:crypto";
						export const inventoryLegacyDesktopInstallations = () => [], formatLegacyDesktopMigrationGuidance = () => [];
						export function getDesktopInstallationStatus() { throw new Error('Unexpected status'); }
						export function resolveDesktopInstallationOwner() { throw new Error('Unexpected owner lookup'); }
						export function ensureDesktopInstallation({expectedWindowsSelection}) {
							const { TEST_SELECTOR, TEST_NEXT, TEST_STATUS, TEST_MODE } = process.env;
							const current = existsSync(TEST_SELECTOR) ? JSON.parse(readFileSync(TEST_SELECTOR)) : null;
							if (!expectedWindowsSelection || JSON.stringify(current) !== JSON.stringify(expectedWindowsSelection))
								throw new Error('Installer refused changed predecessor');
							const { installation } = JSON.parse(readFileSync(TEST_STATUS));
							if (TEST_MODE !== 'stale') copyFileSync(TEST_NEXT, TEST_SELECTOR);
							if (TEST_MODE === 'wrong-activation') installation.installId = randomUUID();
							if (TEST_MODE === 'wrong-selector') installation.windowsSelectorSha256 = 'f'.repeat(64);
							return installation;
						}
					`,
					}));
				},
			},
		],
	});
});
afterAll(async () => {
	await rm(suite, { recursive: true, force: true });
});
afterEach(async () => {
	await Promise.all(prepared.splice(0).map((handoff) => handoff.cancel().catch(() => {})));
	await Promise.all(children.splice(0).map(stop));
	await Promise.all(
		rawServers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))),
	);
	await Promise.all(fixtures.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function stop(child: ChildProcess): Promise<void> {
	if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
	await new Promise<void>((resolve) => {
		child.once("exit", () => resolve());
		child.kill("SIGTERM");
	});
}

function observeWorker(child: ChildProcess): Promise<{ code: number | null; output: string }> {
	children.push(child);
	let output = "";
	const collect = (bytes: Buffer) => {
		output += bytes.toString();
	};
	child.stdout?.on("data", collect);
	child.stderr?.on("data", collect);
	child.once("error", (error) => {
		output += error.message;
	});
	return new Promise((resolve) => child.once("close", (code) => resolve({ code, output })));
}

async function exists(path: string): Promise<boolean> {
	try {
		await readFile(path);
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
		throw error;
	}
}

async function fixture(mode = "success", overrides: NodeJS.ProcessEnv = {}, versioned = false) {
	const root = await realpath(await mkdtemp(join(suite, "c'$-")));
	fixtures.push(root);
	const prefix = join(root, "Node's $(unused) `literal` prefix");
	const packageRoot = desktopGlobalPackageSlot(prefix);
	const windows = process.platform === "win32";
	const appPath = windows ? join(root, "Programs", "Quarterdeck") : join(root, "Applications", "Quarterdeck.app");
	const installId = randomUUID();
	const physicalAppPath = versioned ? windowsPayloadPath(appPath, installId) : undefined;
	const bundledBin = join(
		physicalAppPath ?? appPath,
		windows ? "host/resources/runtime/bin" : "Contents/Resources/runtime/bin",
	);
	const packageBin = join(packageRoot, "bin");
	const metadata = join(root, "managed");
	const selectorPath = join(metadata, "managed-installation.json");
	const receiptPath = versioned ? windowsReceiptPath(metadata, installId) : selectorPath;
	const npmRoot = join(prefix, windows ? "node_modules/npm" : "lib/node_modules/npm");
	const npmPath = join(npmRoot, "bin", "npm-cli.js");
	const bin = windows ? prefix : join(prefix, "bin");
	await Promise.all([
		mkdir(join(packageRoot, "dist"), { recursive: true }),
		mkdir(packageBin, { recursive: true }),
		mkdir(bundledBin, { recursive: true }),
		mkdir(dirname(receiptPath), { recursive: true }),
		mkdir(dirname(npmPath), { recursive: true }),
		mkdir(bin, { recursive: true }),
	]);
	const installation: DesktopInstallation = {
		appPath,
		physicalAppPath,
		receiptPath,
		version: "1.0.0",
		arch: process.arch === "arm64" ? "arm64" : "x64",
		source: "release",
		installId,
		buildId: randomUUID(),
		appAsarSha256: "a".repeat(64),
		cleanupPending: false,
		owner: {
			kind: "npm",
			prefix,
			packageRoot,
			packageSlot: packageRoot,
			identity: {
				schemaVersion: 1,
				version: "1.0.0",
				buildId: randomUUID(),
				sourceSha: "b".repeat(40),
				sourceDirty: false,
			},
		},
	};
	const receipt = {
		schemaVersion: 2,
		managedBy: "quarterdeck-npm",
		installId: installation.installId,
		version: installation.version,
		arch: installation.arch,
		source: installation.source,
		appPath,
		bundleId: "io.github.dankhole.quarterdeck",
		buildId: installation.buildId,
		appAsarSha256: installation.appAsarSha256,
		appTreeSha256: "c".repeat(64),
		desktopLaunchProtocolVersion: 1,
		updatesEnabled: false,
		owner: installation.owner,
		...(windows ? { distributionMode: "windows-unsigned" } : {}),
		signing: windows ? { verified: false, teamId: null } : { verified: true, teamId: "ABCDEFGHIJ" },
		release: {
			manifestSha256: "d".repeat(64),
			containerName: windows ? "synthetic.zip" : "synthetic.dmg",
			containerSha256: "e".repeat(64),
			sourceSha: "b".repeat(40),
		},
	};
	const newId = randomUUID();
	const updated = {
		...installation,
		installId: newId,
		physicalAppPath: versioned ? windowsPayloadPath(appPath, newId) : undefined,
		receiptPath: versioned ? windowsReceiptPath(metadata, newId) : selectorPath,
		version: "1.1.0",
		owner: {
			...installation.owner,
			identity: { ...installation.owner.identity, version: "1.1.0", buildId: randomUUID() },
		},
	};
	await Promise.all([
		writeFile(receiptPath, JSON.stringify(receipt)),
		writeFile(
			join(packageRoot, "package.json"),
			JSON.stringify({ name: "quarterdeck", version: "1.0.0", type: "module" }),
		),
		writeFile(join(packageRoot, "dist/build-manifest.json"), JSON.stringify(installation.owner.identity)),
		writeFile(
			join(packageRoot, "dist/cli.js"),
			`import {readFileSync,renameSync,symlinkSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
if (JSON.stringify(process.argv.slice(2)) !== JSON.stringify(['desktop','status','--json'])) process.exit(8);
const status = readFileSync(process.env.TEST_STATUS, 'utf8');
const {packageRoot,identity} = JSON.parse(status).installation.owner;
await new Promise(resolve => setTimeout(resolve, Number(process.env.TEST_STATUS_DELAY_MS ?? 0)));
if (process.env.TEST_MODE === 'changed-package') writeFileSync(join(packageRoot,'package.json'), JSON.stringify({name:'quarterdeck',version:'1.2.0'}));
if (process.env.TEST_MODE === 'changed-build') writeFileSync(join(packageRoot,'dist/build-manifest.json'), JSON.stringify({...identity,sourceDirty:true}));
if (process.env.TEST_MODE === 'changed-slot') {
	renameSync(packageRoot, packageRoot + '-other');
	symlinkSync(packageRoot + '-other', packageRoot, 'junction');
}
console.log(status);`,
		),
		writeFile(join(npmRoot, "package.json"), JSON.stringify({ name: "npm", version: "11.19.1", type: "module" })),
	]);
	if (windows && !versioned) await writeFile(join(appPath, "Quarterdeck.exe"), "legacy launcher");
	if (physicalAppPath && updated.physicalAppPath) {
		for (const file of ["Quarterdeck.exe", "Quarterdeck-watch.exe"])
			await writeFile(join(appPath, file), "Quarterdeck-Windows-Selector-v3");
		await writeFile(join(physicalAppPath, "host", "Quarterdeck.exe"), "first");
		await mkdir(join(updated.physicalAppPath, "host"), { recursive: true });
		await writeFile(join(updated.physicalAppPath, "host", "Quarterdeck.exe"), "second");
		await mkdir(dirname(updated.receiptPath), { recursive: true });
		await writeFile(
			updated.receiptPath,
			JSON.stringify({ ...receipt, version: updated.version, installId: newId, owner: updated.owner }),
		);
		for (const [id, target] of [
			[installId, selectorPath],
			[newId, join(metadata, "next")],
		] as const) {
			const selection = await createWindowsSelection(metadata, appPath, id);
			if (id === installId) installation.windowsSelectorSha256 = windowsSelectorSha256(selection);
			else updated.windowsSelectorSha256 = windowsSelectorSha256(selection);
			await writeFile(target, `${JSON.stringify(selection, null, "\t")}\n`);
		}
	}
	await writeFile(
		join(root, "status.json"),
		JSON.stringify({ state: "ready", pending: false, installation: updated }),
	);
	if (versioned) await copyFile(join(suite, "hook.mjs"), join(dirname(npmPath), "hook.mjs"));
	await writeFile(
		npmPath,
		`#!/usr/bin/env node
import {readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
${versioned ? "import {installNpmDesktopPair} from './hook.mjs';" : ""}
if (process.argv[2] === '--version') { console.log('11.19.1'); process.exit(0); }
writeFileSync(process.env.TEST_TRACE, JSON.stringify({args:process.argv.slice(2),PATH:process.env.PATH,installMode:process.env.QUARTERDECK_INSTALL_MODE,expected:process.env.QUARTERDECK_EXPECTED_WINDOWS_SELECTION,ignoreScripts:process.env.npm_config_ignore_scripts,lockFd:process.env.QUARTERDECK_INSTALLATION_LOCK_FD,nodeOptions:process.env.NODE_OPTIONS,secret:process.env.TEST_SECRET}));
console.log('synthetic npm lifecycle output');
if (process.env.TEST_MODE === 'failure') process.exit(17);
const result=JSON.parse(readFileSync(process.env.TEST_STATUS,'utf8'));
const {packageRoot,identity}=result.installation.owner;
writeFileSync(join(packageRoot,'package.json'),JSON.stringify({name:'quarterdeck',version:identity.version,type:'module'}));
writeFileSync(join(packageRoot,'dist/build-manifest.json'),JSON.stringify(identity));
if (process.env.TEST_SELECTOR && process.env.npm_config_ignore_scripts !== 'true') await installNpmDesktopPair(result.installation.version, result.installation.owner);
if (process.env.TEST_MODE === 'status-selector') result.installation.windowsSelectorSha256 = 'f'.repeat(64);
if (process.env.TEST_MODE === 'mismatch' || (!process.env.TEST_SELECTOR && process.env.npm_config_ignore_scripts === 'true')) result.installation.version='1.0.0';
if (process.env.TEST_MODE === 'owner') result.installation.owner.prefix+='/other';
if (process.env.TEST_MODE === 'pending') result.pending=true;
if (process.env.TEST_MODE === 'local') result.installation.source='local';
writeFileSync(process.env.TEST_STATUS,JSON.stringify(result));
`,
	);
	await chmod(npmPath, 0o700);
	if (windows) await writeFile(join(bin, "npm.cmd"), "@echo synthetic npm shim");
	else await symlink(npmPath, join(bin, "npm"));
	const node = await realpath(process.execPath);
	const parent = spawn(node, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", env: { PATH: dirname(node) } });
	children.push(parent);
	if (!parent.pid) throw new Error("Synthetic parent did not start.");
	let workerFinished: ReturnType<typeof observeWorker> | undefined;
	let handoffDirectory = "";
	const environment: NodeJS.ProcessEnv = {
		HOME: root,
		USERPROFILE: root,
		PATH: [bin, bundledBin, packageBin, dirname(node), ...(windows ? [] : ["/usr/bin", "/bin"])].join(delimiter),
		...(versioned ? { TEST_SELECTOR: selectorPath, TEST_NEXT: join(metadata, "next") } : {}),
		TEST_TRACE: join(root, "trace.json"),
		TEST_STATUS: join(root, "status.json"),
		TEST_MODE: mode,
		TEST_SECRET: "synthetic-in-memory-only",
		QUARTERDECK_INSTALLATION_LOCK_FD: "99",
		QUARTERDECK_INSTALLATION_LOCK_PATH: "/synthetic/lock",
		QUARTERDECK_INSTALL_MODE: "browser",
		quarterdeck_expected_windows_selection: "inherited injection",
		NODE_OPTIONS: "--require /synthetic/injection.js",
		...overrides,
	};
	const prepare = async (services: NpmUpdatePreparationServices = {}) => {
		const handoff = await prepareNpmUpdate(
			{ installation, targetVersion: "1.1.0", environment, parentPid: parent.pid },
			{
				workerPath,
				windowsLauncherPid: parent.pid,
				temporaryRoot: root,
				readinessTimeoutMs: 5_000,
				authorizationTimeoutMs: 5_000,
				parentExitTimeoutMs: 1_000,
				async launchTerminal(commandPath, nodePath, privateWorker, directory) {
					handoffDirectory = directory;
					const script = await readFile(commandPath, "utf8");
					expect(script).toContain(
						process.platform === "win32" ? "GetEnvironmentVariables" : "exec /usr/bin/env -i",
					);
					expect(script).toContain(nodePath.replaceAll("'", process.platform === "win32" ? "''" : "'\"'\"'"));
					expect(script).not.toContain("synthetic-in-memory-only");
					expect(await readFile(join(directory, "request.json"), "utf8")).not.toContain(
						"synthetic-in-memory-only",
					);
					expect(privateWorker.startsWith(root)).toBe(true);
					const command = windows ? resolveWindowsPowerShellPath() : "/bin/sh";
					const args = windows
						? ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", commandPath]
						: [commandPath];
					workerFinished = observeWorker(
						spawn(command, args, {
							stdio: ["ignore", "pipe", "pipe"],
							env: windows ? { SystemRoot: process.env.SystemRoot } : { PATH: "/usr/bin:/bin" },
							cwd: windows ? root : "/",
							windowsHide: true,
						}),
					);
				},
				...services,
			},
		);
		prepared.push(handoff);
		return {
			...handoff,
			async launch() {
				try {
					await handoff.launch();
				} catch (error) {
					if (!workerFinished) throw error;
					const { code, output } = await workerFinished;
					throw new Error(`Synthetic worker closed (${code}) during launch: ${output}`, { cause: error });
				}
			},
		};
	};
	const finished = async () => {
		if (!workerFinished) throw new Error("No synthetic worker was launched.");
		return await workerFinished;
	};
	return {
		root,
		metadata,
		selectorPath,
		bundledBin,
		packageBin,
		npmPath,
		installation,
		receipt,
		parent,
		environment,
		prepare,
		finished,
		directory: () => handoffDirectory,
		tracePath: join(root, "trace.json"),
	};
}

async function rawWorker(f: Awaited<ReturnType<typeof fixture>>) {
	const directory = await realpath(await mkdtemp(join(f.root, "raw-")));
	await ensurePrivateDirectory(directory);
	const installation = f.installation;
	const request = npmUpdateRequestSchema.parse({
		schemaVersion: 1,
		token: "f".repeat(64),
		createdAt: Date.now(),
		parentPid: f.parent.pid,
		windowsLauncherPid: process.platform === "win32" ? f.parent.pid : null,
		npmVersion: "11.19.1",
		authorizationTimeoutMs: 5_000,
		parentExitTimeoutMs: 1_000,
		verificationTimeoutMs: 5_000,
		targetVersion: "1.1.0",
		node: await identifyUpdateFile(process.execPath),
		npm: await identifyUpdateFile(f.npmPath),
		installation: {
			appPath: installation.appPath,
			legacyLauncherSha256:
				process.platform === "win32"
					? await desktopFileSha256(join(installation.appPath, "Quarterdeck.exe"))
					: undefined,
			receiptPath: installation.receiptPath,
			installId: installation.installId,
			version: installation.version,
			buildId: installation.buildId,
			appAsarSha256: installation.appAsarSha256,
			owner: installation.owner,
		},
	});
	await copyFile(workerPath, join(directory, "worker.mjs"));
	await writeFile(join(directory, "request.json"), JSON.stringify(request), { mode: 0o600 });
	let resolveChannel: (channel: NpmUpdateChannel) => void = () => {};
	const admitted = new Promise<NpmUpdateChannel>((resolve) => {
		resolveChannel = resolve;
	});
	const server = createServer((socket) => resolveChannel(new NpmUpdateChannel(socket)));
	rawServers.push(server);
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(updateControlPath(directory), resolve);
	});
	const finished = observeWorker(
		spawn(request.node.path, [join(directory, "worker.mjs"), directory], {
			env: process.platform === "win32" ? { SystemRoot: process.env.SystemRoot } : { PATH: "/usr/bin:/bin" },
			stdio: ["ignore", "pipe", "pipe"],
		}),
	);
	const channel = await Promise.race([
		admitted,
		finished.then(({ code, output }) => {
			throw new Error(`Synthetic worker closed (${code}) before connecting: ${output}`);
		}),
	]);
	try {
		expect(await channel.next()).toEqual({ kind: "hello", token: request.token });
		await channel.send({ kind: "environment", environment: f.environment });
		expect(await channel.next()).toEqual({ kind: "ready" });
	} catch (error) {
		channel.socket.destroy();
		const { code, output } = await finished;
		throw new Error(`Synthetic worker closed (${code}) during readiness: ${output}`, { cause: error });
	}
	return { channel, finished, directory };
}

// These process integration tests probe Node/npm and repeatedly hash the real executable.
// Windows additionally starts PowerShell for ACL checks; allow that overhead without
// changing the worker's authorization or parent-exit deadlines.
describe("private npm update handoff", { timeout: process.platform === "win32" ? 45_000 : 15_000 }, () => {
	it.each([undefined, "browser", "desktop"])(
		"explicitly updates the desktop pair with inherited %s install mode",
		(installMode) => {
			expect(
				updateEnvironment({ QUARTERDECK_INSTALL_MODE: installMode }, process.execPath).QUARTERDECK_INSTALL_MODE,
			).toBe("desktop");
			expect(npmUpdateRetryCommand("/synthetic/prefix", "1.1.0")).toBe(
				`${process.platform === "win32" ? "$env:QUARTERDECK_INSTALL_MODE='desktop';" : "QUARTERDECK_INSTALL_MODE=desktop"} npm 'install' '--global' '--prefix' '/synthetic/prefix' '--registry=https://registry.npmjs.org/' '--foreground-scripts' 'quarterdeck@1.1.0'`,
			);
		},
	);
	it("acknowledges readiness, waits for parent exit, updates the exact owning prefix, and removes private files", async () => {
		const f = await fixture();
		const handoff = await f.prepare();
		await handoff.launch();
		expect(await exists(f.tracePath)).toBe(false);
		await handoff.authorize();
		handoff.commit();
		expect(await exists(f.tracePath)).toBe(false);
		await stop(f.parent);
		expect(await f.finished()).toMatchObject({
			code: 0,
			output: expect.stringContaining("1.1.0 and its desktop app were verified"),
		});
		const trace = JSON.parse(await readFile(f.tracePath, "utf8"));
		expect(trace.args).toEqual(npmUpdateArguments(f.installation.owner.prefix, "1.1.0"));
		expect(trace.installMode).toBe("desktop");
		expect(trace.expected).toBeUndefined();
		const paths = trace.PATH.split(delimiter);
		expect(paths[0]).toBe(dirname(await realpath(process.execPath)));
		expect(paths).not.toContain(await realpath(f.bundledBin));
		expect(paths).not.toContain(await realpath(f.packageBin));
		expect(trace.lockFd).toBeUndefined();
		expect(trace.nodeOptions).toBeUndefined();
		expect(trace.secret).toBe("synthetic-in-memory-only");
		await expect(readdir(f.directory())).rejects.toMatchObject({ code: "ENOENT" });
	});

	it.each(["ready", "armed", "committed"])("cancels without npm from %s", async (state) => {
		const f = await fixture();
		const handoff = await f.prepare();
		await handoff.launch();
		if (state !== "ready") await handoff.authorize();
		if (state === "committed") handoff.commit();
		await handoff.cancel();
		expect(await f.finished()).toMatchObject({ code: 0, output: expect.stringContaining("cancelled") });
		expect(await exists(f.tracePath)).toBe(false);
		await expect(readdir(f.directory())).rejects.toMatchObject({ code: "ENOENT" });
	});

	it("refuses owner changes after shutdown authorization", async () => {
		const f = await fixture();
		const handoff = await f.prepare();
		await handoff.launch();
		await handoff.authorize();
		handoff.commit();
		await writeFile(f.installation.receiptPath, JSON.stringify({ ...f.receipt, installId: randomUUID() }));
		await stop(f.parent);
		expect(await f.finished()).toMatchObject({ code: 1, output: expect.stringContaining("owner changed") });
		expect(await exists(f.tracePath)).toBe(false);
	});

	it.each([false, true])("cancels despite a failed cancellation marker, committed=%s", async (committed) => {
		const f = await fixture();
		const handoff = await f.prepare({
			writeCancellationMarker: async () => {
				throw Object.assign(new Error("synthetic disk full"), { code: "ENOSPC" });
			},
		});
		await handoff.launch();
		await handoff.authorize();
		if (committed) handoff.commit();
		// The separately bundled worker must clean up; the app must not race it.
		const appCleanup = vi.spyOn(updateWorker, "cleanupNpmUpdateDirectory");
		try {
			await handoff.cancel();
			expect(appCleanup).not.toHaveBeenCalled();
		} finally {
			appCleanup.mockRestore();
		}
		await stop(f.parent);
		expect((await f.finished()).code).toBe(0);
		expect(await exists(f.tracePath)).toBe(false);
		await expect(readdir(f.directory())).rejects.toMatchObject({ code: "ENOENT" });
	});

	it("does not install when an armed parent exits without a final commit", async () => {
		const f = await fixture();
		const handoff = await f.prepare();
		await handoff.launch();
		await handoff.authorize();
		await stop(f.parent);
		expect((await f.finished()).code).toBe(1);
		expect(await exists(f.tracePath)).toBe(false);
	});

	it("does not install when the parent disappears without authorization", async () => {
		const f = await fixture();
		const handoff = await f.prepare();
		await handoff.launch();
		await stop(f.parent);
		expect(await f.finished()).toMatchObject({ code: 1, output: expect.stringContaining("not authorized") });
		expect(await exists(f.tracePath)).toBe(false);
	});

	it("bounds an authorized parent that never exits", async () => {
		const f = await fixture();
		const handoff = await f.prepare();
		await handoff.launch();
		await handoff.authorize();
		handoff.commit();
		expect(await f.finished()).toMatchObject({ code: 1, output: expect.stringContaining("did not exit") });
		expect(await exists(f.tracePath)).toBe(false);
	});

	it.runIf(process.platform === "win32")(
		"does not touch the npm slot while the native launcher is still draining",
		async () => {
			const f = await fixture();
			const handoff = await f.prepare({ windowsLauncherPid: process.pid });
			await handoff.launch();
			await handoff.authorize();
			handoff.commit();
			await stop(f.parent);
			expect(await f.finished()).toMatchObject({ code: 1, output: expect.stringContaining("launcher") });
			expect(await exists(f.tracePath)).toBe(false);
		},
	);

	it.runIf(process.platform === "win32")(
		"refuses same-ID selector drift since desktop launch before preparing an update",
		async () => {
			const f = await fixture("success", {}, true);
			const selected = JSON.parse(await readFile(f.selectorPath, "utf8"));
			await writeFile(
				f.selectorPath,
				`${JSON.stringify({ ...selected, receiptSha256: "e".repeat(64) }, null, "\t")}\n`,
			);
			await expect(f.prepare()).rejects.toThrow(/changed since launch/u);
			expect(await exists(f.tracePath)).toBe(false);
		},
	);

	it.runIf(process.platform === "win32")(
		"waits for Electron and native admission, not a versioned launcher or watcher",
		async () => {
			const f = await fixture("success", {}, true);
			const retired = join(windowsPayloadPath(f.installation.appPath, randomUUID()), "host/resources/runtime/bin");
			const alias = join(f.root, "old-bin");
			await mkdir(retired, { recursive: true });
			await symlink(retired, alias, "junction");
			f.environment.PATH = [alias, retired, f.environment.PATH].join(delimiter);
			const original = JSON.parse(await readFile(f.selectorPath, "utf8"));
			const handoff = await f.prepare({ windowsLauncherPid: process.pid });
			await handoff.launch();
			await handoff.authorize();
			handoff.commit();
			expect(await exists(join(f.metadata, "probed"))).toBe(false);
			await stop(f.parent);
			expect(await f.finished()).toMatchObject({ code: 0, output: expect.stringContaining("were verified") });
			expect(await exists(join(f.metadata, "released"))).toBe(true);
			const trace = JSON.parse(await readFile(f.tracePath, "utf8"));
			expect(trace.expected).toBe(JSON.stringify(original));
			expect(trace.PATH).not.toContain(f.installation.appPath);
			expect(trace.PATH).not.toContain(alias);
		},
	);

	it.runIf(process.platform === "win32").each([
		["busy", "Admission occupied"],
		["start-transaction", "transaction is pending"],
		["switch", "selected Windows installation changed"],
	])("refuses %s at the selector gate without running npm", async (marker, expected) => {
		const f = await fixture("success", {}, true);
		const handoff = await f.prepare();
		await handoff.launch();
		await handoff.authorize();
		handoff.commit();
		await copyFile(join(f.metadata, "next"), join(f.metadata, marker));
		await stop(f.parent);
		expect(await f.finished()).toMatchObject({ code: 1, output: expect.stringContaining(expected) });
		expect(await exists(join(f.metadata, "probed"))).toBe(true);
		expect(await exists(join(f.metadata, "released"))).toBe(marker !== "busy");
		expect(await exists(f.tracePath)).toBe(false);
	});

	it.runIf(process.platform === "win32").each(["switch-at-release", "uninstall-at-release"])(
		"keeps the authenticated predecessor through npm after %s",
		async (marker) => {
			const f = await fixture("success", {}, true);
			const original = JSON.parse(await readFile(f.selectorPath, "utf8"));
			const handoff = await f.prepare();
			await handoff.launch();
			await handoff.authorize();
			handoff.commit();
			await writeFile(join(f.metadata, marker), "true");
			await stop(f.parent);
			expect(await f.finished()).toMatchObject({
				code: 1,
				output: expect.stringContaining("Installer refused changed predecessor"),
			});
			expect(JSON.parse(await readFile(f.tracePath, "utf8")).expected).toBe(JSON.stringify(original));
			if (marker === "uninstall-at-release") expect(await exists(f.selectorPath)).toBe(false);
			else expect(await readFile(f.selectorPath)).toEqual(await readFile(join(f.metadata, "next")));
		},
	);

	it.runIf(process.platform === "win32")(
		"rejects skipped hooks even when another installer selected the target version",
		async () => {
			const f = await fixture("success", { npm_config_ignore_scripts: "true" }, true);
			const handoff = await f.prepare();
			await handoff.launch();
			await handoff.authorize();
			handoff.commit();
			await writeFile(join(f.metadata, "switch-at-release"), "true");
			await stop(f.parent);
			expect(await f.finished()).toMatchObject({ code: 1, output: expect.stringContaining("did not confirm") });
			expect(await readFile(f.selectorPath)).toEqual(await readFile(join(f.metadata, "next")));
		},
	);

	it.runIf(process.platform === "win32").each(["stale", "wrong-activation", "wrong-selector", "status-selector"])(
		"requires the hook's exact generation to be selected after ready npm status (%s)",
		async (mode) => {
			const f = await fixture(mode, {}, true);
			const handoff = await f.prepare();
			await handoff.launch();
			await handoff.authorize();
			handoff.commit();
			await stop(f.parent);
			expect(await f.finished()).toMatchObject({ code: 1, output: expect.stringContaining("not selected") });
			expect(await exists(f.tracePath)).toBe(true);
		},
	);

	it.runIf(process.platform === "win32")(
		"refuses a handoff under a retired generation before creating private files",
		async () => {
			const f = await fixture("success", {}, true);
			const retired = windowsPayloadPath(f.installation.appPath, randomUUID());
			await mkdir(retired, { recursive: true });
			await expect(f.prepare({ temporaryRoot: retired })).rejects.toThrow("inside the installation");
			expect(await readdir(retired)).toEqual([]);
		},
	);

	it.runIf(process.platform === "win32")("does not run an altered legacy launcher for admission", async () => {
		const f = await fixture();
		const handoff = await f.prepare();
		await handoff.launch();
		await handoff.authorize();
		handoff.commit();
		await writeFile(join(f.installation.appPath, "Quarterdeck.exe"), "changed");
		await stop(f.parent);
		expect(await f.finished()).toMatchObject({ code: 1, output: expect.stringContaining("dispatcher changed") });
		expect(await exists(join(f.metadata, "probed"))).toBe(false);
		expect(await exists(f.tracePath)).toBe(false);
	});

	it("cannot install after an authorization ACK is lost before commit", async () => {
		const f = await fixture();
		const worker = await rawWorker(f);
		await worker.channel.send({ kind: "authorize" });
		expect(await worker.channel.next()).toEqual({ kind: "authorized" });
		worker.channel.socket.destroy();
		await new Promise((resolve) => setTimeout(resolve, 200));
		await stop(f.parent);
		expect((await worker.finished).code).toBe(1);
		expect(await exists(f.tracePath)).toBe(false);
	});

	it("allows committed clean shutdown to outlast socket teardown without a 100ms assumption", async () => {
		const f = await fixture();
		const worker = await rawWorker(f);
		await worker.channel.send({ kind: "authorize" });
		expect(await worker.channel.next()).toEqual({ kind: "authorized" });
		await worker.channel.send({ kind: "commit" });
		worker.channel.socket.end();
		await new Promise((resolve) => setTimeout(resolve, 250));
		expect(await exists(f.tracePath)).toBe(false);
		await stop(f.parent);
		expect(await worker.finished).toMatchObject({ code: 0, output: expect.stringContaining("were verified") });
	});

	it.each(["failure", "mismatch", "owner", "pending", "local"])(
		"shows visible failure and exact retry guidance for %s",
		async (mode) => {
			const f = await fixture(mode);
			const handoff = await f.prepare();
			await handoff.launch();
			await handoff.authorize();
			handoff.commit();
			await stop(f.parent);
			const result = await f.finished();
			expect(result.code).toBe(1);
			expect(result.output).toContain("synthetic npm lifecycle output");
			expect(result.output).toContain("quarterdeck@1.1.0");
			expect(result.output).toContain("did not complete");
			await expect(readdir(f.directory())).rejects.toMatchObject({ code: "ENOENT" });
		},
	);

	it.each([
		["changed-slot", "package slot changed"],
		["changed-package", "package identity changed"],
		["changed-build", "package identity changed"],
	])("rejects a stale ready status after npm changed again (%s)", async (mode, expected) => {
		const f = await fixture(mode, {}, process.platform === "win32");
		const handoff = await f.prepare();
		await handoff.launch();
		await handoff.authorize();
		handoff.commit();
		await stop(f.parent);
		const result = await f.finished();
		expect(result.output).toContain(expected);
		expect(result.output).not.toContain("were verified");
		expect(result.code).toBe(1);
	});

	it("preserves ignore-scripts policy and rejects npm exit zero with an old pair", async () => {
		const f = await fixture("success", { npm_config_ignore_scripts: "true" });
		const handoff = await f.prepare();
		await handoff.launch();
		await handoff.authorize();
		handoff.commit();
		await stop(f.parent);
		expect((await f.finished()).code).toBe(1);
		expect(JSON.parse(await readFile(f.tracePath, "utf8")).ignoreScripts).toBe("true");
	});

	it.each([
		// The deadline includes starting a real Node process, not just its 200 ms delay.
		{ bound: 5_000, expected: 0 },
		{ bound: 100, expected: 1 },
	])("uses a separate bounded full-pair verification deadline: $bound ms", async ({ bound, expected }) => {
		const f = await fixture("success", { TEST_STATUS_DELAY_MS: "200" });
		const handoff = await f.prepare({ verificationTimeoutMs: bound });
		await handoff.launch();
		await handoff.authorize();
		handoff.commit();
		await stop(f.parent);
		const result = await f.finished();
		expect(result.output).toContain("synthetic npm lifecycle output");
		expect(result.output).toContain(expected === 0 ? "were verified" : "could not complete its bounded check");
		expect(result.code).toBe(expected);
	});

	it("rejects missing external Node/npm and offers a pinned manual command", async () => {
		const f = await fixture("success", { PATH: "/synthetic/missing" });
		await expect(f.prepare()).rejects.toBeInstanceOf(NpmUpdatePreparationError);
		await expect(f.prepare()).rejects.toThrow("quarterdeck@1.1.0");
		expect(await exists(f.tracePath)).toBe(false);
	});

	it("preserves the preparation error cause without exposing it in retry guidance", async () => {
		const f = await fixture();
		const missingWorker = join(f.root, "missing-worker.mjs");
		await expect(f.prepare({ workerPath: missingWorker })).rejects.toMatchObject({
			message: expect.not.stringContaining(missingWorker),
			cause: { code: "ENOENT", path: missingWorker },
		});
	});

	it("rejects a PATH with Node but no npm without consulting a global prefix", async () => {
		const f = await fixture();
		const nodeOnly = join(f.root, "node-only");
		await mkdir(nodeOnly);
		if (process.platform === "win32") await copyFile(process.execPath, join(nodeOnly, "node.exe"));
		else await symlink(process.execPath, join(nodeOnly, "node"));
		f.environment.PATH = nodeOnly;
		await expect(f.prepare()).rejects.toThrow("A usable external npm");
		expect(await exists(f.tracePath)).toBe(false);
	});

	it("does not accept bundled Node as the external update tool", async () => {
		const f = await fixture();
		const nodeName = process.platform === "win32" ? "node.exe" : "node";
		await copyFile(process.execPath, join(f.bundledBin, nodeName));
		f.environment.PATH = f.bundledBin;
		await expect(f.prepare()).rejects.toThrow(`A usable external ${nodeName}`);
		expect(await exists(f.tracePath)).toBe(false);
	});

	it.runIf(process.platform === "win32").each(["bundledBin", "packageBin"] as const)(
		"rejects an external npm.cmd whose npm CLI resolves inside %s before probing it",
		async (tree) => {
			const f = await fixture();
			const external = dirname(dirname(f.npmPath));
			const internal = join(f[tree], "npm");
			await rename(external, internal);
			await symlink(internal, external, "junction");
			await writeFile(
				join(internal, "bin/npm-cli.js"),
				`import {writeFileSync} from 'node:fs'; writeFileSync(process.env.TEST_TRACE, 'probed'); console.log('11.19.1');`,
			);
			await expect(f.prepare()).rejects.toThrow("standard external npm");
			expect(await exists(f.tracePath)).toBe(false);
		},
	);

	it("rejects external Node with a different architecture before preparing a handoff", async () => {
		const f = await fixture();
		f.installation.arch = process.arch === "arm64" ? "x64" : "arm64";
		await expect(f.prepare()).rejects.toThrow("same architecture");
		expect(await exists(f.tracePath)).toBe(false);
		expect(await readdir(f.root)).not.toContain(`quarterdeck-npm-updates-${process.getuid?.() ?? "user"}`);
	});

	it("rejects an npm executable that changes while Quarterdeck shuts down", async () => {
		const f = await fixture();
		const handoff = await f.prepare();
		await handoff.launch();
		await handoff.authorize();
		handoff.commit();
		await writeFile(f.npmPath, `${await readFile(f.npmPath, "utf8")}\n// changed\n`);
		await stop(f.parent);
		expect(await f.finished()).toMatchObject({ code: 1, output: expect.stringContaining("Node or npm changed") });
		expect(await exists(f.tracePath)).toBe(false);
	});

	it("rejects npm package replacement even when its CLI entry point is unchanged", async () => {
		const f = await fixture();
		const handoff = await f.prepare();
		await handoff.launch();
		await handoff.authorize();
		handoff.commit();
		await writeFile(
			join(dirname(f.npmPath), "../package.json"),
			JSON.stringify({ name: "npm", version: "11.20.0", type: "module" }),
		);
		await stop(f.parent);
		expect(await f.finished()).toMatchObject({ code: 1, output: expect.stringContaining("npm changed") });
		expect(await exists(f.tracePath)).toBe(false);
	});

	it.skipIf(process.platform === "win32")(
		"refuses an overlong private socket path and cleans the allocation",
		async () => {
			const f = await fixture();
			const longRoot = join(f.root, "long-temporary-root-".repeat(5));
			await mkdir(longRoot);
			await expect(f.prepare({ temporaryRoot: longRoot })).rejects.toBeInstanceOf(NpmUpdatePreparationError);
			expect(await readdir(join(longRoot, `quarterdeck-npm-updates-${process.getuid?.() ?? "user"}`))).toEqual([]);
		},
	);

	it("requires readiness before shutdown and removes a never-started Terminal handoff", async () => {
		const f = await fixture();
		const handoff = await f.prepare({ readinessTimeoutMs: 100, launchTerminal: async () => {} });
		await expect(handoff.authorize()).rejects.toThrow("not ready");
		await expect(handoff.launch()).rejects.toThrow("did not acknowledge");
		expect(await exists(f.tracePath)).toBe(false);
		expect(await readdir(join(f.root, `quarterdeck-npm-updates-${process.getuid?.() ?? "user"}`))).toEqual([]);
	});

	it("bounds abandoned handoffs and reports their exact inspection directory", async () => {
		const f = await fixture();
		const root = join(f.root, `quarterdeck-npm-updates-${process.getuid?.() ?? "user"}`);
		await ensurePrivateDirectory(root);
		await Promise.all([0, 1, 2, 3].map((index) => mkdir(join(root, `retained-${index}`))));
		await expect(f.prepare()).rejects.toThrow(`Four update handoffs remain in ${root}`);
		expect((await readdir(root)).length).toBe(4);
	});

	it("retains unrecognized files during conservative cleanup", async () => {
		const root = await realpath(await mkdtemp(join(suite, "unknown-")));
		await ensurePrivateDirectory(root);
		await writeFile(join(root, "unrecognized"), "keep");
		await expect(cleanupNpmUpdateDirectory(root)).rejects.toThrow("Unrecognized");
		expect(await readFile(join(root, "unrecognized"), "utf8")).toBe("keep");
	});
});
