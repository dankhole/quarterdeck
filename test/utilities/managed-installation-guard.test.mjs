import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { buildCheckout, buildDesktopWeb } from "../../scripts/build-all.mjs";
import { cleanCheckout } from "../../scripts/clean.mjs";
import { buildDesktopCheckout, linkCheckout } from "../../scripts/dependency-workflow.mjs";
import { assertStandaloneBuildIsSafe, readManagedBuildOwner } from "../../scripts/managed-installation-guard.mjs";
import { assertWindowsLinkAdmissionAvailable } from "../../scripts/windows-link-admission.mjs";
import { readWindowsSelection, selectedWindowsReceipt, windowsSelectorSha256 } from "../../src/desktop-install/windows-selection.js";

describe("desktop web build", () => {
	it.each([0, 1])("waits for both web jobs when job %i fails", async (failed) => {
		const children = [new EventEmitter(), new EventEmitter()];
		const launch = vi.fn().mockReturnValueOnce(children[0]).mockReturnValueOnce(children[1]);
		const env = { QUARTERDECK_BUILD_ID: "fixture" };
		const finished = vi.fn();
		const root = process.platform === "win32" ? process.cwd().toLowerCase() : process.cwd();
		const canonicalWeb = await realpath(join(root, "web-ui"));
		const build = buildDesktopWeb(root, env, launch).finally(finished);
		expect(launch).toHaveBeenCalledTimes(2);
		for (const [, [bin], options] of launch.mock.calls) {
			expect(options).toMatchObject({ cwd: canonicalWeb, env });
			expect(bin.startsWith(join(canonicalWeb, "node_modules"))).toBe(true);
		}
		children[failed].emit("close", 1);
		await new Promise((resolve) => setImmediate(resolve));
		expect(finished).not.toHaveBeenCalled();
		children[1 - failed].emit("close", 0);
		await expect(build).rejects.toThrow(failed === 0 ? "tsc failed" : "vite.js failed");
	});
});

