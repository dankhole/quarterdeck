import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
	assertDesktopLinkSupported,
	assertLinkedRuntimeIsStopped,
	bootstrapDependencies,
	buildAndStageWindowsPackage,
	ensureDependencies,
	inspectDependencyTrees,
	linkCheckout,
	normalizeCheckoutPathForComparison,
} from "../../scripts/dependency-workflow.mjs";
import { checkMissingWindowsReceipt } from "../../scripts/managed-installation-guard.mjs";
import { assertWindowsLinkAdmissionAvailable } from "../../scripts/windows-link-admission.mjs";
import { formatWindowsAdmissionBlockers } from "../../desktop/scripts/windows-admission-blockers.mjs";
import { desktopResourcePathsForPlatform } from "../../desktop/scripts/desktop-resource-paths.mjs";
import { desktopPhysicalFileSystem } from "../../src/desktop-install/files.js";
import { assertWindowsStorageAvailable } from "../../src/desktop-install/windows-retirement-storage.js";
import { assertWindowsActivationDispatchers, assertWindowsDispatcher, readWindowsSelection, selectedWindowsReceipt } from "../../src/desktop-install/windows-selection.js";

describe("Windows link staging", () => {
	it("can prepare tools early but only consumes the completed build identity", async () => {
		const compilation = Promise.withResolvers();
		const preparing = Promise.withResolvers();
		const consume = vi.fn();
		const result = buildAndStageWindowsPackage(() => compilation.promise, async (waitForBuild) => {
			preparing.resolve();
			consume(await waitForBuild());
		});
		await preparing.promise;
		expect(consume).not.toHaveBeenCalled();
		const identity = { buildId: "test-build" };
		compilation.resolve(identity);
		await expect(result).resolves.toBe(identity);
		expect(consume).toHaveBeenCalledExactlyOnceWith(identity);
	});

	it.each(["build", "preparation"])("drains the other job after %s fails", async (failed) => {
		const sibling = Promise.withResolvers();
		const done = vi.fn();
		const fail = () => { throw new Error(`${failed} failed`); };
		const wait = () => sibling.promise;
		const result = buildAndStageWindowsPackage(
			failed === "build" ? fail : wait,
			failed === "preparation" ? fail : wait,
		).finally(done);
		await new Promise((resolve) => setImmediate(resolve));
		expect(done).not.toHaveBeenCalled();
		sibling.resolve();
		await expect(result).rejects.toThrow(`${failed} failed`);
	});
});

