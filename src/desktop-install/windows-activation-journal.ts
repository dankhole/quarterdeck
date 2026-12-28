import { lstat, rename } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { DesktopInstallationError } from "./errors.js";
import { readDesktopJson } from "./files.js";
import { desktopTransactionBootstrapName } from "./layout.js";
import { assertDesktopPrivateDirectory } from "./private-directory.js";
import {
	desktopSha256Schema,
	managedDesktopInstallationReceiptFilename,
	managedDesktopInstallationReceiptSchema,
} from "./receipt.js";
import { copyDesktopFileAtomic, desktopPathExists, syncDesktopDirectory } from "./transaction-files.js";
import { directoryIdentity } from "./windows-retirement-tree.js";
import {
	assertWindowsDispatcher,
	readWindowsSelection,
	type WindowsInstallationContext,
	windowsSelectionSchema,
} from "./windows-selection.js";

const stageId = z.uuidv4().lowercase();
const directoryId = z.string().regex(/^d:\d+:\d+:\d+$/u);
export const windowsActivationJournalSchema = z
	.strictObject({
		schemaVersion: z.literal(3),
		id: stageId,
		stage: z.string().min(1).max(4096),
		stageDirectory: directoryId,
		bootstrap: z.strictObject({ sha256: desktopSha256Schema, dev: z.number(), ino: z.number() }),
		oldReceipt: managedDesktopInstallationReceiptSchema.nullable(),
		previousSelector: windowsSelectionSchema.nullable(),
		newReceipt: managedDesktopInstallationReceiptSchema.nullable(),
		newSelector: windowsSelectionSchema.nullable(),
		publication: z.strictObject({ app: directoryId, metadata: directoryId }).nullable(),
		backup: directoryId.nullable(),
		cleanupSha256: desktopSha256Schema.nullable(),
	})
	.refine((journal) => {
		const { oldReceipt, previousSelector, newReceipt, newSelector, publication, backup, cleanupSha256 } = journal;
		const appPath = (newReceipt ?? oldReceipt)?.appPath;
		if (!appPath || journal.stage !== stagePath(appPath, journal.id)) return false;
		if (previousSelector && previousSelector.installId !== oldReceipt?.installId) return false;
		if (oldReceipt && oldReceipt.appPath !== appPath) return false;
		if (Boolean(backup) !== Boolean(oldReceipt && (!previousSelector || !newReceipt))) return false;
		if (cleanupSha256 && !backup) return false;
		if (!newReceipt) return Boolean(previousSelector && !newSelector && !publication);
		if (
			previousSelector &&
			oldReceipt?.source === "local" &&
			newReceipt.source === "release" &&
			previousSelector.dispatcherSha256 !== journal.bootstrap.sha256
		)
			return false;
		if (newReceipt.windowsLauncherSha256 && newReceipt.windowsLauncherSha256 !== journal.bootstrap.sha256)
			return false;
		return (
			publication !== null &&
			newReceipt.installId !== oldReceipt?.installId &&
			newSelector?.installId === newReceipt.installId &&
			newSelector.dispatcherSha256 === (previousSelector?.dispatcherSha256 ?? journal.bootstrap.sha256)
		);
	});

export type WindowsActivationJournal = z.infer<typeof windowsActivationJournalSchema>;

export function changed(): never {
	throw new DesktopInstallationError(
		"installation_changed",
		"The Windows installation no longer matches its recorded transaction. Keep the app, stage and installation records intact for inspection.",
	);
}

export function stagePath(appPath: string, id: string): string {
	return join(dirname(appPath), `.Quarterdeck-install-${id}`);
}

export function journalPath(ctx: WindowsInstallationContext): string {
	return join(ctx.root, "transaction.json");
}

export function selectorPath(ctx: WindowsInstallationContext): string {
	return join(ctx.root, managedDesktopInstallationReceiptFilename);
}

export function retainedHelper(stage: string): string {
	return join(stage, desktopTransactionBootstrapName("win32"));
}

export async function expectAbsent(path: string): Promise<void> {
	if (await desktopPathExists(path)) changed();
}

export async function checkDirectory(path: string, expected: string): Promise<void> {
	if ((await directoryIdentity(path)).id !== expected) changed();
}

/** Rename only a known private allocation, never an existing destination. */
export async function moveDirectory(from: string, to: string, expected: string): Promise<void> {
	await checkDirectory(from, expected);
	await directoryIdentity(dirname(to));
	await expectAbsent(to);
	await rename(from, to);
	await syncDesktopDirectory(dirname(from));
	await syncDesktopDirectory(dirname(to));
	await checkDirectory(to, expected);
}

async function helperIdentity(stage: string) {
	const path = retainedHelper(stage);
	const sha256 = await assertWindowsDispatcher(path);
	const { dev, ino } = await lstat(path);
	return { sha256, dev, ino };
}

export async function prepareIntent(ctx: WindowsInstallationContext, stage: string, source: string) {
	const id = stageId.parse(basename(stage).slice(".Quarterdeck-install-".length));
	if (stage !== stagePath(ctx.appPath, id)) changed();
	await assertDesktopPrivateDirectory(stage);
	const { id: stageDirectory, device } = await directoryIdentity(stage);
	await directoryIdentity(ctx.root, device);
	await directoryIdentity(dirname(ctx.appPath), device);
	await expectAbsent(journalPath(ctx));
	await expectAbsent(join(stage, "backup.app"));
	await expectAbsent(retainedHelper(stage));
	const sha256 = await assertWindowsDispatcher(source);
	await copyDesktopFileAtomic(source, retainedHelper(stage));
	const bootstrap = await helperIdentity(stage);
	if (bootstrap.sha256 !== sha256) changed();
	return { schemaVersion: 3 as const, id, stage, stageDirectory, bootstrap, cleanupSha256: null };
}

async function recordedIntent(ctx: WindowsInstallationContext): Promise<WindowsActivationJournal> {
	const path = journalPath(ctx);
	if ((await lstat(path)).nlink !== 1) changed();
	const parsed = windowsActivationJournalSchema.safeParse(await readDesktopJson(path));
	if (!parsed.success) return changed();
	const intent = parsed.data;
	if (
		stagePath(ctx.appPath, intent.id) !== intent.stage ||
		(intent.newReceipt ?? intent.oldReceipt)?.appPath !== ctx.appPath
	)
		changed();
	return intent;
}

export async function checkIntent(ctx: WindowsInstallationContext, intent: WindowsActivationJournal): Promise<void> {
	if (!isDeepStrictEqual(await recordedIntent(ctx), intent)) changed();
	await checkDirectory(intent.stage, intent.stageDirectory);
	if (!isDeepStrictEqual(await helperIdentity(intent.stage), intent.bootstrap)) changed();
}

export async function readIntent(ctx: WindowsInstallationContext): Promise<WindowsActivationJournal> {
	const intent = await recordedIntent(ctx);
	await assertDesktopPrivateDirectory(intent.stage);
	await checkIntent(ctx, intent);
	return intent;
}

/** Only the selector commits. In particular a published directory is never a vote for promotion. */
export async function committed(ctx: WindowsInstallationContext, intent: WindowsActivationJournal): Promise<boolean> {
	const selection = await readWindowsSelection(ctx.root);
	const current =
		selection ?? ((await desktopPathExists(selectorPath(ctx))) ? await readDesktopJson(selectorPath(ctx)) : null);
	if (isDeepStrictEqual(current, intent.newSelector)) return true;
	if (isDeepStrictEqual(current, intent.previousSelector ?? intent.oldReceipt)) return false;
	return changed();
}