describe("managed installation source-build guard", () => {
	let root;
	let checkoutRoot;
	let userHome;
	let receiptPath;
	let guardOptions;

	beforeEach(async () => {
		root = await mkdtemp(join(tmpdir(), "quarterdeck-build-guard-"));
		checkoutRoot = join(root, "checkout");
		userHome = join(root, "home");
		receiptPath = join(userHome, "Library/Application Support/Quarterdeck/installation/managed-installation.json");
		await mkdir(checkoutRoot);
		await mkdir(dirname(receiptPath), { recursive: true });
		guardOptions = { platform: "darwin", userHome, receiptPath };
	});

	afterEach(async () => {
		vi.unstubAllEnvs();
		await rm(root, { recursive: true, force: true });
	});

	async function writeReceipt(overrides = {}) {
		const prefix = join(root, "owner-prefix");
		const buildId = "11111111-1111-4111-8111-111111111111";
		const receipt = {
			schemaVersion: 2,
			managedBy: "quarterdeck-npm",
			installId: "22222222-2222-4222-8222-222222222222",
			version: "1.2.3",
			arch: "arm64",
			source: "local",
			appPath: join(userHome, "Applications", "Quarterdeck.app"),
			bundleId: "io.github.dankhole.quarterdeck",
			buildId,
			appAsarSha256: "a".repeat(64),
			appTreeSha256: "b".repeat(64),
			desktopLaunchProtocolVersion: 1,
			updatesEnabled: false,
			owner: {
				kind: "link",
				packageSlot: join(prefix, "lib/node_modules/quarterdeck"),
				packageRoot: checkoutRoot,
				prefix,
				identity: { schemaVersion: 1, version: "1.2.3", buildId, sourceSha: "c".repeat(40), sourceDirty: false },
			},
			signing: { verified: false, teamId: null },
			release: null,
			...overrides,
		};
		await writeFile(receiptPath, JSON.stringify(receipt));
		return receipt;
	}

	async function writeSelection() {
		const local = join(userHome, "AppData", "Local");
		const appPath = join(local, "Programs", "Quarterdeck");
		receiptPath = join(local, "Quarterdeck", "installation", "managed-installation.json");
		guardOptions = { platform: "win32", userHome };
		await mkdir(dirname(receiptPath), { recursive: true });
		await mkdir(appPath, { recursive: true });
		const dispatcher = "synthetic Quarterdeck-Windows-Selector-v3 Quarterdeck-Windows-Forward-Selector-SHA256-v1";
		await writeFile(join(appPath, "Quarterdeck.exe"), dispatcher);
		await writeFile(join(appPath, "Quarterdeck-watch.exe"), dispatcher);
		const receipt = await writeReceipt({ appPath });
		const host = join(appPath, "versions", receipt.installId, "app", "host", "Quarterdeck.exe");
		await mkdir(dirname(host), { recursive: true });
		await writeFile(host, "synthetic host");
		const selectedPath = join(dirname(receiptPath), "generations", receipt.installId, "receipt.json");
		await mkdir(dirname(selectedPath), { recursive: true });
		await writeFile(selectedPath, JSON.stringify(receipt));
		const selector = {
			schemaVersion: 3,
			installId: receipt.installId,
			receiptSha256: createHash("sha256").update(JSON.stringify(receipt)).digest("hex"),
			dispatcherSha256: createHash("sha256").update(dispatcher).digest("hex"),
			hostSha256: createHash("sha256").update("synthetic host").digest("hex"),
		};
		const publish = () => writeFile(receiptPath, `${JSON.stringify(selector, null, "\t")}\n`);
		await publish();
		return { selector, selectedPath, receipt, publish };
	}

	it("protects the selected Windows generation's owner, not an unrelated worktree", async () => {
		await writeSelection();
		await expect(assertStandaloneBuildIsSafe(checkoutRoot, guardOptions)).rejects.toThrow("npm run link");
		await expect(assertStandaloneBuildIsSafe(root, guardOptions)).resolves.toBeUndefined();
		await expect(assertStandaloneBuildIsSafe(checkoutRoot, { ...guardOptions, pairedDesktopInstall: true })).resolves.toBeUndefined();
	});

	it("pins identical canonical Windows selector bytes in the source guard and installer", async () => {
		const { selector, receipt } = await writeSelection();
		const installed = await readWindowsSelection(dirname(receiptPath));
		expect(installed).toEqual(selector);
		const digest = createHash("sha256").update(await readFile(receiptPath)).digest("hex");
		expect(windowsSelectorSha256(installed)).toBe(digest);
		await expect(readManagedBuildOwner(receiptPath, "win32", userHome)).resolves.toMatchObject({
			selector: installed, receipt, predecessor: `selector:${digest}`,
		});
	});

	it.each(["id", "digest", "missing", "receipt", "path", "canonical", "extra", "host", "duplicate", "order", "crlf"])("both Windows readers block a bad %s", async (problem) => {
		const { selector, selectedPath, receipt, publish } = await writeSelection();
		const { appPath } = receipt;
		if (problem === "id") selector.installId = "../alternate";
		if (problem === "digest") selector.receiptSha256 = "a".repeat(64);
		if (problem === "host") selector.hostSha256 = "A".repeat(64);
		if (problem === "missing") await rm(selectedPath);
		if (problem === "extra") selector.unexpected = true;
		if (problem === "receipt" || problem === "path") {
			if (problem === "receipt") receipt.installId = randomUUID();
			else receipt.appPath = join(root, "wrong");
			await writeFile(selectedPath, JSON.stringify(receipt));
			selector.receiptSha256 = createHash("sha256").update(JSON.stringify(receipt)).digest("hex");
		}
		await publish();
		const bytes = await readFile(receiptPath, "utf8");
		if (problem === "canonical") await writeFile(receiptPath, JSON.stringify(selector));
		if (problem === "duplicate") await writeFile(receiptPath, bytes.replace("{", '{\n\t"schemaVersion": 3,'));
		if (problem === "order") await writeFile(receiptPath, `${JSON.stringify({ installId: selector.installId, ...selector }, null, "\t")}\n`);
		if (problem === "crlf") await writeFile(receiptPath, bytes.replaceAll("\n", "\r\n"));
		await expect(assertStandaloneBuildIsSafe(checkoutRoot, { ...guardOptions, pairedDesktopInstall: true })).rejects.toThrow("Cannot verify");
		const selection = readWindowsSelection(dirname(receiptPath));
		if (["digest", "missing", "receipt", "path"].includes(problem)) {
			await expect(selectedWindowsReceipt(dirname(receiptPath), appPath, await selection)).rejects.toThrow();
		} else await expect(selection).rejects.toMatchObject({ code: "installation_changed" });
	});

	it.each(["selector", "version"])("checks the pinned Windows %s again before clearing dist", async (changed) => {
		const { selector, publish } = await writeSelection();
		const original = createHash("sha256").update(await readFile(receiptPath)).digest("hex");
		const options = {
			pairedDesktopInstall: true,
			managedInstallation: { ...guardOptions, expectedWindowsLinkPredecessor: `selector:${original}` },
		};
		const cli = join(checkoutRoot, "dist", "cli.js");
		await mkdir(dirname(cli));
		await writeFile(cli, "working runtime");
		await writeFile(join(checkoutRoot, "package.json"), JSON.stringify({ version: changed === "version" ? "1.2.2" : "1.2.3" }));
		if (changed === "selector") {
			selector.hostSha256 = "e".repeat(64);
			await publish();
		}
		await expect(cleanCheckout(checkoutRoot, options)).rejects.toThrow(changed === "version" ? "desktop is newer" : "changed while linking");
		expect(await readFile(cli, "utf8")).toBe("working runtime");
	});

	it("blocks a pending transaction even when the Windows selector is absent", async () => {
		await writeSelection();
		await rm(receiptPath);
		await writeFile(join(dirname(receiptPath), "transaction.json"), "{}");
		await expect(assertStandaloneBuildIsSafe(checkoutRoot, guardOptions)).rejects.toThrow("transaction is pending");
		await expect(assertStandaloneBuildIsSafe(checkoutRoot, { ...guardOptions, pairedDesktopInstall: true })).rejects.toThrow("transaction is pending");
	});

	it("checks the stable dispatcher against the selector before probing native admission", async () => {
		const { receipt } = await writeSelection();
		const probe = vi.fn(() => ({ status: 0 }));
		const launcher = join(receipt.appPath, "Quarterdeck.exe");
		await assertWindowsLinkAdmissionAvailable({ ...guardOptions, probe });
		expect(probe).toHaveBeenCalledExactlyOnceWith(launcher, join(dirname(receiptPath), "admission.lock"));
		await writeFile(launcher, "different");
		await expect(assertWindowsLinkAdmissionAvailable({ ...guardOptions, probe })).rejects.toThrow("Cannot inspect");
		await rm(launcher);
		const probeSource = vi.fn();
		await expect(assertWindowsLinkAdmissionAvailable({ ...guardOptions, probe, probeSource })).rejects.toThrow("Windows cannot verify");
		expect(probeSource).not.toHaveBeenCalled();
		expect(probe).toHaveBeenCalledOnce();
	});

	it("allows a checkout with no managed receipt", async () => {
		await expect(assertStandaloneBuildIsSafe(checkoutRoot, guardOptions)).resolves.toBeUndefined();
	});

	it("allows another worktree even when its sibling owns the installed app", async () => {
		const otherCheckout = join(root, "other-worktree");
		await mkdir(otherCheckout);
		await writeReceipt();
		await expect(assertStandaloneBuildIsSafe(otherCheckout, guardOptions)).resolves.toBeUndefined();
	});

	it("blocks the recorded owner even when its npm prefix is no longer current", async () => {
		await writeReceipt();
		vi.stubEnv("npm_config_prefix", join(root, "different-prefix"));
		await expect(assertStandaloneBuildIsSafe(checkoutRoot, guardOptions)).rejects.toThrow("npm run link");
	});

	it("also protects a recorded npm owner", async () => {
		const receipt = await writeReceipt();
		await writeReceipt({ owner: { ...receipt.owner, kind: "npm" } });
		await expect(assertStandaloneBuildIsSafe(checkoutRoot, guardOptions)).rejects.toThrow();
	});

	it("compares the build checkout and recorded owner through real paths", async () => {
		const alias = join(root, "checkout-alias");
		await symlink(checkoutRoot, alias, "junction");
		await writeReceipt();
		await expect(assertStandaloneBuildIsSafe(alias, guardOptions)).rejects.toThrow("npm run link");
		const receipt = JSON.parse(await readFile(receiptPath, "utf8"));
		await writeReceipt({ owner: { ...receipt.owner, packageRoot: alias } });
		await expect(assertStandaloneBuildIsSafe(checkoutRoot, guardOptions)).rejects.toThrow("npm run link");
	});

	it("blocks a recorded package slot that now resolves to this checkout", async () => {
		const receipt = await writeReceipt();
		const previousCheckout = join(root, "previous-owner");
		await mkdir(previousCheckout);
		await mkdir(dirname(receipt.owner.packageSlot), { recursive: true });
		await symlink(checkoutRoot, receipt.owner.packageSlot, "junction");
		await writeReceipt({ owner: { ...receipt.owner, packageRoot: previousCheckout } });
		await expect(assertStandaloneBuildIsSafe(checkoutRoot, guardOptions)).rejects.toThrow("npm run link");
	});

	it("recognizes an aliased owner slot even when its package directories are missing", async () => {
		const receipt = await writeReceipt();
		await mkdir(receipt.owner.prefix);
		const prefixAlias = join(root, "prefix-alias");
		await symlink(await realpath(receipt.owner.prefix), prefixAlias, "junction");
		const otherCheckout = join(root, "other-worktree");
		await mkdir(otherCheckout);
		await expect(assertStandaloneBuildIsSafe(otherCheckout, {
			...guardOptions,
			packageSlot: join(prefixAlias, "lib/node_modules/quarterdeck"),
		})).rejects.toThrow();
	});

	it.each(["{broken", "null", JSON.stringify({ schemaVersion: 2, managedBy: "quarterdeck-npm" })])(
		"fails conservatively for malformed managed metadata: %s",
		async (contents) => {
			await writeFile(receiptPath, contents);
			await expect(assertStandaloneBuildIsSafe(checkoutRoot, guardOptions)).rejects.toThrow();
		},
	);

	it("fails conservatively when the receipt cannot be read as a file", async () => {
		await mkdir(receiptPath);
		await expect(assertStandaloneBuildIsSafe(checkoutRoot, guardOptions)).rejects.toThrow();
	});

	it("does not impose macOS installation policy on other platforms", async () => {
		await writeFile(receiptPath, "{broken");
		await expect(assertStandaloneBuildIsSafe(checkoutRoot, { ...guardOptions, platform: "linux" })).resolves.toBeUndefined();
	});

	it("cannot bypass the owner guard through inherited build or state environment", async () => {
		await writeReceipt();
		vi.stubEnv("HOME", join(root, "alternate-home"));
		vi.stubEnv("QUARTERDECK_STATE_HOME", join(root, "alternate-state"));
		vi.stubEnv("QUARTERDECK_BUILD_ID", "33333333-3333-4333-8333-333333333333");
		await expect(assertStandaloneBuildIsSafe(checkoutRoot, { platform: "darwin", userHome })).rejects.toThrow();
	});

	it("allows an explicitly paired installation build of a valid owned checkout", async () => {
		await writeReceipt();
		await expect(assertStandaloneBuildIsSafe(checkoutRoot, { ...guardOptions, pairedDesktopInstall: true })).resolves.toBeUndefined();
	});

	it("still rejects malformed receipt metadata in an explicitly paired workflow", async () => {
		await writeFile(receiptPath, "{broken");
		await expect(assertStandaloneBuildIsSafe(checkoutRoot, { ...guardOptions, pairedDesktopInstall: true })).rejects.toThrow();
	});

	it("rejects malformed metadata before a paired link starts building or installing", async () => {
		await writeFile(receiptPath, "{broken");
		const calls = [];
		await expect(linkCheckout(checkoutRoot, {
			platform: "darwin", arch: "arm64", osRelease: "25.0.0",
			managedInstallation: guardOptions,
			runtime: { activeRuntimePids: [], linkedCheckout: null },
			resolveGlobalPackageLocation: () => ({ packageSlot: join(root, "prefix/lib/node_modules/quarterdeck"), prefix: join(root, "prefix") }),
			buildDesktop: () => calls.push("build"),
			executeNpm: (args) => calls.push(args),
			installDesktop: () => calls.push("install"),
		})).rejects.toThrow();
		expect(calls).toEqual([]);
	});

	it("blocks the ordinary build before cleaning existing runtime output", async () => {
		await writeReceipt();
		await mkdir(join(checkoutRoot, "dist"));
		await writeFile(join(checkoutRoot, "dist/cli.js"), "installed runtime");
		const calls = [];
		await expect(buildCheckout(checkoutRoot, {
			managedInstallation: guardOptions,
			execute: (command, args) => calls.push([command, args]),
		})).rejects.toThrow("npm run link");
		expect(calls).toEqual([]);
		expect(await readFile(join(checkoutRoot, "dist/cli.js"), "utf8")).toBe("installed runtime");
	});

	it.each([false, true])("builds fresh matching artifacts and provenance with paired authorization=%s", async (pairedDesktopInstall) => {
		if (pairedDesktopInstall) await writeReceipt();
		const staleBuildId = "44444444-4444-4444-8444-444444444444";
		const sourceSha = "d".repeat(40);
		vi.stubEnv("QUARTERDECK_BUILD_ID", staleBuildId);
		await writeFile(join(checkoutRoot, "package.json"), JSON.stringify({ version: "1.2.3" }));
		await mkdir(join(checkoutRoot, "dist"));
		await writeFile(join(checkoutRoot, "dist/stale-output"), "old artifact");
		await writeFile(join(checkoutRoot, "dist/build-manifest.json"), JSON.stringify({ buildId: staleBuildId }));
		await mkdir(join(checkoutRoot, "coverage"));
		await writeFile(join(checkoutRoot, "coverage/stale-report"), "old coverage");
		const stages = [];
		const buildIds = [];
		const execute = (command, args, options) => {
			expect(options.cwd).toBe(checkoutRoot);
			if (command === "git") {
				if (args.join(" ") === "rev-parse HEAD") return { status: 0, stdout: `${sourceSha}\n` };
				if (args.join(" ") === "status --porcelain") return { status: 0, stdout: "" };
				throw new Error(`Unexpected Git invocation: ${args.join(" ")}`);
			}
			const buildId = options.env.QUARTERDECK_BUILD_ID;
			buildIds.push(buildId);
			if (args.includes("web:build")) {
				stages.push("web");
				// This is the real cleanCheckout call, including its owner guard.
				expect(existsSync(join(checkoutRoot, "dist"))).toBe(false);
				expect(existsSync(join(checkoutRoot, "coverage"))).toBe(false);
				return { status: 0 };
			}
			if (command === process.execPath && args.join(" ") === "scripts/build.mjs") {
				stages.push("runtime");
				mkdirSync(join(checkoutRoot, "dist/web-ui/assets"), { recursive: true });
				writeFileSync(join(checkoutRoot, "dist/cli.js"), `runtime build ${buildId}`);
				writeFileSync(join(checkoutRoot, "dist/web-ui/index.html"), '<script src="/assets/index.js"></script>');
				writeFileSync(join(checkoutRoot, "dist/web-ui/assets/index.js"), `browser build ${buildId}`);
				return { status: 0 };
			}
			throw new Error(`Unexpected build command: ${command} ${args.join(" ")}`);
		};
		const manifest = await buildCheckout(checkoutRoot, {
			pairedDesktopInstall,
			managedInstallation: guardOptions,
			runtime: { activeRuntimePids: [], linkedCheckout: null },
			execute,
		});
		expect(stages).toEqual(["web", "runtime"]);
		expect(manifest).toEqual({
			schemaVersion: 1, version: "1.2.3", sourceSha, sourceDirty: false,
			buildId: expect.stringMatching(/^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/u),
		});
		expect(manifest.buildId).not.toBe(staleBuildId);
		expect(buildIds).toEqual([manifest.buildId, manifest.buildId]);
		expect(JSON.parse(await readFile(join(checkoutRoot, "dist/build-manifest.json"), "utf8"))).toEqual(manifest);
		expect(await readFile(join(checkoutRoot, "dist/cli.js"), "utf8")).toContain(manifest.buildId);
		expect(await readFile(join(checkoutRoot, "dist/web-ui/assets/index.js"), "utf8")).toContain(manifest.buildId);
	});

	it("blocks direct cleaning before removing installed runtime output", async () => {
		await writeReceipt();
		await mkdir(join(checkoutRoot, "dist"));
		await writeFile(join(checkoutRoot, "dist/cli.js"), "installed runtime");
		await expect(cleanCheckout(checkoutRoot, { managedInstallation: guardOptions })).rejects.toThrow();
		expect(await readFile(join(checkoutRoot, "dist/cli.js"), "utf8")).toBe("installed runtime");
	});

	it("blocks standalone desktop packaging before dependency installation or building", async () => {
		await writeReceipt();
		const calls = [];
		await expect(buildDesktopCheckout(checkoutRoot, {
			managedInstallation: guardOptions,
			executeNpm: (args) => calls.push(args),
			buildCheckout: () => calls.push("build"),
			runtime: { activeRuntimePids: [], linkedCheckout: null },
		})).rejects.toThrow("npm run link");
		expect(calls).toEqual([]);
	});

	it.skipIf(process.platform !== "darwin" || !["arm64", "x64"].includes(process.arch))(
		"prepares, builds once, and packages the desktop candidate with paired authorization",
		async () => {
			await writeReceipt();
			const originalReceipt = await readFile(receiptPath, "utf8");
			await Promise.all(["", "web-ui", "desktop"].map(async (prefix) => {
				const packageRoot = join(checkoutRoot, prefix);
				await mkdir(join(packageRoot, "node_modules"), { recursive: true });
				await Promise.all([
					writeFile(join(packageRoot, "package.json"), JSON.stringify({ dependencies: {} })),
					writeFile(join(packageRoot, "package-lock.json"), JSON.stringify({ packages: {} })),
					writeFile(join(packageRoot, "node_modules/.package-lock.json"), JSON.stringify({ packages: {} })),
				]);
			}));
			const calls = [];
			const identity = { schemaVersion: 1, version: "1.2.3", buildId: "55555555-5555-4555-8555-555555555555", sourceSha: "e".repeat(40), sourceDirty: false };
			const build = vi.fn((buildRoot, options) => {
				expect(buildRoot).toBe(checkoutRoot);
				expect(options).toMatchObject({ pairedDesktopInstall: true, managedInstallation: guardOptions });
				calls.push(["build"]);
				return identity;
			});
			const result = await buildDesktopCheckout(checkoutRoot, {
				pairedDesktopInstall: true,
				managedInstallation: guardOptions,
				runtime: { activeRuntimePids: [], linkedCheckout: null },
				executeNpm: (args) => calls.push(args),
				buildCheckout: build,
			});
			expect(build).toHaveBeenCalledOnce();
			expect(calls).toEqual([
				["--prefix", "desktop", "exec", "--no", "--", "install-electron"],
				["build"],
				["--prefix", "desktop", "run", "package", "--", `--arch=${process.arch}`],
			]);
			expect(result).toEqual({
				appPath: join(checkoutRoot, "desktop/out", `Quarterdeck-darwin-${process.arch}`, "Quarterdeck.app"),
				identity,
			});
			expect(await readFile(receiptPath, "utf8")).toBe(originalReceipt);
		},
	);
});