describe("dependency workflow preflight", () => {
	let checkoutRoot;

	beforeEach(async () => {
		checkoutRoot = await realpath(await mkdtemp(join(tmpdir(), "quarterdeck-dependency-workflow-")));
	});

	afterEach(async () => {
		vi.unstubAllEnvs();
		await rm(checkoutRoot, { recursive: true, force: true });
	});

	async function installFixture(relativeRoot, versions) {
		const packageRoot = join(checkoutRoot, relativeRoot);
		await mkdir(join(packageRoot, "node_modules"), { recursive: true });
		await writeFile(join(packageRoot, "package.json"), JSON.stringify({ dependencies: versions }));
		await writeFile(join(packageRoot, "package-lock.json"), JSON.stringify({
			packages: Object.fromEntries(Object.entries(versions).map(([name, version]) => [`node_modules/${name}`, { version }])),
		}));
		await writeFile(join(packageRoot, "node_modules/.package-lock.json"), await readFile(join(packageRoot, "package-lock.json")));
		for (const [name, version] of Object.entries(versions)) {
			await mkdir(join(packageRoot, "node_modules", name), { recursive: true });
			await writeFile(join(packageRoot, "node_modules", name, "package.json"), JSON.stringify({ version }));
		}
	}

	it("inspects both root and web dependency trees", async () => {
		await installFixture("", { "node-pty": "1.0.0", zod: "4.6.2" });
		const rootOnly = await inspectDependencyTrees(checkoutRoot);
		expect(rootOnly).toEqual({ rootAvailable: true, webAvailable: false });
		await installFixture("web-ui", { react: "19.0.0", vite: "8.0.0" });
		expect(await inspectDependencyTrees(checkoutRoot)).toEqual({ rootAvailable: true, webAvailable: true });
	});

	it("detects missing newly added packages even when the old markers exist", async () => {
		await installFixture("web-ui", { react: "19.0.0", vite: "8.0.0", "@dnd-kit/core": "6.3.1" });
		await rm(join(checkoutRoot, "web-ui/node_modules/@dnd-kit"), { recursive: true });
		expect((await inspectDependencyTrees(checkoutRoot)).webAvailable).toBe(false);
	});

	it("detects stale installed versions including dev dependencies", async () => {
		await installFixture("", { zod: "4.6.2" });
		await writeFile(join(checkoutRoot, "package.json"), JSON.stringify({ devDependencies: { zod: "^4.6.2" } }));
		await writeFile(join(checkoutRoot, "node_modules/zod/package.json"), JSON.stringify({ version: "4.4.0" }));
		const health = await inspectDependencyTrees(checkoutRoot);
		expect(health.rootAvailable).toBe(false);
	});

	it("detects stale transitive and nested packages after lockfile-only security updates", async () => {
		await installFixture("", { zod: "4.6.2" });
		const lockPath = join(checkoutRoot, "package-lock.json");
		const lock = JSON.parse(await readFile(lockPath, "utf8"));
		const nestedPath = "node_modules/zod/node_modules/transitive";
		lock.packages[nestedPath] = { version: "2.0.1" };
		await writeFile(lockPath, JSON.stringify(lock));
		await mkdir(join(checkoutRoot, nestedPath), { recursive: true });
		await writeFile(join(checkoutRoot, nestedPath, "package.json"), JSON.stringify({ version: "2.0.0" }));
		expect((await inspectDependencyTrees(checkoutRoot)).rootAvailable).toBe(false);
		await writeFile(join(checkoutRoot, nestedPath, "package.json"), JSON.stringify({ version: "2.0.1" }));
		expect((await inspectDependencyTrees(checkoutRoot)).rootAvailable).toBe(true);
	});

	it("detects removed packages still recorded in the installed tree", async () => {
		await installFixture("", { zod: "4.6.2", obsolete: "1.0.0" });
		await writeFile(join(checkoutRoot, "package.json"), JSON.stringify({ dependencies: { zod: "4.6.2" } }));
		const lockPath = join(checkoutRoot, "package-lock.json");
		const lock = JSON.parse(await readFile(lockPath, "utf8"));
		delete lock.packages["node_modules/obsolete"];
		await writeFile(lockPath, JSON.stringify(lock));
		expect((await inspectDependencyTrees(checkoutRoot)).rootAvailable).toBe(false);
	});

	it("permits omitted optional packages but checks their versions when installed", async () => {
		await installFixture("", { zod: "4.6.2" });
		const lockPath = join(checkoutRoot, "package-lock.json");
		const lock = JSON.parse(await readFile(lockPath, "utf8"));
		lock.packages["node_modules/optional-native"] = { version: "1.1.0", optional: true };
		await writeFile(lockPath, JSON.stringify(lock));
		expect((await inspectDependencyTrees(checkoutRoot)).rootAvailable).toBe(true);
		await mkdir(join(checkoutRoot, "node_modules/optional-native"));
		await writeFile(join(checkoutRoot, "node_modules/optional-native/package.json"), JSON.stringify({ version: "1.0.0" }));
		expect((await inspectDependencyTrees(checkoutRoot)).rootAvailable).toBe(false);
	});

	it("installs only missing or stale trees", async () => {
		await installFixture("", { zod: "4.6.2" });
		await installFixture("web-ui", { react: "19.0.0" });
		const calls = [];
		const options = {
			runtime: { activeRuntimePids: [], linkedCheckout: null },
			executeNpm: (args) => calls.push(args),
		};
		await ensureDependencies(checkoutRoot, options);
		expect(calls).toEqual([]);
		await writeFile(join(checkoutRoot, "node_modules/zod/package.json"), JSON.stringify({ version: "4.0.0" }));
		await rm(join(checkoutRoot, "web-ui/node_modules/react"), { recursive: true });
		await ensureDependencies(checkoutRoot, options);
		expect(calls).toEqual([["ci"], ["ci", "--prefix", "web-ui"]]);
	});

	it("prepares desktop dependencies and Electron only for desktop workflows", async () => {
		await installFixture("", {});
		await installFixture("web-ui", {});
		const calls = [];
		await ensureDependencies(checkoutRoot, {
			desktop: true,
			runtime: { activeRuntimePids: [], linkedCheckout: null },
			executeNpm: (args) => calls.push(args),
		});
		expect(calls).toEqual([
			["ci", "--prefix", "desktop"],
			["--prefix", "desktop", "exec", "--no", "--", "install-electron"],
		]);
	});

	it.each(["--desktop", "--browser"])("rejects the retired link flag %s at the script entrypoint", (flag) => {
		const script = fileURLToPath(new URL("../../scripts/dependency-workflow.mjs", import.meta.url));
		const result = spawnSync(process.execPath, [script, "link", flag], {
			encoding: "utf8",
			timeout: 5_000,
		});
		expect(result.status).toBe(1);
		expect(result.stderr).toContain("Usage: npm run bootstrap | npm run link [-- --rebuild]");
	});

	it("requires a supported desktop host before linking", () => {
		const supported = { platform: "darwin", arch: "arm64", osRelease: "25.0.0" };
		expect(() => assertDesktopLinkSupported(supported)).not.toThrow();
		expect(() => assertDesktopLinkSupported({ ...supported, platform: "linux" })).toThrow("requires macOS");
		expect(() => assertDesktopLinkSupported({ ...supported, osRelease: "21.0" })).toThrow("requires macOS");
	});

	function desktopLinkOptions(calls, overrides = {}) {
		const buildId = "11111111-1111-4111-8111-111111111111";
		return {
			platform: "darwin", arch: "arm64", osRelease: "25.0.0",
			managedInstallation: { platform: "darwin", userHome: join(checkoutRoot, "synthetic-home") },
			runtime: { activeRuntimePids: [], linkedCheckout: null },
			executeNpm: (args) => calls.push(args),
			buildDesktop: () => calls.push(["run", "desktop:build"]),
			readBuildIdentity: () => ({ schemaVersion: 1, version: "1.2.3", buildId, sourceSha: "a".repeat(40), sourceDirty: false }),
			resolveGlobalPackageLocation: () => ({ packageSlot: "/synthetic/prefix/lib/node_modules/quarterdeck", prefix: "/synthetic/prefix" }),
			resolveLinkedCheckout: () => checkoutRoot,
			installDesktop: (location) => calls.push(["install", location.packageSlot]),
			readDesktopStatus: () => ({
				state: "ready", pending: false,
				installation: {
					buildId,
					owner: { kind: "link", packageRoot: checkoutRoot, packageSlot: "/synthetic/prefix/lib/node_modules/quarterdeck", prefix: "/synthetic/prefix" },
				},
			}),
			...overrides,
		};
	}

	it("builds once, links, installs the paired app, and verifies the completed global link", async () => {
		const calls = [];
		let inspected = 0;
		await linkCheckout(checkoutRoot, desktopLinkOptions(calls, { resolveLinkedCheckout: () => { inspected += 1; return checkoutRoot; } }));
		expect(calls).toEqual([["run", "desktop:build"], ["link", "--ignore-scripts"], ["install", "/synthetic/prefix/lib/node_modules/quarterdeck"]]);
		expect(inspected).toBe(2);
	});

	async function reusableLinkFixture(calls) {
		const git = (...args) => {
			const result = spawnSync("git", args, { cwd: checkoutRoot, encoding: "utf8", windowsHide: true });
			if (result.status !== 0) throw new Error(result.stderr);
			return result.stdout.trim();
		};
		vi.stubEnv("NODE_ENV", undefined);
		vi.stubEnv("npm_config_userconfig", join(checkoutRoot, ".cache", "user-npmrc"));
		vi.stubEnv("npm_config_globalconfig", join(checkoutRoot, ".cache", "global-npmrc"));
		git("init", "--quiet");
		await writeFile(join(checkoutRoot, ".gitignore"), "node_modules\ndist\n/.cache/\n.env.local\n/docs/*.local.md\n/docs/*.local.json\n");
		for (const dir of ["", "web-ui", "desktop"]) await installFixture(dir, { zod: "4.6.2" });
		git("add", ".");
		git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "--quiet", "-m", "Fixture");
		const sourceSha = git("rev-parse", "HEAD");
		const prefix = join(checkoutRoot, ".cache", "npm");
		const packageSlot = join(prefix, "node_modules", "quarterdeck");
		const options = desktopLinkOptions(calls);
		const originalStatus = options.readDesktopStatus();
		Object.assign(options, {
			platform: "win32", arch: "x64", osRelease: "10.0.0",
			checkWindowsLinkAdmission: vi.fn(),
			resolveGlobalPackageLocation: () => ({ packageSlot, prefix }),
			readBuildIdentity: () => ({ ...desktopLinkOptions([]).readBuildIdentity(), sourceSha, sourceDirty: Boolean(git("status", "--porcelain")) }),
			readDesktopStatus: vi.fn(() => ({
				...originalStatus,
				installation: { ...originalStatus.installation, owner: { ...originalStatus.installation.owner, packageSlot, prefix } },
			})),
			buildDesktop: async () => {
				calls.push(["build"]);
				await mkdir(join(checkoutRoot, "dist"), { recursive: true });
				await writeFile(join(checkoutRoot, "dist", "cli.js"), "built CLI");
			},
			executeNpm: async (args) => {
				calls.push(args);
				await mkdir(prefix, { recursive: true });
				for (const name of ["quarterdeck", "quarterdeck.cmd", "quarterdeck.ps1"]) await writeFile(join(prefix, name), "npm shim");
			},
		});
		await linkCheckout(checkoutRoot, options);
		expect(calls).toHaveLength(3);
		calls.length = 0;
		options.readDesktopStatus.mockClear();
		return options;
	}

	it("verifies an unchanged pair without exclusive admission, but fences a rebuild even on a cache hit", async () => {
		const calls = [];
		const options = await reusableLinkFixture(calls);
		options.checkWindowsLinkAdmission.mockClear().mockRejectedValue(new Error("job busy"));
		await linkCheckout(checkoutRoot, options);
		expect(calls).toEqual([]);
		expect(options.checkWindowsLinkAdmission).not.toHaveBeenCalled();
		expect(options.readDesktopStatus).toHaveBeenCalledOnce();
		await expect(linkCheckout(checkoutRoot, { ...options, forceRebuild: true })).rejects.toThrow("job busy");
		options.readDesktopStatus.mockResolvedValueOnce({ state: "changed" });
		await expect(linkCheckout(checkoutRoot, options)).rejects.toThrow("job busy");
		expect(calls).toEqual([]);
	});

	it.each(["status", "inputs", "outputs", "forced"])("requires mutation admission before repair with changed %s", async (changed) => {
		const calls = [];
		const options = await reusableLinkFixture(calls);
		options.checkWindowsLinkAdmission.mockClear().mockRejectedValue(new Error("busy"));
		if (changed === "status") options.readDesktopStatus.mockReturnValueOnce({ state: "incomplete", pending: true });
		if (changed === "inputs") await writeFile(join(checkoutRoot, "new-file.ts"), "new source");
		if (changed === "outputs") await writeFile(join(checkoutRoot, "dist/cli.js"), "changed");
		await expect(linkCheckout(checkoutRoot, { ...options, forceRebuild: changed === "forced" })).rejects.toThrow("busy");
		expect(options.checkWindowsLinkAdmission).toHaveBeenCalledOnce();
		expect(calls).toEqual([]);
	});

	it("reuses the installed bytes of unchanged in-place tracked edits, not a new edit", async () => {
		const calls = [];
		const options = await reusableLinkFixture(calls);
		const file = join(checkoutRoot, "web-ui/package.json");
		const original = await readFile(file, "utf8");
		await writeFile(file, `${original}\n`);
		await linkCheckout(checkoutRoot, options);
		expect(calls[0]).toEqual(["build"]);
		calls.length = 0;
		await linkCheckout(checkoutRoot, options);
		expect(calls).toEqual([]);
		await writeFile(file, `${original}\n\n`);
		await linkCheckout(checkoutRoot, options);
		expect(calls[0]).toEqual(["build"]);
	});

	it("reuses a verified pair alongside companion outputs, test settings and local notes", async () => {
		const calls = [];
		const options = await reusableLinkFixture(calls);
		for (const path of [
			"hosted-companion/dist/index.html", "relay/node_modules/stub/index.js",
			"docs/fixture.local.md", "docs/mobile-companion.local.json",
		]) {
			const file = join(checkoutRoot, path);
			await mkdir(dirname(file), { recursive: true });
			await writeFile(file, "unrelated to the desktop build");
		}
		await linkCheckout(checkoutRoot, options);
		expect(calls).toEqual([]);
	});

	it.each([
		["changed tracked source", (root) => writeFile(join(root, "web-ui/package.json"), "changed")],
		["untracked source", (root) => writeFile(join(root, "new-file.ts"), "changed")],
		["an ignored build override", (root) => writeFile(join(root, ".env.local"), "VITE_OVERRIDE=1")],
		["unknown ignored settings", async (root) => {
			await mkdir(join(root, "docs"), { recursive: true });
			await writeFile(join(root, "docs/other.local.json"), "{}");
		}],
		["different built CLI bytes", (root) => writeFile(join(root, "dist/cli.js"), "changed")],
		["a missing npm shim", (root) => rm(join(root, ".cache/npm/quarterdeck.cmd"))],
		["missing locked dependencies", (root) => rm(join(root, "node_modules/zod"), { recursive: true })],
		["an unreadable memo", (root) => writeFile(join(root, ".cache/linked-desktop.json"), "not JSON")],
		["a changed npm configuration", (root) => writeFile(join(root, ".cache/user-npmrc"), "bin-links=false\n")],
	])("rebuilds instead of reusing a link with %s", async (_label, invalidate) => {
		const calls = [];
		const options = await reusableLinkFixture(calls);
		await invalidate(checkoutRoot);
		await linkCheckout(checkoutRoot, options);
		expect(calls[0]).toEqual(["build"]);
	});

	it("rebuilds if the desktop pair needs repair, even with matching inputs", async () => {
		const calls = [];
		const options = await reusableLinkFixture(calls);
		options.readDesktopStatus.mockReturnValueOnce({ state: "incomplete", pending: true });
		await linkCheckout(checkoutRoot, options);
		expect(calls[0]).toEqual(["build"]);
		expect(options.readDesktopStatus).toHaveBeenCalledTimes(2);
	});

	it("does not reuse a pair if source changes during installed app verification", async () => {
		const calls = [];
		const options = await reusableLinkFixture(calls);
		const ready = options.readDesktopStatus.getMockImplementation();
		options.readDesktopStatus.mockImplementationOnce(async () => {
			await writeFile(join(checkoutRoot, "added-during-status.ts"), "changed");
			return ready();
		});
		await linkCheckout(checkoutRoot, options);
		expect(calls[0]).toEqual(["build"]);
	});

	it("does not reuse a default build when Vite receives an environment override", async () => {
		const calls = [];
		const options = await reusableLinkFixture(calls);
		vi.stubEnv("VITE_QUARTERDECK_AGENT_LAB", "1");
		await linkCheckout(checkoutRoot, options);
		expect(calls[0]).toEqual(["build"]);
	});

	it("rebuilds on request even if the existing pair can be reused", async () => {
		const calls = [];
		const options = await reusableLinkFixture(calls);
		await linkCheckout(checkoutRoot, { ...options, forceRebuild: true });
		expect(calls[0]).toEqual(["build"]);
	});

	it("authorizes one paired desktop build and verifies status only after app installation", async () => {
		const calls = [];
		const options = desktopLinkOptions(calls);
		const buildDesktop = vi.fn(() => calls.push(["build-desktop"]));
		const readDesktopStatus = vi.fn(() => {
			calls.push(["status"]);
			return options.readDesktopStatus();
		});
		await linkCheckout(checkoutRoot, { ...options, buildDesktop, readDesktopStatus });
		expect(buildDesktop).toHaveBeenCalledOnce();
		expect(buildDesktop.mock.calls[0][1]).toMatchObject({ pairedDesktopInstall: true });
		expect(calls).toEqual([
			["build-desktop"], ["link", "--ignore-scripts"],
			["install", "/synthetic/prefix/lib/node_modules/quarterdeck"], ["status"],
		]);
	});

	it.each([
		["missing", false], ["incomplete", true], ["owner_conflict", false], ["changed", false], ["ready", true],
	])("rejects a final app status of %s with pending=%s without reporting success", async (state, pending) => {
		const calls = [];
		const options = desktopLinkOptions(calls);
		const output = vi.spyOn(console, "log").mockImplementation(() => {});
		try {
			await expect(linkCheckout(checkoutRoot, {
				...options,
				readDesktopStatus: () => ({ ...options.readDesktopStatus(), state, pending }),
			})).rejects.toThrow();
			expect(output).not.toHaveBeenCalledWith(expect.stringContaining("installation completed"));
		} finally {
			output.mockRestore();
		}
	});

	it.each([
		{ kind: "npm" }, { packageRoot: "/other/checkout" },
		{ packageSlot: "/other/prefix/lib/node_modules/quarterdeck" }, { prefix: "/other/prefix" },
	])("rejects a ready app belonging to another owner: %j", async (ownerOverrides) => {
		const options = desktopLinkOptions([]);
		const status = options.readDesktopStatus();
		await expect(linkCheckout(checkoutRoot, {
			...options,
			readDesktopStatus: () => ({
				...status,
				installation: { ...status.installation, owner: { ...status.installation.owner, ...ownerOverrides } },
			}),
		})).rejects.toThrow();
	});

	it("rejects a ready status that still reports incomplete installation cleanup", async () => {
		const options = desktopLinkOptions([]);
		const status = options.readDesktopStatus();
		await expect(linkCheckout(checkoutRoot, {
			...options,
			readDesktopStatus: () => ({ ...status, installation: { ...status.installation, cleanupPending: true } }),
		})).rejects.toThrow("cleanup remains pending");
	});

	it("rejects a ready app from an earlier build of the same owner", async () => {
		const options = desktopLinkOptions([]);
		const status = options.readDesktopStatus();
		await expect(linkCheckout(checkoutRoot, {
			...options,
			readDesktopStatus: () => ({
				...status,
				installation: { ...status.installation, buildId: "22222222-2222-4222-8222-222222222222" },
			}),
		})).rejects.toThrow();
	});

	it("propagates failed or unreadable final status instead of reporting success", async () => {
		const options = desktopLinkOptions([]);
		await expect(linkCheckout(checkoutRoot, {
			...options,
			readDesktopStatus: () => { throw new Error("status failed"); },
		})).rejects.toThrow("status failed");
	});

	it.each([null, {}, { state: "ready", pending: false }])("rejects malformed final desktop status: %j", async (status) => {
		await expect(linkCheckout(checkoutRoot, {
			...desktopLinkOptions([]),
			readDesktopStatus: () => status,
		})).rejects.toThrow();
	});

	it("detects a global link replaced during app installation", async () => {
		const calls = [];
		let inspections = 0;
		await expect(linkCheckout(checkoutRoot, desktopLinkOptions(calls, {
			resolveLinkedCheckout: () => ++inspections === 1 ? checkoutRoot : "/other/checkout",
		}))).rejects.toThrow("does not point to this checkout");
		expect(calls).toContainEqual(["install", "/synthetic/prefix/lib/node_modules/quarterdeck"]);
	});

	it("does not install an app after a failed global link", async () => {
		const calls = [];
		await expect(linkCheckout(checkoutRoot, desktopLinkOptions(calls, {
			executeNpm(args) {
				calls.push(args);
				if (args[0] === "link") throw new Error("link failed");
			},
		}))).rejects.toThrow("link failed");
		expect(calls).toEqual([["run", "desktop:build"], ["link", "--ignore-scripts"]]);
	});

	it("reports an incomplete pair when app replacement fails after linking", async () => {
		const calls = [];
		await expect(linkCheckout(checkoutRoot, desktopLinkOptions(calls, { installDesktop: () => { throw new Error("quit and retry"); } }))).rejects.toThrow("quit and retry");
		expect(calls).toEqual([["run", "desktop:build"], ["link", "--ignore-scripts"]]);
	});

	it("rejects a conflicting resolved global link before app placement", async () => {
		const calls = [];
		await expect(linkCheckout(checkoutRoot, desktopLinkOptions(calls, { resolveLinkedCheckout: () => "/other/checkout" }))).rejects.toThrow("does not point to this checkout");
		expect(calls).toEqual([["run", "desktop:build"], ["link", "--ignore-scripts"]]);
	});

	it.each([1, 2])("does not relink when Windows admission check %i refuses", async (refusedCheck) => {
		const calls = [];
		const checkWindowsLinkAdmission = vi.fn(() => {
			if (checkWindowsLinkAdmission.mock.calls.length === refusedCheck) throw new Error("Windows desktop installation is not ready.");
		});
		await expect(linkCheckout(checkoutRoot, desktopLinkOptions(calls, {
			platform: "win32", arch: "x64", osRelease: "10.0.0", checkWindowsLinkAdmission,
		}))).rejects.toThrow("Windows desktop installation is not ready");
		expect(checkWindowsLinkAdmission).toHaveBeenCalledTimes(refusedCheck);
		expect(checkWindowsLinkAdmission).toHaveBeenCalledWith(expect.objectContaining({ platform: "win32", expectedPredecessor: "absent" }));
		expect(calls).toEqual(refusedCheck === 1 ? [] : [["run", "desktop:build"]]);
	});

	it.each(["runtime", "prefix"])("does not relink if the %s changed during packaging", async (changed) => {
		const options = desktopLinkOptions([]);
		options.executeNpm = vi.fn();
		options.buildDesktop = () => {
			if (changed === "runtime") options.runtime = { activeRuntimePids: [1234], linkedCheckout: checkoutRoot };
		};
		if (changed === "prefix") options.resolveGlobalPackageLocation = vi.fn()
			.mockReturnValueOnce(options.resolveGlobalPackageLocation())
			.mockReturnValue({ prefix: "/changed", packageSlot: "/changed/slot" });
		await expect(linkCheckout(checkoutRoot, options)).rejects.toThrow(changed === "runtime" ? "Stop Quarterdeck" : "prefix or package slot changed");
		expect(options.executeNpm).not.toHaveBeenCalled();
	});

	const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
	const earlyDispatcher = "synthetic Quarterdeck-Windows-Selector-v3";
	const dispatcher = `${earlyDispatcher} Quarterdeck-Windows-Forward-Selector-SHA256-v1`;
	async function windowsFixture(kind = "selector", version = "1.2.3", stable = dispatcher) {
		const local = join(checkoutRoot, "AppData", "Local");
		const appPath = join(local, "Programs", "Quarterdeck");
		const bootstrap = join(appPath, "Quarterdeck.exe");
		const root = join(local, "Quarterdeck", "installation");
		const receiptPath = join(root, "managed-installation.json");
		const installId = randomUUID();
		const payload = join(appPath, "versions", installId, "app");
		const buildId = randomUUID();
		const receipt = JSON.stringify({
			schemaVersion: 2, managedBy: "quarterdeck-npm", source: "local", installId, appPath, version, arch: "x64",
			buildId, bundleId: "io.github.dankhole.quarterdeck", distributionMode: "local", desktopLaunchProtocolVersion: 1,
			appAsarSha256: sha256("asar"), appTreeSha256: sha256("tree"), windowsLauncherSha256: sha256(dispatcher),
			updatesEnabled: false, signing: { verified: false, teamId: null }, release: null,
			owner: {
				kind: "link", packageSlot: join(checkoutRoot, "slot"), prefix: checkoutRoot, packageRoot: checkoutRoot,
				identity: { schemaVersion: 1, version, buildId, sourceSha: "a".repeat(40), sourceDirty: false },
			},
		});
		const selector = {
			schemaVersion: 3, installId, receiptSha256: sha256(receipt),
			dispatcherSha256: sha256(stable), hostSha256: sha256("synthetic host"),
		};
		const publish = () => writeFile(receiptPath, `${JSON.stringify(selector, null, "\t")}\n`);
		await writeFile(join(checkoutRoot, "package.json"), JSON.stringify({ version: "1.2.3" }));
		if (kind !== "absent") {
			await mkdir(root, { recursive: true });
			await mkdir(appPath, { recursive: true });
			await writeFile(bootstrap, stable);
			if (kind === "legacy") await writeFile(receiptPath, receipt);
			else {
				await mkdir(join(payload, "host"), { recursive: true });
				await writeFile(join(payload, "host", "Quarterdeck.exe"), "synthetic host");
				await writeFile(join(appPath, "Quarterdeck-watch.exe"), stable);
				await mkdir(join(root, "generations", installId), { recursive: true });
				await writeFile(join(root, "generations", installId, "receipt.json"), receipt);
				await publish();
			}
		}
		const predecessor = kind === "absent" ? kind : `${kind}:${sha256(await readFile(receiptPath))}`;
		const probe = vi.fn(() => ({ status: 0 }));
		const probeSource = vi.fn(() => ({ status: 0 }));
		const options = desktopLinkOptions([], {
			platform: "win32", arch: "x64", osRelease: "10.0.0",
			managedInstallation: { platform: "win32", userHome: checkoutRoot },
			checkWindowsLinkAdmission: vi.fn((input) => assertWindowsLinkAdmissionAvailable({ ...input, probe, probeSource })),
			buildDesktop: vi.fn(), executeNpm: vi.fn(), installDesktop: vi.fn(),
		});
		return { root, appPath, payload, bootstrap, receiptPath, receipt, selector, publish, predecessor, options, probe, probeSource };
	}

	it.each(["absent", "legacy", "selector"])("sends the original %s pin only to the Windows desktop install child", async (kind) => {
		const { predecessor, options } = await windowsFixture(kind);
		vi.stubEnv("QUARTERDECK_LINK_PREDECESSOR", "inherited-value");
		const seen = [];
		options.buildDesktop.mockImplementation(async (_root, buildOptions) => {
			seen.push(process.env.QUARTERDECK_LINK_PREDECESSOR);
			expect(buildOptions.managedInstallation.expectedWindowsLinkPredecessor).toBe(predecessor);
			await mkdir(join(checkoutRoot, "dist"));
			await writeFile(join(checkoutRoot, "dist", "cli.js"), `
				if (process.argv[2] !== 'desktop' || process.argv[3] !== 'install') process.exit(1);
				require('node:fs').writeFileSync('observed-pin', process.env.QUARTERDECK_LINK_PREDECESSOR);
			`);
		});
		options.executeNpm.mockImplementation(() => seen.push(process.env.QUARTERDECK_LINK_PREDECESSOR));
		await linkCheckout(checkoutRoot, { ...options, installDesktop: undefined });
		expect(options.checkWindowsLinkAdmission).toHaveBeenCalledTimes(2);
		for (const [input] of options.checkWindowsLinkAdmission.mock.calls) expect(input.expectedPredecessor).toBe(predecessor);
		expect(await readFile(join(checkoutRoot, "observed-pin"), "utf8")).toBe(predecessor);
		expect(seen).toEqual(["inherited-value", "inherited-value"]);
		expect(process.env.QUARTERDECK_LINK_PREDECESSOR).toBe("inherited-value");
	});

	it.each([undefined, "inherited-value"])("omits the Windows predecessor from macOS desktop install (prior value %s)", async (prior) => {
		vi.stubEnv("QUARTERDECK_LINK_PREDECESSOR", prior);
		const options = desktopLinkOptions([], { installDesktop: undefined });
		await mkdir(join(checkoutRoot, "dist"));
		await writeFile(join(checkoutRoot, "dist", "cli.js"), `
			if (process.argv[2] !== 'desktop' || process.argv[3] !== 'install') process.exit(1);
			require('node:fs').writeFileSync('has-pin', String('QUARTERDECK_LINK_PREDECESSOR' in process.env));
		`);
		await linkCheckout(checkoutRoot, options);
		expect(await readFile(join(checkoutRoot, "has-pin"), "utf8")).toBe("false");
		expect(process.env.QUARTERDECK_LINK_PREDECESSOR).toBe(prior);
	});

	it("keeps the original pin for the installer if the selection changes inside npm link", async () => {
		const { predecessor, options, selector, publish } = await windowsFixture();
		options.executeNpm.mockImplementation(async () => {
			selector.hostSha256 = sha256("new host");
			await publish();
		});
		options.installDesktop.mockImplementation((_location, pin) => {
			expect(pin).toBe(predecessor);
			throw new Error("installer refused changed predecessor");
		});
		const readDesktopStatus = vi.fn();
		await expect(linkCheckout(checkoutRoot, { ...options, readDesktopStatus })).rejects.toThrow("installer refused");
		expect(readDesktopStatus).not.toHaveBeenCalled();
	});

	it.each(["absent", "legacy", "selector", "uninstalled"])("refuses a changed %s predecessor after packaging before npm link", async (kind) => {
		const { options, receiptPath, selector, publish, receipt, appPath } = await windowsFixture(kind === "uninstalled" ? "selector" : kind);
		options.buildDesktop.mockImplementation(async () => {
			if (kind === "absent") await windowsFixture("legacy");
			if (kind === "legacy") await writeFile(receiptPath, `${receipt}\n`);
			if (kind === "selector") {
				selector.hostSha256 = sha256("different host");
				await publish();
			}
			if (kind === "uninstalled") {
				await rm(receiptPath);
				await rm(appPath, { recursive: true });
			}
		});
		await expect(linkCheckout(checkoutRoot, options)).rejects.toThrow("changed while linking");
		expect(options.executeNpm).not.toHaveBeenCalled();
		expect(options.installDesktop).not.toHaveBeenCalled();
	});

	it.each(["missing identity", "unknown receipt field", "unknown owner field", "unknown identity field", "missing signing"])("blocks a present Windows selection with %s even when the selector pins those bytes", async (problem) => {
		const { root, appPath, selector, receipt, publish, options, probe, probeSource } = await windowsFixture();
		const data = JSON.parse(receipt);
		if (problem === "missing identity") delete data.owner.identity;
		if (problem === "unknown receipt field") data.other = true;
		if (problem === "unknown owner field") data.owner.other = true;
		if (problem === "unknown identity field") data.owner.identity.other = true;
		if (problem === "missing signing") delete data.signing;
		const bytes = JSON.stringify(data);
		await writeFile(join(root, "generations", selector.installId, "receipt.json"), bytes);
		selector.receiptSha256 = sha256(bytes);
		await publish();
		await expect(readWindowsSelection(root)).resolves.toEqual(selector);
		await expect(selectedWindowsReceipt(root, appPath, selector)).rejects.toMatchObject({ code: "installation_changed" });
		await expect(linkCheckout(checkoutRoot, options)).rejects.toThrow("Cannot verify the managed desktop installation receipt");
		expect(probe).not.toHaveBeenCalled();
		expect(probeSource).not.toHaveBeenCalled();
		expect(options.buildDesktop).not.toHaveBeenCalled();
		expect(options.executeNpm).not.toHaveBeenCalled();
	});

	it.each([1, 2])("rejects a replaced selected host with unchanged metadata before Windows mutation %i", async (attempt) => {
		const { root, appPath, selector, payload, receipt, options, probe, probeSource } = await windowsFixture();
		const replaceHost = () => writeFile(join(payload, "host", "Quarterdeck.exe"), "different host");
		if (attempt === 1) await replaceHost();
		else options.buildDesktop.mockImplementation(replaceHost);
		await expect(linkCheckout(checkoutRoot, options)).rejects.toThrow("Windows cannot verify the installation layout");
		expect(options.buildDesktop).toHaveBeenCalledTimes(attempt - 1);
		expect(options.executeNpm).not.toHaveBeenCalled();
		expect(options.installDesktop).not.toHaveBeenCalled();
		expect(probe).toHaveBeenCalledTimes(attempt - 1);
		expect(probeSource).not.toHaveBeenCalled();
		await expect(readWindowsSelection(root)).resolves.toEqual(selector);
		expect(await readFile(join(root, "generations", selector.installId, "receipt.json"), "utf8")).toBe(receipt);
		await expect(selectedWindowsReceipt(root, appPath, selector)).rejects.toMatchObject({ code: "installation_changed" });
	});

	it.each(["host", "Quarterdeck.exe", "Quarterdeck-watch.exe"].flatMap((target) =>
		["installed", "source fallback"].map((verifier) => [target, verifier]),
	))("rechecks %s replaced during the second successful Windows probe (%s) before npm link", async (target, verifier) => {
		const { appPath, payload, options, probe, probeSource } = await windowsFixture();
		const replaceFile = async () => {
			const path = target === "host" ? join(payload, "host", "Quarterdeck.exe") : join(appPath, target);
			await writeFile(path, "different bytes");
			return { status: 0 };
		};
		probe.mockReturnValueOnce({ status: 0 });
		if (verifier === "installed") probe.mockImplementationOnce(replaceFile);
		else {
			probe.mockReturnValueOnce({ status: 74 });
			probeSource.mockImplementationOnce(replaceFile);
		}
		await expect(linkCheckout(checkoutRoot, options)).rejects.toThrow(target === "host"
			? "Windows cannot verify the installation layout" : "Cannot inspect the installed Quarterdeck launcher");
		expect(probe).toHaveBeenCalledTimes(2);
		expect(probeSource).toHaveBeenCalledTimes(verifier === "installed" ? 0 : 1);
		expect(options.buildDesktop).toHaveBeenCalledOnce();
		expect(options.executeNpm).not.toHaveBeenCalled();
		expect(options.installDesktop).not.toHaveBeenCalled();
	});

	it.each([1, 2])("rejects a change during Windows admission probe %i before the next mutation", async (attempt) => {
		const { options, probe, selector, publish } = await windowsFixture();
		probe.mockImplementation(async () => {
			if (probe.mock.calls.length === attempt) {
				selector.hostSha256 = sha256("changed");
				await publish();
			}
			return { status: 0 };
		});
		await expect(linkCheckout(checkoutRoot, options)).rejects.toThrow("changed while linking");
		expect(options.buildDesktop).toHaveBeenCalledTimes(attempt - 1);
		expect(options.executeNpm).not.toHaveBeenCalled();
	});

	it.each([
		["legacy", "1.10.0", "1.9.0", true], ["selector", "1.2.3", "1.2.3-rc.1", true],
		["selector", "1.2.3-rc.10", "1.2.3-rc.2", true], ["legacy", "1.2.3-rc", "1.2.3-1", true],
		["selector", "1.2.3-rc.1", "1.2.3-rc", true], ["selector", "1.2.3-rc.1", "1.2.3", false],
		["legacy", "1.2.2", "1.2.3", false], ["selector", "1.2.3", "1.2.3", false],
		["selector", "1.2.3-rc.9007199254740993", "1.2.3-rc.9007199254740992", true],
	])("checks %s version %s against checkout %s before building", async (kind, installed, candidate, refuses) => {
		const { options } = await windowsFixture(kind, installed);
		await writeFile(join(checkoutRoot, "package.json"), JSON.stringify({ version: candidate }));
		const result = linkCheckout(checkoutRoot, options);
		if (refuses) {
			await expect(result).rejects.toThrow("installed Windows desktop is newer");
			expect(options.buildDesktop).not.toHaveBeenCalled();
			expect(options.executeNpm).not.toHaveBeenCalled();
		} else await expect(result).resolves.toBeUndefined();
	});

	it("rejects a built downgrade before npm link even if the checkout version still matches", async () => {
		const { options } = await windowsFixture();
		const identity = options.readBuildIdentity();
		options.readBuildIdentity = () => ({ ...identity, version: "1.2.2" });
		await expect(linkCheckout(checkoutRoot, options)).rejects.toThrow("installed Windows desktop is newer");
		expect(options.buildDesktop).toHaveBeenCalledOnce();
		expect(options.executeNpm).not.toHaveBeenCalled();
	});

	it.each([0n, 4095n, 4096n])("reserves space for staging without relying on retired cleanup (%s MiB available)", async (free) => {
		const probe = vi.fn();
		const inspectStorage = vi.fn().mockRejectedValueOnce(Object.assign(new Error(), { code: "ENOENT" }))
			.mockResolvedValue({ bsize: 1024n ** 2n, bavail: free });
		const result = assertWindowsLinkAdmissionAvailable({ platform: "win32", userHome: checkoutRoot, probe, inspectStorage });
		if (free < 4096n) await expect(result).rejects.toThrow("Free at least 4 GiB");
		else await expect(result).resolves.toBeUndefined();
		expect(inspectStorage).toHaveBeenLastCalledWith(join(checkoutRoot, "AppData", "Local"), { bigint: true });
		expect(probe).not.toHaveBeenCalled();
	});

	it("leaves fresh Windows installs to the candidate's admission helper", async () => {
		const probe = vi.fn();
		const probeSource = vi.fn();
		await assertWindowsLinkAdmissionAvailable({ platform: "win32", userHome: checkoutRoot, probe, probeSource });
		expect(probe).not.toHaveBeenCalled();
		expect(probeSource).not.toHaveBeenCalled();
	});

	it.each([[0, null], [74, "Restart Windows"], [75, "could not be validated"], [76, "Quit Quarterdeck"]])(
		"checks retained installation metadata without an installed launcher (status %s)", async (status, message) => {
			const lock = join(checkoutRoot, "AppData", "Local", "Quarterdeck", "installation", "admission.lock");
			await mkdir(dirname(lock), { recursive: true });
			await writeFile(`${lock}.launch-synthetic`, "retained evidence");
			const probe = vi.fn();
			const probeSource = vi.fn(async () => ({ status }));
			const result = assertWindowsLinkAdmissionAvailable({ platform: "win32", userHome: checkoutRoot, probe, probeSource });
			if (message) await expect(result).rejects.toThrow(message);
			else await expect(result).resolves.toBeUndefined();
			expect(probe).not.toHaveBeenCalled();
			expect(probeSource).toHaveBeenCalledExactlyOnceWith(lock);
			expect(await readFile(`${lock}.launch-synthetic`, "utf8")).toBe("retained evidence");
		},
	);

	it.each(["empty", "launcher", "retained-lock"])("never executes a launcher in an unmanaged Windows root (%s)", async (state) => {
		const { appPath, root, bootstrap, probe, probeSource, options } = await windowsFixture("absent");
		await mkdir(appPath, { recursive: true });
		if (state !== "empty") await writeFile(bootstrap, "unowned");
		if (state === "retained-lock") {
			await mkdir(root, { recursive: true });
			await writeFile(join(root, "admission.lock"), "retained");
		}
		await expect(assertWindowsLinkAdmissionAvailable({ platform: "win32", userHome: checkoutRoot, probe, probeSource })).rejects.toThrow("unmanaged app");
		await expect(linkCheckout(checkoutRoot, options)).rejects.toThrow("unmanaged app");
		expect(probe).not.toHaveBeenCalled();
		expect(probeSource).not.toHaveBeenCalled();
		expect(options.buildDesktop).not.toHaveBeenCalled();
	});

	it.each([true, false])("uses only the source verifier for legacy metadata (app present=%s)", async (present) => {
		const { root, appPath, probe, probeSource } = await windowsFixture("legacy");
		if (!present) await rm(appPath, { recursive: true });
		await assertWindowsLinkAdmissionAvailable({ platform: "win32", userHome: checkoutRoot, probe, probeSource });
		expect(probe).not.toHaveBeenCalled();
		expect(probeSource).toHaveBeenCalledExactlyOnceWith(join(root, "admission.lock"));
	});

	it.each([
		["current", dispatcher, true], ["early v3", earlyDispatcher, false],
		["forwarding marker alone", "Quarterdeck-Windows-Forward-Selector-SHA256-v1", false],
	])("agrees with activation on retaining a %s launcher", async (_kind, stable, allowed) => {
		const { appPath, bootstrap, selector, probe, probeSource } = await windowsFixture("selector", "1.2.3", stable);
		const candidate = join(checkoutRoot, "candidate.exe");
		await writeFile(candidate, dispatcher);
		const preflight = assertWindowsLinkAdmissionAvailable({ platform: "win32", userHome: checkoutRoot, probe, probeSource });
		if (allowed) await expect(preflight).resolves.toBeUndefined();
		else await expect(preflight).rejects.toThrow();
		const activation = assertWindowsActivationDispatchers(appPath, candidate, sha256(dispatcher), selector, "activate");
		if (allowed) await expect(activation).resolves.toBeUndefined();
		else await expect(activation).rejects.toThrow();
		expect(probe).toHaveBeenCalledTimes(allowed ? 1 : 0);
		expect(probeSource).not.toHaveBeenCalled();
		// Verification of an old pair for removal does not authorize a new activation.
		if (stable === earlyDispatcher) await expect(assertWindowsDispatcher(bootstrap)).resolves.toBe(selector.dispatcherSha256);
	});

	it("blocks a changed link before running or retaining an early v3 dispatcher, but allows drained remnant repair", async () => {
		const { options, payload, probe, probeSource } = await windowsFixture("selector", "1.2.3", earlyDispatcher);
		await expect(linkCheckout(checkoutRoot, options)).rejects.toThrow(/finish all commands.*quarterdeck desktop uninstall.*npm run link/u);
		expect(options.buildDesktop).not.toHaveBeenCalled();
		expect(options.executeNpm).not.toHaveBeenCalled();
		expect(probe).not.toHaveBeenCalled();
		expect(probeSource).not.toHaveBeenCalled();
		await rm(payload, { recursive: true });
		await linkCheckout(checkoutRoot, options);
		expect(probe).not.toHaveBeenCalled();
		expect(probeSource).toHaveBeenCalledTimes(4);
		expect(options.installDesktop).toHaveBeenCalledOnce();
	});

	async function missingSelection(layout = "public", version) {
		const f = await windowsFixture("selector", version);
		const { root, appPath, payload, selector } = f;
		const generation = join(root, "generations", selector.installId);
		const gate = join(root, "admission.lock");
		const lock = join(root, `generation-${selector.installId}.lock`);
		await writeFile(gate, "permanent");
		await writeFile(lock, "permanent");
		const paths = { programs: dirname(appPath), public: appPath, wrapper: payload, versions: dirname(payload) };
		await rm(paths[layout], { recursive: true });
		return { ...f, generation, gate, lock };
	}

	it.each(["programs", "public", "versions", "wrapper"])("admits a missing Windows selection (%s) only after both source probes on each pass", async (layout) => {
		const { root, options, gate, lock, probe, probeSource, predecessor } = await missingSelection(layout);
		await mkdir(join(root, "retired"));
		await writeFile(`${lock}.pending-launch-{${randomUUID().toUpperCase()}}`, "unpublished");
		await writeFile(join(root, `generation-${randomUUID()}.lock`), "permanent older lock");
		await linkCheckout(checkoutRoot, options);
		expect(probe).not.toHaveBeenCalled();
		expect(probeSource.mock.calls).toEqual([[gate], [lock], [gate], [lock]]);
		expect(probeSource.mock.invocationCallOrder[1]).toBeLessThan(options.buildDesktop.mock.invocationCallOrder[0]);
		expect(probeSource.mock.invocationCallOrder[3]).toBeLessThan(options.executeNpm.mock.invocationCallOrder[0]);
		expect(options.installDesktop).toHaveBeenCalledExactlyOnceWith(options.resolveGlobalPackageLocation(), predecessor);
		expect(await readFile(lock, "utf8")).toBe("permanent");
	});

	it.each([1, 2, 3, 4])("blocks missing Windows repair when source admission %i refuses", async (attempt) => {
		const { options, probe, probeSource } = await missingSelection("wrapper");
		probeSource.mockImplementation(() => ({ status: probeSource.mock.calls.length === attempt ? 76 : 0 }));
		await expect(linkCheckout(checkoutRoot, options)).rejects.toThrow(/Quit Quarterdeck.*desktop install --from <candidate>/u);
		expect(probe).not.toHaveBeenCalled();
		expect(probeSource).toHaveBeenCalledTimes(attempt);
		expect(options.buildDesktop).toHaveBeenCalledTimes(attempt > 2 ? 1 : 0);
		expect(options.executeNpm).not.toHaveBeenCalled();
	});

	it.each(["downgrade", "built downgrade", "storage", "storage after probe", "storage after build"])("preflights %s for a missing Windows root", async (problem) => {
		const { options, probe, probeSource } = await missingSelection("public", problem === "downgrade" ? "1.2.4" : "1.2.3");
		const built = options.readBuildIdentity();
		if (problem === "built downgrade") options.readBuildIdentity = () => ({ ...built, version: "1.0.0" });
		if (problem.includes("storage")) {
			const inspectStorage = () => ({
				bsize: 1024n ** 3n,
				bavail: problem === "storage" || (problem === "storage after probe" && probeSource.mock.calls.length) || options.buildDesktop.mock.calls.length ? 3n : 4n,
			});
			options.checkWindowsLinkAdmission = (input) => assertWindowsLinkAdmissionAvailable({ ...input, probe, probeSource, inspectStorage });
		}
		await expect(linkCheckout(checkoutRoot, options)).rejects.toThrow(problem.includes("storage")
			? /4 GiB.*desktop install --from <candidate>/u : /desktop is newer.*desktop install --from <candidate>/u);
		expect(probe).not.toHaveBeenCalled();
		expect(options.buildDesktop).toHaveBeenCalledTimes(problem === "storage after build" || problem === "built downgrade" ? 1 : 0);
		expect(options.executeNpm).not.toHaveBeenCalled();
	});

	it.each([
		"retired", "temporary retirement", "extra generation", "extra metadata", "legacy manifest", "extra version", "occupied wrapper",
		"unknown root entry", "missing dispatcher", "wrong watcher", "empty app", "partial app", "orphan launch", "generation lock link",
		"arch", "version", "build", "unknown receipt field", "late evidence", "changed during admission", "changed after build",
	])("retains ambiguous missing Windows evidence: %s", async (problem) => {
		const { root, appPath, payload, generation, bootstrap, lock, selector, receipt, publish, options, probe, probeSource } = await missingSelection("wrapper");
		if (problem.includes("retire")) {
			await mkdir(join(root, "retired"));
			await writeFile(join(root, "retired", problem === "retired" ? `${randomUUID()}.json` : `.json-${randomUUID()}`), "record");
		}
		if (problem === "extra generation") await mkdir(join(root, "generations", randomUUID()));
		if (problem === "extra metadata") await writeFile(join(generation, "extra.json"), "extra");
		if (problem === "legacy manifest") await writeFile(join(root, "release-manifest.json"), "legacy");
		if (problem === "extra version") await mkdir(join(appPath, "versions", randomUUID()));
		if (problem === "occupied wrapper") await writeFile(join(dirname(payload), "extra"), "unknown");
		if (problem === "unknown root entry") await writeFile(join(appPath, "extra"), "unknown");
		if (problem === "missing dispatcher") await rm(bootstrap);
		if (problem === "wrong watcher") await writeFile(join(appPath, "Quarterdeck-watch.exe"), "other");
		if (problem === "empty app" || problem === "partial app") await mkdir(payload);
		if (problem === "partial app") await writeFile(join(payload, "unknown"), "not an app");
		if (problem === "orphan launch") await writeFile(join(root, `generation-${randomUUID()}.lock.launch-{${randomUUID().toUpperCase()}}`), "retained");
		if (problem === "generation lock link") {
			await rm(lock);
			await symlink(checkoutRoot, lock, "junction");
		}
		if (["arch", "version", "build", "unknown receipt field"].includes(problem)) {
			const data = JSON.parse(receipt);
			if (problem === "unknown receipt field") data.other = "extra";
			if (problem === "arch") data.arch = "arm64";
			if (problem === "version") data.owner.identity.version = "1.2.2";
			if (problem === "build") data.buildId = randomUUID();
			await writeFile(join(generation, "receipt.json"), JSON.stringify(data));
			selector.receiptSha256 = sha256(JSON.stringify(data));
			await publish();
		}
		if (problem === "late evidence" || problem === "changed during admission") probeSource.mockImplementation(async (path) => {
			if (path === lock) await writeFile(problem === "late evidence" ? `${lock}.launch-{${randomUUID().toUpperCase()}}` : join(generation, "extra"), "late");
			return { status: 0 };
		});
		if (problem === "changed after build") options.buildDesktop.mockImplementation(() => writeFile(join(generation, "extra"), "late"));
		await expect(linkCheckout(checkoutRoot, options)).rejects.toThrow("desktop install --from <candidate>");
		expect(probe).not.toHaveBeenCalled();
		expect(probeSource).toHaveBeenCalledTimes(["late evidence", "changed during admission", "changed after build"].includes(problem) ? 2 : 0);
		expect(options.buildDesktop).toHaveBeenCalledTimes(problem === "changed after build" ? 1 : 0);
		expect(options.executeNpm).not.toHaveBeenCalled();
		expect(await readFile(join(generation, "receipt.json"), "utf8")).toBeTruthy();
	});

	it("accepts an optional admission isolation hash only on local Windows repair receipts", async () => {
		const { generation, receipt, selector } = await missingSelection();
		const data = JSON.parse(receipt);
		const verify = () => checkMissingWindowsReceipt({ receipt: data, selector }, generation, data.arch);
		await expect(verify()).resolves.toBeUndefined();
		data.windowsAdmissionIsolationSha256 = sha256("addon");
		await expect(verify()).resolves.toBeUndefined();
		data.source = "release";
		data.release = {
			manifestSha256: sha256("manifest"), containerName: `Quarterdeck-${data.version}-win32-${data.arch}.zip`,
			containerSha256: sha256("archive"), sourceSha: data.owner.identity.sourceSha,
		};
		await expect(verify()).rejects.toThrow("Invalid missing Windows build identity");
		data.source = "local";
		data.release = null;
		data.windowsAdmissionIsolationSha256 = "bad";
		await expect(verify()).rejects.toThrow("Invalid missing Windows build identity");
	});

	it.each([false, true])("requires digest-bound release proof for a missing Windows root (changed=%s)", async (changed) => {
		const { options, generation, receipt, selector, publish, probe, probeSource } = await missingSelection();
		const data = JSON.parse(receipt);
		const name = `Quarterdeck-${data.version}-win32-${data.arch}.zip`;
		const archive = sha256("archive");
		const manifest = JSON.stringify({
			...data.owner.identity, platform: "win32", arch: data.arch, desktopLaunchProtocolVersion: 1,
			distribution: "windows-unsigned", distributionMode: "windows-unsigned", channel: "stable", updateAuthority: "npm",
			signedDistribution: false, expectedTeamId: null, electronVersion: "44.5.1", nodeVersion: "22.22.2", nodeAbi: "127",
			runtimeLockSha256: archive, nodeArchive: { filename: "node.zip", sha256: archive },
			nativeAdmission: { schemaVersion: 1, hostSha256: selector.hostSha256, bootstrapSha256: data.windowsLauncherSha256 },
			checksums: Object.fromEntries(desktopResourcePathsForPlatform("win32").map((path) => [path, data.appAsarSha256])),
			artifacts: [{ path: name, bytes: 123, sha256: archive }],
			fuses: {
				RunAsNode: false, EnableNodeOptionsEnvironmentVariable: false, EnableNodeCliInspectArguments: false,
				EnableCookieEncryption: true, EnableEmbeddedAsarIntegrityValidation: true, OnlyLoadAppFromAsar: true, GrantFileProtocolExtraPrivileges: false,
			},
		});
		data.source = "release";
		data.distributionMode = "windows-unsigned";
		data.release = { manifestSha256: sha256(manifest), containerName: name, containerSha256: archive, sourceSha: data.owner.identity.sourceSha };
		await writeFile(join(generation, "release-manifest.json"), changed ? `${manifest}\n` : manifest);
		await writeFile(join(generation, "receipt.json"), JSON.stringify(data));
		selector.receiptSha256 = sha256(JSON.stringify(data));
		await publish();
		const result = linkCheckout(checkoutRoot, options);
		if (changed) await expect(result).rejects.toThrow("desktop install --from <candidate>");
		else await expect(result).resolves.toBeUndefined();
		expect(probe).not.toHaveBeenCalled();
		expect(probeSource).toHaveBeenCalledTimes(changed ? 0 : 4);
	});

	it.each([0, 74, 75])("waits through shutdown, then checks the final launch evidence (%s)", async (status) => {
		await windowsFixture();
		const probe = vi.fn().mockReturnValueOnce({ status: 76 }).mockReturnValueOnce({ status: 77 }).mockReturnValue({ status });
		const probeSource = vi.fn(async () => ({ status }));
		const result = assertWindowsLinkAdmissionAvailable({ platform: "win32", userHome: checkoutRoot, probe, probeSource });
		if (status === 0) await expect(result).resolves.toBeUndefined();
		else await expect(result).rejects.toThrow(status === 74 ? "Restart Windows" : "could not be validated");
		expect(probe).toHaveBeenCalledTimes(3);
		expect(probeSource).toHaveBeenCalledTimes(status === 0 ? 0 : 1);
	});

	it.each([[0, null], [74, "Restart Windows"], [75, "could not be validated"], [76, "Quit Quarterdeck"], [77, "previous launch to finish cleanup"], [null, "could not check admission"]])(
		"handles installed native admission status %s without changing the installation",
		async (status, message) => {
			const { bootstrap } = await windowsFixture();
			const probe = vi.fn(() => ({ status }));
			const probeSource = vi.fn(async () => ({ status }));
			const result = assertWindowsLinkAdmissionAvailable({ platform: "win32", userHome: checkoutRoot, probe, probeSource });
			if (message) {
				await expect(result).rejects.toThrow(message);
				await expect(result).rejects.toThrow("quarterdeck desktop status reports ready");
			} else await expect(result).resolves.toBeUndefined();
			expect(probe).toHaveBeenCalledTimes(status === 76 || status === 77 ? 6 : 1);
			expect(probe).toHaveBeenCalledWith(bootstrap, join(checkoutRoot, "AppData", "Local", "Quarterdeck", "installation", "admission.lock"));
			expect(probeSource).toHaveBeenCalledTimes(status === 74 || status === 75 ? 1 : 0);
		},
	);

	async function retire(root, appPath) {
		const id = randomUUID();
		const records = join(root, "retired");
		const payload = join(appPath, "versions", id, "app");
		await mkdir(records, { recursive: true });
		await writeFile(join(records, `${id}.json`), "retained");
		await mkdir(payload, { recursive: true });
		await writeFile(join(payload, "host.exe"), "retired bytes");
		return payload;
	}

	it("budgets the same generations before and after staging, with different free-space reserves", async () => {
		const { root, appPath, probe, probeSource } = await windowsFixture();
		for (let i = 0; i < 7; i++) await retire(root, appPath);
		await writeFile(join(root, "retired", `.json-${randomUUID()}`), "unpublished");
		const staged = join(checkoutRoot, "staged");
		await mkdir(staged);
		let available = 1n;
		const inspectStorage = async () => ({ bsize: 1024n ** 3n, bavail: available });
		const preflight = () => assertWindowsLinkAdmissionAvailable({ platform: "win32", userHome: checkoutRoot, probe, probeSource, inspectStorage });
		const installer = () => assertWindowsStorageAvailable({ root, appPath }, staged);
		const disk = vi.spyOn(desktopPhysicalFileSystem, "statfs").mockImplementation(inspectStorage);
		try {
			await expect(preflight()).rejects.toThrow("4 GiB");
			await expect(installer()).resolves.toBeUndefined();
			available = 4n;
			await expect(preflight()).resolves.toBeUndefined();
			await expect(installer()).resolves.toBeUndefined();
			await retire(root, appPath);
			await expect(preflight()).rejects.toThrow("eight retained builds");
			await expect(installer()).rejects.toThrow("eight retained builds");
		} finally {
			disk.mockRestore();
		}
		expect(probe).toHaveBeenCalledOnce();
		expect(probeSource).not.toHaveBeenCalled();
	});

	it.each([1, 2])("checks room to retire the current Windows generation before mutation %i", async (attempt) => {
		const { root, appPath, options } = await windowsFixture();
		for (let i = 0; i < 7; i++) await retire(root, appPath);
		await writeFile(join(root, "retired", `.json-${randomUUID()}`), "unpublished");
		if (attempt === 1) await retire(root, appPath);
		else options.buildDesktop.mockImplementation(() => retire(root, appPath));
		await expect(linkCheckout(checkoutRoot, options)).rejects.toThrow("quarterdeck desktop install");
		expect(options.buildDesktop).toHaveBeenCalledTimes(attempt - 1);
		expect(options.executeNpm).not.toHaveBeenCalled();
	});

	it.each([0, 1])("counts the selected and retired payloads at the 6 GiB limit + %i byte", async (extra) => {
		const { root, appPath, probe, probeSource } = await windowsFixture();
		const one = await retire(root, appPath);
		await retire(root, appPath);
		const inspectPayloadFile = async (path) => {
			const info = await lstat(path);
			info.size = 2 * 1024 ** 3 + (path.startsWith(one) ? extra : 0);
			return info;
		};
		const result = assertWindowsLinkAdmissionAvailable({ platform: "win32", userHome: checkoutRoot, probe, probeSource, inspectPayloadFile });
		if (extra) await expect(result).rejects.toThrow("6 GiB");
		else await expect(result).resolves.toBeUndefined();
		expect(probe).toHaveBeenCalledTimes(extra ? 0 : 1);
	});

	it.each(["junction", "unknown-version", "unknown-record"])("refuses unverifiable retained storage (%s) before probing", async (problem) => {
		const { root, appPath, probe, options } = await windowsFixture();
		const payload = await retire(root, appPath);
		if (problem === "junction") await symlink(checkoutRoot, join(payload, "redirected"), "junction");
		if (problem === "unknown-version") await mkdir(join(appPath, "versions", randomUUID()));
		if (problem === "unknown-record") await writeFile(join(root, "retired", "unknown.json"), "unknown");
		await expect(linkCheckout(checkoutRoot, options)).rejects.toThrow("Keep installation records intact");
		expect(probe).not.toHaveBeenCalled();
		expect(options.buildDesktop).not.toHaveBeenCalled();
	});

	it("reports only the expected native PID snapshot", () => {
		const valid = { blockers: { pids: [123, 456], incomplete: true } };
		const message = formatWindowsAdmissionBlockers(JSON.stringify(valid));
		expect(message).toContain("123, 456");
		expect(message).toContain("incomplete");
		const hints = formatWindowsAdmissionBlockers(JSON.stringify({ blockers: { ...valid.blockers, hints: 7 } }));
		expect(hints).toContain("A browser appears");
		expect(hints).toContain("vctip.exe");
		expect(hints).toContain("An editor appears");
		for (const unexpected of [
			{ blockers: { ...valid.blockers, hints: 8 } },
			{ blockers: { ...valid.blockers, hints: "private" } },
			{ ...valid, handle: "abc" },
			{ blockers: { ...valid.blockers, commandLine: "private" } },
			{ blockers: { ...valid.blockers, pids: [123, 123] } },
			{ blockers: { ...valid.blockers, pids: ["123"] } },
		]) {
			expect(formatWindowsAdmissionBlockers(JSON.stringify(unexpected))).toBe("");
		}
	});

	it("checks active linked runtime before desktop preparation", async () => {
		const calls = [];
		await expect(linkCheckout(checkoutRoot, desktopLinkOptions(calls, { runtime: { activeRuntimePids: [1234], linkedCheckout: checkoutRoot } }))).rejects.toThrow("Stop Quarterdeck");
		expect(calls).toEqual([]);
	});

	it.each([
		[bootstrapDependencies, ""],
		[bootstrapDependencies, "web-ui"],
		[ensureDependencies, ""],
		[ensureDependencies, "web-ui"],
		[ensureDependencies, "desktop"],
	])("%s rejects a shared %s/node_modules before installing any tree", async (prepare, prefix) => {
		const shared = join(checkoutRoot, "shared");
		await mkdir(shared);
		await mkdir(join(checkoutRoot, prefix), { recursive: true });
		await symlink(shared, join(checkoutRoot, prefix, "node_modules"), "junction");
		const executeNpm = vi.fn();
		await expect(prepare(checkoutRoot, {
			desktop: prefix === "desktop",
			runtime: { activeRuntimePids: [], linkedCheckout: null },
			executeNpm,
		})).rejects.toThrow("real, independent node_modules");
		expect(executeNpm).not.toHaveBeenCalled();
	});

	it.each([
		[bootstrapDependencies, "web-ui"],
		[ensureDependencies, "web-ui"],
		[ensureDependencies, "desktop"],
		[inspectDependencyTrees, "web-ui"],
		[linkCheckout, "desktop"],
	])("%s refuses a redirected %s package with real dependencies", async (prepare, prefix) => {
		await installFixture("other-checkout", { shared: "1.0.0" });
		await symlink(join(checkoutRoot, "other-checkout"), join(checkoutRoot, prefix), "junction");
		const calls = [];
		const options = desktopLinkOptions(calls, { desktop: prefix === "desktop" });
		await expect(prepare(checkoutRoot, options)).rejects.toThrow("real, independent package directory");
		expect(calls).toEqual([]);
	});

	it("checks every requested package root before inspecting the first dependency tree", async () => {
		await writeFile(join(checkoutRoot, "node_modules"), "invalid tree");
		await mkdir(join(checkoutRoot, "other-checkout"));
		await symlink(join(checkoutRoot, "other-checkout"), join(checkoutRoot, "desktop"), "junction");
		const calls = [];
		await expect(ensureDependencies(checkoutRoot, desktopLinkOptions(calls, { desktop: true })))
			.rejects.toThrow(`real, independent package directory at ${join(checkoutRoot, "desktop")}`);
		expect(calls).toEqual([]);
	});

	it("does not install dependencies beneath an active linked runtime", async () => {
		const calls = [];
		await expect(ensureDependencies(checkoutRoot, {
			runtime: { activeRuntimePids: [1234], linkedCheckout: checkoutRoot },
			executeNpm: (args) => calls.push(args),
		})).rejects.toThrow("Stop Quarterdeck");
		expect(calls).toEqual([]);
	});

	it("does not resolve the global npm link when no runtime is active", async () => {
		const lookup = vi.fn();
		await assertLinkedRuntimeIsStopped(checkoutRoot, {
			activeRuntimePids: [],
			get linkedCheckout() { return lookup(); },
		});
		expect(lookup).not.toHaveBeenCalled();
	});

	it("refuses to reinstall or relink beneath an active linked runtime", async () => {
		await expect(
			assertLinkedRuntimeIsStopped(checkoutRoot, {
				activeRuntimePids: [1234],
				linkedCheckout: checkoutRoot,
			}),
		).rejects.toThrow("Stop Quarterdeck before reinstalling dependencies, rebuilding, or relinking");
	});

	it("allows a different checkout or a stopped runtime", async () => {
		const otherCheckout = await mkdtemp(join(tmpdir(), "quarterdeck-other-checkout-"));
		try {
			await expect(
				assertLinkedRuntimeIsStopped(checkoutRoot, {
					activeRuntimePids: [1234],
					linkedCheckout: otherCheckout,
				}),
			).resolves.toBeUndefined();
			await expect(
				assertLinkedRuntimeIsStopped(checkoutRoot, {
					activeRuntimePids: [],
					linkedCheckout: checkoutRoot,
				}),
			).resolves.toBeUndefined();
		} finally {
			await rm(otherCheckout, { recursive: true, force: true });
		}
	});

	it("treats Windows case and extended-length namespace aliases as one checkout", () => {
		expect(normalizeCheckoutPathForComparison("\\\\?\\C:\\Work\\Quarterdeck", "win32")).toBe(
			normalizeCheckoutPathForComparison("c:\\work\\quarterdeck", "win32"),
		);
		expect(normalizeCheckoutPathForComparison("\\\\?\\UNC\\Server\\Share\\Repo", "win32")).toBe(
			normalizeCheckoutPathForComparison("\\\\server\\share\\repo", "win32"),
		);
	});

	it("bootstraps both locked source dependency trees even when current", async () => {
		await installFixture("", {});
		await installFixture("web-ui", {});
		const npmCalls = [];
		await bootstrapDependencies(checkoutRoot, {
			runtime: { activeRuntimePids: [], linkedCheckout: null },
			executeNpm(args) {
				npmCalls.push(args);
			},
		});
		expect(npmCalls).toEqual([["ci"], ["ci", "--prefix", "web-ui"]]);
	});
});
