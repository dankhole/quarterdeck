import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readdir, unlink } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import {
	hasWindowsStorageReserve,
	windowsDispatcherNames,
} from "../../desktop/scripts/windows-installation-policy.mjs";
import { type DesktopInstallationOwner, desktopBuildsMatch } from "../shared/desktop-installation-contract.js";
import { acquireDesktopMutation } from "./admission.js";
import { DesktopInstallationError } from "./errors.js";
import { desktopAppTreeSha256, desktopFileSha256, desktopPhysicalFileSystem as fs, readDesktopJson } from "./files.js";
import { desktopBootstrapPath } from "./layout.js";
import { desktopContainerName, validateDesktopReleaseManifest } from "./metadata.js";
import { validateDesktopInstallationOwner } from "./owner.js";
import { validateDesktopDirectoryAncestors } from "./path-safety.js";
import { assertDesktopPrivateDirectory } from "./private-directory.js";
import {
	desktopSha256Schema,
	type ManagedDesktopInstallationReceipt,
	managedDesktopInstallationReceiptSchema,
} from "./receipt.js";
import { desktopStageLimitReached, removeDesktopStage, writeDesktopStageOwner } from "./staging.js";
import { desktopPathExists, syncDesktopDirectory, writeDesktopJson } from "./transaction-files.js";
import {
	changed,
	checkDirectory,
	expectAbsent,
	journalPath,
	moveDirectory,
	prepareIntent,
	retainedHelper,
	selectorPath,
	stagePath,
	windowsActivationJournalSchema,
} from "./windows-activation-journal.js";
import type { prepareWindowsDesktopInstallation } from "./windows-prepare.js";
import { directoryIdentity, fileIdentity, inventory, removeInventory, safeNames } from "./windows-retirement-tree.js";
import {
	assertWindowsDispatcher,
	readWindowsSelection,
	type WindowsInstallationContext,
	type WindowsSelection,
	windowsPayloadPath,
	windowsReceiptPath,
	windowsSelectionSchema,
} from "./windows-selection.js";

// Missing is a mutation-only state, never a weaker way to validate an installed app.
// Retirements bind the original physical parents and need a verified live selection. Do
// not reconstruct either from another build, or guess whether old consumers drained.
const { id, stage, stageDirectory, bootstrap } = windowsActivationJournalSchema.shape;
const missingSchema = z.strictObject({
	oldReceipt: managedDesktopInstallationReceiptSchema,
	previousSelector: windowsSelectionSchema.nullable(),
	stableRoot: z.boolean(),
	parents: desktopSha256Schema,
	authority: desktopSha256Schema,
	authorized: z.array(desktopSha256Schema).max(8),
});
export type MissingWindowsInstallation = z.infer<typeof missingSchema>;
const intentSchema = missingSchema.extend({
	schemaVersion: z.literal(4),
	id,
	stage,
	stageDirectory,
	bootstrap,
	newReceipt: z.null(),
	stageSeals: z.array(desktopSha256Schema).length(3),
});
const journalSchema = intentSchema.extend({ checksum: desktopSha256Schema });
export type WindowsMissingInstallationJournal = z.infer<typeof journalSchema>;
type Prepared = Awaited<ReturnType<typeof prepareWindowsDesktopInstallation>>;
const manifestName = "release-manifest.json";

