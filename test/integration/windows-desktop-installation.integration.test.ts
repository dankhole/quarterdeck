import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
	appendFile,
	chmod,
	copyFile,
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	realpath,
	rename,
	rm,
	stat,
	utimes,
	writeFile,
} from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
	desktopResourcePathsForPlatform,
	WINDOWS_ADMISSION_ISOLATION_PATH,
} from "../../desktop/scripts/desktop-resource-paths.mjs";
import { ensurePrivateDirectory } from "../../src/core/private-directory.js";
import * as appIdentity from "../../src/desktop-install/app-identity.js";
import { desktopAppTreeSha256, desktopFileSha256 } from "../../src/desktop-install/files.js";
import { createDesktopInstallationService } from "../../src/desktop-install/index.js";
import { desktopGlobalPackageSlot } from "../../src/desktop-install/layout.js";
import { desktopContainerName } from "../../src/desktop-install/metadata.js";
import type { ManagedDesktopInstallationReceipt } from "../../src/desktop-install/receipt.js";
import type { DesktopInstallation, DesktopInstallationDependencies } from "../../src/desktop-install/types.js";
import { acquireWindowsDesktopMutation } from "../../src/desktop-install/windows-admission.js";
import type { DesktopInstallationOwner } from "../../src/shared/desktop-installation-contract.js";
import { zipFixture } from "../utilities/zip-fixture.js";

