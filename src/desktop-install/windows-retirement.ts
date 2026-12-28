import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { desktopBuildsMatch } from "../shared/desktop-installation-contract.js";
import { acquireDesktopMutation } from "./admission.js";
import { desktopFileSha256, desktopPhysicalFileSystem as fs, readDesktopJson } from "./files.js";
import {
	type DesktopReleaseManifest,
	desktopBundleDistributionMode,
	desktopContainerName,
	validateDesktopReleaseManifest,
} from "./metadata.js";
import { desktopReceiptDistributionMode, desktopSha256Schema } from "./receipt.js";
import { desktopPathExists, syncDesktopDirectory, writeDesktopJson } from "./transaction-files.js";
import { checkIntent, type WindowsActivationJournal } from "./windows-activation-journal.js";
import { inspectWindowsDesktopApp } from "./windows-app-identity.js";
import { retirementLayout } from "./windows-retirement-storage.js";
import {
	directoryIdentity,
	fileIdentity,
	inventory,
	removeInventory,
	retain,
	safeNames,
} from "./windows-retirement-tree.js";
import {
	assertWindowsDispatcher,
	readWindowsSelection,
	selectedWindowsReceipt,
	type WindowsInstallationContext,
	type WindowsSelection,
	windowsPayloadPath,
	windowsReceiptPath,
	windowsSelectionSchema,
} from "./windows-selection.js";

export { assertWindowsStorageAvailable, windowsRetirementStatus } from "./windows-retirement-storage.js";

const intentSchema = z.strictObject({
	schemaVersion: z.literal(1),
	selection: windowsSelectionSchema,
	parents: desktopSha256Schema,
	directories: desktopSha256Schema,
	authorized: z.array(desktopSha256Schema).min(3).max(60_005).nullable(),
});
type Intent = z.infer<typeof intentSchema>;
const recordSchema = z.strictObject({ intent: intentSchema, checksum: desktopSha256Schema });

function digest(input: unknown): string {
	return createHash("sha256").update(JSON.stringify(input)).digest("hex");
}

function paths({ root, appPath }: WindowsInstallationContext, id: string) {
	const payload = windowsPayloadPath(appPath, id);
	const metadata = dirname(windowsReceiptPath(root, id));
	return { payload, version: dirname(payload), metadata, record: join(root, "retired", `${id}.json`) };
}

async function bindDirectories(paths: string[], device: bigint) {
	const ids = [];
	for (const path of paths) ids.push([path, (await directoryIdentity(path, device)).id]);
	return digest(ids);
}

function parents({ root, appPath }: WindowsInstallationContext, device: bigint) {
	return bindDirectories(
		[root, appPath, join(root, "retired"), join(root, "generations"), join(appPath, "versions")],
		device,
	);
}

function writeIntent(ctx: WindowsInstallationContext, record: string, intent: Intent): Promise<void> {
	// Stage on the same volume, outside the strictly enumerated retired/ directory.
	return writeDesktopJson(record, { intent, checksum: digest(intent) }, ctx.root);
}

async function readIntent(ctx: WindowsInstallationContext, id: string, device: bigint): Promise<Intent> {
	const { record } = paths(ctx, id);
	const expected = await fileIdentity(record, device);
	const parsed = recordSchema.safeParse(await readDesktopJson(record, 5 * 1024 ** 2));
	if (!parsed.success) retain();
	const { intent, checksum } = parsed.data;
	if (
		intent.selection.installId !== id ||
		digest(intent) !== checksum ||
		intent.parents !== (await parents(ctx, device)) ||
		(await fileIdentity(record, device)) !== expected
	)
		retain();
	return intent;
}

/** Called only by the activation journal owner, under exclusive selector admission.
 * Recording intent is not a claim that a generation is no longer in use. */
