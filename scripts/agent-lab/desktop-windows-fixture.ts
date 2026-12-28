import { execFile } from "node:child_process";
import { copyFile, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { buildWindowsAdmission } from "../../desktop/scripts/windows-native-admission.mjs";
import { ensurePrivateDirectory } from "../../src/core/private-directory.js";
import { copyDesktopTreePrivate } from "../../src/desktop-install/files.js";
import { createDesktopInstallationService } from "../../src/desktop-install/index.js";
import { desktopBootstrapPath, desktopGlobalPackageSlot } from "../../src/desktop-install/layout.js";
import type { DesktopInstallation, DesktopInstallationDependencies } from "../../src/desktop-install/types.js";
import { acquireWindowsDesktopMutation } from "../../src/desktop-install/windows-admission.js";
import {
	readWindowsSelection,
	windowsPayloadPath,
	windowsReceiptPath,
} from "../../src/desktop-install/windows-selection.js";
import { updateWindowsDesktopShortcut } from "../../src/desktop-install/windows-shortcut.js";
import { desktopBuildIdentitySchema } from "../../src/shared/desktop-installation-contract.js";
import type { DesktopLabFixture } from "./desktop-fixture";
import { writeJsonAtomic } from "./paths";

const execute = promisify(execFile);

type WindowsLabGeneration = DesktopInstallation & { physicalAppPath: string };

export interface WindowsDesktopLabInstallation {
	service: ReturnType<typeof createDesktopInstallationService>;
	sourceApp: string;
	metadataRoot: string;
	version: string;
	initial: WindowsLabGeneration;
	prepareSurvivor?: () => Promise<() => Promise<void>>;
	replacement?: WindowsLabGeneration;
}

// Different data in the two private inputs makes a mixed late open observable
// without changing the candidate's version, executable or build provenance.
export const generationWitness = "host/resources/runtime/bin/quarterdeck-lab-generation.txt";

async function requireSelectedGeneration(
	appPath: string,
	metadataRoot: string,
	installation: DesktopInstallation,
	witness: "A" | "B",
): Promise<WindowsLabGeneration> {
	const selected = await readWindowsSelection(metadataRoot);
	const { installId, physicalAppPath } = installation;
	if (
		installation.cleanupPending ||
		installation.appPath !== appPath ||
		selected?.installId !== installId ||
		physicalAppPath !== windowsPayloadPath(appPath, installId) ||
		installation.receiptPath !== windowsReceiptPath(metadataRoot, installId) ||
		(await readFile(join(physicalAppPath, generationWitness), "utf8")) !== witness
	)
		throw new Error(`Windows generation ${witness} did not match its committed selector and payload.`);
	return { ...installation, physicalAppPath };
}

function recordWindowsInstallationPhase(artifactDir: string, phase: string) {
	return writeJsonAtomic(join(artifactDir, "windows-installation-phase.json"), {
		phase,
		at: new Date().toISOString(),
	});
}

/** Compile-time redirection exists only in this isolated copy; no production
 * environment variable can redirect native installation admission or shortcuts. */
export async function prepareWindowsDesktopLabApp(source: string, tempRoot: string, artifactDir: string) {
	await ensurePrivateDirectory(tempRoot);
	await recordWindowsInstallationPhase(artifactDir, "copying-candidate");
	const profile = join(tempRoot, "native-profile");
	await mkdir(profile);
	const sourceApp = join(tempRoot, "source-app");
	await copyDesktopTreePrivate(source, sourceApp);
	const appPath = join(profile, "AppData/Local/Programs/Quarterdeck");
	const metadataRoot = join(profile, "AppData/Local/Quarterdeck/installation");
	await ensurePrivateDirectory(metadataRoot);
	await mkdir(join(profile, "StartMenu"));
	const bootstrap = join(tempRoot, "native-build/admission.exe");
	await recordWindowsInstallationPhase(artifactDir, "compiling-private-bootstrap");
	await buildWindowsAdmission(bootstrap, { gui: true, labProfileRoot: profile });
	for (const entry of ["Quarterdeck.exe", "host/resources/runtime/installation-admission.exe"])
		await copyFile(bootstrap, join(sourceApp, entry));
	await writeFile(join(sourceApp, generationWitness), "A", { flag: "wx" });
	const identity = desktopBuildIdentitySchema.parse(
		JSON.parse(await readFile(join(sourceApp, "host/resources/runtime/dist/build-manifest.json"), "utf8")),
	);
	const prefix = join(tempRoot, "npm-prefix"),
		packageSlot = desktopGlobalPackageSlot(prefix);
	await mkdir(join(packageSlot, "dist"), { recursive: true });
	await writeFile(
		join(packageSlot, "package.json"),
		JSON.stringify({ name: "quarterdeck", version: identity.version }),
	);
	await writeFile(join(packageSlot, "dist/build-manifest.json"), JSON.stringify(identity));
	const dependencies: DesktopInstallationDependencies = {
		platform: "win32",
		arch: process.arch,
		managedRoot: metadataRoot,
		appPath,
		owner: { kind: "npm", prefix, packageSlot, packageRoot: packageSlot, identity },
		presentation: {
			install: (path) => updateWindowsDesktopShortcut(join(path, "Quarterdeck.exe"), "install"),
			uninstall: (path) => updateWindowsDesktopShortcut(path, "remove"),
		},
		runCommand: async () => {
			throw new Error("Windows installation must not invoke macOS tools.");
		},
		download: async () => {
			throw new Error("This packaged lab imports its exact local candidate.");
		},
	};
	const service = createDesktopInstallationService(dependencies);
	await recordWindowsInstallationPhase(artifactDir, "installing");
	const initial = await requireSelectedGeneration(
		appPath,
		metadataRoot,
		await service.ensureDesktopInstallation({ version: identity.version, from: sourceApp }),
		"A",
	);
	await recordWindowsInstallationPhase(artifactDir, "installed");
	return {
		appPath,
		executablePath: join(appPath, "Quarterdeck.exe"),
		installation: { service, sourceApp, metadataRoot, version: identity.version, initial },
	};
}

export async function assertWindowsDesktopInUse(fixture: DesktopLabFixture): Promise<void> {
	const installation = fixture.windowsInstallation;
	if (!installation) throw new Error("Missing isolated Windows installation.");
	await execute(fixture.manifest.executablePath, ["--quarterdeck-test-check-shortcut"], {
		windowsHide: true,
		timeout: 5_000,
	});
	await assertWindowsLockBusy(installation, "admission.lock");
}

export async function assertWindowsLockBusy(installation: WindowsDesktopLabInstallation, lock: string) {
	try {
		const release = await acquireWindowsDesktopMutation(
			desktopBootstrapPath(installation.sourceApp, "win32"),
			join(installation.metadataRoot, lock),
		);
		await release();
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "installation_in_use") return;
		throw error;
	}
	throw new Error(`Packaged Windows application did not protect ${lock}.`);
}

