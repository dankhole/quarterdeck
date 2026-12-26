import { createHash } from "node:crypto";
import { chmod, copyFile, cp, lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { delimiter, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { readBuildManifest, readSourceIdentity } from "../../scripts/build-manifest.mjs";
import { QUARTERDECK_ESBUILD_EXTERNAL } from "../../scripts/esbuild-shared-options.mjs";
import { readPairedBuildIdentity } from "./build-identity.mjs";
import { prepareRuntimePty } from "./native-runtime.mjs";
import { startPackagingTimer } from "./packaging-timing.mjs";
import { desktopRoot, repoRoot, requireNativeDesktopTarget, stagedRuntimePath } from "./paths.mjs";
import { run } from "./process.mjs";
import { createReleasePolicy, releaseBuildSettings } from "./release-policy.mjs";
import {
	canReuseStagedDependencies,
	hasReusableProductionLock,
	matchesStagedDependencies,
	readStagedDependencyReceipt,
	recordStagedDependencies,
} from "./staged-dependency-reuse.mjs";

const NODE_DOWNLOAD_ATTEMPTS = 3;
const TRANSIENT_DOWNLOAD_CODES = new Set([
	"EAI_AGAIN",
	"ECONNRESET",
	"ETIMEDOUT",
	"UND_ERR_BODY_TIMEOUT",
	"UND_ERR_CONNECT_TIMEOUT",
	"UND_ERR_HEADERS_TIMEOUT",
	"UND_ERR_SOCKET",
]);

async function fetchNodeArchive(nodeVersion, filename) {
	const url = `https://nodejs.org/dist/v${nodeVersion}/${filename}`;
	for (let attempt = 1; ; attempt++) {
		try {
			const response = await fetch(url);
			if (!response.ok) throw new Error(`Node archive download returned HTTP ${response.status}.`);
			return Buffer.from(await response.arrayBuffer());
		} catch (error) {
			const code = error?.cause?.code ?? error?.code;
			if (attempt === NODE_DOWNLOAD_ATTEMPTS || !TRANSIENT_DOWNLOAD_CODES.has(code)) throw error;
			console.warn(
				`Node archive download attempt ${attempt}/${NODE_DOWNLOAD_ATTEMPTS} failed for ${filename} (${code}); retrying.`,
			);
			await delay(500 * attempt);
		}
	}
}

export async function downloadNode(desktopPackage, arch, cache = join(desktopRoot, ".cache", "node")) {
	const { nodeVersion, nodeArchives, windowsNodeArchives } = desktopPackage.quarterdeckDesktop;
	const windows = process.platform === "win32";
	const expectedSha256 = (windows ? windowsNodeArchives : nodeArchives)?.[arch];
	if (!/^[a-f0-9]{64}$/u.test(expectedSha256 ?? "")) throw new Error("No pinned Node archive for this native target.");
	const filename = `node-v${nodeVersion}-${windows ? "win" : "darwin"}-${arch}.${windows ? "zip" : "tar.gz"}`;
	const archive = join(cache, filename);
	await mkdir(cache, { recursive: true });
	const cached = await readFile(archive).catch((error) => {
		if (error.code !== "ENOENT") throw error;
		return null;
	});
	const bytes = cached ?? (await fetchNodeArchive(nodeVersion, filename));
	if (createHash("sha256").update(bytes).digest("hex") !== expectedSha256) {
		throw new Error(`Official Node archive checksum mismatch for ${filename}.`);
	}
	if (!cached) {
		// Only complete, verified archives become visible at the cache path.
		const temp = await mkdtemp(join(cache, ".download-"));
		try {
			const pending = join(temp, filename);
			await writeFile(pending, bytes);
			await rename(pending, archive);
		} finally {
			await rm(temp, { recursive: true, force: true });
		}
	}
	return { archive, filename, nodeVersion, sha256: expectedSha256 };
}

export function stagedRuntimeInstall(runtimePackage, command, platform, distributionMode) {
	const manifest = { ...runtimePackage, scripts: {} };
	const installArgs = ["ci", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"];
	if (command !== "package" || platform !== "win32" || distributionMode !== "local") return { manifest, installArgs };

	// The CLI, npm helper and hooks already contain bundled libraries. Let npm
	// resolve only their external roots and transitive dependencies from the
	// original lock. This includes node-pty, which is loaded via createRequire.
	const dependencies = {};
	for (const name of QUARTERDECK_ESBUILD_EXTERNAL) {
		const spec = runtimePackage.dependencies[name];
		if (!spec) throw new Error(`Missing production dependency for external runtime package ${name}.`);
		dependencies[name] = spec;
	}
	// tRPC's TypeScript peer is a build tool. Runtime peers (notably
	// @trpc/server) are explicit roots above, not peer-only installations.
	installArgs.push("--omit=peer");
	return { manifest: { ...manifest, dependencies, devDependencies: {} }, installArgs };
}

async function verifiedRootBuild(distPath, runtimePackage, releaseSettings) {
	if ((await lstat(distPath)).isSymbolicLink()) throw new Error("Refusing to stage a symlinked runtime build.");
	const buildId = await readPairedBuildIdentity(distPath);
	const build = await readBuildManifest(distPath);
	const currentSource = readSourceIdentity(repoRoot);
	if (
		build.buildId !== buildId ||
		build.version !== runtimePackage.version ||
		build.sourceSha !== currentSource.sourceSha ||
		build.sourceDirty !== currentSource.sourceDirty
	)
		throw new Error("Root build provenance differs from the paired build or packaging checkout. Rebuild first.");
	// Ad-hoc candidates can exercise production fuses/signatures in a dirty
	// worktree. Their dirty provenance still blocks finalization and publication.
	if (releaseSettings.signedDistribution && build.sourceDirty)
		throw new Error("Signed distribution requires a clean root build and packaging checkout.");
	return build;
}

export async function stageRuntime(arch = process.arch, { reuseLocalInputs = false, command, waitForBuild } = {}) {
	requireNativeDesktopTarget(arch);
	const [desktopPackage, runtimePackage, runtimeLock] = await Promise.all([
		readFile(join(desktopRoot, "package.json"), "utf8").then(JSON.parse),
		readFile(join(repoRoot, "package.json"), "utf8").then(JSON.parse),
		readFile(join(repoRoot, "package-lock.json")),
	]);
	if (desktopPackage.version !== runtimePackage.version) throw new Error("Desktop and runtime versions differ.");
	const releaseSettings = releaseBuildSettings(process.env, desktopPackage.version);
	const distPath = join(repoRoot, "dist");
	const localPackage = canReuseStagedDependencies(
		reuseLocalInputs,
		command,
		process.platform,
		releaseSettings.distributionMode,
	);
	if (waitForBuild && !localPackage) throw new Error("Only local Windows packages can prepare before the build.");
	const readyBuild = waitForBuild ? null : await verifiedRootBuild(distPath, runtimePackage, releaseSettings);
	const runtimePath = stagedRuntimePath(arch);
	const archiveReady = startPackagingTimer("Pinned Node archive fetch/cache and checksum");
	const { archive, filename, nodeVersion, sha256 } = await downloadNode(desktopPackage, arch);
	archiveReady();
	const stageReset = startPackagingTimer("Reset staged runtime");
	const reuseDependencies = localPackage && hasReusableProductionLock(runtimeLock);
	const receiptPath = join(runtimePath, "..", "runtime-dependencies.json");
	const modulesPath = join(runtimePath, "node_modules");
	const previousReceipt = reuseDependencies ? await readStagedDependencyReceipt(receiptPath) : null;
	if (reuseDependencies) await rm(receiptPath, { force: true });
	const stageInfo = await lstat(runtimePath).catch((error) => {
		if (error.code !== "ENOENT") throw error;
		return null;
	});
	if (previousReceipt && stageInfo?.isDirectory()) {
		// Preserve only the dependency candidate, never versioned runtime/renderer output.
		for (const entry of await readdir(runtimePath)) {
			if (entry !== "node_modules") await rm(join(runtimePath, entry), { recursive: true, force: true });
		}
	} else {
		await rm(runtimePath, { recursive: true, force: true });
	}
	await mkdir(join(runtimePath, "bin"), { recursive: true });
	const extraction = join(desktopRoot, ".cache", "node", `extract-${arch}`);
	await rm(extraction, { recursive: true, force: true });
	await mkdir(extraction, { recursive: true });
	stageReset();
	const nodeReady = startPackagingTimer("Extract and validate bundled Node");
	const windows = process.platform === "win32";
	const tar = windows ? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe") : "/usr/bin/tar";
	// The verified Windows ZIP also ships npm, Corepack and their dependency
	// trees. Stage only the Node executable and license that the app uses.
	const windowsArchiveRoot = `node-v${nodeVersion}-win-${arch}`;
	const members = windows ? [`${windowsArchiveRoot}/node.exe`, `${windowsArchiveRoot}/LICENSE`] : [];
	run(tar, ["-xf", archive, "-C", extraction, "--strip-components", "1", ...members]);
	const nodeBin = join(runtimePath, "bin", windows ? "node.exe" : "node");
	await copyFile(windows ? join(extraction, "node.exe") : join(extraction, "bin", "node"), nodeBin);
	await copyFile(join(extraction, "LICENSE"), join(runtimePath, "NODE-LICENSE"));
	await chmod(nodeBin, 0o755);
	const nodeInfo = JSON.parse(
		run(
			nodeBin,
			[
				"-p",
				"JSON.stringify({version:process.versions.node,abi:process.versions.modules,arch:process.arch,platform:process.platform})",
			],
			{ encoding: "utf8", stdio: "pipe" },
		).stdout,
	);
	if (nodeInfo.version !== nodeVersion || nodeInfo.arch !== arch || nodeInfo.platform !== process.platform) {
		throw new Error("Downloaded Node binary does not match the pinned version and native target.");
	}
	nodeReady();
	async function copyBuild() {
		const buildCopied = startPackagingTimer("Stage runtime and renderer build files");
		await cp(distPath, join(runtimePath, "dist"), { recursive: true });
		buildCopied();
	}
	if (readyBuild) await copyBuild();
	await copyFile(join(repoRoot, "LICENSE"), join(runtimePath, "LICENSE"));
	// The root lock is authoritative. Never borrow development modules, symlink
	// targets, or Electron-rebuilt native binaries.
	const { manifest: stagedPackage, installArgs } = stagedRuntimeInstall(
		runtimePackage,
		command,
		process.platform,
		releaseSettings.distributionMode,
	);
	const packageJson = `${JSON.stringify(stagedPackage, null, "\t")}\n`;
	await writeFile(join(runtimePath, "package.json"), packageJson);
	await writeFile(join(runtimePath, "package-lock.json"), runtimeLock);
	const npmCli = process.env.npm_execpath;
	if (!npmCli?.endsWith("npm-cli.js"))
		throw new Error("Run staging through `npm --prefix desktop run stage` so the pinned helper can invoke npm.");
	const env = {
		...process.env,
		PATH: `${join(runtimePath, "bin")}${delimiter}${process.env.PATH ?? ""}`,
		npm_config_cache: join(desktopRoot, ".cache", "npm"),
	};
	delete env.ELECTRON_RUN_AS_NODE;
	delete env.npm_config_runtime;
	delete env.npm_config_target;
	delete env.npm_config_disturl;
	const runtimeLockSha256 = createHash("sha256").update(runtimeLock).digest("hex");
	const checkedCache = startPackagingTimer("Check staged Windows dependency reuse");
	let dependencyKey;
	if (reuseDependencies) {
		// Bind to effective npm policy, the actual npm version and staging recipes,
		// not source provenance (which only affects the freshly built payload).
		try {
			const npmConfig = run(nodeBin, [npmCli, "config", "list", "--json", ...installArgs.slice(1)], {
				cwd: runtimePath,
				env,
				encoding: "utf8",
				stdio: "pipe",
			}).stdout;
			const npmMetadata = await readFile(join(npmCli, "..", "..", "package.json"), "utf8");
			const recipes = await Promise.all(
				["stage-runtime.mjs", "native-runtime.mjs", "staged-dependency-reuse.mjs"].map((script) =>
					readFile(join(desktopRoot, "scripts", script), "utf8"),
				),
			);
			dependencyKey = createHash("sha256")
				.update(
					JSON.stringify([arch, sha256, runtimeLockSha256, packageJson, npmCli, npmMetadata, npmConfig, recipes]),
				)
				.digest("hex");
		} catch {
			// If npm policy or recipe inputs cannot be identified, always reinstall.
		}
	}
	const reused = dependencyKey && (await matchesStagedDependencies(modulesPath, previousReceipt, dependencyKey));
	if (reuseDependencies) checkedCache();
	if (reused) {
		console.log("Reusing verified staged Windows production dependencies.");
	} else {
		const dependenciesReady = startPackagingTimer("Fresh production npm ci and unused CLI removal");
		// Never let npm operate on an unverified prior dependency directory or junction.
		if (previousReceipt) await rm(modulesPath, { recursive: true, force: true });
		run(nodeBin, [npmCli, ...installArgs], { cwd: runtimePath, env });
		// The SDK stays in the app, but Quarterdeck always supplies its executable path.
		// Don't sign, archive and verify a second, unused copy of the Claude CLI.
		await rm(join(modulesPath, "@anthropic-ai", `claude-agent-sdk-${process.platform}-${arch}`), {
			recursive: true,
			force: true,
		});
		dependenciesReady();
		const ptyReady = startPackagingTimer("Prepare and verify bundled Node PTY");
		prepareRuntimePty({ runtimePath, nodeBin, nodeVersion, arch, env });
		ptyReady();
		// Keep native runtime products without node-gyp's Python symlink and
		// generated build files containing machine-local toolchain paths.
		const nativeBuildPath = join(modulesPath, "node-pty", "build");
		for (const entry of await readdir(nativeBuildPath)) {
			if (entry !== "Release") await rm(join(nativeBuildPath, entry), { recursive: true, force: true });
		}
	}
	await rm(join(runtimePath, "package-lock.json"));
	// Only the pinned tools and locked dependencies are independent of dist.
	// Never open the build until both compilation and identity stamping succeeded.
	let build = readyBuild;
	if (!build) {
		const expected = await waitForBuild();
		build = await verifiedRootBuild(distPath, runtimePackage, releaseSettings);
		if (expected.buildId !== build.buildId) throw new Error("The completed root build was replaced.");
		await copyBuild();
	}
	const { buildId } = build;
	const manifest = {
		schemaVersion: 1,
		desktopLaunchProtocolVersion: 1,
		...releaseSettings,
		version: runtimePackage.version,
		sourceSha: build.sourceSha,
		sourceDirty: build.sourceDirty,
		buildId,
		platform: process.platform,
		arch,
		electronVersion: desktopPackage.devDependencies.electron,
		nodeVersion,
		nodeAbi: nodeInfo.abi,
		...(windows ? {} : { minimumMacOSVersion: desktopPackage.quarterdeckDesktop.minimumMacOSVersion }),
		nodeArchive: { filename, sha256 },
		runtimeLockSha256,
	};
	await writeFile(join(runtimePath, "bundle-manifest.json"), `${JSON.stringify(manifest, null, "\t")}\n`);
	await writeFile(
		join(runtimePath, "release-policy.json"),
		`${JSON.stringify(createReleasePolicy(manifest, releaseSettings), null, "\t")}\n`,
	);
	await rm(extraction, { recursive: true, force: true });
	if (dependencyKey) {
		const recorded = startPackagingTimer("Record staged Windows dependency receipt");
		await recordStagedDependencies(modulesPath, receiptPath, dependencyKey, reused ? previousReceipt : undefined);
		recorded();
	}
	console.log(
		`Staged Quarterdeck ${manifest.version} ${arch} with Node ${nodeVersion} ABI ${manifest.nodeAbi}, build ${buildId}.`,
	);
	return runtimePath;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
	const { values } = parseArgs({ options: { arch: { type: "string", default: process.arch } } });
	await stageRuntime(values.arch);
}
