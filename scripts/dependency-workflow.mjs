#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import { lstat, readFile, realpath } from "node:fs/promises";
import { release } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { runDesktopCommand } from "../desktop/scripts/desktop-command.mjs";
import { requireNativeDesktopTarget } from "../desktop/scripts/paths.mjs";
import { buildCheckout as buildRuntimeCheckout } from "./build-all.mjs";
import { readBuildManifest } from "./build-manifest.mjs";
import {
	captureLinkedBuildInputs,
	linkedBuildOutputsMatch,
	readLinkedBuildMemo,
	rememberLinkedBuild,
} from "./linked-desktop-cache.mjs";
import { assertStandaloneBuildIsSafe, checkWindowsLinkMetadata } from "./managed-installation-guard.mjs";
import { resolveNpmCommand } from "./npm-command.mjs";
import { mergeProcessEnvironment } from "./process-environment.mjs";
import { assertLinkedRuntimeIsStopped, normalizeCheckoutPathForComparison } from "./linked-runtime-guard.mjs";
import { assertWindowsLinkAdmissionAvailable } from "./windows-link-admission.mjs";

export { assertLinkedRuntimeIsStopped, findActiveRuntimePids, normalizeCheckoutPathForComparison, resolveGlobalLinkedCheckout } from "./linked-runtime-guard.mjs";

const scriptPath = fileURLToPath(import.meta.url);
const repoRoot = resolve(dirname(scriptPath), "..");

const sourcePrefixes = ["", "web-ui"];
const desktopPrefixes = [...sourcePrefixes, "desktop"];

async function lstatIfPresent(path) {
	try {
		return await lstat(path);
	} catch (error) {
		if (error.code === "ENOENT") return null;
		throw error;
	}
}

async function assertIndependentPackageRoots(checkoutRoot, prefixes) {
	// lstat of node_modules alone follows junctions in its parent path.
	// Check the checkout first, then each direct child, before inspecting any tree.
	for (const prefix of prefixes) {
		const packageRoot = join(checkoutRoot, prefix);
		const root = await lstatIfPresent(packageRoot);
		if (root && !root.isDirectory()) {
			throw new Error(`Dependencies require a real, independent package directory at ${packageRoot}.`);
		}
	}
}

async function dependencyTreeMatchesLockfile(packageRoot) {
	try {
		// Dependency trees belong to this checkout, never another worktree.
		if (!(await lstat(join(packageRoot, "node_modules"))).isDirectory()) return false;
		const [manifest, lock, installedLock] = await Promise.all(
			["package.json", "package-lock.json", "node_modules/.package-lock.json"].map(async (name) =>
				JSON.parse(await readFile(join(packageRoot, name), "utf8")),
			),
		);
		// Removed dependencies must also trigger npm ci, otherwise an obsolete
		// vulnerable package can remain in an otherwise up-to-date tree.
		if (!installedLock.packages || Object.keys(installedLock.packages).some((path) => !lock.packages?.[path])) return false;
		const directNames = Object.keys({ ...manifest.dependencies, ...manifest.devDependencies });
		if (directNames.some((name) => !lock.packages?.[`node_modules/${name}`])) return false;
		// Security fixes often change only transitive packages. Check the entire
		// locked tree, including nested versions, before reusing an installation.
		const entries = Object.entries(lock.packages ?? {}).filter(([path]) => path.startsWith("node_modules/"));
		const matches = await Promise.all(entries.map(async ([path, expected]) => {
			try {
				const installed = JSON.parse(await readFile(join(packageRoot, path, "package.json"), "utf8"));
				return installed.version === expected.version;
			} catch (error) {
				// npm omits optional dependencies unsupported by the current host.
				return error.code === "ENOENT" && expected.optional === true;
			}
		}));
		return matches.every(Boolean);
	} catch {
		return false;
	}
}