export async function replaceWindowsLabGeneration(installation: WindowsDesktopLabInstallation, artifactDir: string) {
	const { service, sourceApp, metadataRoot, initial, version } = installation;
	await recordWindowsInstallationPhase(artifactDir, "validating-after-quit");
	const before = await service.validateDesktopInstallation();
	if (before.installId !== initial.installId || before.physicalAppPath !== initial.physicalAppPath)
		throw new Error("The original Windows generation changed before replacement.");
	await recordWindowsInstallationPhase(artifactDir, "replacing");
	await writeFile(join(sourceApp, generationWitness), "B");
	const replaced = await requireSelectedGeneration(
		initial.appPath,
		metadataRoot,
		await service.ensureDesktopInstallation({ version, from: sourceApp }),
		"B",
	);
	const status = await service.getDesktopInstallationStatus();
	if (
		replaced.installId === initial.installId ||
		replaced.version !== initial.version ||
		status.state !== "ready" ||
		status.pending ||
		status.installation?.installId !== replaced.installId ||
		status.installation.physicalAppPath !== replaced.physicalAppPath
	)
		throw new Error("Windows packaged replacement did not leave a ready, unblocked generation.");
	if (installation.prepareSurvivor) {
		const next = await service.validateDesktopInstallationForLaunch();
		if (
			next.installId !== replaced.installId ||
			next.physicalAppPath !== replaced.physicalAppPath ||
			!status.retired?.deferred ||
			status.retired.count !== 1 ||
			status.retired.bytes <= 0
		)
			throw new Error("Occupied generation A must be retained without blocking launch validation of B.");
	}
	return replaced;
}

export async function finishWindowsDesktopLifecycle(
	fixture: DesktopLabFixture,
	afterReplacement?: () => Promise<void>,
): Promise<void> {
	const installation = fixture.windowsInstallation;
	if (
		!installation ||
		fixture.manifest.remainingPids.length ||
		fixture.manifest.shutdown?.fallbackUsed ||
		fixture.manifest.shutdown?.gracefulQuit.outcome !== "sdk_close_completed"
	)
		throw new Error("Windows lifecycle requires confirmed graceful process cleanup.");
	const recordPhase = (phase: string) => recordWindowsInstallationPhase(fixture.manifest.artifactDir, phase);
	if (installation.prepareSurvivor && !installation.replacement)
		throw new Error("The Windows survivor proof did not complete during graceful Quit.");
	const replaced =
		installation.replacement ?? (await replaceWindowsLabGeneration(installation, fixture.manifest.artifactDir));
	const prefix = `generation-${installation.initial.installId}.lock.launch-`;
	if ((await readdir(installation.metadataRoot)).some((entry) => entry.startsWith(prefix)))
		throw new Error("The original Windows job did not retire its launch marker after draining.");
	await execute(fixture.manifest.executablePath, ["--quarterdeck-test-check-shortcut"], {
		windowsHide: true,
		timeout: 5_000,
	});
	await afterReplacement?.();
	await recordPhase("uninstalling");
	await installation.service.uninstallDesktopInstallation();
	if ((await installation.service.getDesktopInstallationStatus()).state !== "missing")
		throw new Error("Windows packaged uninstall remained incomplete.");
	await readFile(fixture.configPath); // independent user/runtime state must survive app removal
	await writeJsonAtomic(join(fixture.manifest.artifactDir, "windows-installation-lifecycle.json"), {
		installed: true,
		mutationBlockedWhileRunning: true,
		gracefulQuit: true,
		replaced: true,
		initialInstallId: installation.initial.installId,
		selectedInstallId: replaced.installId,
		replacedWithLiveJob: Boolean(installation.replacement),
		originalLaunchMarkersRetired: true,
		uninstalled: true,
		userStatePreserved: true,
		remainingPids: fixture.manifest.remainingPids,
	});
	await recordPhase("complete");
}
