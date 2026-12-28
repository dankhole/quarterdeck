import { mkdtemp, readdir, readFile, rename } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { areFileSystemPathsEqual, isFileSystemPathWithin } from "../../src/core/path-comparison.js";
import { copyDesktopTreePrivate } from "../../src/desktop-install/files.js";
import type { RuntimeHostSimulationConfig } from "../../src/server/runtime-host-simulation.js";
import { discoverRuntimeOwner } from "../../src/server/runtime-ownership.js";
import { DesktopLabDriver } from "./desktop-driver";
import type { DesktopEvaluationModule } from "./desktop-evaluation-types";
import type { DesktopLabFixture } from "./desktop-fixture";
import { desktopSettingsButton } from "./desktop-settings";
import { type DesktopLabManifest, DesktopProcessEvidenceSchema } from "./desktop-types";
import { assertWindowsLockBusy, type WindowsDesktopLabInstallation } from "./desktop-windows-fixture";
import { requireInstalledWindowsFakeAgentNode } from "./fixture";
import { writeJsonAtomic } from "./paths";

type Generation = WindowsDesktopLabInstallation["initial"];

async function prepareSelectedFixture(original: DesktopLabFixture, selected: Generation): Promise<DesktopLabFixture> {
	const { appPath, physicalAppPath, version, arch, installId, buildId, appAsarSha256 } = selected;
	const { tempRoot, stateHome, projectPath } = original.config;
	const originalBin = join(tempRoot, "bin");
	if (
		!original.keepTemp ||
		original.manifest.executablePath !== join(appPath, "Quarterdeck.exe") ||
		!isFileSystemPathWithin(tempRoot, appPath) ||
		!isFileSystemPathWithin(appPath, physicalAppPath) ||
		original.config.userDataPath !== join(tempRoot, "electron-user-data") ||
		original.environment.PATH.split(delimiter)[0] !== originalBin
	)
		throw new Error("Cannot repin a Windows launch outside its original synthetic fixture.");

	const control = await mkdtemp(join(tempRoot, "b-"));
	const artifactDir = join(original.manifest.artifactDir, "windows-generation-b");
	const runtime = join(physicalAppPath, "host/resources/runtime");
	const node = join(runtime, "bin/node.exe");
	const bin = join(control, "bin");
	await copyDesktopTreePrivate(originalBin, bin);
	await requireInstalledWindowsFakeAgentNode(bin, node, artifactDir);

	// A's dispatcher still carries --user-data-dir until the witness exits. Give B a
	// distinct process marker without discarding the closed profile or changing state home.
	const userDataPath = join(control, "profile");
	await rename(original.config.userDataPath, userDataPath);
	const config = {
		...original.config,
		userDataPath,
		processEvidencePath: join(control, "processes.json"),
		hostSimulationConfigPath: join(control, "host-simulation-config.json"),
	};
	const simulation: RuntimeHostSimulationConfig = JSON.parse(
		await readFile(original.config.hostSimulationConfigPath, "utf8"),
	);
	await writeJsonAtomic(config.hostSimulationConfigPath, {
		...simulation,
		ledgerPath: join(artifactDir, "host-events.json"),
	});
	const configPath = join(control, "desktop-lab-config.json");
	const manifestPath = join(artifactDir, "desktop-manifest.json");
	const manifest: DesktopLabManifest = {
		...original.manifest,
		appPath,
		physicalAppPath,
		artifactDir,
		userDataPath,
		status: "starting",
		mainPid: null,
		helperPid: null,
		rendererPids: [],
		processes: [],
		remainingPids: [],
		createdAt: new Date().toISOString(),
		stoppedAt: null,
		failure: null,
	};
	delete manifest.shutdown;
	await writeJsonAtomic(configPath, config);
	await writeJsonAtomic(config.processEvidencePath, {
		version: 1,
		helperPid: null,
		generation: null,
		runtimeOrigin: null,
		phase: "starting",
	});
	await writeJsonAtomic(manifestPath, manifest);
	return {
		// Do not inherit A's prepareSurvivor callback or transfer installation cleanup to B.
		keepTemp: true,
		forbiddenHostLaunchLogPath: original.forbiddenHostLaunchLogPath,
		manifest,
		manifestPath,
		config,
		configPath,
		launchRequest: {
			schemaVersion: 1,
			appPath,
			version,
			arch,
			installId,
			buildId,
			appAsarSha256,
			stateHome,
			projectPath,
		},
		environment: {
			...original.environment,
			PATH: bin + original.environment.PATH.slice(originalBin.length),
			QUARTERDECK_DESKTOP_LAB_CONFIG: configPath,
			QUARTERDECK_AGENT_LAB_NODE: node,
			QUARTERDECK_AGENT_LAB_HOOK_NODE: node,
			QUARTERDECK_AGENT_LAB_CLI_ENTRYPOINT: join(runtime, "dist/hooks.js"),
		},
	};
}