export async function inspectDependencyTrees(checkoutRoot) {
	await assertIndependentPackageRoots(checkoutRoot, sourcePrefixes);
	const [rootAvailable, webAvailable] = await Promise.all([
		dependencyTreeMatchesLockfile(checkoutRoot),
		dependencyTreeMatchesLockfile(join(checkoutRoot, "web-ui")),
	]);
	return { rootAvailable, webAvailable };
}

function runNpm(args, checkoutRoot = repoRoot) {
	const invocation = resolveNpmCommand(args);
	const result = spawnSync(invocation.command, invocation.args, {
		cwd: checkoutRoot,
		stdio: "inherit",
		windowsHide: true,
	});
	if (result.error) throw result.error;
	if (result.status !== 0) {
		throw new Error(`npm ${args.join(" ")} failed with exit code ${result.status ?? "unknown"}.`);
	}
}

export async function bootstrapDependencies(checkoutRoot, options = {}) {
	await prepareDependencies(checkoutRoot, options, { reinstall: true, desktop: false });
}

/** Prepare only the dependency trees needed by the requested source workflow. */
export async function ensureDependencies(checkoutRoot, options = {}) {
	await prepareDependencies(checkoutRoot, options, { reinstall: false, desktop: options.desktop });
}

async function prepareDependencies(checkoutRoot, options, { reinstall, desktop }) {
	await assertLinkedRuntimeIsStopped(checkoutRoot, options.runtime);
	const prefixes = desktop ? desktopPrefixes : sourcePrefixes;
	await assertIndependentPackageRoots(checkoutRoot, prefixes);
	// Reject all shared trees before any installation can mutate them.
	for (const prefix of prefixes) {
		const packageRoot = join(checkoutRoot, prefix);
		const tree = await lstatIfPresent(join(packageRoot, "node_modules"));
		if (tree && (!tree.isDirectory() || tree.isSymbolicLink())) {
			throw new Error(`Dependencies require a real, independent node_modules directory in ${packageRoot}.`);
		}
	}
	const executeNpm = options.executeNpm ?? ((args) => runNpm(args, checkoutRoot));
	for (const prefix of prefixes) {
		if (!reinstall && await dependencyTreeMatchesLockfile(join(checkoutRoot, prefix))) continue;
		console.log(`Installing locked ${prefix || "root"} dependencies…`);
		await executeNpm(prefix ? ["ci", "--prefix", prefix] : ["ci"]);
	}
	if (desktop) {
		// Electron's installer reuses the matching binary when already present.
		await executeNpm(["--prefix", "desktop", "exec", "--no", "--", "install-electron"]);
	}
}

async function runBootstrap() {
	await bootstrapDependencies(repoRoot);
}

/** Linking requires a supported desktop host; source checks need no global link. */
export function assertDesktopLinkSupported(options = {}) {
	const platform = options.platform ?? process.platform;
	const arch = options.arch ?? process.arch;
	const osRelease = options.osRelease ?? release();
	const supported = ["arm64", "x64"].includes(arch) && ((platform === "darwin" && Number.parseInt(osRelease,10)>=22) || (platform === "win32" && Number.parseInt(osRelease,10)>=10));
	if (!supported) throw new Error("Desktop linking requires macOS 13+ or Windows 10+ on arm64 or x64. Shared source checks remain available without linking.");
}

export function resolveGlobalPackageLocation() {
	const readNpmPath = (args) => {
		const invocation = resolveNpmCommand(args);
		const result = spawnSync(invocation.command, invocation.args, { encoding: "utf8", windowsHide: true });
		if (result.error) throw result.error;
		if (result.status !== 0 || !String(result.stdout).trim()) throw new Error(`Cannot resolve npm ${args.join(" ")}.`);
		return resolve(String(result.stdout).trim());
	};
	return { packageSlot: join(readNpmPath(["root", "-g"]), "quarterdeck"), prefix: readNpmPath(["prefix", "-g"]) };
}

