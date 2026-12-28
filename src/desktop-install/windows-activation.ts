import { randomUUID } from "node:crypto";
import { lstat, mkdir, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { DesktopInstallationError } from "./errors.js";
import { desktopAppTreeSha256 } from "./files.js";
import { desktopBootstrapPath } from "./layout.js";
import { validateDesktopInstallationOwner } from "./owner.js";
import { type ManagedDesktopInstallationReceipt, managedDesktopInstallationReceiptSchema } from "./receipt.js";
import {
	assertDesktopStageRemovable,
	desktopStageLimitReached,
	removeDesktopStage,
	writeDesktopStageOwner,
} from "./staging.js";
import { desktopPathExists, syncDesktopDirectory, writeDesktopJson } from "./transaction-files.js";
import {
	publicationPath,
	removeBackup,
	sealBackup,
	stageGeneration,
	verifyGeneration,
	verifyPrevious,
} from "./windows-activation-files.js";
import {
	changed,
	checkDirectory,
	checkIntent,
	committed,
	expectAbsent,
	journalPath,
	moveDirectory,
	prepareIntent,
	readIntent,
	retainedHelper,
	selectorPath,
	stagePath,
	type WindowsActivationJournal,
	windowsActivationJournalSchema,
} from "./windows-activation-journal.js";
import type { prepareWindowsDesktopInstallation } from "./windows-prepare.js";
import { retireWindowsGeneration } from "./windows-retirement.js";
import { directoryIdentity } from "./windows-retirement-tree.js";
import {
	assertWindowsActivationDispatchers,
	selectedWindowsReceipt,
	type WindowsInstallationContext,
	type WindowsSelection,
	windowsPayloadPath,
	windowsReceiptPath,
} from "./windows-selection.js";

export { windowsActivationJournalSchema } from "./windows-activation-journal.js";

type Recovery = "repair" | "uninstall";
export type CompleteWindowsRecovery = () => Promise<void>;

interface RecoveryResult {
	/** Set only if this attempt actually reinstalled the shortcut for that selector. */
	presented?: WindowsSelection;
	complete?: CompleteWindowsRecovery;
}

function publicationPaths(ctx: WindowsInstallationContext, intent: WindowsActivationJournal) {
	if (!intent.newReceipt) return changed();
	const id = intent.newReceipt.installId;
	const upgrade = Boolean(intent.previousSelector);
	const stagedRoot = join(intent.stage, "public");
	return {
		stagedRoot,
		stagedApp: publicationPath(stagedRoot, id, upgrade),
		app: publicationPath(ctx.appPath, id, upgrade),
		stagedMetadata: dirname(windowsReceiptPath(intent.stage, id)),
		metadata: dirname(windowsReceiptPath(ctx.root, id)),
	};
}

async function clearIntent(ctx: WindowsInstallationContext, intent: WindowsActivationJournal): Promise<void> {
	await checkIntent(ctx, intent);
	const directory = await lstat(intent.stage, { bigint: true });
	await assertDesktopStageRemovable(intent.stage, directory);
	// The verified admission helper must outlive the transaction. Only a reapable private stage remains.
	await unlink(journalPath(ctx));
	await syncDesktopDirectory(ctx.root);
	try {
		await removeDesktopStage(intent.stage, directory);
	} catch {
		// Admission can reap the orphan later. The journal is already durably gone.
	}
}

async function checkPredecessor(ctx: WindowsInstallationContext, intent: WindowsActivationJournal): Promise<void> {
	if (await committed(ctx, intent)) changed();
	if (intent.previousSelector && intent.newReceipt) {
		const receipt = await selectedWindowsReceipt(ctx.root, ctx.appPath, intent.previousSelector);
		if (!isDeepStrictEqual(receipt, intent.oldReceipt)) changed();
	}
}

/** Undo only the recorded, never-selected publication. A migration can be interrupted between
 * either rename; restore the legacy root only after vacating the exact new allocation. */
async function rollback(
	ctx: WindowsInstallationContext,
	intent: WindowsActivationJournal,
	recovery?: Recovery,
): Promise<RecoveryResult> {
	const { stage, oldReceipt, newReceipt, newSelector, publication, backup } = intent;
	await checkPredecessor(ctx, intent);
	const saved = join(stage, "backup.app");
	const backedUp = await desktopPathExists(saved);
	if (backedUp && !backup) changed();
	if (backup) await verifyPrevious(ctx, intent, backedUp ? saved : ctx.appPath);
	if (newReceipt && newSelector && publication) {
		const p = publicationPaths(ctx, intent);
		const appStaged = await desktopPathExists(p.stagedApp);
		const metadataStaged = await desktopPathExists(p.stagedMetadata);
		if (appStaged && (!backup || backedUp)) await expectAbsent(p.app);
		if (metadataStaged) await expectAbsent(p.metadata);
		await checkDirectory(appStaged ? p.stagedApp : p.app, publication.app);
		await checkDirectory(metadataStaged ? p.stagedMetadata : p.metadata, publication.metadata);
		await verifyGeneration(
			metadataStaged ? stage : ctx.root,
			appStaged ? p.stagedRoot : ctx.appPath,
			newReceipt,
			newSelector,
			!intent.previousSelector,
		);
		if (!metadataStaged) await moveDirectory(p.metadata, p.stagedMetadata, publication.metadata);
		if (!appStaged) await moveDirectory(p.app, p.stagedApp, publication.app);
	}
	if (backup && backedUp) await moveDirectory(saved, ctx.appPath, backup);
	let presented: WindowsSelection | undefined;
	if (oldReceipt && !newReceipt) {
		if (recovery === "uninstall") {
			await checkPredecessor(ctx, intent);
			await checkIntent(ctx, intent);
			return {
				complete: async () => {
					await checkPredecessor(ctx, intent);
					await verifyPrevious(ctx, intent, ctx.appPath);
					await clearIntent(ctx, intent);
				},
			};
		}
		if (ctx.dependencies.presentation) {
			await ctx.dependencies.presentation.install(ctx.appPath);
			presented = intent.previousSelector ?? undefined;
		}
	}
	await checkPredecessor(ctx, intent);
	await clearIntent(ctx, intent);
	return { presented };
}

async function verifyPublication(ctx: WindowsInstallationContext, intent: WindowsActivationJournal): Promise<void> {
	const { publication, newReceipt, newSelector, previousSelector } = intent;
	if (!publication || !newReceipt || !newSelector) return changed();
	const p = publicationPaths(ctx, intent);
	await expectAbsent(p.stagedApp);
	await expectAbsent(p.stagedMetadata);
	await checkDirectory(p.app, publication.app);
	await checkDirectory(p.metadata, publication.metadata);
	await verifyGeneration(ctx.root, ctx.appPath, newReceipt, newSelector, !previousSelector);
}

async function finish(
	ctx: WindowsInstallationContext,
	intent: WindowsActivationJournal,
	recovery?: Recovery,
): Promise<RecoveryResult> {
	const { newReceipt, previousSelector, backup, stage } = intent;
	let presented: WindowsSelection | undefined;
	if (!(await committed(ctx, intent))) changed();
	if (!backup) await expectAbsent(join(stage, "backup.app"));
	if (newReceipt) {
		if (recovery) await verifyPublication(ctx, intent);
		if (recovery === "repair")
			await assertWindowsActivationDispatchers(
				ctx.appPath,
				join(windowsPayloadPath(ctx.appPath, newReceipt.installId), "Quarterdeck.exe"),
				intent.bootstrap.sha256,
				previousSelector,
				"recover",
			);
		if (previousSelector) await retireWindowsGeneration(ctx, previousSelector);
		// Admitted removal need not replace an unrelated shortcut before removing our own.
		if (recovery !== "uninstall" && ctx.dependencies.presentation) {
			await ctx.dependencies.presentation.install(ctx.appPath);
			presented = intent.newSelector ?? undefined;
		}
	} else {
		await expectAbsent(ctx.appPath);
		if (recovery) await ctx.dependencies.presentation?.uninstall(retainedHelper(stage));
	}
	if (!recovery) {
		await ctx.dependencies.checkpoint?.("receipt_committed");
		if (backup) await ctx.dependencies.checkpoint?.("cleanup_authorized");
	}
	if (!(await committed(ctx, intent))) changed();
	if (backup) {
		await checkIntent(ctx, intent);
		await removeBackup(ctx, intent);
	}
	if (newReceipt && recovery === "uninstall") {
		await checkIntent(ctx, intent);
		return {
			complete: async () => {
				if (!(await committed(ctx, intent))) changed();
				await verifyPublication(ctx, intent);
				await clearIntent(ctx, intent);
			},
		};
	}
	await clearIntent(ctx, intent);
	return { presented };
}

async function publish(ctx: WindowsInstallationContext, intent: WindowsActivationJournal): Promise<void> {
	const { newReceipt, newSelector, publication } = intent;
	if (!newReceipt || !newSelector || !publication) return changed();
	const p = publicationPaths(ctx, intent);
	await moveDirectory(p.stagedApp, p.app, publication.app);
	await ctx.dependencies.checkpoint?.("promoted");
	await mkdir(dirname(p.metadata), { recursive: true, mode: 0o700 });
	await moveDirectory(p.stagedMetadata, p.metadata, publication.metadata);
	await ctx.dependencies.checkpoint?.("metadata_written");
	await verifyPublication(ctx, intent);
	await checkIntent(ctx, intent);
	await checkPredecessor(ctx, intent);
	await validateDesktopInstallationOwner(newReceipt.owner);
	await writeDesktopJson(selectorPath(ctx), newSelector);
}

/** Caller holds admission.lock, plus the selected generation lock for removal. Neither
 * a thrown rename nor an interrupted directory sync tells us which selector survived. */
async function transact(ctx: WindowsInstallationContext, intent: WindowsActivationJournal): Promise<void> {
	await checkPredecessor(ctx, intent);
	if (intent.backup) await verifyPrevious(ctx, intent, ctx.appPath);
	if (intent.newReceipt) {
		const p = publicationPaths(ctx, intent);
		if (!intent.backup) await expectAbsent(p.app);
		await expectAbsent(p.metadata);
	}
	await expectAbsent(journalPath(ctx));
	try {
		await writeDesktopJson(journalPath(ctx), intent);
		if (!intent.newReceipt) await ctx.dependencies.presentation?.uninstall(retainedHelper(intent.stage));
		if (intent.backup) {
			await moveDirectory(ctx.appPath, join(intent.stage, "backup.app"), intent.backup);
			const cleanupSha256 = await sealBackup(ctx, intent);
			await checkIntent(ctx, intent);
			await writeDesktopJson(journalPath(ctx), { ...intent, cleanupSha256 });
			intent.cleanupSha256 = cleanupSha256;
		}
		await ctx.dependencies.checkpoint?.("backed_up");
		if (intent.newReceipt) await publish(ctx, intent);
		else {
			await checkIntent(ctx, intent);
			await checkPredecessor(ctx, intent);
			await unlink(selectorPath(ctx));
			await syncDesktopDirectory(ctx.root);
		}
	} catch (error) {
		try {
			const pending = await readIntent(ctx);
			if (isDeepStrictEqual(pending, intent) && !(await committed(ctx, pending))) await rollback(ctx, pending);
		} catch {
			// Preserve the original error and every remaining recovery candidate on ambiguity.
		}
		throw error;
	}
	await finish(ctx, intent);
}

export async function activateWindowsGeneration(
	ctx: WindowsInstallationContext,
	stage: string,
	prepared: Awaited<ReturnType<typeof prepareWindowsDesktopInstallation>>,
	previous: ManagedDesktopInstallationReceipt | null,
	previousSelector: WindowsSelection | null,
): Promise<{ selection: WindowsSelection; cleanupPending: boolean }> {
	if (
		prepared.stagedApp !== join(stage, "Quarterdeck.app") ||
		prepared.bootstrap !== desktopBootstrapPath(prepared.stagedApp, "win32")
	)
		changed();
	// Optional in-memory fields whose value is undefined do not exist in the sealed JSON receipt.
	const newReceipt = managedDesktopInstallationReceiptSchema.parse(JSON.parse(JSON.stringify(prepared.receipt)));
	if (newReceipt.appPath !== ctx.appPath) changed();
	const base = await prepareIntent(ctx, stage, prepared.bootstrap);
	await assertWindowsActivationDispatchers(
		ctx.appPath,
		join(prepared.stagedApp, "Quarterdeck.exe"),
		base.bootstrap.sha256,
		previousSelector,
		"activate",
	);
	if (
		newReceipt.windowsLauncherSha256
			? newReceipt.windowsLauncherSha256 !== base.bootstrap.sha256
			: (await desktopAppTreeSha256(prepared.stagedApp, "win32")) !== newReceipt.appTreeSha256
	)
		changed();
	const candidate = await stageGeneration(ctx, stage, newReceipt, previousSelector);
	if (candidate.newSelector.dispatcherSha256 !== (previousSelector?.dispatcherSha256 ?? base.bootstrap.sha256))
		changed();
	const intent = windowsActivationJournalSchema.parse({
		...base,
		...candidate,
		oldReceipt: previous,
		previousSelector,
		newReceipt,
		backup: previous && !previousSelector ? (await directoryIdentity(ctx.appPath)).id : null,
	});
	try {
		await transact(ctx, intent);
	} catch (error) {
		// Only this exact committed publication can turn an error into deferred
		// cleanup. A surviving install ID alone proves neither identity nor recovery.
		if (!(await desktopPathExists(journalPath(ctx))) || !(await committed(ctx, intent))) throw error;
		await checkIntent(ctx, intent);
		await verifyPublication(ctx, intent);
		return { selection: candidate.newSelector, cleanupPending: true };
	}
	return { selection: candidate.newSelector, cleanupPending: false };
}

/** When uninstall skips shortcut repair, keep the journal and its private stage
 * until strict removal preflight succeeds. Call `complete` only then, under the
 * same selector admission. A refusal leaves ordinary repair resumable. */
export async function recoverWindowsActivation(
	ctx: WindowsInstallationContext,
	intent: WindowsActivationJournal,
	recovery: Recovery,
): Promise<RecoveryResult> {
	// Use the caller's owner-checked intent even after waiting on generation admission.
	await checkIntent(ctx, intent);
	if (await committed(ctx, intent)) return finish(ctx, intent, recovery);
	return rollback(ctx, intent, recovery);
}

export async function uninstallWindowsGeneration(
	ctx: WindowsInstallationContext,
	receipt: ManagedDesktopInstallationReceipt,
	selection: WindowsSelection,
): Promise<void> {
	if (
		receipt.appPath !== ctx.appPath ||
		!isDeepStrictEqual(await selectedWindowsReceipt(ctx.root, ctx.appPath, selection), receipt)
	)
		changed();
	if (await desktopStageLimitReached(ctx.appPath)) {
		throw new DesktopInstallationError(
			"incomplete_installation",
			"Four private installer stages remain. Resolve interrupted staging before removal.",
		);
	}
	const id = randomUUID();
	const stage = stagePath(ctx.appPath, id);
	const allocation = join(ctx.root, `.allocate-${id}`);
	await mkdir(allocation, { mode: 0o700 });
	const directory = await lstat(allocation, { bigint: true });
	try {
		await writeDesktopStageOwner(allocation, id, ctx.appPath, receipt.owner, ctx.dependencies.stageIdentity);
		await moveDirectory(allocation, stage, (await directoryIdentity(allocation)).id);
		const helper = desktopBootstrapPath(windowsPayloadPath(ctx.appPath, selection.installId), "win32");
		const intent = windowsActivationJournalSchema.parse({
			...(await prepareIntent(ctx, stage, helper)),
			oldReceipt: receipt,
			previousSelector: selection,
			newReceipt: null,
			newSelector: null,
			publication: null,
			backup: (await directoryIdentity(ctx.appPath)).id,
		});
		await transact(ctx, intent);
	} catch (error) {
		if (await desktopPathExists(allocation)) await removeDesktopStage(allocation, directory);
		if (!(await desktopPathExists(journalPath(ctx))) && (await desktopPathExists(stage)))
			await removeDesktopStage(stage, directory);
		throw error;
	}
}
