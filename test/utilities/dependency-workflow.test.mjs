import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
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
import { assertWindowsLinkAdmissionAvailable } from "../../scripts/windows-link-admission.mjs";
import { formatWindowsAdmissionBlockers } from "../../desktop/scripts/windows-admission-blockers.mjs";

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
		expect(checkWindowsLinkAdmission).toHaveBeenCalledWith({ platform: "win32" });
		expect(calls).toEqual(refusedCheck === 1 ? [] : [["run", "desktop:build"]]);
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

	it.each([74, 75])("checks legacy launch evidence refusal %s with current native admission", async (status) => {
		const bootstrap = join(checkoutRoot, "AppData", "Local", "Programs", "Quarterdeck", "Quarterdeck.exe");
		await mkdir(dirname(bootstrap), { recursive: true });
		await writeFile(bootstrap, "synthetic launcher");
		const probeSource = vi.fn(async () => ({ status: 0 }));
		await assertWindowsLinkAdmissionAvailable({ platform: "win32", userHome: checkoutRoot, probe: () => ({ status }), probeSource });
		expect(probeSource).toHaveBeenCalledExactlyOnceWith(join(checkoutRoot, "AppData", "Local", "Quarterdeck", "installation", "admission.lock"));
	});

	it.each([0, 74, 75])("waits through shutdown, then checks the final launch evidence (%s)", async (status) => {
		const bootstrap = join(checkoutRoot, "AppData", "Local", "Programs", "Quarterdeck", "Quarterdeck.exe");
		await mkdir(dirname(bootstrap), { recursive: true });
		await writeFile(bootstrap, "synthetic launcher");
		const probe = vi.fn().mockReturnValueOnce({ status: 76 }).mockReturnValueOnce({ status: 77 }).mockReturnValue({ status });
		const probeSource = vi.fn(async () => ({ status }));
		const result = assertWindowsLinkAdmissionAvailable({ platform: "win32", userHome: checkoutRoot, probe, probeSource });
		if (status === 0) await expect(result).resolves.toBeUndefined();
		else await expect(result).rejects.toThrow(status === 74 ? "Restart Windows" : "could not be validated");
		expect(probe).toHaveBeenCalledTimes(3);
		expect(probeSource).toHaveBeenCalledTimes(status === 0 ? 0 : 1);
	});

	it.each([[0, null], [74, "Restart Windows"], [75, "could not be validated"], [76, "Quit Quarterdeck"], [77, "managed commands to exit"], [null, "could not check admission"]])(
		"handles installed native admission status %s without changing the installation",
		async (status, message) => {
			const bootstrap = join(checkoutRoot, "AppData", "Local", "Programs", "Quarterdeck", "Quarterdeck.exe");
			await mkdir(dirname(bootstrap), { recursive: true });
			await writeFile(bootstrap, "synthetic launcher");
			const probe = vi.fn(() => ({ status }));
			const probeSource = vi.fn(async () => ({ status }));
			const result = assertWindowsLinkAdmissionAvailable({ platform: "win32", userHome: checkoutRoot, probe, probeSource });
			if (message) await expect(result).rejects.toThrow(message);
			else await expect(result).resolves.toBeUndefined();
			expect(probe).toHaveBeenCalledTimes(status === 76 || status === 77 ? 6 : 1);
			expect(probe).toHaveBeenCalledWith(bootstrap, join(checkoutRoot, "AppData", "Local", "Quarterdeck", "installation", "admission.lock"));
			expect(probeSource).toHaveBeenCalledTimes(status === 74 || status === 75 ? 1 : 0);
		},
	);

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

	it("rejects a shared dependency symlink before installing any tree", async () => {
		await mkdir(join(checkoutRoot, "web-ui"));
		await symlink(checkoutRoot, join(checkoutRoot, "web-ui/node_modules"), "junction");
		const calls = [];
		await expect(ensureDependencies(checkoutRoot, {
			runtime: { activeRuntimePids: [], linkedCheckout: null },
			executeNpm: (args) => calls.push(args),
		})).rejects.toThrow("real, independent node_modules");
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

	it("bootstraps the locked source dependency trees", async () => {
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
