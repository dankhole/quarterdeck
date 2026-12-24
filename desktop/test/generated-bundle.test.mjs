import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { runInNewContext } from "node:vm";
import { build } from "esbuild";
import { describe, expect, it } from "vitest";
import { createDesktopAppFixture } from "../../test/runtime/desktop-install/fixture.ts";
import { mainBuildOptions, preloadBuildOptions } from "../scripts/build-options.mjs";
import { desktopRoot } from "../scripts/paths.mjs";

// Caller-path cases inspect the same build with independent fixture patches.
let generatedMain;
async function generatedMainPrefix(fixture, virtualArchiveView = false) {
	generatedMain ??= build({ ...mainBuildOptions, write: false, sourcemap: false });
	const result = await generatedMain;
	const generated = result.outputFiles[0].text;
	const boundary = generated.indexOf("protocol.registerSchemesAsPrivileged([");
	expect(boundary).toBeGreaterThan(0);
	expect(boundary).toBe(generated.lastIndexOf("protocol.registerSchemesAsPrivileged(["));
	const electronStub = join(fixture, "electron.mjs");
	const rawFsStub = join(fixture, "original-fs.mjs");
	await writeFile(
		electronStub,
		`import { EventEmitter } from "node:events";
export const app = new EventEmitter(), BrowserWindow = null, clipboard = null, ipcMain = null, Menu = null, Notification = null, powerMonitor = null, protocol = null, session = null, shell = null, dialog = null, screen = null;\n`,
	);
	// Node supplies the raw filesystem API that Electron's original-fs exposes.
	await writeFile(rawFsStub, 'export { default } from "node:fs";\n');
	let prefix = generated
		.slice(0, boundary)
		.replaceAll('from "electron";', `from ${JSON.stringify(pathToFileURL(electronStub).href)};`)
		.replaceAll('from "original-fs";', `from ${JSON.stringify(pathToFileURL(rawFsStub).href)};`);
	const patchedFsStub = join(fixture, "virtual-fs.mjs");
	if (virtualArchiveView) {
		await writeFile(
			patchedFsStub,
			'export * from "node:fs/promises";\nimport { lstat as rawLstat, readFile as rawReadFile } from "node:fs/promises";\nexport async function lstat(path, ...args) { const metadata = await rawLstat(path, ...args); return String(path).endsWith("app.asar") ? { ...metadata, isFile: () => false, isDirectory: () => true } : metadata; }\nexport async function readFile(path, ...args) { if (String(path).endsWith("app.asar")) throw new Error("ASAR is a virtual directory"); return rawReadFile(path, ...args); }\n',
		);
		prefix = prefix.replaceAll(
			'from "node:fs/promises";',
			`from ${JSON.stringify(pathToFileURL(patchedFsStub).href)};`,
		);
	}
	return { prefix, patchedFsStub };
}

