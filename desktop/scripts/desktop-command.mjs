import { mkdtemp, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { desktopRoot, requireNativeDesktopTarget } from "./paths.mjs";
import { run } from "./process.mjs";
import { stageRuntime } from "./stage-runtime.mjs";

export async function runDesktopCommand(command, arch, { reuseLocalInputs = false, waitForBuild } = {}) {
	requireNativeDesktopTarget(arch);
	if (command === "start" && !process.env.QUARTERDECK_DESKTOP_LAB_CONFIG) {
		throw new Error("Desktop prototype start requires an isolated Agent Lab launch configuration.");
	}
	run(process.execPath, [join(desktopRoot, "scripts", "build.mjs")], { cwd: desktopRoot });
	const runtimePath = await stageRuntime(arch, { command, reuseLocalInputs, waitForBuild });
	const env = {
		...process.env,
		QUARTERDECK_DESKTOP_ARCH: arch,
		QUARTERDECK_DESKTOP_RUNTIME_PATH: runtimePath,
		QUARTERDECK_DESKTOP_LOCAL_PACKAGE: command === "package" && reuseLocalInputs ? "1" : "",
	};
	if (command === "start")
		run(process.execPath, [join(desktopRoot, "node_modules", "electron", "install.js")], { env });
	const targetArguments = command === "start" ? [] : [`--platform=${process.platform}`, `--arch=${arch}`];
	// Own the temporary copy outside Forge so even a failed shell package cleans it up.
	const scratch =
		process.platform === "win32" && env.QUARTERDECK_DESKTOP_LOCAL_PACKAGE === "1"
			? await mkdtemp(join(dirname(runtimePath), "package-"))
			: undefined;
	try {
		// Forge's toolchain runs on the pinned bundled Node, independently of the
		// user's newer Node release (whose filesystem API may have removed old APIs).
		run(
			join(runtimePath, "bin", process.platform === "win32" ? "node.exe" : "node"),
			[
				join(desktopRoot, "node_modules", "@electron-forge", "cli", "dist", "electron-forge.js"),
				command,
				...targetArguments,
			],
			{ cwd: desktopRoot, env: { ...env, QUARTERDECK_DESKTOP_PACKAGE_SCRATCH: scratch ?? "" } },
		);
	} finally {
		if (scratch) await rm(scratch, { recursive: true, force: true, maxRetries: 3 });
	}
}

if (resolve(process.argv[1] ?? "") === fileURLToPath(import.meta.url)) {
	const { values, positionals } = parseArgs({
		allowPositionals: true,
		options: { arch: { type: "string", default: process.arch }, "reuse-local-inputs": { type: "boolean" } },
	});
	const command = positionals[0];
	if (!["start", "package", "make"].includes(command) || positionals.length !== 1) {
		throw new Error("Use start, package, or make with an optional --arch=arm64|x64.");
	}
	await runDesktopCommand(command, values.arch, { reuseLocalInputs: values["reuse-local-inputs"] });
}
