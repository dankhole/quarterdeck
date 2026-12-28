import { constants } from "node:fs";
import { access, copyFile, lstat, mkdir, realpath, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { z } from "zod";
import { runDesktopInstallCommand } from "../../src/desktop-install/macos.js";
import { resolveCanonicalRuntimeStateHome } from "../../src/server/runtime-ownership.js";
import type { DesktopLaunchRequest } from "../../src/shared/desktop-launch-contract.js";
import {
	isolateDesktopProvider,
	readDesktopProviderVersion,
	removeDesktopProviderProfiles,
	resolveDesktopProvider,
} from "./desktop-provider";
import {
	type DesktopAgentMode,
	type DesktopLabConfig,
	type DesktopLabManifest,
	desktopLabResourcesPath,
} from "./desktop-types";
import { prepareWindowsDesktopLabApp, type WindowsDesktopLabInstallation } from "./desktop-windows-fixture";
import { buildAgentLabEnvironment } from "./environment";
import { prepareAgentLabFixture, requireInstalledWindowsFakeAgentNode } from "./fixture";
import { createAgentLabLaunchConfig } from "./launch-config";
import { AGENT_LAB_REPO_ROOT, writeJsonAtomic } from "./paths";
import { toPublicAgentConfig } from "./public-agent-config";

export async function resolveDesktopAppExecutable(
	appPath: string,
): Promise<{ appPath: string; executablePath: string }> {
	const canonicalAppPath = await realpath(resolve(appPath));
	if (process.platform === "win32") {
		const executablePath = join(canonicalAppPath, "Quarterdeck.exe");
		if (
			!(await lstat(executablePath)).isFile() ||
			!(await lstat(join(canonicalAppPath, "host/resources/app.asar"))).isFile()
		)
			throw new Error("Desktop Agent Lab requires a packaged Windows application.");
		return { appPath: canonicalAppPath, executablePath };
	}
	if (!canonicalAppPath.endsWith(".app")) throw new Error("Desktop Agent Lab requires a packaged macOS .app.");
	const plistPath = join(canonicalAppPath, "Contents", "Info.plist");
	const plist = await lstat(plistPath);
	if (!plist.isFile() || plist.size > 128 * 1024) throw new Error("Packaged .app has invalid Info.plist metadata.");
	const { stdout } = await runDesktopInstallCommand("/usr/bin/plutil", ["-convert", "json", "-o", "-", plistPath]);
	const info = z.object({ CFBundleExecutable: z.string().regex(/^[\w .-]{1,64}$/u) }).parse(JSON.parse(stdout));
	if (info.CFBundleExecutable === "." || info.CFBundleExecutable === "..")
		throw new Error("Packaged .app has an invalid main executable.");
	const executablePath = join(canonicalAppPath, "Contents", "MacOS", info.CFBundleExecutable);
	if (!(await lstat(executablePath)).isFile())
		throw new Error("Packaged .app main executable must be a regular file.");
	await access(executablePath, constants.X_OK);
	// The native admission bootstrap and Electron host are both executable. Launch
	// the bundle-declared entry point so the lab exercises the same lock as Finder.
	return { appPath: canonicalAppPath, executablePath };
}

export interface DesktopLabFixture {
	manifest: DesktopLabManifest;
	manifestPath: string;
	config: DesktopLabConfig;
	configPath: string;
	environment: Record<string, string>;
	forbiddenHostLaunchLogPath: string;
	keepTemp: boolean;
	launchRequest?: DesktopLaunchRequest;
	/** Private installer copies; thaw only after their exact processes have drained. */
	managedInstallationRoots?: string[];
	windowsInstallation?: WindowsDesktopLabInstallation;
}

export async function prepareDesktopLabFixture(options: {
	appPath: string;
	name?: string;
	repoRoot?: string;
	artifactRoot?: string;
	keepTemp?: boolean;
	showWindow?: boolean;
	agentMode?: DesktopAgentMode;
	sourceEnvironment?: NodeJS.ProcessEnv;
}): Promise<DesktopLabFixture> {
	let app: Pick<DesktopLabManifest, "appPath" | "physicalAppPath" | "executablePath"> =
		await resolveDesktopAppExecutable(options.appPath);
	let windowsInstallation: WindowsDesktopLabInstallation | undefined;
	const repoRoot = options.repoRoot ?? AGENT_LAB_REPO_ROOT;
	const source = options.sourceEnvironment ?? process.env;
	let launch = await createAgentLabLaunchConfig({
		name: options.name ?? "desktop",
		repoRoot,
		artifactRoot: options.artifactRoot,
		keepTemp: options.keepTemp,
		agent: resolveDesktopProvider(options.agentMode ?? "fake", source),
	});
	try {
		launch = { ...launch, agent: await isolateDesktopProvider(launch.agent, launch.tempRoot, source) };
		const providerVersion = await readDesktopProviderVersion(launch.agent, source);
		// The desktop owns its helper. Reuse synthetic data and fake-agent launchers,
		// never start the Chromium supervisor or another runtime for this state home.
		const fixture = await prepareAgentLabFixture(launch);
		const tempRoot = await realpath(launch.tempRoot);
		if (process.platform === "win32") {
			const prepared = await prepareWindowsDesktopLabApp(app.appPath, tempRoot, launch.artifactDir);
			app = {
				appPath: prepared.appPath,
				physicalAppPath: prepared.installation.initial.physicalAppPath,
				executablePath: prepared.executablePath,
			};
			windowsInstallation = prepared.installation;
		}
		// The candidate ships the provider hook command. Do not load the source CLI
		// through TSX for each synthetic hook. On Windows use the installed copy,
		// and independently keep the PATH-based fake provider's exact Node guard.
		const runtime = join(desktopLabResourcesPath(app), "runtime");
		const packagedHooks =
			launch.agent.mode === "fake"
				? {
						node: join(runtime, "bin", process.platform === "win32" ? "node.exe" : "node"),
						entrypoint: join(runtime, "dist", "hooks.js"),
					}
				: null;
		if (packagedHooks) {
			await Promise.all([
				access(packagedHooks.node, constants.X_OK),
				access(packagedHooks.entrypoint, constants.R_OK),
			]);
			if (windowsInstallation)
				await requireInstalledWindowsFakeAgentNode(fixture.fakeBinPath, packagedHooks.node, launch.artifactDir);
		}
		const userDataPath = join(tempRoot, "electron-user-data");
		const controlPath = join(tempRoot, "desktop-control");
		await Promise.all([
			mkdir(userDataPath, { recursive: true, mode: 0o700 }),
			mkdir(controlPath, { recursive: true, mode: 0o700 }),
		]);
		const hostSimulationConfigPath = join(tempRoot, "host-simulation-config.json");
		await copyFile(fixture.hostSimulationConfigPath, hostSimulationConfigPath);
		const config: DesktopLabConfig = {
			version: 1,
			tempRoot,
			stateHome: await resolveCanonicalRuntimeStateHome(fixture.statePath),
			userDataPath,
			projectPath: await realpath(fixture.projectPath),
			hostSimulationConfigPath,
			processEvidencePath: join(controlPath, "processes.json"),
			showWindow: options.showWindow ?? false,
		};
		const configPath = join(tempRoot, "desktop-lab-config.json");
		await writeJsonAtomic(configPath, config);
		await writeJsonAtomic(config.processEvidencePath, {
			version: 1,
			helperPid: null,
			generation: null,
			runtimeOrigin: null,
			phase: "starting",
		});
		const environment = buildAgentLabEnvironment(source, {
			...fixture,
			homePath: await realpath(fixture.homePath),
			statePath: config.stateHome,
			projectPath: config.projectPath,
			additionalProjectPath: await realpath(fixture.additionalProjectPath),
			fakeBinPath: await realpath(fixture.fakeBinPath),
			tempRoot,
			repoRoot,
			tsxCliPath: join(repoRoot, "node_modules", "tsx", "dist", "cli.mjs"),
			fakeAgentPath: join(repoRoot, "scripts", "agent-lab", "fake-codex.ts"),
			cliEntrypointPath: packagedHooks?.entrypoint ?? join(repoRoot, "src", "cli.ts"),
			runtimePort: 0,
			webPort: 0,
			scenario: "idle",
			agent: launch.agent,
		});
		// The desktop helper selects an auto port before publishing its private
		// bootstrap. A placeholder zero would fail runtime module initialization.
		delete environment.QUARTERDECK_RUNTIME_PORT;
		delete environment.QUARTERDECK_E2E_RUNTIME_PORT;
		delete environment.QUARTERDECK_E2E_WEB_PORT;
		const manifest: DesktopLabManifest = {
			schemaVersion: 1,
			surface: "electron",
			runId: launch.runId,
			status: "starting",
			...app,
			artifactDir: launch.artifactDir,
			tempRoot,
			userDataPath,
			stateHome: config.stateHome,
			projectPath: config.projectPath,
			showWindow: config.showWindow ?? false,
			agent: toPublicAgentConfig(launch.agent),
			providerVersion,
			mainPid: null,
			helperPid: null,
			rendererPids: [],
			processes: [],
			remainingPids: [],
			createdAt: new Date().toISOString(),
			stoppedAt: null,
			failure: null,
		};
		const manifestPath = join(launch.artifactDir, "desktop-manifest.json");
		await writeJsonAtomic(manifestPath, manifest);
		return {
			manifest,
			manifestPath,
			config,
			configPath,
			environment: Object.fromEntries(
				Object.entries({
					...environment,
					...(packagedHooks ? { QUARTERDECK_AGENT_LAB_HOOK_NODE: packagedHooks.node } : {}),
					QUARTERDECK_DESKTOP_LAB_CONFIG: configPath,
					QUARTERDECK_TITLE_PROVIDER: "local",
				}).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
			),
			forbiddenHostLaunchLogPath: fixture.forbiddenHostLaunchLogPath,
			keepTemp: process.platform === "win32" || (options.keepTemp ?? false),
			...(windowsInstallation ? { windowsInstallation } : {}),
			...(windowsInstallation
				? {
						launchRequest: {
							schemaVersion: 1 as const,
							version: windowsInstallation.initial.version,
							installId: windowsInstallation.initial.installId,
							appPath: app.appPath,
							arch: windowsInstallation.initial.arch,
							buildId: windowsInstallation.initial.buildId,
							appAsarSha256: windowsInstallation.initial.appAsarSha256,
							stateHome: config.stateHome,
							projectPath: config.projectPath,
						},
					}
				: {}),
		};
	} catch (error) {
		await removeDesktopProviderProfiles(launch.tempRoot);
		if (!options.keepTemp) await rm(launch.tempRoot, { recursive: true, force: true });
		throw error;
	}
}
