import { lstat, mkdir, rename } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { windowsDispatcherNames } from "../../desktop/scripts/windows-installation-policy.mjs";
import { DesktopInstallationError } from "./errors.js";
import { desktopAppTreeSha256, desktopFileSha256, readDesktopJson } from "./files.js";
import { desktopContainerName, validateDesktopReleaseManifest } from "./metadata.js";
import { desktopSha256Schema, type ManagedDesktopInstallationReceipt } from "./receipt.js";
import { copyDesktopFileAtomic, desktopPathExists, writeDesktopJson } from "./transaction-files.js";
import {
	changed,
	checkDirectory,
	expectAbsent,
	retainedHelper,
	type WindowsActivationJournal,
} from "./windows-activation-journal.js";
import { directoryIdentity, inventory, removeInventory, safeNames } from "./windows-retirement-tree.js";
import {
	createWindowsSelection,
	selectedWindowsReceipt,
	type WindowsInstallationContext,
	type WindowsSelection,
	windowsPayloadPath,
	windowsReceiptPath,
} from "./windows-selection.js";

const manifestName = "release-manifest.json";

async function exactDirectory(path: string, names: string[]): Promise<void> {
	await directoryIdentity(path);
	if (!isDeepStrictEqual((await safeNames(path)).sort(), names.sort())) changed();
}

async function verifyManifest(directory: string, receipt: ManagedDesktopInstallationReceipt): Promise<void> {
	const path = join(directory, manifestName);
	if (!receipt.release) return expectAbsent(path);
	if ((await lstat(path)).nlink !== 1) changed();
	const manifest = validateDesktopReleaseManifest(
		await readDesktopJson(path),
		receipt.version,
		receipt.arch,
		"windows-unsigned",
	);
	const name = desktopContainerName(receipt.version, receipt.arch, "win32");
	const artifact = manifest.artifacts.find((item) => item.path === name);
	if (
		(await desktopFileSha256(path)) !== receipt.release.manifestSha256 ||
		manifest.sourceSha !== receipt.release.sourceSha ||
		name !== receipt.release.containerName ||
		artifact?.sha256 !== receipt.release.containerSha256 ||
		manifest.expectedTeamId !== receipt.signing.teamId
	)
		changed();
}

async function verifyTree(path: string, receipt: ManagedDesktopInstallationReceipt): Promise<void> {
	const { device } = await directoryIdentity(path);
	// The content hash alone does not reject aliases or an extra hard link to an otherwise identical file.
	await inventory(path, device);
	if ((await desktopAppTreeSha256(path, "win32")) !== receipt.appTreeSha256) changed();
}

/** The two roots may be on opposite sides of a rename during rollback. */
export async function verifyGeneration(
	root: string,
	app: string,
	receipt: ManagedDesktopInstallationReceipt,
	selector: WindowsSelection,
	onlyGeneration: boolean,
): Promise<void> {
	const id = receipt.installId;
	const record = windowsReceiptPath(root, id);
	const payload = windowsPayloadPath(app, id);
	if (onlyGeneration) {
		await exactDirectory(app, [...windowsDispatcherNames, "versions"]);
		await exactDirectory(join(app, "versions"), [id]);
	}
	await exactDirectory(dirname(payload), ["app"]);
	await exactDirectory(dirname(record), receipt.release ? ["receipt.json", manifestName] : ["receipt.json"]);
	await verifyManifest(dirname(record), receipt);
	await verifyTree(payload, receipt);
	if (
		!isDeepStrictEqual(await createWindowsSelection(root, app, id), selector) ||
		!isDeepStrictEqual(await readDesktopJson(record), receipt)
	)
		changed();
}

export function publicationPath(app: string, id: string, upgrade: boolean): string {
	return upgrade ? dirname(windowsPayloadPath(app, id)) : app;
}

/** Preassemble both directories in private storage. Fresh installs publish the entire stable root;
 * upgrades publish only versions/<id>, never either of the staged dispatcher copies. */