export async function retireWindowsGeneration(
	ctx: WindowsInstallationContext,
	selection: WindowsSelection,
): Promise<void> {
	const previous = windowsSelectionSchema.parse(selection);
	const { version, payload, metadata, record } = paths(ctx, previous.installId);
	const { device } = await directoryIdentity(ctx.root);
	if (!(await desktopPathExists(dirname(record)))) {
		await fs.mkdir(dirname(record), { mode: 0o700 });
		await syncDesktopDirectory(ctx.root);
	}
	const intent: Intent = {
		schemaVersion: 1,
		selection: previous,
		parents: await parents(ctx, device),
		directories: await bindDirectories([version, payload, metadata], device),
		authorized: null,
	};
	if (!(await desktopPathExists(record))) await writeIntent(ctx, record, intent);
	if (!isDeepStrictEqual(await readIntent(ctx, previous.installId, device), intent)) retain();
}

async function verifyGeneration(ctx: WindowsInstallationContext, selection: WindowsSelection, device: bigint) {
	const { version, payload, metadata } = paths(ctx, selection.installId);
	await bindDirectories([version, payload, metadata], device);
	if (!isDeepStrictEqual(await safeNames(version), ["app"])) retain();
	const receipt = await selectedWindowsReceipt(ctx.root, ctx.appPath, selection);
	const expected = receipt.release ? ["receipt.json", "release-manifest.json"] : ["receipt.json"];
	if (!isDeepStrictEqual((await safeNames(metadata)).sort(), expected)) retain();
	let release: DesktopReleaseManifest | undefined;
	if (receipt.release) {
		const path = join(metadata, "release-manifest.json");
		await fileIdentity(path, device);
		release = validateDesktopReleaseManifest(
			await readDesktopJson(path),
			receipt.version,
			receipt.arch,
			"windows-unsigned",
		);
		const name = desktopContainerName(receipt.version, receipt.arch, "win32");
		if (
			(await desktopFileSha256(path)) !== receipt.release.manifestSha256 ||
			release.sourceSha !== receipt.release.sourceSha ||
			receipt.release.containerName !== name ||
			release.artifacts.find((artifact) => artifact.path === name)?.sha256 !== receipt.release.containerSha256
		)
			retain();
	}
	const app = await inspectWindowsDesktopApp(payload, receipt.version, receipt.arch, release);
	if (
		app.appTreeSha256 !== receipt.appTreeSha256 ||
		app.appAsarSha256 !== receipt.appAsarSha256 ||
		app.bundle.buildId !== receipt.buildId ||
		desktopBundleDistributionMode(app.bundle) !== desktopReceiptDistributionMode(receipt) ||
		!desktopBuildsMatch(receipt.owner, app.bundle, receipt.source)
	)
		retain();
	return app.launcherSha256;
}

type PendingPresentation = { intent: WindowsActivationJournal; complete: () => Promise<void> };

async function checkSelection(
	ctx: WindowsInstallationContext,
	selected: WindowsSelection,
	pending?: PendingPresentation,
) {
	if (pending) {
		if (!isDeepStrictEqual(pending.intent.newSelector ?? pending.intent.previousSelector, selected)) retain();
		await checkIntent(ctx, pending.intent);
	} else if (await desktopPathExists(join(ctx.root, "transaction.json"))) retain();
	if (!isDeepStrictEqual(await readWindowsSelection(ctx.root), selected)) retain();
	await selectedWindowsReceipt(ctx.root, ctx.appPath, selected);
}

async function inspectRetirement(ctx: WindowsInstallationContext, id: string, device: bigint) {
	const intent = await readIntent(ctx, id, device);
	const { version, payload, metadata } = paths(ctx, id);
	if (!intent.authorized && intent.directories !== (await bindDirectories([version, payload, metadata], device)))
		retain();
	const entries = [];
	for (const path of [version, metadata]) {
		if (await desktopPathExists(path)) entries.push(...(await inventory(path, device, true)).entries);
	}
	if (intent.authorized) {
		const allowed = new Set(intent.authorized);
		if (entries.some(({ seal }) => !allowed.has(seal))) retain();
	} else {
		await verifyGeneration(ctx, intent.selection, device);
	}
	return { intent, entries };
}

// Native custody renames .pending-launch-{GUID} to .launch-{GUID} before any
// host can run. Match the exact StringFromGUID2 names; never delete markers here.
const launchGuid = z.guid().uppercase();
function generationEntry(name: string) {
	const match = /^generation-([a-f0-9-]{36})\.lock(?:\.(pending-launch|launch)-\{([^{}]+)\})?$/u.exec(name);
	if (
		!match ||
		!windowsSelectionSchema.shape.installId.safeParse(match[1]).success ||
		(match[2] && !launchGuid.safeParse(match[3]).success)
	)
		retain();
	return { id: match[1], kind: match[2] ?? "lock" };
}