function digest(value: unknown): string {
	return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

async function directory(path: string, device: bigint, allowed: string[]) {
	const { id } = await directoryIdentity(path, device);
	const names = await safeNames(path);
	if (names.some((name) => !allowed.includes(name))) changed();
	return { id, names };
}

async function parents(ctx: WindowsInstallationContext, selected: WindowsSelection | null) {
	const root = await directoryIdentity(ctx.root);
	const programs = await directoryIdentity(dirname(ctx.appPath), root.device);
	const generations = join(ctx.root, "generations");
	const metadata = (await desktopPathExists(generations))
		? await directory(generations, root.device, selected ? [selected.installId] : [])
		: null;
	if (selected && !metadata) changed();
	const retired = join(ctx.root, "retired");
	if (await desktopPathExists(retired)) await directory(retired, root.device, []);
	if (selected) await expectAbsent(join(ctx.root, manifestName));
	return { device: root.device, seal: digest([root.id, programs.id, metadata?.id]) };
}

async function verifyReceipt(
	ctx: WindowsInstallationContext,
	selected: WindowsSelection | null,
	device: bigint,
): Promise<ManagedDesktopInstallationReceipt> {
	const path = selected ? windowsReceiptPath(ctx.root, selected.installId) : selectorPath(ctx);
	if (selected) await directoryIdentity(dirname(path), device);
	await fileIdentity(path, device);
	const parsed = managedDesktopInstallationReceiptSchema.safeParse(await readDesktopJson(path));
	if (!parsed.success) return changed();
	const receipt = parsed.data;
	if (
		receipt.appPath !== ctx.appPath ||
		receipt.arch !== ctx.dependencies.arch ||
		receipt.owner.identity.version !== receipt.version ||
		(selected &&
			(receipt.installId !== selected.installId || (await desktopFileSha256(path)) !== selected.receiptSha256))
	)
		changed();
	const manifest = join(dirname(path), manifestName);
	if (!receipt.release) {
		if (receipt.buildId !== receipt.owner.identity.buildId) changed();
		await expectAbsent(manifest);
	} else {
		await fileIdentity(manifest, device);
		const release = validateDesktopReleaseManifest(
			await readDesktopJson(manifest),
			receipt.version,
			receipt.arch,
			"windows-unsigned",
		);
		const name = desktopContainerName(receipt.version, receipt.arch, "win32");
		if (
			receipt.distributionMode !== "windows-unsigned" ||
			!desktopBuildsMatch(receipt.owner, release, "release") ||
			release.buildId !== receipt.buildId ||
			release.sourceSha !== receipt.release.sourceSha ||
			release.checksums["app.asar"] !== receipt.appAsarSha256 ||
			(selected && release.nativeAdmission.hostSha256 !== selected.hostSha256) ||
			(receipt.windowsLauncherSha256 && release.nativeAdmission.bootstrapSha256 !== receipt.windowsLauncherSha256) ||
			(await desktopFileSha256(manifest)) !== receipt.release.manifestSha256 ||
			receipt.release.containerName !== name ||
			release.artifacts.find((item) => item.path === name)?.sha256 !== receipt.release.containerSha256
		)
			changed();
	}
	return receipt;
}

/** The only surviving public material we can account for is the exact dispatcher
 * pair and empty wrappers. Never inventory an occupied app, even on cleanup retry. */
async function remnants(
	ctx: WindowsInstallationContext,
	selected: WindowsSelection | null,
	device: bigint,
	partial: boolean,
) {
	const entries = [];
	if (await desktopPathExists(ctx.appPath)) {
		if (!selected) return changed();
		const stable = await directory(ctx.appPath, device, [...windowsDispatcherNames, "versions"]);
		if (!partial && stable.names.length !== windowsDispatcherNames.length + 1) changed();
		for (const name of windowsDispatcherNames) {
			if (
				stable.names.includes(name) &&
				(await assertWindowsDispatcher(join(ctx.appPath, name))) !== selected.dispatcherSha256
			)
				changed();
		}
		const versions = join(ctx.appPath, "versions");
		if (stable.names.includes("versions")) {
			const { names } = await directory(versions, device, [selected.installId]);
			if (names.length) await directory(join(versions, selected.installId), device, []);
		}
		entries.push(...(await inventory(ctx.appPath, device, true)).entries);
	} else {
		// Also reject a case-sensitive directory containing a Windows alias of the public name.
		const name = basename(ctx.appPath).toUpperCase();
		if ((await readdir(dirname(ctx.appPath))).some((entry) => entry.replace(/[ .]+$/u, "").toUpperCase() === name))
			changed();
	}
	const metadata = selected ? dirname(windowsReceiptPath(ctx.root, selected.installId)) : join(ctx.root, manifestName);
	if (await desktopPathExists(metadata)) {
		if (selected) {
			const { names } = await directory(metadata, device, ["receipt.json", manifestName]);
			for (const name of names) await fileIdentity(join(metadata, name), device);
		} else await fileIdentity(metadata, device);
		entries.push(...(await inventory(metadata, device, true)).entries);
	}
	return entries;
}

export async function readMissingWindowsInstallation(
	ctx: WindowsInstallationContext,
): Promise<MissingWindowsInstallation | null> {
	const selected = await readWindowsSelection(ctx.root);
	if (!selected && !(await desktopPathExists(selectorPath(ctx)))) return null;
	const payload = selected ? windowsPayloadPath(ctx.appPath, selected.installId) : ctx.appPath;
	await validateDesktopDirectoryAncestors(dirname(payload));
	if (await desktopPathExists(payload)) return null;
	const { device, seal } = await parents(ctx, selected);
	await fileIdentity(selectorPath(ctx), device);
	const authority = (await inventory(selectorPath(ctx), device, true)).entries[0].seal;
	const oldReceipt = await verifyReceipt(ctx, selected, device);
	const entries = await remnants(ctx, selected, device, false);
	return {
		oldReceipt,
		previousSelector: selected,
		parents: seal,
		authority,
		stableRoot: entries.some(({ path }) => path === ctx.appPath),
		authorized: entries.map(({ seal }) => seal).sort(),
	};
}

/** No native lock helper can be inferred from a receipt or a filename. A lost
 * public root needs a verified candidate, not a lock-free metadata uninstall. */
export async function missingWindowsUninstallBootstrap(
	ctx: WindowsInstallationContext,
	missing: MissingWindowsInstallation,
): Promise<string> {
	if (!missing.stableRoot || !missing.previousSelector)
		throw new DesktopInstallationError(
			"incomplete_installation",
			"The Windows installation helper is missing. Repair with the matching desktop install or npm run link before uninstalling. Keep the installation records intact.",
		);
	const path = join(ctx.appPath, "Quarterdeck.exe");
	if ((await assertWindowsDispatcher(path)) !== missing.previousSelector.dispatcherSha256) changed();
	return path;
}

async function stageContents(ctx: WindowsInstallationContext, path: string) {
	const { device } = await directoryIdentity(ctx.root);
	const { names } = await directory(path, device, ["stage-owner.json", basename(retainedHelper(path))]);
	if (names.length !== 2) changed();
	for (const name of names) await fileIdentity(join(path, name), device);
	const { entries } = await inventory(path, device, true);
	return { entries, seals: entries.map(({ seal }) => seal).sort() };
}

/** Validate before executing the retained helper, not just after obtaining admission. */
export async function readMissingWindowsIntent(
	ctx: WindowsInstallationContext,
): Promise<WindowsMissingInstallationJournal> {
	await assertDesktopPrivateDirectory(ctx.root);
	const intent = await recordedIntent(ctx);
	await assertDesktopPrivateDirectory(intent.stage);
	return intent;
}

async function recordedIntent(ctx: WindowsInstallationContext): Promise<WindowsMissingInstallationJournal> {
	const { device } = await directoryIdentity(ctx.root);
	await fileIdentity(journalPath(ctx), device);
	const parsed = journalSchema.safeParse(await readDesktopJson(journalPath(ctx)));
	if (!parsed.success) return changed();
	const { checksum, ...intent } = parsed.data;
	if (
		digest(intent) !== checksum ||
		intent.stage !== stagePath(ctx.appPath, intent.id) ||
		intent.oldReceipt.appPath !== ctx.appPath ||
		(intent.previousSelector && intent.previousSelector.installId !== intent.oldReceipt.installId) ||
		(!intent.previousSelector && intent.stableRoot)
	)
		changed();
	await checkDirectory(intent.stage, intent.stageDirectory);
	const helper = retainedHelper(intent.stage);
	const info = await lstat(helper);
	if (
		info.dev !== intent.bootstrap.dev ||
		info.ino !== intent.bootstrap.ino ||
		(await assertWindowsDispatcher(helper)) !== intent.bootstrap.sha256 ||
		!isDeepStrictEqual((await stageContents(ctx, intent.stage)).seals, intent.stageSeals)
	)
		changed();
	return parsed.data;
}

// Permanent locks and well-formed unpublished reservations are inert. No surviving
// published marker (including an orphan generation's) can be waved through here.
async function assertDrained(ctx: WindowsInstallationContext, device: bigint) {
	for (const name of await safeNames(ctx.root)) {
		if (!/^(?:generation-|admission\.lock)/iu.test(name)) continue;
		const match = /^(?:admission|generation-([a-f0-9-]{36}))\.lock(?:\.pending-launch-\{([^{}]+)\})?$/u.exec(name);
		if (
			!match ||
			(match[1] && !windowsSelectionSchema.shape.installId.safeParse(match[1]).success) ||
			(match[2] && !z.guid().uppercase().safeParse(match[2]).success)
		)
			changed();
		await fileIdentity(join(ctx.root, name), device);
	}
}

async function assertCurrent(ctx: WindowsInstallationContext, intent: WindowsMissingInstallationJournal) {
	if (!isDeepStrictEqual(await recordedIntent(ctx), intent)) changed();
	const { device, seal } = await parents(ctx, intent.previousSelector);
	if (seal !== intent.parents) changed();
	await assertDrained(ctx, device);
	return device;
}

async function acquireGeneration(ctx: WindowsInstallationContext, missing: MissingWindowsInstallation, helper: string) {
	if (!missing.previousSelector) return;
	const acquire = ctx.dependencies.acquireMutation ?? acquireDesktopMutation;
	return acquire(helper, join(ctx.root, `generation-${missing.previousSelector.installId}.lock`));
}

/** Recovery re-admits the recorded generation even after its selector is gone. */
export async function recoverMissingWindowsInstallation(
	ctx: WindowsInstallationContext,
	intent: WindowsMissingInstallationJournal,
	owner: DesktopInstallationOwner,
): Promise<void> {
	if (!isDeepStrictEqual(await readMissingWindowsIntent(ctx), intent)) changed();
	const release = await acquireGeneration(ctx, intent, retainedHelper(intent.stage));
	try {
		await finishRemoval(ctx, intent, owner);
	} finally {
		await release?.();
	}
}

/** Both leases are held. Selector removal is the only commit: before it every
 * byte must still be present; afterwards only sealed survivors can go. */
async function finishRemoval(
	ctx: WindowsInstallationContext,
	intent: WindowsMissingInstallationJournal,
	owner: DesktopInstallationOwner,
) {
	const helper = retainedHelper(intent.stage);
	const device = await assertCurrent(ctx, intent);
	await validateDesktopInstallationOwner(owner);
	if (await desktopPathExists(selectorPath(ctx))) {
		const expected = missingSchema.strip().parse(intent);
		if (!isDeepStrictEqual(await readMissingWindowsInstallation(ctx), expected)) changed();
		await assertCurrent(ctx, intent);
		const authority = (await inventory(selectorPath(ctx), device, true)).entries;
		if (authority.length !== 1 || authority[0].seal !== intent.authority) changed();
		await removeInventory(authority);
		await syncDesktopDirectory(ctx.root);
		await ctx.dependencies.checkpoint?.("receipt_committed");
	}
	async function survivors() {
		await assertCurrent(ctx, intent);
		await expectAbsent(selectorPath(ctx));
		const entries = await remnants(ctx, intent.previousSelector, device, true);
		if (entries.some(({ seal }) => !intent.authorized.includes(seal))) changed();
		return entries;
	}
	await survivors();
	await ctx.dependencies.presentation?.uninstall(helper);
	await ctx.dependencies.checkpoint?.("cleanup_authorized");
	await removeInventory(await survivors());
	if ((await survivors()).length) changed();
	const { entries, seals } = await stageContents(ctx, intent.stage);
	if (!isDeepStrictEqual(seals, intent.stageSeals)) changed();
	await unlink(journalPath(ctx));
	await syncDesktopDirectory(ctx.root);
	// Remove only the sealed stage files, marker last. A late entry must prevent rmdir.
	await removeInventory([
		...entries.filter(({ path }) => path === helper),
		...entries.filter(({ path }) => path !== helper),
	]);
}

async function checkCandidate(ctx: WindowsInstallationContext, owner: DesktopInstallationOwner, prepared: Prepared) {
	const { stagedApp, receipt, bootstrap } = prepared;
	const { device } = await directoryIdentity(ctx.root);
	await directoryIdentity(stagedApp, device);
	await inventory(stagedApp, device);
	// Ordinary storage accounting requires a complete selected generation. Check
	// staging headroom before committing removal, not only on the fresh install.
	const disk = await fs.statfs(stagedApp, { bigint: true });
	if (!hasWindowsStorageReserve(disk, "staged"))
		throw new DesktopInstallationError(
			"incomplete_installation",
			"Free at least 1 GiB after staging before repairing the Windows app.",
		);
	const record = join(dirname(stagedApp), "receipt.json");
	await fileIdentity(record, device);
	const manifest = join(dirname(stagedApp), manifestName);
	if (receipt.release) {
		await fileIdentity(manifest, device);
		if ((await desktopFileSha256(manifest)) !== receipt.release.manifestSha256) changed();
	} else await expectAbsent(manifest);
	if (
		basename(stagedApp) !== "Quarterdeck.app" ||
		bootstrap !== desktopBootstrapPath(stagedApp, "win32") ||
		receipt.appPath !== ctx.appPath ||
		!isDeepStrictEqual(receipt.owner, owner) ||
		!isDeepStrictEqual(await readDesktopJson(record), JSON.parse(JSON.stringify(receipt))) ||
		(await desktopAppTreeSha256(stagedApp, "win32")) !== receipt.appTreeSha256
	)
		changed();
}

/** Caller holds admission.lock using the prepared candidate or the verified stable
 * dispatcher. Keep a separate helper stage so recovery never needs the candidate. */
export async function removeMissingWindowsInstallation(
	ctx: WindowsInstallationContext,
	missing: MissingWindowsInstallation,
	owner: DesktopInstallationOwner,
	prepared?: Prepared,
): Promise<void> {
	await expectAbsent(journalPath(ctx));
	if (!isDeepStrictEqual(await readMissingWindowsInstallation(ctx), missing)) changed();
	const source = prepared?.bootstrap ?? (await missingWindowsUninstallBootstrap(ctx, missing));
	const sha256 = prepared ? prepared.receipt.windowsLauncherSha256 : missing.previousSelector?.dispatcherSha256;
	if (!sha256 || (await assertWindowsDispatcher(source)) !== sha256) changed();
	if (await desktopStageLimitReached(ctx.appPath))
		throw new DesktopInstallationError(
			"incomplete_installation",
			"Resolve interrupted Windows installation stages before removing the missing app.",
		);
	const release = await acquireGeneration(ctx, missing, source);
	try {
		await assertDrained(ctx, (await directoryIdentity(ctx.root)).device);
		await validateDesktopInstallationOwner(owner);
		if (prepared) await checkCandidate(ctx, owner, prepared);
		if (!isDeepStrictEqual(await readMissingWindowsInstallation(ctx), missing)) changed();
		await stageRemoval(ctx, missing, owner, source, sha256);
	} finally {
		await release?.();
	}
}

async function stageRemoval(
	ctx: WindowsInstallationContext,
	missing: MissingWindowsInstallation,
	owner: DesktopInstallationOwner,
	source: string,
	sha256: string,
) {
	const id = randomUUID();
	const stage = stagePath(ctx.appPath, id);
	const allocation = join(ctx.root, `.allocate-${id}`);
	await mkdir(allocation, { mode: 0o700 });
	const directory = await lstat(allocation, { bigint: true });
	let journal: WindowsMissingInstallationJournal;
	try {
		await writeDesktopStageOwner(allocation, id, ctx.appPath, owner, ctx.dependencies.stageIdentity);
		await moveDirectory(allocation, stage, (await directoryIdentity(allocation)).id);
		const { stageDirectory, bootstrap } = await prepareIntent(ctx, stage, source);
		if (bootstrap.sha256 !== sha256) changed();
		const intent = intentSchema.parse({
			...missing,
			schemaVersion: 4,
			id,
			stage,
			stageDirectory,
			bootstrap,
			newReceipt: null,
			stageSeals: (await stageContents(ctx, stage)).seals,
		});
		journal = { ...intent, checksum: digest(intent) };
		await expectAbsent(journalPath(ctx));
	} catch (error) {
		if (await desktopPathExists(allocation)) await removeDesktopStage(allocation, directory);
		if (!(await desktopPathExists(journalPath(ctx))) && (await desktopPathExists(stage)))
			await removeDesktopStage(stage, directory);
		throw error;
	}
	// Never dispose the helper stage after a possibly successful publication.
	await writeDesktopJson(journalPath(ctx), journal);
	await ctx.dependencies.checkpoint?.("backed_up");
	await finishRemoval(ctx, journal, owner);
}