const execute = promisify(execFile);
let root: string, native: string;
async function fixture(name: string, existingRoot?: string) {
	const directory = existingRoot ?? join(root, name);
	await ensurePrivateDirectory(directory);
	const source = join(directory, `source-${randomUUID()}`);
	const host = join(source, "host");
	const resources = join(host, "resources");
	const identity = {
		schemaVersion: 1 as const,
		version: "0.12.16",
		buildId: randomUUID(),
		sourceSha: "a".repeat(40),
		sourceDirty: true,
	};
	const bundle = {
		...identity,
		schemaVersion: 1,
		platform: "win32",
		arch: process.arch,
		desktopLaunchProtocolVersion: 1,
		distributionMode: "local",
		signedDistribution: false,
		expectedTeamId: null,
		updateAuthority: "npm",
		channel: "stable",
		electronVersion: "44.10.2",
		nodeVersion: "22.22.2",
		nodeAbi: "127",
		runtimeLockSha256: "b".repeat(64),
		nodeArchive: { filename: "synthetic-node.zip", sha256: "c".repeat(64) },
	};
	const json: Record<string, unknown> = {
		"runtime/bundle-manifest.json": bundle,
		"runtime/dist/build-manifest.json": identity,
		"runtime/release-policy.json": {
			schemaVersion: 1,
			repository: "dankhole/quarterdeck",
			version: identity.version,
			arch: process.arch,
			buildId: identity.buildId,
			sourceSha: identity.sourceSha,
			distributionMode: "local",
			signedDistribution: false,
			expectedTeamId: null,
			updateAuthority: "npm",
			channel: "stable",
		},
		"desktop-shell.json": {
			name: "quarterdeck-desktop",
			bundleId: "io.github.dankhole.quarterdeck",
			version: identity.version,
			buildId: identity.buildId,
			sourceSha: identity.sourceSha,
		},
	};
	for (const path of desktopResourcePathsForPlatform("win32")) {
		const target = join(resources, path);
		await mkdir(dirname(target), { recursive: true });
		if (path.endsWith(".exe") || path.endsWith(".node")) await copyFile(native, target);
		else await writeFile(target, path in json ? JSON.stringify(json[path]) : `synthetic-${identity.buildId}-${path}`);
	}
	await appendFile(join(resources, "runtime/bin/node.exe"), "synthetic Node");
	for (const path of [
		join(source, "Quarterdeck.exe"),
		join(host, "Quarterdeck.exe"),
		join(resources, `runtime/node_modules/node-pty/prebuilds/win32-${process.arch}/conpty.node`),
		join(resources, `runtime/node_modules/node-pty/prebuilds/win32-${process.arch}/conpty_console_list.node`),
	]) {
		await mkdir(dirname(path), { recursive: true });
		await copyFile(native, path);
	}
	const prefix = join(directory, "prefix"),
		packageSlot = desktopGlobalPackageSlot(prefix);
	await mkdir(join(packageSlot, "dist"), { recursive: true });
	await writeFile(
		join(packageSlot, "package.json"),
		JSON.stringify({ name: "quarterdeck", version: identity.version }),
	);
	await writeFile(join(packageSlot, "dist/build-manifest.json"), JSON.stringify(identity));
	const owner: DesktopInstallationOwner = {
		kind: "npm",
		packageSlot,
		packageRoot: await realpath(packageSlot),
		prefix,
		identity,
	};
	const managedRoot = join(directory, "installation");
	const appPath = join(directory, "Programs/Quarterdeck");
	const dependencies: DesktopInstallationDependencies = {
		platform: "win32",
		arch: process.arch,
		managedRoot,
		appPath,
		owner,
		stageIdentity: { host: "synthetic-host", process: { pid: process.pid, creationIdentity: "synthetic-birth" } },
		acquireMutation: (_bootstrap, lock) => acquireWindowsDesktopMutation(native, lock),
		runCommand: async () => {
			throw new Error("Windows installation must not use macOS commands.");
		},
		download: async () => {
			throw new Error("Local installation must not download.");
		},
	};
	return {
		directory,
		source,
		resources,
		managedRoot,
		appPath,
		selector: join(managedRoot, "managed-installation.json"),
		gate: join(managedRoot, "admission.lock"),
		identity,
		owner,
		dependencies,
		service: createDesktopInstallationService(dependencies),
	};
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

function payload(installed: DesktopInstallation): string {
	const expected = join(installed.appPath, "versions", installed.installId, "app");
	expect(installed.physicalAppPath).toBe(expected);
	return expected;
}

async function expectSelected(f: Fixture, installed: DesktopInstallation) {
	expect(installed.appPath).toBe(f.appPath);
	expect(installed.receiptPath).toBe(join(f.managedRoot, "generations", installed.installId, "receipt.json"));
	expect(JSON.parse(await readFile(installed.receiptPath, "utf8"))).toMatchObject({
		schemaVersion: 2,
		installId: installed.installId,
		appPath: f.appPath,
		buildId: installed.buildId,
	});
	const dispatcherSha256 = await desktopFileSha256(join(f.appPath, "Quarterdeck.exe"));
	expect(await desktopFileSha256(join(f.appPath, "Quarterdeck-watch.exe"))).toBe(dispatcherSha256);
	const selection = {
		schemaVersion: 3,
		installId: installed.installId,
		receiptSha256: await desktopFileSha256(installed.receiptPath),
		dispatcherSha256,
		hostSha256: await desktopFileSha256(join(payload(installed), "host/Quarterdeck.exe")),
	};
	// Native dispatch reads a fixed-width, canonical record, not arbitrary JSON.
	expect(await readFile(f.selector, "utf8")).toBe(`${JSON.stringify(selection, null, "\t")}\n`);
}

async function legacyBootstrap(missing = "Quarterdeck-Windows-Selector-v3") {
	const bytes = await readFile(native);
	const marker = Buffer.from(missing);
	expect(bytes.includes(marker)).toBe(true);
	for (let at = bytes.indexOf(marker); at !== -1; at = bytes.indexOf(marker)) bytes[at] = 0;
	return bytes;
}

/** Seed a fixed-tree installation without passing an obsolete candidate through the new installer. */
async function seedLegacyInstallation(f: Fixture) {
	await ensurePrivateDirectory(f.managedRoot);
	await mkdir(dirname(f.appPath), { recursive: true });
	await rename(join(f.source, "host"), f.appPath);
	await rename(join(f.appPath, "Quarterdeck.exe"), join(f.appPath, "QuarterdeckHost.exe"));
	const resources = join(f.appPath, "resources");
	await rm(join(resources, WINDOWS_ADMISSION_ISOLATION_PATH));
	await rename(join(resources, "runtime/bin/node.exe"), join(resources, "runtime/bin/nodeHost.exe"));
	const bootstrap = await legacyBootstrap();
	await writeFile(join(f.appPath, "Quarterdeck.exe"), bootstrap);
	await writeFile(join(resources, "runtime/installation-admission.exe"), bootstrap);
	await writeFile(join(resources, "runtime/bin/node.exe"), bootstrap);
	const receipt: ManagedDesktopInstallationReceipt = {
		schemaVersion: 2,
		managedBy: "quarterdeck-npm",
		installId: randomUUID(),
		version: f.identity.version,
		arch: process.arch as "x64" | "arm64",
		source: "local",
		distributionMode: "local",
		appPath: f.appPath,
		bundleId: "io.github.dankhole.quarterdeck",
		buildId: f.identity.buildId,
		appAsarSha256: await desktopFileSha256(join(resources, "app.asar")),
		appTreeSha256: await desktopAppTreeSha256(f.appPath, "win32"),
		desktopLaunchProtocolVersion: 1,
		updatesEnabled: false,
		owner: f.owner,
		signing: { verified: false, teamId: null },
		release: null,
	};
	await writeFile(f.selector, `${JSON.stringify(receipt, null, "\t")}\n`);
	return receipt;
}

// The synthetic host exits without passing fd 198 on. Only the launch job and
// its monitors protect this external descendant's future opens on its old PATH.
function launchGenerationConsumer(f: Fixture, installed: DesktopInstallation) {
	const lock = join(f.managedRoot, `generation-${installed.installId}.lock`);
	const bin = join(payload(installed), "host/resources/runtime/bin");
	const ready = join(f.directory, "ready");
	const probe = join(f.directory, "probe");
	const result = join(f.directory, "result");
	const finish = join(f.directory, "finish");
	const helper = `
const fs = require('node:fs');
const [parent, ready, probe, result, finish] = process.argv.slice(1);
let waiting = true;
setTimeout(() => process.exit(1), 60_000).unref();
setInterval(() => {
	if (fs.existsSync(finish)) process.exit(0);
	if (waiting) {
		try { process.kill(Number(parent), 0); return; }
		catch (error) { if (error.code !== 'ESRCH') throw error; }
		fs.writeFileSync(ready, 'ready');
		waiting = false;
	}
	if (fs.existsSync(probe) && !fs.existsSync(result)) {
		const expression = "require(require('node:path').resolve(process.execPath, '../../dist/build-manifest.json')).buildId";
		const build = require('node:child_process').execFileSync('node.exe', ['-p', expression], {
			windowsHide: true, timeout: 10_000, encoding: 'utf8'
		});
		fs.writeFileSync(result, build.trim());
	}
}, 25);`;
	const host = `
process.env.PATH = ${JSON.stringify(bin)};
require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(helper)}, String(process.pid), ...process.argv.slice(1)], {
	detached: true, windowsHide: true, stdio: ['ignore', 'ignore', 'inherit']
}).unref();`;
	const launch = execute(
		native,
		["--quarterdeck-test-exec", lock, process.execPath, "-e", host, ready, probe, result, finish],
		{
			windowsHide: true,
			timeout: 70_000,
		},
	);
	const done = launch.then(
		() => undefined,
		(error: unknown) => error,
	);
	return {
		ready: () => vi.waitFor(async () => expect(await readFile(ready, "utf8")).toBe("ready"), { timeout: 10_000 }),
		async verifyLateOpen() {
			await writeFile(probe, "");
			await vi.waitFor(async () => expect(await readFile(result, "utf8")).toBe(installed.buildId), {
				timeout: 12_000,
			});
		},
		async stop() {
			await writeFile(finish, "");
			expect(await done).toBeUndefined();
		},
	};
}

describe.skipIf(process.platform !== "win32")("Windows desktop installation transactions", () => {
	beforeAll(async () => {
		await mkdir(resolve("desktop/.cache/test-results"), { recursive: true });
		root = await mkdtemp(join(resolve("desktop/.cache/test-results"), "windows-installation-"));
		await ensurePrivateDirectory(root);
		native = join(root, "admission.exe");
		await execute(
			process.execPath,
			[resolve("desktop/scripts/windows-native-admission.mjs"), "--output", native, "--test"],
			{ timeout: 120000, windowsHide: true },
		);
		const runtime = join(root, "host", "resources", "runtime");
		await mkdir(runtime, { recursive: true });
		await copyFile(native, join(runtime, "installation-admission.exe"));
	}, 130000);
	afterAll(async () => {
		if (root) await rm(root, { recursive: true, force: true });
	});
	it("reports only job PIDs on refusal and never treats a missing named job as drain", async () => {
		const lock = join(root, "blockers.lock");
		const finish = `${lock}.finish`;
		const jobHost = `
console.log(process.pid);
setTimeout(() => process.exit(1), 20_000).unref();
setInterval(() => {
	if (require('node:fs').existsSync(${JSON.stringify(finish)})) process.exit(0);
}, 25);`;
		const launch = execute(native, ["--quarterdeck-test-exec", lock, process.execPath, "-e", jobHost], {
			timeout: 25000,
			windowsHide: true,
		});
		const done = launch.then(
			() => undefined,
			(error: unknown) => error,
		);
		const options = { timeout: 10000, maxBuffer: 4096, windowsHide: true };
		let evidence: Buffer;
		try {
			const host = await new Promise<number>((accept, reject) => {
				launch.child.stdout?.once("data", (chunk: Buffer) => accept(Number(chunk.toString().trim())));
				launch.child.once("exit", (code) => reject(new Error(`Synthetic host exited before ready (${code}).`)));
				launch.child.once("error", reject);
			});
			const marker = (await readdir(root)).find((name) => name.startsWith("blockers.lock.launch-"));
			if (!marker) throw new Error("Synthetic launch did not publish a marker.");
			evidence = await readFile(join(root, marker));
			const launcher = launch.child.pid;
			await expect(execute(native, ["--quarterdeck-acquire-mutation", lock], options)).rejects.toMatchObject({
				code: 76,
				stdout: expect.stringMatching(
					new RegExp(
						`^\\{"blockers":\\{"pids":\\[(?:${host},${launcher}|${launcher},${host})\\],"incomplete":false\\}\\}\\r?\\n$`,
						"u",
					),
				),
			});
			await expect(acquireWindowsDesktopMutation(native, lock)).rejects.toMatchObject({
				code: "installation_in_use",
				message: expect.stringMatching(new RegExp(`PIDs[^:]+: (?:\\d+, )*${host}(?:,|\\.)`, "u")),
			});
		} finally {
			await writeFile(finish, "");
			expect(await done).toBeUndefined();
		}
		const missingJobLock = join(root, "missing-job.lock");
		const markerPath = `${missingJobLock}.launch-{${randomUUID().toUpperCase()}}`;
		await writeFile(markerPath, evidence);
		await expect(execute(native, ["--quarterdeck-acquire-mutation", missingJobLock], options)).rejects.toMatchObject({
			code: 74,
			stdout: expect.stringMatching(/^\{"blockers":\{"pids":\[\],"incomplete":true\}\}\r?\n$/u),
		});
		expect(await readFile(markerPath)).toEqual(evidence);
		await rm(markerPath);
		await (await acquireWindowsDesktopMutation(native, missingJobLock))();
		await (await acquireWindowsDesktopMutation(native, lock))();
	}, 30000);

	it.each(["exit", "stall"])(
		"refuses publication and host execution on watcher startup %s",
		async (fault) => {
			const name = `watcher-${fault}.lock`;
			const lock = join(root, name);
			await expect(
				execute(native, ["--quarterdeck-test-exec", lock, process.execPath, "-e", "console.log('HOST_RAN')"], {
					windowsHide: true,
					timeout: 12000,
					// Reaching publication would exit 79, even if the host never ran.
					env: { ...process.env, QUARTERDECK_TEST_WATCHER: fault, QUARTERDECK_TEST_LAUNCH_CRASH: "after" },
				}),
			).rejects.toMatchObject({ code: 73, stdout: "", stderr: expect.stringContaining("descendant custody") });
			if (fault === "stall") {
				// No published launch marker exists, but the stalled helper still maps the app.
				await expect(
					execute(native, ["--quarterdeck-acquire-mutation", lock], { windowsHide: true }),
				).rejects.toMatchObject({ code: 76 });
			}
			await vi.waitFor(
				async () => expect((await readdir(root)).filter((file) => file.startsWith(`${name}.`))).toEqual([]),
				{ timeout: 6000 },
			);
			await (await acquireWindowsDesktopMutation(native, lock))();
		},
		20000,
	);

	it("does not pin the invoking worktree while the launcher, watcher and host are running", async () => {
		const cwd = join(root, "task worktree");
		await mkdir(cwd);
		const lock = join(root, "worktree.lock");
		const ready = `${lock}.ready`,
			finish = `${lock}.finish`;
		const host = `
const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(ready)}, process.cwd());
setTimeout(() => process.exit(1), 20_000).unref();
setInterval(() => { if (fs.existsSync(${JSON.stringify(finish)})) process.exit(0); }, 25);`;
		const launch = execute(native, ["--quarterdeck-test-exec", lock, process.execPath, "-e", host], {
			cwd,
			windowsHide: true,
			timeout: 25000,
		});
		const done = launch.then(
			() => undefined,
			(error: unknown) => error,
		);
		try {
			await vi.waitFor(async () => expect(await readFile(ready, "utf8")).toBe(dirname(lock)), {
				timeout: 10000,
			});
			await rename(cwd, `${cwd}-moved`);
			expect(launch.child.exitCode).toBeNull();
		} finally {
			await writeFile(finish, "");
			expect(await done).toBeUndefined();
		}
	}, 30000);

	it.each(["before", "after"])("recovers a launcher crash %s publication without running the host", async (phase) => {
		const lock = join(root, `publication-${phase}.lock`);
		await expect(
			execute(native, ["--quarterdeck-test-exec", lock, process.execPath, "-e", "console.log('HOST_RAN')"], {
				windowsHide: true,
				timeout: 10000,
				env: { ...process.env, QUARTERDECK_TEST_LAUNCH_CRASH: phase },
			}),
		).rejects.toMatchObject({ code: 79, stdout: "" });
		if (phase === "before") {
			expect(
				(await readdir(root)).filter((name) => name.startsWith(`publication-${phase}.lock.pending-launch-`)),
			).toHaveLength(1);
		}
		await (await acquireWindowsDesktopMutation(native, lock))();
		expect((await readdir(root)).filter((name) => name.startsWith(`publication-${phase}.lock.launch-`))).toEqual([]);
	});

	it.each(["intact", "asar", "addon", "missing checksum"])(
		"verifies Windows release ZIP and resource provenance (%s)",
		async (fault) => {
			const f = await fixture(`release-${fault}`);
			const { resources } = f;
			for (const path of [
				"runtime/bundle-manifest.json",
				"runtime/release-policy.json",
				"runtime/dist/build-manifest.json",
			]) {
				const file = join(resources, path),
					value = JSON.parse(await readFile(file, "utf8"));
				value.sourceDirty = false;
				if (path !== "runtime/dist/build-manifest.json") value.distributionMode = "windows-unsigned";
				await writeFile(file, JSON.stringify(value));
			}
			f.owner.identity = { ...f.identity, buildId: randomUUID(), sourceDirty: false };
			await writeFile(join(f.owner.packageRoot, "dist/build-manifest.json"), JSON.stringify(f.owner.identity));
			await writeFile(
				join(f.owner.packageRoot, "package.json"),
				JSON.stringify({
					name: "quarterdeck",
					version: f.identity.version,
					quarterdeck: { windowsDesktopRelease: "unsigned-v1" },
				}),
			);
			const entries: Array<{ name: string; data: Buffer }> = [];
			async function visit(directory: string): Promise<void> {
				for (const entry of await readdir(directory, { withFileTypes: true })) {
					const path = join(directory, entry.name);
					if (entry.isDirectory()) await visit(path);
					else entries.push({ name: relative(f.source, path).split(sep).join("/"), data: await readFile(path) });
				}
			}
			await visit(f.source);
			const archive = join(f.directory, "release.zip");
			await writeFile(archive, zipFixture(entries));
			const bundle = JSON.parse(await readFile(join(resources, "runtime/bundle-manifest.json"), "utf8"));
			const checksums = Object.fromEntries(
				await Promise.all(
					desktopResourcePathsForPlatform("win32").map(async (path) => [
						path,
						await desktopFileSha256(join(resources, path)),
					]),
				),
			);
			if (fault === "asar") checksums["app.asar"] = "f".repeat(64);
			if (fault === "addon") checksums[WINDOWS_ADMISSION_ISOLATION_PATH] = "f".repeat(64);
			if (fault === "missing checksum") delete checksums[WINDOWS_ADMISSION_ISOLATION_PATH];
			const name = desktopContainerName(f.identity.version, process.arch as "x64" | "arm64", "win32");
			const manifest = {
				...bundle,
				distribution: "windows-unsigned",
				nativeAdmission: {
					schemaVersion: 1,
					bootstrapSha256: await desktopFileSha256(native),
					hostSha256: await desktopFileSha256(native),
				},
				checksums,
				fuses: {
					RunAsNode: false,
					EnableNodeOptionsEnvironmentVariable: false,
					EnableNodeCliInspectArguments: false,
					EnableCookieEncryption: true,
					EnableEmbeddedAsarIntegrityValidation: true,
					OnlyLoadAppFromAsar: true,
					GrantFileProtocolExtraPrivileges: false,
				},
				artifacts: [{ path: name, bytes: zipFixture(entries).length, sha256: await desktopFileSha256(archive) }],
			};
			f.dependencies.download = async (url, destination) => {
				if (url.endsWith(".json")) await writeFile(destination, JSON.stringify(manifest));
				else await copyFile(archive, destination);
			};
			const service = createDesktopInstallationService(f.dependencies);
			if (fault !== "intact") {
				await expect(service.ensureDesktopInstallation({ version: f.identity.version })).rejects.toMatchObject({
					code: "invalid_artifact",
				});
				expect((await service.getDesktopInstallationStatus()).state).toBe("missing");
			} else {
				const installed = await service.ensureDesktopInstallation({ version: f.identity.version });
				await expectSelected(f, installed);
				expect(installed.source).toBe("release");
				const receipt = JSON.parse(await readFile(installed.receiptPath, "utf8"));
				expect(receipt).not.toHaveProperty("windowsAdmissionIsolationSha256");
				expect(receipt.release.manifestSha256).toBe(
					await desktopFileSha256(join(dirname(installed.receiptPath), "release-manifest.json")),
				);
				expect((await service.validateDesktopInstallationForLaunch()).windowsAdmissionIsolationSha256).toBe(
					checksums[WINDOWS_ADMISSION_ISOLATION_PATH],
				);
				expect(installed.buildId).not.toBe(f.owner.identity.buildId);
				expect((await service.validateDesktopInstallation()).installId).toBe(installed.installId);
				await service.uninstallDesktopInstallation();
			}
		},
		30000,
	);
	it("installs, validates and uninstalls an exact pair while preserving separate user state", async () => {
		const f = await fixture("ordinary");
		const userState = join(f.directory, "user-state.txt");
		await writeFile(userState, "preserve");
		const installed = await f.service.ensureDesktopInstallation({ version: f.identity.version, from: f.source });
		expect(installed.buildId).toBe(f.identity.buildId);
		expect(installed.cleanupPending).toBe(false);
		await expectSelected(f, installed);
		const gate = await stat(f.gate, { bigint: true });
		expect((await f.service.validateDesktopInstallation({ owner: f.owner })).installId).toBe(installed.installId);
		await writeFile(
			join(f.owner.packageRoot, "dist/build-manifest.json"),
			JSON.stringify({ ...f.identity, buildId: randomUUID() }),
		);
		await expect(f.service.validateDesktopInstallation()).rejects.toMatchObject({ code: "installation_changed" });
		await writeFile(join(f.owner.packageRoot, "dist/build-manifest.json"), JSON.stringify(f.identity));
		expect((await f.service.uninstallDesktopInstallation()).removed).toBe(true);
		expect((await stat(f.gate, { bigint: true })).ino).toBe(gate.ino);
		expect(await readFile(userState, "utf8")).toBe("preserve");
		expect((await f.service.getDesktopInstallationStatus()).state).toBe("missing");
	}, 30000);
	it("activates a same-version rebuild while a retired job can still invoke its original Node", async () => {
		const first = await fixture("survivor");
		await copyFile(process.execPath, join(first.resources, "runtime/bin/node.exe"));
		const old = await first.service.ensureDesktopInstallation({
			version: first.identity.version,
			from: first.source,
		});
		const oldSelection = await readFile(first.selector);
		const oldReceipt = await readFile(old.receiptPath);
		const retirement = join(first.managedRoot, "retired", `${old.installId}.json`);
		const dispatcher = join(first.appPath, "Quarterdeck.exe");
		const priorDispatcher = await stat(dispatcher, { bigint: true });
		const consumer = launchGenerationConsumer(first, old);
		let second: Fixture;
		try {
			await consumer.ready();
			second = await fixture("unused", first.directory);
			// Even a new compatible bootstrap belongs in the payload, not over the live dispatcher.
			await appendFile(join(second.source, "Quarterdeck.exe"), second.identity.buildId);
			await appendFile(join(second.resources, "runtime/installation-admission.exe"), second.identity.buildId);
			const current = await second.service.ensureDesktopInstallation({
				version: second.identity.version,
				from: second.source,
			});
			expect(current).toMatchObject({
				appPath: old.appPath,
				version: old.version,
				buildId: second.identity.buildId,
				cleanupPending: false,
			});
			expect(current.installId).not.toBe(old.installId);
			expect(current.buildId).not.toBe(old.buildId);
			await expectSelected(second, current);
			expect((await stat(dispatcher, { bigint: true })).ino).toBe(priorDispatcher.ino);
			expect(await desktopFileSha256(dispatcher)).toBe(await desktopFileSha256(native));
			await consumer.verifyLateOpen();
			expect(await readFile(old.receiptPath)).toEqual(oldReceipt);
			expect(await second.service.validateDesktopInstallationForLaunch()).toMatchObject({
				installId: current.installId,
				physicalAppPath: payload(current),
				buildId: second.identity.buildId,
			});

			// Even an intact old selector and receipt cannot authorize a mismatched npm build.
			const selected = await readFile(second.selector);
			await writeFile(second.selector, oldSelection);
			await expect(second.service.validateDesktopInstallationForLaunch()).rejects.toMatchObject({
				code: "installation_changed",
			});
			await writeFile(second.selector, selected);
			await expect(second.service.uninstallDesktopInstallation()).rejects.toMatchObject({
				code: "installation_in_use",
			});
			await expectSelected(second, current);
			expect(await second.service.getDesktopInstallationStatus()).toMatchObject({
				state: "ready",
				pending: false,
				installation: { installId: current.installId, cleanupPending: false },
				retired: { count: 1, deferred: true },
			});
		} finally {
			await consumer.stop();
		}
		// Drain is not ownership: an extra file still prevents retirement.
		const extra = join(payload(old), "unowned.txt");
		const intent = await readFile(retirement);
		await writeFile(extra, "keep");
		await expect(second.service.uninstallDesktopInstallation()).rejects.toMatchObject({
			code: "installation_changed",
		});
		expect(await readFile(extra, "utf8")).toBe("keep");
		expect(await readFile(retirement)).toEqual(intent);
		const selected = await second.service.validateDesktopInstallation();
		expect(selected.buildId).toBe(second.identity.buildId);
		await rm(extra);
		expect((await second.service.uninstallDesktopInstallation()).removed).toBe(true);
		for (const path of [first.appPath, first.selector, old.receiptPath, selected.receiptPath, retirement])
			await expect(stat(path)).rejects.toMatchObject({ code: "ENOENT" });
	}, 90_000);
	it("requires exclusive legacy admission before migrating a v2 fixed tree to v3", async () => {
		const first = await fixture("migration");
		const legacy = await seedLegacyInstallation(first);
		expect((await first.service.validateDesktopInstallation()).installId).toBe(legacy.installId);
		const second = await fixture("unused", first.directory);
		const options = { version: second.identity.version, from: second.source };
		const release = await acquireWindowsDesktopMutation(native, first.gate);
		try {
			await expect(second.service.ensureDesktopInstallation(options)).rejects.toMatchObject({
				code: "installation_in_use",
			});
			expect(await desktopAppTreeSha256(first.appPath, "win32")).toBe(legacy.appTreeSha256);
			expect(JSON.parse(await readFile(first.selector, "utf8"))).toEqual(legacy);
		} finally {
			await release();
		}
		const migrated = await second.service.ensureDesktopInstallation(options);
		await expectSelected(second, migrated);
		expect(migrated.installId).not.toBe(legacy.installId);
		expect((await second.service.validateDesktopInstallationForLaunch()).buildId).toBe(second.identity.buildId);
		await expect(stat(join(first.appPath, "QuarterdeckHost.exe"))).rejects.toMatchObject({ code: "ENOENT" });
		expect((await second.service.uninstallDesktopInstallation()).removed).toBe(true);
	}, 45_000);
	it.each(["Quarterdeck-Windows-Selector-v3", "Quarterdeck-Windows-Forward-Selector-SHA256-v1"])(
		"refuses new candidates without the native capability %s",
		async (marker) => {
			const f = await fixture(`missing-${marker}`);
			const bootstrap = await legacyBootstrap(marker);
			await writeFile(join(f.source, "Quarterdeck.exe"), bootstrap);
			await writeFile(join(f.resources, "runtime/installation-admission.exe"), bootstrap);
			await expect(
				f.service.ensureDesktopInstallation({ version: f.identity.version, from: f.source }),
			).rejects.toMatchObject({ code: "invalid_artifact" });
			expect((await f.service.getDesktopInstallationStatus()).state).toBe("missing");
		},
		30_000,
	);
	it("refuses a stale staged installer if a competing installer commits before admission", async () => {
		const f = await fixture("competing");
		const options = { version: f.identity.version, from: f.source };
		const previous = await f.service.ensureDesktopInstallation(options);
		let winner: DesktopInstallation | undefined;
		const contender = createDesktopInstallationService({
			...f.dependencies,
			acquireMutation: async (_bootstrap, lock) => {
				if (lock === f.gate && !winner) winner = await f.service.ensureDesktopInstallation(options);
				return acquireWindowsDesktopMutation(native, lock);
			},
		});
		await expect(contender.ensureDesktopInstallation(options)).rejects.toMatchObject({
			code: "installation_changed",
		});
		expect(winner).toBeDefined();
		expect(winner?.installId).not.toBe(previous.installId);
		expect((await f.service.validateDesktopInstallation()).installId).toBe(winner?.installId);
	}, 45_000);
	it("rejects noncanonical selectors and changed selection evidence instead of discovering a fallback", async () => {
		const f = await fixture("selection");
		const installed = await f.service.ensureDesktopInstallation({ version: f.identity.version, from: f.source });
		const selector = await readFile(f.selector, "utf8");
		await writeFile(f.selector, JSON.stringify(JSON.parse(selector)));
		await expect(f.service.validateDesktopInstallationForLaunch()).rejects.toMatchObject({
			code: "installation_changed",
		});
		await writeFile(f.selector, selector);
		for (const path of [
			installed.receiptPath,
			join(f.appPath, "Quarterdeck.exe"),
			join(f.appPath, "Quarterdeck-watch.exe"),
			join(payload(installed), "host/Quarterdeck.exe"),
		]) {
			const original = await readFile(path);
			await appendFile(path, " ");
			await expect(f.service.validateDesktopInstallationForLaunch()).rejects.toMatchObject({
				code: "installation_changed",
			});
			await expect(f.service.uninstallDesktopInstallation()).rejects.toMatchObject({ code: "installation_changed" });
			expect(await readFile(f.selector, "utf8")).toBe(selector);
			await writeFile(path, original);
		}
		expect((await f.service.validateDesktopInstallation()).installId).toBe(installed.installId);
	}, 30_000);
	it("refuses full uninstall before removing unknown files or the selected pair", async () => {
		const f = await fixture("unrecognized");
		const installed = await f.service.ensureDesktopInstallation({ version: f.identity.version, from: f.source });
		for (const directory of [f.appPath, join(f.appPath, "versions"), payload(installed)]) {
			const unknown = join(directory, "unowned.txt");
			await writeFile(unknown, "keep");
			await expect(f.service.uninstallDesktopInstallation()).rejects.toMatchObject({ code: "installation_changed" });
			expect(await readFile(unknown, "utf8")).toBe("keep");
			await expectSelected(f, installed);
			await rm(unknown);
		}
		expect((await f.service.uninstallDesktopInstallation()).removed).toBe(true);
	}, 45_000);
	it("reuses the verified Windows tree for launch and rehashes changed installations", async () => {
		const f = await fixture("launch-fingerprint");
		const installed = await f.service.ensureDesktopInstallation({ version: f.identity.version, from: f.source });
		const app = payload(installed);
		const inspect = vi.spyOn(appIdentity, "inspectDesktopApp");
		try {
			// Timestamp-only changes do not defeat the separately hashed payload launcher.
			const launcher = join(app, "Quarterdeck.exe");
			const launcherInfo = await stat(launcher);
			await utimes(launcher, launcherInfo.atime, Date.now() / 1000);
			expect((await f.service.validateDesktopInstallationForLaunch()).installId).toBe(installed.installId);
			expect(inspect).not.toHaveBeenCalled();

			expect((await f.service.validateDesktopInstallation()).installId).toBe(installed.installId);
			expect(inspect).toHaveBeenCalledOnce();
			inspect.mockClear();

			const launcherBytes = await readFile(launcher);
			const alteredLauncher = Buffer.from(launcherBytes);
			alteredLauncher[alteredLauncher.length - 1] ^= 1;
			await writeFile(launcher, alteredLauncher);
			await expect(f.service.validateDesktopInstallationForLaunch()).rejects.toMatchObject({
				code: "invalid_artifact",
			});
			expect(inspect).toHaveBeenCalledOnce();
			await writeFile(launcher, launcherBytes);
			inspect.mockClear();

			const file = join(app, "host/resources/runtime/dist/cli.js");
			const { atime, mtime, size } = await stat(file);
			await writeFile(file, Buffer.alloc(size, 0x78));
			await utimes(file, atime, mtime);
			await expect(f.service.validateDesktopInstallationForLaunch()).rejects.toMatchObject({
				code: "installation_changed",
			});
			expect(inspect).toHaveBeenCalledOnce();
		} finally {
			inspect.mockRestore();
		}
	}, 30000);
	it("replaces an exact app with a read-only file without leaving cleanup pending", async () => {
		const first = await fixture("read-only-backup");
		const installed = await first.service.ensureDesktopInstallation({
			version: first.identity.version,
			from: first.source,
		});
		await chmod(join(payload(installed), "host/resources/runtime/dist/cli.js"), 0o444);
		const second = await fixture("unused", first.directory);
		const replaced = await second.service.ensureDesktopInstallation({
			version: second.identity.version,
			from: second.source,
		});
		expect(replaced.installId).not.toBe(installed.installId);
		expect(replaced.cleanupPending).toBe(false);
		expect((await second.service.getDesktopInstallationStatus()).state).toBe("ready");
	}, 30000);
	it("rolls back a failed promotion and retains the previous exact pair", async () => {
		const first = await fixture("rollback");
		const installed = await first.service.ensureDesktopInstallation({
			version: first.identity.version,
			from: first.source,
		});
		const second = await fixture("unused", first.directory);
		second.dependencies.checkpoint = async (phase) => {
			if (phase === "promoted") throw new Error("synthetic promotion failure");
		};
		await expect(
			createDesktopInstallationService(second.dependencies).ensureDesktopInstallation({
				version: second.identity.version,
				from: second.source,
			}),
		).rejects.toThrow("synthetic promotion failure");
		await writeFile(join(first.owner.packageRoot, "dist/build-manifest.json"), JSON.stringify(first.identity));
		await expectSelected(first, installed);
		expect((await first.service.validateDesktopInstallation()).installId).toBe(installed.installId);
		await first.service.uninstallDesktopInstallation();
	}, 30000);
	it("retains a committed journal for cleanup and recovers it before uninstall", async () => {
		const f = await fixture("cleanup");
		f.dependencies.checkpoint = async (phase) => {
			if (phase === "receipt_committed") throw new Error("synthetic cleanup interruption");
		};
		const installed = await createDesktopInstallationService(f.dependencies).ensureDesktopInstallation({
			version: f.identity.version,
			from: f.source,
		});
		expect(installed.cleanupPending).toBe(true);
		expect((await f.service.getDesktopInstallationStatus()).pending).toBe(true);
		delete f.dependencies.checkpoint;
		expect((await createDesktopInstallationService(f.dependencies).uninstallDesktopInstallation()).removed).toBe(
			true,
		);
		expect((await f.service.getDesktopInstallationStatus()).state).toBe("missing");
	}, 30000);
	it("recovers shortcut publication without downloading or requiring the original --from option", async () => {
		// Include a real long installer staging directory even in a short checkout.
		const f = await fixture("presentation-recovery".padEnd(208 - root.length, "-"));
		let publications = 0;
		f.dependencies.presentation = {
			install: async () => {
				if (++publications === 1) throw new Error("synthetic shortcut failure");
			},
			uninstall: async () => {},
		};
		const service = createDesktopInstallationService(f.dependencies);
		const committed = await service.ensureDesktopInstallation({ version: f.identity.version, from: f.source });
		expect(committed.cleanupPending).toBe(true);
		await expectSelected(f, committed);
		expect((await service.getDesktopInstallationStatus()).pending).toBe(true);
		const recovered = await service.ensureDesktopInstallation({ version: f.identity.version });
		expect(recovered.installId).toBe(committed.installId);
		expect(recovered.cleanupPending).toBe(false);
		expect((await service.getDesktopInstallationStatus()).pending).toBe(false);
		expect(publications).toBeGreaterThan(1);
		await service.uninstallDesktopInstallation();
	}, 30000);
});