function stageTimer() {
	let previous = performance.now();
	return (stage) => {
		const now = performance.now();
		console.log(`[desktop timing] ${stage}: ${((now - previous) / 1000).toFixed(1)}s`);
		previous = now;
	};
}

/** Stage independent Windows tools alongside compilation, but drain both jobs on failure. */
export async function buildAndStageWindowsPackage(build, prepare) {
	const pending = Promise.resolve().then(build);
	const staging = Promise.resolve().then(() => prepare(() => pending));
	const [compiled, packaged] = await Promise.allSettled([pending, staging]);
	if (compiled.status === "rejected") throw compiled.reason;
	if (packaged.status === "rejected") throw packaged.reason;
	return compiled.value;
}

/** Build a local candidate; only the paired installer may replace an installed owner's build. */
export async function buildDesktopCheckout(checkoutRoot, options = {}) {
	await assertStandaloneBuildIsSafe(checkoutRoot, {
		...options.managedInstallation,
		pairedDesktopInstall: options.pairedDesktopInstall,
	});
	requireNativeDesktopTarget(process.arch);
	if (process.platform === "darwin" && process.arch === "x64") {
		const translated = spawnSync("/usr/sbin/sysctl", ["-in", "sysctl.proc_translated"], { encoding: "utf8", timeout: 2_000 });
		if (String(translated.stdout).trim() === "1") {
			throw new Error("Desktop builds cannot use x64 Node under Rosetta. Use native arm64 Node and rerun npm run link.");
		}
	}
	const completed = stageTimer();
	await ensureDependencies(checkoutRoot, { ...options, desktop: true });
	completed("Dependencies");
	const overlap = process.platform === "win32" && options.pairedDesktopInstall && !options.forceRebuild &&
		!process.env.QUARTERDECK_DESKTOP_DISTRIBUTION &&
		normalizeCheckoutPathForComparison(checkoutRoot) === normalizeCheckoutPathForComparison(repoRoot);
	const build = async () => {
		const identity = await (options.buildCheckout ?? buildRuntimeCheckout)(checkoutRoot, { ...options, compactBuild: true });
		completed(overlap ? "Web UI and runtime (overlaps Windows staging)" : "Web UI and runtime");
		return identity;
	};
	let identity;
	if (overlap) {
		identity = await buildAndStageWindowsPackage(build, (waitForBuild) =>
			runDesktopCommand("package", process.arch, { reuseLocalInputs: true, waitForBuild }),
		);
	} else {
		identity = await build();
		const executeNpm = options.executeNpm ?? ((args) => runNpm(args, checkoutRoot));
		await executeNpm(["--prefix", "desktop", "run", "package", "--", `--arch=${process.arch}`]);
	}
	completed("Desktop packaging and verification");
	const appPath = packagedDesktopPath(checkoutRoot);
	console.log(`Built desktop app: ${appPath}`);
	return { appPath, identity };
}

function packagedDesktopPath(checkoutRoot) {
	const output=join(checkoutRoot,"desktop","out",`Quarterdeck-${process.platform}-${process.arch}`);
	return process.platform === "win32"?output:join(output,"Quarterdeck.app");
}

function installLinkedDesktop(checkoutRoot, location, predecessor) {
	const appPath = packagedDesktopPath(checkoutRoot);
	// A Windows pin is an installer precondition, never build authorization.
	// Do not pass a stale inherited pin or serialize undefined on macOS.
	const env = mergeProcessEnvironment(process.env, { QUARTERDECK_LINK_PREDECESSOR: predecessor });
	if (predecessor === undefined) delete env.QUARTERDECK_LINK_PREDECESSOR;
	const result = spawnSync(process.execPath, [
		join(checkoutRoot, "dist", "cli.js"), "desktop", "install", "--from", appPath,
		"--replace-owner", "--owner-package-slot", location.packageSlot, "--owner-prefix", location.prefix,
	], {
		cwd: checkoutRoot, stdio: "inherit", windowsHide: true, env,
	});
	if (result.error) throw result.error;
	if (result.status !== 0) {
		throw new Error("The CLI was linked, but app installation is incomplete. Quit Quarterdeck and rerun npm run link in this checkout to repair the pair.");
	}
}