describe("generated desktop bundles", () => {
	it("initializes main's bundled CommonJS dependencies in ESM before Electron startup", async () => {
		const cache = join(desktopRoot, ".cache");
		await mkdir(cache, { recursive: true });
		const fixture = await mkdtemp(join(cache, "generated-main-test-"));
		try {
			// Electron is inert; original-fs maps to the same raw Node API. Bundled
			// CommonJS factories run as generated, before app/window/runtime effects.
			const { prefix } = await generatedMainPrefix(fixture);
			const main = join(fixture, "main.mjs");
			await writeFile(main, `${prefix}\nconsole.log('quarterdeck-main-dependencies-ready');\n`);
			const initialized = spawnSync(process.execPath, [main], { encoding: "utf8", timeout: 10_000 });
			expect(initialized.error).toBeUndefined();
			expect(initialized.status, initialized.stderr).toBe(0);
			expect(initialized.stdout.trim()).toBe("quarterdeck-main-dependencies-ready");

			// Removing the bridge must still break startup. The first builtin
			// required depends on which bundled dependency initializes first.
			await writeFile(main, prefix.replace(mainBuildOptions.banner.js, ""));
			const originalFault = spawnSync(process.execPath, [main], { encoding: "utf8", timeout: 10_000 });
			expect(originalFault.error).toBeUndefined();
			expect(originalFault.status).not.toBe(0);
			expect(originalFault.stderr).toMatch(/^Error: Dynamic require of "[^"]+" is not supported$/m);
		} finally {
			await rm(fixture, { recursive: true, force: true });
		}
	});

	it.skipIf(process.platform !== "darwin")(
		"claims cold document delivery before Electron startup or installation awaits",
		async () => {
			const cache = join(desktopRoot, ".cache");
			await mkdir(cache, { recursive: true });
			const fixture = await mkdtemp(join(cache, "generated-markdown-open-"));
			try {
				const { prefix } = await generatedMainPrefix(fixture);
				const main = join(fixture, "main.mjs");
				await writeFile(
					main,
					`${prefix}
let prevented = false;
app.emit("open-file", { preventDefault() { prevented = true; } }, "/synthetic/cold.md");
if (!prevented || !markdownOpens.hasPending()) throw new Error("Cold open was not captured before startup");
markdownOpens.attach(async (path) => console.log(path));
`,
				);
				const started = spawnSync(process.execPath, [main], { encoding: "utf8", timeout: 10_000 });
				expect(started.error).toBeUndefined();
				expect(started.status, started.stderr).toBe(0);
				expect(started.stdout.trim()).toBe("/synthetic/cold.md");
			} finally {
				await rm(fixture, { recursive: true, force: true });
			}
		},
	);

	it("hashes actual archive bytes through main's original-fs binding despite Electron's virtual fs view", async () => {
		const cache = join(desktopRoot, ".cache");
		await mkdir(cache, { recursive: true });
		const fixture = await mkdtemp(join(cache, "generated-asar-test-"));
		try {
			const { prefix, patchedFsStub } = await generatedMainPrefix(fixture, true);
			const resources = join(fixture, "Quarterdeck.app", "Contents", "Resources");
			const runtime = join(resources, "runtime");
			await mkdir(join(runtime, "bin"), { recursive: true });
			await mkdir(join(runtime, "dist"));
			await writeFile(join(runtime, "bin", "node"), "synthetic-node");
			await writeFile(join(runtime, "dist", "cli.js"), "synthetic-cli");
			await writeFile(
				join(runtime, "bundle-manifest.json"),
				JSON.stringify({
					desktopLaunchProtocolVersion: 1,
					platform: "darwin",
					arch: "arm64",
					version: "0.12.8",
					buildId: "build-current",
					sourceSha: "a".repeat(40),
				}),
			);
			const archive = join(resources, "app.asar");
			await writeFile(archive, "raw-archive-bytes");
			const args = [archive, runtime, "0.12.8", "arm64"].map((value) => JSON.stringify(value)).join(", ");
			const main = join(fixture, "main.mjs");
			await writeFile(
				main,
				`${prefix}\nconsole.log((await readDesktopLaunchAppIdentity(${args}, readDesktopArchive)).appAsarSha256);\n`,
			);
			const raw = spawnSync(process.execPath, [main], { encoding: "utf8", timeout: 10_000 });
			expect(raw.error).toBeUndefined();
			expect(raw.status, raw.stderr).toBe(0);
			expect(raw.stdout.trim()).toBe(createHash("sha256").update("raw-archive-bytes").digest("hex"));
			// An ordinary archive read must hit the virtual-directory fault, proving
			// this generated caller test would catch the original patched-fs bug.
			await writeFile(
				main,
				`${prefix}\nawait readDesktopLaunchAppIdentity(${args}, (await import(${JSON.stringify(pathToFileURL(patchedFsStub).href)})).readFile);\n`,
			);
			const virtual = spawnSync(process.execPath, [main], { encoding: "utf8", timeout: 10_000 });
			expect(virtual.error).toBeUndefined();
			expect(virtual.status).not.toBe(0);
			expect(virtual.stderr).toContain("ASAR is a virtual directory");
		} finally {
			await rm(fixture, { recursive: true, force: true });
		}
	});

	// This case starts three separate Node processes, each with its own 10 s limit.
	it("checks physical archive metadata in the generated Electron main", { timeout: 15_000 }, async () => {
		const cache = join(desktopRoot, ".cache");
		await mkdir(cache, { recursive: true });
		const fixture = await mkdtemp(join(cache, "generated-app-identity-test-"));
		try {
			const { prefix, patchedFsStub } = await generatedMainPrefix(fixture, true);
			const { appPath, bundle } = await createDesktopAppFixture(fixture);
			const archive = join(appPath, "Contents/Resources/app.asar");
			// The shared installer resolves original-fs through createRequire in
			// Electron; provide that raw filesystem without starting the shell.
			const originalFs = join(fixture, "node_modules/original-fs");
			await mkdir(originalFs, { recursive: true });
			await writeFile(join(originalFs, "package.json"), '{"main":"index.cjs"}');
			await writeFile(join(originalFs, "index.cjs"), 'module.exports = require("node:fs");\n');
			const args = [appPath, bundle.version, bundle.arch].map((value) => JSON.stringify(value)).join(", ");
			const main = join(fixture, "main.mjs");
			await writeFile(
				main,
				`import * as virtual from ${JSON.stringify(pathToFileURL(patchedFsStub).href)};
Object.defineProperty(process.versions, "electron", { value: "44.5.1" });
${prefix}
{
	if ((await virtual.lstat(${JSON.stringify(archive)})).isFile()) throw new Error("Missing virtual archive view");
	const identity = await inspectDesktopApp(${args}, {
		runCommand: async (command, args) => ({ stdout: command === "/usr/bin/plutil" ? await virtual.readFile(args.at(-1), "utf8") : "arm64", stderr: "" }),
	});
	console.log(identity.appAsarSha256);
}
`,
			);
			const run = () => spawnSync(process.execPath, [main], { encoding: "utf8", timeout: 10_000 });
			const raw = run();
			expect(raw.error).toBeUndefined();
			expect(raw.status, raw.stderr).toBe(0);
			expect(raw.stdout.trim()).toBe(createHash("sha256").update(`shell-${bundle.buildId}`).digest("hex"));

			await rm(archive);
			await mkdir(archive);
			const directory = run();
			expect(directory.error).toBeUndefined();
			expect(directory.status).not.toBe(0);
			expect(directory.stderr).toContain("A required app resource is not a regular file.");

			await rm(archive, { recursive: true });
			const target = `${archive}.bytes`;
			await writeFile(target, "physical-archive");
			await symlink(target, archive);
			const link = run();
			expect(link.error).toBeUndefined();
			expect(link.status).not.toBe(0);
			expect(link.stderr).toContain("A required app resource is not a regular file.");
		} finally {
			await rm(fixture, { recursive: true, force: true });
		}
	});

	it("keeps generated preload CJS compatible with an electron-only sandbox require", async () => {
		const result = await build({ ...preloadBuildOptions, write: false, sourcemap: false });
		const required = [];
		const exposed = [];
		runInNewContext(result.outputFiles[0].text, {
			window: { location: { protocol: "app:", host: "quarterdeck", pathname: "/__desktop/starting" } },
			require: (name) => {
				required.push(name);
				if (name !== "electron") throw new Error(`Unavailable sandbox module: ${name}`);
				return { contextBridge: { exposeInMainWorld: (...args) => exposed.push(args) }, ipcRenderer: {} };
			},
		});
		expect(required).toEqual(["electron"]);
		expect(exposed).toEqual([]);
	});

	it("exposes optional environment and updates separately while preserving the original version-one preload shape", async () => {
		const result = await build({ ...preloadBuildOptions, write: false, sourcemap: false });
		const exposed = new Map();
		runInNewContext(result.outputFiles[0].text, {
			window: { location: { protocol: "app:", host: "quarterdeck", pathname: "/" } },
			require: (name) => {
				if (name !== "electron") throw new Error(`Unavailable sandbox module: ${name}`);
				return {
					contextBridge: { exposeInMainWorld: (key, value) => exposed.set(key, value) },
					ipcRenderer: {
						sendSync: () => ({
							documentId: "document-current",
							bootstrap: {
								runtimeGeneration: "generation-current",
								runtimeOrigin: "http://127.0.0.1:12345",
								capabilities: { desktop: true, nativeDialogs: true, nativeNotifications: false },
							},
						}),
					},
				};
			},
		});
		expect([...exposed.keys()]).toEqual([
			"quarterdeckDesktop",
			"quarterdeckDesktopCompare",
			"quarterdeckDesktopEnvironment",
			"quarterdeckDesktopUpdates",
		]);
		const original = exposed.get("quarterdeckDesktop");
		expect(original.version).toBe(1);
		// This is the exact allowlist used by older compatible runtime UIs.
		expect(Object.keys(original).sort()).toEqual([
			"bootstrap",
			"onCommand",
			"onNotificationTarget",
			"onOpenProject",
			"onPreflightReleased",
			"onQuitPreflight",
			"publishCommandAvailability",
			"reportNotificationContext",
			"respondQuitPreflight",
			"saveEditorDraft",
			"version",
		]);
		expect(Object.keys(exposed.get("quarterdeckDesktopEnvironment")).sort()).toEqual([
			"getSnapshot",
			"request",
			"version",
		]);
		expect(Object.keys(exposed.get("quarterdeckDesktopUpdates")).sort()).toEqual([
			"getSnapshot",
			"onSnapshot",
			"request",
			"version",
		]);
	});
});