async function collectOne(
	ctx: WindowsInstallationContext,
	selected: WindowsSelection,
	id: string,
	device: bigint,
	preflight: boolean,
	pending?: PendingPresentation,
) {
	if (selected.installId === id) retain();
	await checkSelection(ctx, selected, pending);
	// Exclusive generation admission must have resolved all published launch evidence.
	for (const name of await safeNames(ctx.root)) {
		if (!name.toLowerCase().startsWith(`generation-${id}.lock.`)) continue;
		if (generationEntry(name).kind !== "pending-launch") retain();
		await fileIdentity(join(ctx.root, name), device);
	}
	const { intent, entries } = await inspectRetirement(ctx, id, device);
	if (preflight) return;
	const { record } = paths(ctx, id);
	if (!intent.authorized) {
		if (!isDeepStrictEqual(await readIntent(ctx, id, device), intent)) retain();
		intent.authorized = entries.map(({ seal }) => seal);
		await writeIntent(ctx, record, intent);
	}
	await checkSelection(ctx, selected);
	if (!isDeepStrictEqual(await readIntent(ctx, id, device), intent)) retain();
	await removeInventory(entries);
	const { version, metadata } = paths(ctx, id);
	if (
		(await desktopPathExists(version)) ||
		(await desktopPathExists(metadata)) ||
		!isDeepStrictEqual(await readIntent(ctx, id, device), intent)
	)
		retain();
	await fs.unlink(record);
	await syncDesktopDirectory(dirname(record));
}

async function collect(
	ctx: WindowsInstallationContext,
	bootstrap: string,
	strict: boolean,
	pending?: PendingPresentation,
) {
	if (pending && !strict) retain();
	const { selected, retired, device } = await retirementLayout(ctx);
	if (!strict && !retired.size) return;
	if (!selected) retain();
	await checkSelection(ctx, selected, pending);
	if (strict) {
		for (const name of await safeNames(ctx.root)) {
			if (!/^generation-/iu.test(name)) continue;
			const { id, kind } = generationEntry(name);
			if (kind === "launch") {
				// Only these generations still have a native drain check ahead of them.
				if (!retired.has(id)) retain();
			} else await fileIdentity(join(ctx.root, name), device);
		}
	}
	// Full verification, independent of launch fingerprints and the previous
	// npm slot (which can legitimately have changed during an upgrade).
	await inventory(windowsPayloadPath(ctx.appPath, selected.installId), device);
	const launcher = await verifyGeneration(ctx, selected, device);
	await fileIdentity(bootstrap, device);
	if ((await assertWindowsDispatcher(bootstrap)) !== launcher) retain();
	const acquire = ctx.dependencies.acquireMutation ?? acquireDesktopMutation;
	// The native helper has a bounded number of reservations. While the selector
	// stays exclusive no new launch can enter, so probe all before uninstall and
	// reacquire each generation for its own deletion, never the selected one.
	for (const preflight of strict ? [true, false] : [false]) {
		// Only read-only verification may coexist with the exact shortcut repair
		// intent. Do not consume it until all generations have proved drainable.
		if (!preflight && pending) {
			await pending.complete();
			await checkSelection(ctx, selected);
		}
		for (const id of retired) {
			try {
				const release = await acquire(bootstrap, join(ctx.root, `generation-${id}.lock`));
				try {
					await collectOne(ctx, selected, id, device, preflight, preflight ? pending : undefined);
				} finally {
					await release();
				}
			} catch (error) {
				if (strict) throw error;
			}
		}
	}
}

/** Caller owns admission.lock throughout. Strict uninstall also owns the selected
 * generation. Ordinary reclamation never changes a successful activation outcome. */
export async function collectWindowsGenerations(
	ctx: WindowsInstallationContext,
	bootstrap: string,
	strict: boolean,
	pending?: PendingPresentation,
): Promise<void> {
	try {
		await collect(ctx, bootstrap, strict, pending);
	} catch (error) {
		if (strict) throw error;
	}
}