export async function stageGeneration(
	ctx: WindowsInstallationContext,
	stage: string,
	receipt: ManagedDesktopInstallationReceipt,
	previous: WindowsSelection | null,
) {
	// Public attribution must not silently extend to a custom local launcher.
	// A different dispatcher requires complete, separately drained removal.
	if (previous && receipt.source === "release" && previous.dispatcherSha256 !== receipt.windowsLauncherSha256) {
		const installed = await selectedWindowsReceipt(ctx.root, ctx.appPath, previous);
		if (installed.source === "local")
			throw new DesktopInstallationError(
				"owner_conflict",
				"This Windows dispatcher came from a local build. Quit Quarterdeck, run quarterdeck desktop uninstall with the owning CLI, then install the public npm release. Projects and session history are preserved.",
			);
	}
	const id = receipt.installId;
	const app = join(stage, "public");
	const payload = windowsPayloadPath(app, id);
	const record = windowsReceiptPath(stage, id);
	await expectAbsent(app);
	await expectAbsent(join(stage, "generations"));
	await mkdir(dirname(payload), { mode: 0o700, recursive: true });
	await mkdir(dirname(record), { mode: 0o700, recursive: true });
	for (const name of windowsDispatcherNames) {
		const source = previous ? join(ctx.appPath, name) : retainedHelper(stage);
		await copyDesktopFileAtomic(source, join(app, name));
	}
	await rename(join(stage, "Quarterdeck.app"), payload);
	await rename(join(stage, "receipt.json"), record);
	if (receipt.release) await rename(join(stage, manifestName), join(dirname(record), manifestName));
	if (!isDeepStrictEqual(await readDesktopJson(record), receipt)) changed();
	return {
		newSelector: await createWindowsSelection(stage, app, id),
		publication: {
			app: (await directoryIdentity(publicationPath(app, id, Boolean(previous)))).id,
			metadata: (await directoryIdentity(dirname(record))).id,
		},
	};
}

export async function verifyPrevious(ctx: WindowsInstallationContext, intent: WindowsActivationJournal, app: string) {
	const { oldReceipt, previousSelector, backup } = intent;
	if (!oldReceipt || !backup) return changed();
	await checkDirectory(app, backup);
	if (previousSelector) return verifyGeneration(ctx.root, app, oldReceipt, previousSelector, true);
	await verifyManifest(ctx.root, oldReceipt);
	await verifyTree(app, oldReceipt);
}

/** The legacy manifest or selected generation metadata stays where it is through commit.
 * Only re-enumerated, originally sealed entries can be removed, even after a partial cleanup. */
async function backupEntries(ctx: WindowsInstallationContext, intent: WindowsActivationJournal) {
	const { stage, oldReceipt, previousSelector, backup } = intent;
	if (!backup || !oldReceipt) return changed();
	const { device } = await directoryIdentity(stage);
	const path = join(stage, "backup.app");
	const entries = [];
	if (await desktopPathExists(path)) {
		await checkDirectory(path, backup);
		const layout = previousSelector ? "selected-backup" : "tree";
		entries.push(...(await inventory(path, device, true, layout)).entries);
	}
	const metadata = previousSelector
		? dirname(windowsReceiptPath(ctx.root, oldReceipt.installId))
		: join(ctx.root, manifestName);
	if (await desktopPathExists(metadata)) {
		await directoryIdentity(dirname(metadata), device);
		entries.push(...(await inventory(metadata, device, true)).entries);
	}
	return entries;
}

export async function sealBackup(ctx: WindowsInstallationContext, intent: WindowsActivationJournal): Promise<string> {
	const entries = await backupEntries(ctx, intent);
	await verifyPrevious(ctx, intent, join(intent.stage, "backup.app"));
	const path = join(intent.stage, "cleanup.json");
	await expectAbsent(path);
	await writeDesktopJson(
		path,
		entries.map(({ seal }) => seal),
	);
	return desktopFileSha256(path);
}

export async function removeBackup(ctx: WindowsInstallationContext, intent: WindowsActivationJournal): Promise<void> {
	const path = join(intent.stage, "cleanup.json");
	if (!intent.cleanupSha256 || (await lstat(path)).nlink !== 1) changed();
	const data = await readDesktopJson(path, 8 * 1024 * 1024);
	if ((await desktopFileSha256(path)) !== intent.cleanupSha256) changed();
	const permitted = new Set(z.array(desktopSha256Schema).parse(data));
	const entries = await backupEntries(ctx, intent);
	if (entries.some(({ seal }) => !permitted.has(seal))) changed();
	await removeInventory(entries);
	if ((await backupEntries(ctx, intent)).length) changed();
}