async function verifySelectedDesktop(driver: DesktopLabDriver, selected: Generation, previousGeneration: string) {
	const { manifest, config } = driver.fixture;
	const identity = await driver.app.evaluate(({ app }: DesktopEvaluationModule) => ({
		appPid: process.pid,
		executable: process.execPath,
		asar: app.getAppPath(),
		installId: process.env.QUARTERDECK_INSTALLATION_ID,
	}));
	const host = join(selected.physicalAppPath, "host");
	const node = join(host, "resources/runtime/bin/node.exe");
	const cli = join(host, "resources/runtime/dist/cli.js");
	const evidence = DesktopProcessEvidenceSchema.parse(JSON.parse(await readFile(config.processEvidencePath, "utf8")));
	const main = manifest.processes.find((row) => row.pid === manifest.mainPid);
	const helper = manifest.processes.find((row) => row.pid === manifest.helperPid);
	const owner = await discoverRuntimeOwner(config.stateHome);
	if (
		!main?.startedAt ||
		!helper?.startedAt ||
		helper.parentPid !== main.pid ||
		identity.appPid !== main.pid ||
		identity.installId !== selected.installId ||
		!areFileSystemPathsEqual(identity.executable, join(host, "Quarterdeck.exe")) ||
		!areFileSystemPathsEqual(identity.asar, join(host, "resources/app.asar")) ||
		!(helper.command.startsWith(`"${node}" `) || helper.command.startsWith(`${node} `)) ||
		!(
			helper.command.includes(` "${cli}" --internal-runtime `) ||
			helper.command.includes(` ${cli} --internal-runtime `)
		) ||
		evidence.phase !== "ready" ||
		evidence.appPid !== main.pid ||
		evidence.helperPid !== helper.pid ||
		!evidence.generation ||
		evidence.generation === previousGeneration ||
		owner?.claim.purpose !== "runtime" ||
		owner.claim.canonicalStateHome !== config.stateHome ||
		owner.claim.previousGeneration !== previousGeneration ||
		owner.claim.generation !== evidence.generation ||
		owner.claim.process.pid !== helper.pid ||
		owner.claim.process.creationIdentity !== helper.startedAt ||
		owner.released ||
		owner.processState !== "live"
	)
		throw new Error("The selected desktop did not run generation B's Electron, ASAR and successor runtime.");
	return {
		...identity,
		appBirth: main.startedAt,
		helperPid: helper.pid,
		helperBirth: helper.startedAt,
		node,
		cli,
		generation: evidence.generation,
		previousGeneration,
	};
}

/** Run B inside A's bounded Quit observation; A still owns its witness and final uninstall. */
export async function exerciseSelectedWindowsDesktop(
	original: DesktopLabFixture,
	selected: Generation,
	previousGeneration: string,
	invokeOriginalNode: () => Promise<void>,
) {
	const installation = original.windowsInstallation;
	if (!installation || installation.initial.installId === selected.installId)
		throw new Error("A distinct selected Windows generation is required.");
	const fixture = await prepareSelectedFixture(original, selected);
	const driver = new DesktopLabDriver(fixture);
	const lock = `generation-${selected.installId}.lock`;
	let failure: unknown;
	let proof: Awaited<ReturnType<typeof verifySelectedDesktop>>;
	try {
		const page = await driver.launch();
		await desktopSettingsButton(page).waitFor({ state: "visible", timeout: 45_000 });
		if (!page.url().startsWith("app://quarterdeck/")) throw new Error("B did not mount the private renderer.");
		await driver.markReady();
		await driver.inspect("ready");
		proof = await verifySelectedDesktop(driver, selected, previousGeneration);
		await assertWindowsLockBusy(installation, lock);
		await invokeOriginalNode();
		// The late read must be bracketed by the same live B runtime, not just a valid selector.
		const current = await discoverRuntimeOwner(fixture.config.stateHome);
		if (current?.claim.generation !== proof.generation || current.released || current.processState !== "live")
			throw new Error("The selected runtime disappeared during A's late Node invocation.");
	} catch (error) {
		failure = error;
		throw error;
	} finally {
		await driver.stop(failure);
	}
	const { manifest, config } = fixture;
	const stopped = await discoverRuntimeOwner(config.stateHome);
	const evidence = DesktopProcessEvidenceSchema.parse(JSON.parse(await readFile(config.processEvidencePath, "utf8")));
	if (
		manifest.status !== "stopped" ||
		manifest.shutdown?.gracefulQuit.outcome !== "sdk_close_completed" ||
		manifest.shutdown.fallbackUsed ||
		manifest.remainingPids.length ||
		evidence.phase !== "stopped" ||
		evidence.appPid !== proof.appPid ||
		evidence.helperPid !== proof.helperPid ||
		evidence.generation !== proof.generation ||
		stopped?.claim.generation !== proof.generation ||
		!stopped.released ||
		stopped.processState !== "dead" ||
		(await readdir(installation.metadataRoot)).some((entry) => entry.startsWith(`${lock}.launch-`))
	)
		throw new Error("The selected Windows desktop did not release its runtime and native launch cleanly.");
	return { ...proof, gracefulQuit: true, manifestPath: fixture.manifestPath };
}
