import { lstat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { DesktopInstallationOwner } from "../shared/desktop-installation-contract.js";
import { DesktopInstallationError } from "./errors.js";
import { desktopFileSha256, readDesktopJson } from "./files.js";
import { desktopTransactionBootstrapName } from "./layout.js";
import { sameDesktopOwner } from "./owner.js";
import { validateDesktopDirectoryAncestors } from "./path-safety.js";
import { assertDesktopPrivateDirectory } from "./private-directory.js";
import { desktopSha256Schema, managedDesktopInstallationReceiptSchema } from "./receipt.js";
import { desktopPathExists } from "./transaction-files.js";
import type { DesktopInstallationContext } from "./types.js";
import { readIntent, type WindowsActivationJournal } from "./windows-activation-journal.js";
import { readMissingWindowsIntent, type WindowsMissingInstallationJournal } from "./windows-missing-installation.js";

// Early schema-1 cleanups recorded only the directory. They must prove the full tree again
// before upgrading to a sealed inventory; a partial unsealed tree is never deletion authority.
const cleanupDirectory = z.strictObject({
	dev: z.number(),
	ino: z.number(),
	inventorySha256: desktopSha256Schema.optional(),
});
const journalSchema = z.strictObject({
	schemaVersion: z.literal(1),
	id: z.uuid(),
	stage: z.string(),
	oldReceipt: managedDesktopInstallationReceiptSchema.nullable(),
	oldAppPresent: z.boolean().optional(),
	newReceipt: managedDesktopInstallationReceiptSchema.nullable(),
	cleanupBackup: cleanupDirectory.nullable().optional(),
	cleanupStaged: cleanupDirectory.nullable().optional(),
	windowsCleanup: z
		.strictObject({
			cleanupBackup: z
				.string()
				.regex(/^[a-f0-9]{64}$/u)
				.optional(),
			cleanupStaged: z
				.string()
				.regex(/^[a-f0-9]{64}$/u)
				.optional(),
		})
		.optional(),
	bootstrap: z
		.strictObject({ sha256: z.string().regex(/^[a-f0-9]{64}$/u), dev: z.number(), ino: z.number() })
		.optional(),
});
export type InPlaceJournal = z.infer<typeof journalSchema>;
export type PendingJournal = InPlaceJournal | WindowsActivationJournal | WindowsMissingInstallationJournal;

export function assertJournalOwner(
	journal: PendingJournal,
	owner: DesktopInstallationOwner,
	replaceOwner?: boolean,
): void {
	const pendingOwner = journal.newReceipt?.owner ?? journal.oldReceipt?.owner;
	if (!pendingOwner || (!sameDesktopOwner(pendingOwner, owner) && !replaceOwner))
		throw new DesktopInstallationError(
			"owner_conflict",
			"Another npm prefix owns the interrupted installation. Use desktop install --replace-owner to transfer it explicitly.",
		);
}

export async function readJournal(ctx: DesktopInstallationContext): Promise<PendingJournal | null> {
	const { root, appPath, journalPath } = ctx;
	const windows = ctx.dependencies.platform === "win32";
	await validateDesktopDirectoryAncestors(root);
	if (!(await desktopPathExists(journalPath))) return null;
	const value = await readDesktopJson(journalPath);
	if (windows && typeof value === "object" && value !== null && "schemaVersion" in value && value.schemaVersion === 4)
		return readMissingWindowsIntent(ctx);
	const parsed = journalSchema.safeParse(value);
	// Verify the entire intent, stage identity and retained image before executing
	// a recovery helper, then repeat under exclusive admission.
	if (windows && !parsed.success) return readIntent(ctx);
	if (
		!parsed.success ||
		(!parsed.data.oldReceipt && !parsed.data.newReceipt) ||
		parsed.data.stage !== join(dirname(appPath), `.Quarterdeck-install-${parsed.data.id}`) ||
		[parsed.data.oldReceipt, parsed.data.newReceipt].some((receipt) => receipt && receipt.appPath !== appPath)
	)
		throw new DesktopInstallationError(
			"incomplete_installation",
			"The pending installation journal cannot be verified. No files were changed.",
		);
	await validateDesktopDirectoryAncestors(parsed.data.stage);
	const stage = await lstat(parsed.data.stage);
	if (!stage.isDirectory() || stage.isSymbolicLink())
		throw new DesktopInstallationError(
			"incomplete_installation",
			"The pending installation stage is not a real private directory. No files were changed.",
		);
	await assertDesktopPrivateDirectory(parsed.data.stage);
	return parsed.data;
}

export async function journalBootstrap(
	{ dependencies }: DesktopInstallationContext,
	journal: PendingJournal,
): Promise<string> {
	const path = join(journal.stage, desktopTransactionBootstrapName(dependencies.platform));
	await assertDesktopPrivateDirectory(journal.stage);
	const directory = await lstat(journal.stage);
	const info = await lstat(path);
	if (
		!journal.bootstrap ||
		!directory.isDirectory() ||
		directory.isSymbolicLink() ||
		!info.isFile() ||
		info.isSymbolicLink() ||
		info.dev !== journal.bootstrap.dev ||
		info.ino !== journal.bootstrap.ino ||
		(await desktopFileSha256(path)) !== journal.bootstrap.sha256
	)
		throw new DesktopInstallationError(
			"incomplete_installation",
			"The interrupted transaction's native admission helper cannot be verified. Retry desktop install with a matching --from app.",
		);
	return path;
}