function readLinkedDesktopStatus(checkoutRoot) {
	const result = spawnSync(process.execPath, [join(checkoutRoot, "dist", "cli.js"), "desktop", "status", "--json"], {
		cwd: checkoutRoot,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
		windowsHide: true,
		maxBuffer: 128 * 1024,
	});
	if (result.error) throw result.error;
	try {
		const status = JSON.parse(result.stdout);
		if (result.status !== 0) throw new Error(status.message ?? "Desktop status exited unsuccessfully.");
		return status;
	} catch (error) {
		throw new Error("The linked CLI could not verify the completed desktop installation. Rerun npm run link to repair the pair.", { cause: error });
	}
}

export async function linkCheckout(checkoutRoot, options = {}) {
	const linkStarted = stageTimer();
	assertDesktopLinkSupported(options);
	const executeNpm = options.executeNpm ?? ((args) => runNpm(args, checkoutRoot));
	// This must precede even the packaging command: dependencies and dist can be in use.
	await assertLinkedRuntimeIsStopped(checkoutRoot, options.runtime);
	await assertIndependentPackageRoots(checkoutRoot, desktopPrefixes);
	const resolveLocation = options.resolveGlobalPackageLocation ?? resolveGlobalPackageLocation;
	const location = await resolveLocation();
	const platform = options.platform ?? process.platform;
	const userHome = options.managedInstallation?.userHome;
	const checkMetadata = (expected, builtVersion) => platform === "win32"
		? checkWindowsLinkMetadata(checkoutRoot, userHome, expected, builtVersion)
		: assertStandaloneBuildIsSafe(checkoutRoot, {
			...options.managedInstallation, platform, packageSlot: location.packageSlot, pairedDesktopInstall: true,
		});
	const predecessor = await checkMetadata();
	const checkAdmission = options.checkWindowsLinkAdmission ?? assertWindowsLinkAdmissionAvailable;
	const checkMutation = async (builtVersion) => {
		await checkAdmission({ platform, arch: options.arch ?? process.arch, userHome, expectedPredecessor: predecessor });
		// Probes may wait for a previous installer. Never adopt what it published.
		await checkMetadata(predecessor, builtVersion);
	};
	const resolvedCheckout = await realpath(checkoutRoot);
	const readInputs = () => captureLinkedBuildInputs(resolvedCheckout);
	const readIdentity = options.readBuildIdentity ?? (() => readBuildManifest(join(checkoutRoot, "dist")));
	const readStatus = options.readDesktopStatus ?? (() => readLinkedDesktopStatus(checkoutRoot));
	const verifyLink = async () => {
		const linkedCheckout = await (options.resolveLinkedCheckout ?? (() => realpath(location.packageSlot)))();
		const canonicalLinkedCheckout = linkedCheckout ? await realpath(linkedCheckout).catch(() => resolve(linkedCheckout)) : null;
		if (!canonicalLinkedCheckout || normalizeCheckoutPathForComparison(canonicalLinkedCheckout) !== normalizeCheckoutPathForComparison(resolvedCheckout)) {
			throw new Error("The global quarterdeck link does not point to this checkout. App installation is incomplete; rerun npm run link after resolving the conflicting npm prefix.");
		}
	};
	const verifyPair = async (buildId) => {
		await verifyLink();
		const status = await readStatus(location);
		const installation = status?.installation;
		const owner = installation?.owner;
		if (
			status?.state !== "ready" || status.pending !== false || installation?.cleanupPending ||
			installation?.buildId !== buildId || owner?.kind !== "link" ||
			owner.packageRoot !== resolvedCheckout || owner.packageSlot !== location.packageSlot || owner.prefix !== location.prefix
		) {
			throw new Error("The CLI was linked, but its exact desktop pair is not ready or cleanup remains pending. Quit Quarterdeck and rerun npm run link in this checkout to repair the installation.");
		}
	};
	const inputs = await readInputs();
	const memo = inputs && !options.forceRebuild ? await readLinkedBuildMemo(resolvedCheckout) : null;
	if (inputs && memo?.inputs === inputs.inputs) {
		try {
			const identity = await readIdentity();
			const trees = await Promise.all(desktopPrefixes.map((dir) => dependencyTreeMatchesLockfile(join(checkoutRoot, dir))));
			if (
				identity.buildId === memo.buildId && identity.sourceSha === inputs.sourceSha && identity.sourceDirty === inputs.sourceDirty &&
				trees.every(Boolean) && await linkedBuildOutputsMatch(resolvedCheckout, location.prefix, platform, memo)
			) {
				await verifyPair(identity.buildId);
				if ((await readInputs())?.inputs === inputs.inputs) {
					await verifyLink();
					linkStarted("Total unchanged link (verified existing pair)");
					console.log("Quarterdeck is already up to date. Use npm run link -- --rebuild to force a fresh build.");
					return;
				}
			}
		} catch {
			// The memo only proposes reuse. The normal workflow still owns repair.
		}
	}
	// A verified no-op needs no exclusive access. Every repair or rebuild still
	// checks before touching dependencies, dist, the npm slot or the installed app.
	await checkMutation();
	// Authorization stays in this invocation, never in an inherited environment flag.
	await (options.buildDesktop ?? buildDesktopCheckout)(checkoutRoot, {
		...options,
		managedInstallation: { ...options.managedInstallation, platform, expectedWindowsLinkPredecessor: predecessor },
		pairedDesktopInstall: true,
	});
	const completed = stageTimer();
	const expectedIdentity = await readIdentity();
	// Packaging can outlast a new runtime, transaction or npm prefix change.
	// These checks do not replace the installer's own exclusive admission.
	await assertLinkedRuntimeIsStopped(checkoutRoot, options.runtime);
	const currentLocation = await resolveLocation();
	if (currentLocation.packageSlot !== location.packageSlot || currentLocation.prefix !== location.prefix)
		throw new Error("The global npm prefix or package slot changed during packaging. Check the intended prefix and rerun npm run link.");
	await checkMutation(expectedIdentity.version);
	await executeNpm(["link", "--ignore-scripts"]);
	await verifyLink();
	completed("CLI link");
	if (options.installDesktop) await options.installDesktop(location, predecessor);
	else installLinkedDesktop(checkoutRoot, location, predecessor);
	completed("App installation");
	await verifyPair(expectedIdentity.buildId);
	completed("Installed pair verification");
	if (
		inputs && expectedIdentity.sourceSha === inputs.sourceSha && expectedIdentity.sourceDirty === inputs.sourceDirty &&
		(await readInputs())?.inputs === inputs.inputs
	) {
		await rememberLinkedBuild(resolvedCheckout, location.prefix, platform, inputs.inputs, expectedIdentity.buildId);
	}
	linkStarted("Total build, link and install");
	console.log("Linked CLI and desktop app installation completed for this checkout.");
}

async function main() {
	const [command, ...args] = process.argv.slice(2);
	if (args.length === 0) {
		if (command === "bootstrap") return runBootstrap();
		if (command === "link") return linkCheckout(repoRoot);
	}
	if (command === "link" && args.length === 1 && args[0] === "--rebuild") return linkCheckout(repoRoot, { forceRebuild: true });
	throw new Error("Usage: npm run bootstrap | npm run link [-- --rebuild]");
}

if (resolve(process.argv[1] ?? "") === scriptPath) {
	main().catch((error) => {
		process.stderr.write(`[quarterdeck-dependencies] ${error instanceof Error ? error.message : String(error)}\n`);
		process.exitCode = 1;
	});
}
