#!/usr/bin/env node

import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { resolveNpmCommand } from "./npm-command.mjs";
import { mergeProcessEnvironment } from "./process-environment.mjs";
import { readSourceIdentity, validateBuildManifest } from "./build-manifest.mjs";
import { cleanCheckout } from "./clean.mjs";
import { assertLinkedRuntimeIsStopped } from "./linked-runtime-guard.mjs";
import { assertStandaloneBuildIsSafe } from "./managed-installation-guard.mjs";

const scriptPath = fileURLToPath(import.meta.url);

// TypeScript emits nothing, so it can check the sources while Vite writes web-ui/dist.
// Always drain both processes before a failure can return control to the next build.
export async function buildDesktopWeb(repoRoot, env, launch = spawn) {
	// Match npm --prefix's canonical cwd. On Windows, mixed path casing can
	// otherwise give Vite two module identities for the same React installation.
	const cwd = realpathSync.native(join(repoRoot, "web-ui"));
	const jobs = [["typescript/bin/tsc", "--noEmit"], ["vite/bin/vite.js", "build", "--logLevel", "warn"]];
	const results = await Promise.allSettled(jobs.map(async ([bin, ...args]) => {
		const child = launch(process.execPath, [join(cwd, "node_modules", bin), ...args], {
			cwd, env, stdio: "inherit", windowsHide: true,
		});
		const [code, signal] = await once(child, "close");
		if (code !== 0) throw new Error(`${bin} failed (${signal ?? code}).`);
	}));
	for (const result of results) if (result.status === "rejected") throw result.reason;
}

export async function buildCheckout(repoRoot, options = {}) {
	await assertStandaloneBuildIsSafe(repoRoot, {
		...options.managedInstallation,
		pairedDesktopInstall: options.pairedDesktopInstall,
	});
	await assertLinkedRuntimeIsStopped(repoRoot, options.runtime);
	const execute = options.execute ?? spawnSync;
	const buildId = randomUUID();
	const source = readSourceIdentity(repoRoot, execute);
	const version = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")).version;
	const buildEnv = mergeProcessEnvironment(process.env, {
		QUARTERDECK_BUILD_ID: buildId,
	});

	function run(command, args) {
		const result = execute(command, args, {
			cwd: repoRoot,
			env: buildEnv,
			stdio: "inherit",
			windowsHide: true,
		});
		if (result.error) {
			throw result.error;
		}
		if (result.status !== 0) {
			throw new Error(`${command} ${args.join(" ")} failed with exit code ${result.status ?? "unknown"}.`);
		}
	}

	function assertBuildIdentity() {
		const runtimeBundle = readFileSync(join(repoRoot, "dist", "cli.js"), "utf8");
		const webIndex = readFileSync(join(repoRoot, "dist", "web-ui", "index.html"), "utf8");
		const entryAsset = webIndex.match(/<script[^>]+src="([^"]+\.js)"/u)?.[1];
		if (!entryAsset) {
			throw new Error("Could not resolve the packaged web entry asset while verifying the build identity.");
		}
		const browserBundle = readFileSync(join(repoRoot, "dist", "web-ui", entryAsset.replace(/^\//u, "")), "utf8");
		if (!runtimeBundle.includes(buildId) || !browserBundle.includes(buildId)) {
			throw new Error("The packaged runtime and browser were not stamped with the same build identity.");
		}
	}

	await cleanCheckout(repoRoot, options);
	if (options.compactBuild) {
		await buildDesktopWeb(repoRoot, buildEnv);
	} else {
		const webBuildCommand = resolveNpmCommand(["run", "web:build"]);
		run(webBuildCommand.command, webBuildCommand.args);
	}
	run(process.execPath, ["scripts/build.mjs"]);
	assertBuildIdentity();
	const completedSource = readSourceIdentity(repoRoot, execute);
	if (completedSource.sourceSha !== source.sourceSha) throw new Error("Git HEAD changed during the paired build.");
	if (JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")).version !== version)
		throw new Error("Product version changed during the paired build.");
	const manifest = validateBuildManifest({
		schemaVersion: 1,
		version,
		buildId,
		sourceSha: source.sourceSha,
		sourceDirty: source.sourceDirty || completedSource.sourceDirty,
	});
	writeFileSync(join(repoRoot, "dist", "build-manifest.json"), `${JSON.stringify(manifest, null, "\t")}\n`);

	process.stdout.write(`[quarterdeck-build] packaged runtime and browser build ${buildId}\n`);
	return manifest;
}

if (resolve(process.argv[1] ?? "") === scriptPath) {
	await buildCheckout(resolve(dirname(scriptPath), ".."));
}
