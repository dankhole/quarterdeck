import { chmod, lstat, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { DesktopInstallationOwner } from "../shared/desktop-installation-contract.js";
import { DesktopInstallationError } from "./errors.js";
import { desktopFileSha256, readDesktopJson } from "./files.js";
import {
	installationResult,
	matchesDesktopTree,
	readInPlaceReceipt,
	verifyRetainedManifest,
} from "./installation-inspection.js";
import { type InPlaceJournal, journalBootstrap } from "./installation-journal.js";
import { desktopBootstrapPath, desktopTransactionBootstrapName } from "./layout.js";
import { macBundleInventory, removeMacBundleInventory } from "./macos-cleanup.js";
import { sameDesktopOwner, validateDesktopInstallationOwner } from "./owner.js";
import type { prepareDesktopInstallation } from "./prepare.js";
import type { ManagedDesktopInstallationReceipt } from "./receipt.js";
import { assertDesktopStageRemovable, type DesktopStageDirectory, removeDesktopStage } from "./staging.js";
import {
	copyDesktopFileAtomic,
	desktopPathExists,
	syncDesktopDirectory,
	writeDesktopJson,
} from "./transaction-files.js";
import type { DesktopInstallationContext, EnsureDesktopInstallationOptions } from "./types.js";
import { directoryIdentity, inventory, removeInventory } from "./windows-retirement-tree.js";

interface Allocation {
	id: string;
	stage: string;
	directory: DesktopStageDirectory;
}

/** Schema 1 is the live macOS transaction and the recovery/removal path for
 * pre-selector Windows installations. New Windows installs never promote in place. */
export function createInPlaceTransactions(ctx: DesktopInstallationContext) {
	const { root, appPath, receiptPath, journalPath, dependencies } = ctx;
	async function removeAuthorized(
		journal: InPlaceJournal,
		path: string,
		receipt: ManagedDesktopInstallationReceipt,
		field: "cleanupBackup" | "cleanupStaged",
	): Promise<void> {
		if (!(await desktopPathExists(path))) return;
		const info = await lstat(path);
		const authorization = journal[field];
		if (!info.isDirectory() || (authorization && (authorization.dev !== info.dev || authorization.ino !== info.ino)))
			throw new DesktopInstallationError(
				"installation_changed",
				"The backup directory changed during cleanup; it was retained.",
			);
		const windows = dependencies.platform === "win32";
		const entries = windows
			? (await inventory(path, (await directoryIdentity(journal.stage)).device, true)).entries
			: await macBundleInventory(path);
		const record = join(journal.stage, `${field}.json`);
		const seal = windows ? journal.windowsCleanup?.[field] : authorization?.inventorySha256;
		if (seal) {
			const allowed = new Set(z.array(z.string()).parse(await readDesktopJson(record, 8 * 1024 ** 2)));
			if ((await desktopFileSha256(record)) !== seal || entries.some((entry) => !allowed.has(entry.seal)))
				throw new DesktopInstallationError(
					"installation_changed",
					"App contents changed during cleanup; the remaining files were retained.",
				);
		} else {
			// A legacy directory ID alone cannot authorize deletion of a partial tree.
			if (!(await matchesDesktopTree(ctx, path, receipt)))
				throw new DesktopInstallationError(
					"installation_changed",
					"The backup is incomplete or changed. Keep it for inspection.",
				);
			await writeDesktopJson(
				record,
				entries.map((entry) => entry.seal),
			);
			const inventorySha256 = await desktopFileSha256(record);
			if (windows) journal.windowsCleanup = { ...journal.windowsCleanup, [field]: inventorySha256 };
			else journal[field] = { dev: info.dev, ino: info.ino, inventorySha256 };
			await writeDesktopJson(journalPath, journal);
			await dependencies.checkpoint?.("cleanup_authorized");
		}
		if (windows) await removeInventory(entries);
		else await removeMacBundleInventory(entries);
	}
	async function storeBootstrap(stage: string, source: string): Promise<NonNullable<InPlaceJournal["bootstrap"]>> {
		const path = join(stage, desktopTransactionBootstrapName(dependencies.platform));
		await copyDesktopFileAtomic(source, path);
		await chmod(path, 0o700);
		const info = await lstat(path);
		return { sha256: await desktopFileSha256(path), dev: info.dev, ino: info.ino };
	}

	async function restoreManifest(receipt: ManagedDesktopInstallationReceipt, candidate: string): Promise<void> {
		const retained = join(root, "release-manifest.json");
		if (!receipt.release) {
			await rm(retained, { force: true });
			await syncDesktopDirectory(root);
			return;
		}
		if (await desktopPathExists(candidate)) {
			await verifyRetainedManifest(candidate, receipt);
			await copyDesktopFileAtomic(candidate, retained);
		} else {
			await verifyRetainedManifest(retained, receipt);
		}
	}

	async function cleanup(journal: InPlaceJournal, directory: DesktopStageDirectory): Promise<void> {
		if (journal.oldReceipt)
			await removeAuthorized(journal, join(journal.stage, "backup.app"), journal.oldReceipt, "cleanupBackup");
		if (journal.newReceipt)
			await removeAuthorized(journal, join(journal.stage, "Quarterdeck.app"), journal.newReceipt, "cleanupStaged");
		await assertDesktopStageRemovable(journal.stage, directory);
		if (await desktopPathExists(join(journal.stage, "Quarterdeck.app")))
			throw new DesktopInstallationError("installation_changed", "An unexpected staged app was retained.");
		// Keep the verified helper available until the journal is durably gone. An orphan stage is reapable.
		await rm(journalPath, { force: true });
		await syncDesktopDirectory(root);
		await removeDesktopStage(journal.stage, directory);
	}

	async function readTransactionReceipt(journal: InPlaceJournal) {
		const current = await readInPlaceReceipt(ctx);
		if (current && !isDeepStrictEqual(current, journal.oldReceipt) && !isDeepStrictEqual(current, journal.newReceipt))
			throw new DesktopInstallationError(
				"installation_changed",
				"The installed receipt does not belong to the pending transaction. Recovery retained both records.",
			);
		return current;
	}

	async function canAdoptPromotion(interrupted: DesktopInstallationOwner, caller: DesktopInstallationOwner) {
		try {
			await validateDesktopInstallationOwner(interrupted);
			return true;
		} catch (error) {
			// Only a different, admitted CLI can supersede an interrupted build. A failed
			// identity probe for the caller itself is not authority to remove anything.
			if (
				error instanceof DesktopInstallationError &&
				error.code === "installation_changed" &&
				!isDeepStrictEqual(interrupted, caller)
			)
				return false;
			throw error;
		}
	}

	async function recover(
		journal: InPlaceJournal,
		owner: DesktopInstallationOwner,
		replaceOwner: boolean | undefined,
		uninstall: boolean,
	) {
		const directory = await lstat(journal.stage, { bigint: true });
		const current = await readTransactionReceipt(journal);
		const backup = join(journal.stage, "backup.app");
		const staged = await desktopPathExists(join(journal.stage, "Quarterdeck.app"));
		if (
			((!journal.oldReceipt || journal.oldAppPresent === false) && (await desktopPathExists(backup))) ||
			(!journal.newReceipt && staged)
		)
			throw new DesktopInstallationError(
				"installation_changed",
				"The pending transaction contains an unrecognized app. Recovery retained the stage.",
			);
		if (!journal.newReceipt && !(await desktopPathExists(appPath)) && !current) {
			// Receipt removal commits uninstall. Its cleanup may have removed any amount of the backup.
			await rm(join(root, "release-manifest.json"), { force: true });
		} else if (
			!staged &&
			!journal.cleanupStaged &&
			!journal.windowsCleanup?.cleanupStaged &&
			journal.newReceipt &&
			(await matchesDesktopTree(ctx, appPath, journal.newReceipt))
		) {
			// Promotion consumes the stage by rename. A byte-identical reinstall can otherwise
			// publish a new receipt and ownership before the old app was ever moved.
			const committed = isDeepStrictEqual(current, journal.newReceipt);
			if (
				!committed &&
				dependencies.platform === "darwin" &&
				!(await canAdoptPromotion(journal.newReceipt.owner, owner))
			) {
				// A fresh link may already have replaced the CLI. Withdraw only an unpublished
				// promotion; a committed pair still owns its cleanup even after npm advances.
				await rollback(journal, true, current);
			} else {
				await restoreManifest(journal.newReceipt, join(journal.stage, "release-manifest.json"));
				if (!committed) await writeDesktopJson(receiptPath, journal.newReceipt);
			}
		} else if (journal.oldReceipt && (await matchesDesktopTree(ctx, appPath, journal.oldReceipt))) {
			await restoreManifest(journal.oldReceipt, join(journal.stage, "previous-release-manifest.json"));
			await writeDesktopJson(receiptPath, journal.oldReceipt);
		} else if (
			!(await desktopPathExists(appPath)) &&
			journal.oldReceipt &&
			(await matchesDesktopTree(ctx, backup, journal.oldReceipt))
		) {
			// An uninstall commits only once its receipt has been durably removed.
			if (journal.newReceipt || (await desktopPathExists(receiptPath))) {
				await rename(backup, appPath);
				await syncDesktopDirectory(dirname(appPath));
				await writeDesktopJson(receiptPath, journal.oldReceipt);
				await restoreManifest(journal.oldReceipt, join(journal.stage, "previous-release-manifest.json"));
			}
		} else if (!(await desktopPathExists(appPath)) && journal.oldReceipt && journal.oldAppPresent === false) {
			await restoreManifest(journal.oldReceipt, join(journal.stage, "previous-release-manifest.json"));
			await writeDesktopJson(receiptPath, journal.oldReceipt);
		} else if (!(await desktopPathExists(appPath)) && !journal.oldReceipt) {
			await rm(receiptPath, { force: true });
		} else
			throw new DesktopInstallationError(
				"incomplete_installation",
				"The interrupted installation contains an unrecognized app. Recovery retained every candidate; repair or inspect it before retrying.",
			);
		const restored = (await desktopPathExists(appPath)) ? await readInPlaceReceipt(ctx) : null;
		if (restored) {
			// An unrelated link may have prevented publication. An admitted uninstall can remove
			// only our own link without first requiring that we can publish over the unrelated one.
			if (!uninstall || (!replaceOwner && !sameDesktopOwner(owner, restored.owner)))
				await dependencies.presentation?.install(appPath);
		} else await dependencies.presentation?.uninstall(await journalBootstrap(ctx, journal));
		await cleanup(journal, directory);
		return { installId: restored?.installId };
	}

	async function preservePreviousManifest(stage: string, receipt: ManagedDesktopInstallationReceipt | null) {
		if (!receipt?.release) return;
		const retained = join(root, "release-manifest.json");
		await verifyRetainedManifest(retained, receipt);
		await copyDesktopFileAtomic(retained, join(stage, "previous-release-manifest.json"));
	}

	/** Both live rollback and crash recovery must prove the previous layout before
	 * withdrawing a promotion. Only a completed rollback may proceed to cleanup. */
	async function rollback(
		journal: InPlaceJournal,
		promoted: boolean,
		expectedReceipt?: ManagedDesktopInstallationReceipt | null,
	) {
		const { stage, oldReceipt, newReceipt } = journal;
		const oldAppPresent = journal.oldAppPresent ?? Boolean(oldReceipt);
		const backup = join(stage, "backup.app");
		const hasBackup = await desktopPathExists(backup);
		const changed = new DesktopInstallationError(
			"installation_changed",
			"The previous installation cannot be restored safely. Recovery retained the transaction.",
		);
		const current = await readTransactionReceipt(journal);
		// An authorized backup cleanup is post-commit evidence, even if the receipt went missing.
		if (journal.cleanupBackup || journal.windowsCleanup?.cleanupBackup) throw changed;
		if (expectedReceipt !== undefined && !isDeepStrictEqual(current, expectedReceipt)) throw changed;
		if (hasBackup && (!oldAppPresent || !(await matchesDesktopTree(ctx, backup, oldReceipt)))) throw changed;
		if (promoted) {
			const staged = join(stage, "Quarterdeck.app");
			if (
				hasBackup !== oldAppPresent ||
				(await desktopPathExists(staged)) ||
				!(await matchesDesktopTree(ctx, appPath, newReceipt))
			)
				throw changed;
			const retained = join(root, "release-manifest.json");
			const previous = join(stage, "previous-release-manifest.json");
			if (await desktopPathExists(retained)) {
				await readDesktopJson(retained);
				const digest = await desktopFileSha256(retained);
				if (digest !== oldReceipt?.release?.manifestSha256 && digest !== newReceipt?.release?.manifestSha256)
					throw changed;
			}
			if (oldReceipt?.release)
				await verifyRetainedManifest((await desktopPathExists(previous)) ? previous : retained, oldReceipt);
			await rename(appPath, staged);
		}
		if (hasBackup) {
			if (await desktopPathExists(appPath)) throw changed;
			await rename(backup, appPath);
		} else if (
			oldAppPresent ? !(await matchesDesktopTree(ctx, appPath, oldReceipt)) : await desktopPathExists(appPath)
		)
			throw changed;
		await syncDesktopDirectory(dirname(appPath));
		if (oldReceipt) {
			await restoreManifest(oldReceipt, join(stage, "previous-release-manifest.json"));
			await writeDesktopJson(receiptPath, oldReceipt);
		} else {
			await rm(receiptPath, { force: true });
			await rm(join(root, "release-manifest.json"), { force: true });
		}
	}

	async function install(
		{ id, stage, directory }: Allocation,
		prepared: Awaited<ReturnType<typeof prepareDesktopInstallation>>,
		oldReceipt: ManagedDesktopInstallationReceipt | null,
		oldAppPresent: boolean,
		options: EnsureDesktopInstallationOptions,
	) {
		// Preparation ran before exclusive admission. Do not disturb the old app or retain
		// an admission helper from a candidate that changed while waiting for the lock.
		if (!(await matchesDesktopTree(ctx, prepared.stagedApp, prepared.receipt)))
			throw new DesktopInstallationError("installation_changed", "The staged app changed before promotion.");
		const journal: InPlaceJournal = {
			schemaVersion: 1,
			id,
			stage,
			oldReceipt,
			oldAppPresent,
			newReceipt: prepared.receipt,
			bootstrap: await storeBootstrap(stage, prepared.bootstrap),
		};
		await preservePreviousManifest(stage, oldReceipt);
		let promoted = false;
		try {
			// Publication may rename the journal successfully before its directory sync fails.
			// From this point, rollback owns the stage even if publication rejects.
			await writeDesktopJson(journalPath, journal);
			if (oldReceipt && oldAppPresent) await rename(appPath, join(stage, "backup.app"));
			await syncDesktopDirectory(dirname(appPath));
			await dependencies.checkpoint?.("backed_up");
			await rename(prepared.stagedApp, appPath);
			promoted = true;
			await syncDesktopDirectory(dirname(appPath));
			await dependencies.checkpoint?.("promoted");
			await restoreManifest(prepared.receipt, join(stage, "release-manifest.json"));
			await dependencies.checkpoint?.("metadata_written");
			if (!(await matchesDesktopTree(ctx, appPath, prepared.receipt)))
				throw new DesktopInstallationError("installation_changed", "The promoted app changed before commit.");
			if (prepared.receipt.release)
				await verifyRetainedManifest(join(root, "release-manifest.json"), prepared.receipt);
			if (!isDeepStrictEqual(await readInPlaceReceipt(ctx), oldReceipt))
				throw new DesktopInstallationError("installation_changed", "The installed receipt changed before commit.");
			await validateDesktopInstallationOwner(prepared.receipt.owner);
			await writeDesktopJson(receiptPath, prepared.receipt);
		} catch (error) {
			try {
				await rollback(journal, promoted);
				await cleanup(journal, directory);
			} catch {
				/* Preserve exact recovery candidates and original failure. */
			}
			throw error;
		}
		// No rollback after receipt publication. A presentation or cleanup failure is resumable.
		let cleanupPending = false;
		try {
			await dependencies.presentation?.install(appPath);
			await dependencies.checkpoint?.("receipt_committed");
			await cleanup(journal, directory);
		} catch {
			cleanupPending = true;
		}
		try {
			if (!cleanupPending)
				options.onProgress?.({
					phase: "installed",
					message: "The npm CLI and desktop app are installed as one pair.",
				});
		} catch {
			/* Commit already completed. */
		}
		return installationResult(prepared.receipt, receiptPath, cleanupPending);
	}
	async function uninstall({ id, stage, directory }: Allocation, current: ManagedDesktopInstallationReceipt) {
		const journal: InPlaceJournal = {
			schemaVersion: 1,
			id,
			stage,
			oldReceipt: current,
			newReceipt: null,
			bootstrap: await storeBootstrap(stage, desktopBootstrapPath(appPath, dependencies.platform)),
		};
		await preservePreviousManifest(stage, current);
		await writeDesktopJson(journalPath, journal);
		await dependencies.presentation?.uninstall(await journalBootstrap(ctx, journal));
		await rename(appPath, join(stage, "backup.app"));
		await syncDesktopDirectory(dirname(appPath));
		await rm(receiptPath);
		await syncDesktopDirectory(root);
		await rm(join(root, "release-manifest.json"), { force: true });
		try {
			await cleanup(journal, directory);
		} catch {
			return {
				removed: true,
				cleanupPending: true,
				message:
					"The managed app was removed. Temporary cleanup remains; run quarterdeck desktop uninstall again to finish. User state was preserved.",
			};
		}
		return {
			removed: true,
			message: "The managed app was removed. Projects, settings, and runtime state were preserved.",
		};
	}
	return { recover, install, uninstall };
}
