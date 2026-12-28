import { randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, rename, rm } from "node:fs/promises";
import { userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { lt } from "semver";
import { z } from "zod";
import { type DesktopInstallationOwner, desktopBuildsMatch } from "../shared/desktop-installation-contract.js";
import {
	acquireDesktopMutation,
	desktopInstallationRoot,
	desktopStableAppPath,
	ensureDesktopPrivateDirectory,
	validateDesktopDirectoryAncestors,
} from "./admission.js";
import { inspectDesktopApp } from "./app-identity.js";
import { DesktopInstallationError } from "./errors.js";
import { desktopAppTreeSha256, desktopFileSha256, readDesktopJson, setDesktopTreeWritable } from "./files.js";
import { desktopBootstrapPath, desktopTransactionBootstrapName } from "./layout.js";
import { runDesktopInstallCommand, verifyDesktopDeveloperSignature, verifyDesktopSignatureIntegrity } from "./macos.js";
import { desktopBundleDistributionMode, validateDesktopReleaseManifest } from "./metadata.js";
import { downloadDesktopAsset } from "./network.js";
import {
	resolveDesktopInstallationOwner,
	resolveDesktopReleaseDistribution,
	sameDesktopOwner,
	validateDesktopInstallationOwner,
} from "./owner.js";
import { prepareDesktopInstallation } from "./prepare.js";
import { assertDesktopPrivateDirectory } from "./private-directory.js";
import {
	desktopReceiptDistributionMode,
	desktopVersionSchema,
	type ManagedDesktopInstallationReceipt,
	managedDesktopInstallationReceiptFilename,
	managedDesktopInstallationReceiptSchema,
} from "./receipt.js";
import {
	assertDesktopStageRemovable,
	type DesktopStageDirectory,
	desktopStageLimitReached,
	reapDesktopStages,
	removeDesktopStage,
	writeDesktopStageOwner,
} from "./staging.js";
import {
	copyDesktopFileAtomic,
	desktopPathExists,
	syncDesktopDirectory,
	writeDesktopJson,
} from "./transaction-files.js";
import type {
	DesktopInstallation,
	DesktopInstallationArchitecture,
	DesktopInstallationDependencies,
	EnsureDesktopInstallationOptions,
} from "./types.js";
import {
	activateWindowsGeneration,
	type CompleteWindowsRecovery,
	recoverWindowsActivation,
	uninstallWindowsGeneration,
} from "./windows-activation.js";
import { readIntent, type WindowsActivationJournal } from "./windows-activation-journal.js";
import {
	missingWindowsUninstallBootstrap,
	readMissingWindowsInstallation,
	readMissingWindowsIntent,
	recoverMissingWindowsInstallation,
	removeMissingWindowsInstallation,
	type WindowsMissingInstallationJournal,
} from "./windows-missing-installation.js";
import {
	assertWindowsStorageAvailable,
	collectWindowsGenerations,
	windowsRetirementStatus,
} from "./windows-retirement.js";
import { directoryIdentity, inventory, removeInventory } from "./windows-retirement-tree.js";
import {
	assertWindowsDispatcher,
	readWindowsSelection,
	selectedWindowsReceipt,
	windowsIsolationDigest,
	windowsPayloadPath,
	windowsReceiptPath,
	windowsSelectorSha256,
} from "./windows-selection.js";
import { updateWindowsDesktopShortcut } from "./windows-shortcut.js";
import { timeWindowsDesktopPhase } from "./windows-timing.js";
import { windowsDesktopTreeFingerprint } from "./windows-tree-fingerprint.js";

export type { DesktopInstallationOwner } from "../shared/desktop-installation-contract.js";
export { getDesktopAdmissionDescriptor, validateDesktopNativeAdmission } from "./admission.js";
export { DesktopInstallationError } from "./errors.js";
export type { ResolveDesktopInstallationOwnerOptions } from "./owner.js";
export { resolveDesktopInstallationOwner } from "./owner.js";
export type { DesktopInstallation, DesktopInstallationProgress, EnsureDesktopInstallationOptions } from "./types.js";

type DesktopValidationOptions = { owner?: DesktopInstallationOwner; version?: string; appPath?: string };

const journalSchema = z.strictObject({
	schemaVersion: z.literal(1),
	id: z.uuid(),
	stage: z.string(),
	oldReceipt: managedDesktopInstallationReceiptSchema.nullable(),
	oldAppPresent: z.boolean().optional(),
	newReceipt: managedDesktopInstallationReceiptSchema.nullable(),
	cleanupBackup: z.strictObject({ dev: z.number(), ino: z.number() }).nullable().optional(),
	cleanupStaged: z.strictObject({ dev: z.number(), ino: z.number() }).nullable().optional(),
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
type Journal = z.infer<typeof journalSchema>;
type PendingJournal = Journal | WindowsActivationJournal | WindowsMissingInstallationJournal;

function assertJournalOwner(journal: PendingJournal, owner: DesktopInstallationOwner, replaceOwner?: boolean): void {
	const pendingOwner = journal.newReceipt?.owner ?? journal.oldReceipt?.owner;
	if (!pendingOwner || (!sameDesktopOwner(pendingOwner, owner) && !replaceOwner))
		throw new DesktopInstallationError(
			"owner_conflict",
			"Another npm prefix owns the interrupted installation. Use desktop install --replace-owner to transfer it explicitly.",
		);
}

export interface DesktopInstallationStatus {
	state: "missing" | "ready" | "incomplete" | "owner_conflict" | "changed";
	installation?: DesktopInstallation;
	message: string;
	pending: boolean;
	retired?: Awaited<ReturnType<typeof windowsRetirementStatus>>;
}

function result(
	receipt: ManagedDesktopInstallationReceipt,
	receiptPath: string,
	cleanupPending = false,
): DesktopInstallation {
	return {
		appPath: receipt.appPath,
		version: receipt.version,
		arch: receipt.arch,
		source: receipt.source,
		distributionMode: desktopReceiptDistributionMode(receipt),
		installId: receipt.installId,
		buildId: receipt.buildId,
		appAsarSha256: receipt.appAsarSha256,
		receiptPath,
		owner: receipt.owner,
		cleanupPending,
	};
}

/** All mutation effects are confined to a fixed app and private metadata tree. Tests supply isolated paths. */
export function createDesktopInstallationService(dependencies: DesktopInstallationDependencies) {
	const root = resolve(dependencies.managedRoot);
	const appPath = resolve(dependencies.appPath ?? join(dirname(root), "Applications/Quarterdeck.app"));
	const receiptPath = join(root, managedDesktopInstallationReceiptFilename);
	const journalPath = join(root, "transaction.json");
	const lockPath = join(root, "admission.lock");
	const acquire = dependencies.acquireMutation ?? acquireDesktopMutation;
	const windows = dependencies.platform === "win32" ? { root, appPath, dependencies } : null;
	const selection = () => (windows ? readWindowsSelection(root) : Promise.resolve(null));
	const acquireGeneration = (bootstrap: string, id: string) =>
		acquire(bootstrap, join(root, `generation-${z.uuidv4().lowercase().parse(id)}.lock`));
	async function currentInstallation() {
		const selected = await selection();
		const receipt = selected ? await selectedWindowsReceipt(root, appPath, selected) : await readReceipt();
		return {
			selected,
			receipt,
			payload: selected ? windowsPayloadPath(appPath, selected.installId) : appPath,
			record: selected ? windowsReceiptPath(root, selected.installId) : receiptPath,
		};
	}

	// A missing payload can authorize only journaled repair. Launch and status
	// always require the full currentInstallation proof above.
	async function mutationPredecessor() {
		const missing = windows ? await readMissingWindowsInstallation(windows) : null;
		if (!missing) return { ...(await currentInstallation()), missing: null };
		const selected = missing.previousSelector;
		return {
			selected,
			receipt: missing.oldReceipt,
			missing,
			payload: selected ? windowsPayloadPath(appPath, selected.installId) : appPath,
		};
	}
	async function readReceipt(): Promise<ManagedDesktopInstallationReceipt | null> {
		await validateDesktopDirectoryAncestors(root);
		if (!(await desktopPathExists(receiptPath))) return null;
		await validateDesktopDirectoryAncestors(dirname(appPath));
		const parsed = managedDesktopInstallationReceiptSchema.safeParse(await readDesktopJson(receiptPath));
		if (!parsed.success || parsed.data.appPath !== appPath)
			throw new DesktopInstallationError(
				"installation_changed",
				"The managed installation receipt is invalid or names another app. No files were replaced.",
			);
		return parsed.data;
	}
	async function readJournal(): Promise<PendingJournal | null> {
		await validateDesktopDirectoryAncestors(root);
		if (!(await desktopPathExists(journalPath))) return null;
		const value = await readDesktopJson(journalPath);
		if (
			windows &&
			typeof value === "object" &&
			value !== null &&
			"schemaVersion" in value &&
			value.schemaVersion === 4
		)
			return readMissingWindowsIntent(windows);
		const parsed = journalSchema.safeParse(value);
		// Verify the entire intent, stage identity and retained image before executing
		// a recovery helper, then repeat under exclusive admission.
		if (windows && !parsed.success) return readIntent(windows);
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
	function timeWindows<T>(phase: string, run: () => Promise<T>): Promise<T> {
		return dependencies.platform === "win32" ? timeWindowsDesktopPhase(phase, run) : run();
	}
	async function matches(path: string, receipt: ManagedDesktopInstallationReceipt | null): Promise<boolean> {
		if (!receipt || !(await desktopPathExists(path))) return false;
		const info = await lstat(path);
		return (
			info.isDirectory() &&
			!info.isSymbolicLink() &&
			(await desktopAppTreeSha256(path, dependencies.platform)) === receipt.appTreeSha256
		);
	}
	async function removeAuthorized(
		journal: Journal,
		path: string,
		receipt: ManagedDesktopInstallationReceipt,
		field: "cleanupBackup" | "cleanupStaged",
	): Promise<void> {
		if (await desktopPathExists(path)) {
			const info = await lstat(path);
			const authorization = journal[field];
			if (windows) {
				// A legacy directory ID alone cannot authorize resumed recursive removal:
				// verify the full tree first, then bind each surviving entry independently.
				const { device } = await directoryIdentity(journal.stage);
				const { entries } = await inventory(path, device, true);
				const record = join(journal.stage, `${field}.json`);
				const seal = journal.windowsCleanup?.[field];
				if (seal) {
					const allowed = new Set(z.array(z.string()).parse(await readDesktopJson(record, 8 * 1024 ** 2)));
					if ((await desktopFileSha256(record)) !== seal || entries.some((entry) => !allowed.has(entry.seal)))
						throw new DesktopInstallationError(
							"installation_changed",
							"Legacy cleanup contents changed and were retained.",
						);
				} else {
					if (
						(authorization && (authorization.dev !== info.dev || authorization.ino !== info.ino)) ||
						!(await matches(path, receipt))
					)
						throw new DesktopInstallationError(
							"installation_changed",
							"The legacy backup is incomplete or changed. Keep it for inspection.",
						);
					await writeDesktopJson(
						record,
						entries.map((entry) => entry.seal),
					);
					journal.windowsCleanup = { ...journal.windowsCleanup, [field]: await desktopFileSha256(record) };
					await writeDesktopJson(journalPath, journal);
					await dependencies.checkpoint?.("cleanup_authorized");
				}
				await removeInventory(entries);
				return;
			}
			if (authorization) {
				if (
					!info.isDirectory() ||
					info.isSymbolicLink() ||
					info.dev !== authorization.dev ||
					info.ino !== authorization.ino
				)
					throw new DesktopInstallationError(
						"installation_changed",
						"The backup directory changed during cleanup; it was retained.",
					);
			} else {
				if (!(await timeWindows(`verify ${field} bytes before deletion`, () => matches(path, receipt))))
					throw new DesktopInstallationError(
						"installation_changed",
						"An owned app changed before cleanup; it was retained.",
					);
				journal[field] = { dev: info.dev, ino: info.ino };
				await writeDesktopJson(journalPath, journal);
				await dependencies.checkpoint?.("cleanup_authorized");
			}
			await timeWindows(`remove ${field} tree`, async () => {
				// Windows fs.rm retries read-only entries after clearing the attribute.
				// Only POSIX needs a separate pass for non-writable directories.
				if (process.platform !== "win32") await setDesktopTreeWritable(path, true);
				await rm(path, { recursive: true });
			});
		}
	}
	async function storeBootstrap(stage: string, source: string): Promise<NonNullable<Journal["bootstrap"]>> {
		const path = join(stage, desktopTransactionBootstrapName(dependencies.platform));
		await copyDesktopFileAtomic(source, path);
		await chmod(path, 0o700);
		const info = await lstat(path);
		return { sha256: await desktopFileSha256(path), dev: info.dev, ino: info.ino };
	}
	async function allocateStage(id: string, owner: DesktopInstallationOwner) {
		const stage = join(dirname(appPath), `.Quarterdeck-install-${id}`);
		const allocation = join(root, `.allocate-${id}`);
		await ensureDesktopPrivateDirectory(allocation);
		try {
			await writeDesktopStageOwner(allocation, id, appPath, owner, dependencies.stageIdentity);
			const directory = await lstat(allocation, { bigint: true });
			await rename(allocation, stage);
			await syncDesktopDirectory(dirname(appPath));
			return { stage, directory };
		} finally {
			await rm(allocation, { recursive: true, force: true });
		}
	}
	async function verifyRetainedManifest(path: string, receipt: ManagedDesktopInstallationReceipt): Promise<void> {
		if (!receipt.release) throw new DesktopInstallationError("invalid_artifact", "No release manifest was expected.");
		// readDesktopJson refuses symbolic links and bounds the file before hashing or copying it.
		const manifest = validateDesktopReleaseManifest(
			await readDesktopJson(path),
			receipt.version,
			receipt.arch,
			desktopReceiptDistributionMode(receipt) === "windows-unsigned"
				? "windows-unsigned"
				: desktopReceiptDistributionMode(receipt) === "ad-hoc"
					? "ad-hoc"
					: "signed-notarized",
		);
		if (
			(await desktopFileSha256(path)) !== receipt.release.manifestSha256 ||
			manifest.sourceSha !== receipt.release.sourceSha ||
			manifest.expectedTeamId !== receipt.signing.teamId
		)
			throw new DesktopInstallationError(
				"incomplete_installation",
				"The expected release manifest is missing or changed. Recovery retained the installation journal.",
			);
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
	async function journalBootstrap(journal: PendingJournal): Promise<string> {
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
	async function cleanup(journal: Journal, directory: DesktopStageDirectory): Promise<void> {
		if (journal.oldReceipt)
			await removeAuthorized(journal, join(journal.stage, "backup.app"), journal.oldReceipt, "cleanupBackup");
		if (journal.newReceipt)
			await removeAuthorized(journal, join(journal.stage, "Quarterdeck.app"), journal.newReceipt, "cleanupStaged");
		await assertDesktopStageRemovable(journal.stage, directory);
		// Keep the verified helper available until the journal is durably gone. An orphan stage is reapable.
		await rm(journalPath, { force: true });
		await syncDesktopDirectory(root);
		await removeDesktopStage(journal.stage, directory);
	}
	async function recoverPending(
		owner: DesktopInstallationOwner,
		replaceOwner?: boolean,
		uninstall?: { expectedJournal: PendingJournal | null },
	): Promise<{
		installId?: string;
		pending?: { intent: WindowsActivationJournal; complete: CompleteWindowsRecovery };
	}> {
		const journal = await readJournal();
		if (uninstall && !isDeepStrictEqual(journal, uninstall.expectedJournal))
			throw new DesktopInstallationError(
				"installation_changed",
				"The pending installation changed during admission.",
			);
		if (!journal) return {};
		// A different installer may have published a transaction while we were waiting for admission.
		assertJournalOwner(journal, owner, replaceOwner);
		if (journal.schemaVersion === 4) {
			if (!windows)
				throw new DesktopInstallationError("incomplete_installation", "Unexpected Windows repair journal.");
			await recoverMissingWindowsInstallation(windows, journal, owner);
			return {};
		}
		if (journal.schemaVersion === 3) {
			if (!windows)
				throw new DesktopInstallationError("incomplete_installation", "Unexpected Windows installation journal.");
			const release =
				!journal.newReceipt && journal.oldReceipt
					? await acquireGeneration(await journalBootstrap(journal), journal.oldReceipt.installId)
					: undefined;
			try {
				const complete = await recoverWindowsActivation(windows, Boolean(uninstall));
				return {
					installId: (await selection())?.installId,
					...(complete ? { pending: { intent: journal, complete } } : {}),
				};
			} finally {
				await release?.();
			}
		}
		const directory = await lstat(journal.stage, { bigint: true });
		const current = await readReceipt();
		if (current && !isDeepStrictEqual(current, journal.oldReceipt) && !isDeepStrictEqual(current, journal.newReceipt))
			throw new DesktopInstallationError(
				"installation_changed",
				"The installed receipt does not belong to the pending transaction. Recovery retained both records.",
			);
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
			(await matches(appPath, journal.newReceipt))
		) {
			// Promotion consumes the stage by rename. A byte-identical reinstall can otherwise
			// publish a new receipt and ownership before the old app was ever moved.
			await restoreManifest(journal.newReceipt, join(journal.stage, "release-manifest.json"));
			await writeDesktopJson(receiptPath, journal.newReceipt);
		} else if (journal.oldReceipt && (await matches(appPath, journal.oldReceipt))) {
			await restoreManifest(journal.oldReceipt, join(journal.stage, "previous-release-manifest.json"));
			await writeDesktopJson(receiptPath, journal.oldReceipt);
		} else if (
			!(await desktopPathExists(appPath)) &&
			journal.oldReceipt &&
			(await matches(backup, journal.oldReceipt))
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
		const restored = (await desktopPathExists(appPath)) ? await readReceipt() : null;
		if (restored) {
			// An unrelated link may have prevented publication. An admitted uninstall can remove
			// only our own link without first requiring that we can publish over the unrelated one.
			if (!uninstall || (!replaceOwner && !sameDesktopOwner(owner, restored.owner)))
				await dependencies.presentation?.install(appPath);
		} else await dependencies.presentation?.uninstall(await journalBootstrap(journal));
		await cleanup(journal, directory);
		return { installId: restored?.installId };
	}
	async function validate(
		options: DesktopValidationOptions = {},
		purpose: "full" | "launch" = "full",
	): Promise<DesktopInstallation> {
		if (await desktopPathExists(journalPath))
			throw new DesktopInstallationError(
				"incomplete_installation",
				"An installation was interrupted. Quit Quarterdeck, then run quarterdeck desktop install to finish recovery.",
			);
		const { selected, receipt, payload, record } = await currentInstallation();
		if (!receipt)
			throw new DesktopInstallationError(
				"incomplete_installation",
				"The npm-managed app is missing. Run quarterdeck desktop install.",
			);
		if (options.appPath && resolve(options.appPath) !== appPath)
			throw new DesktopInstallationError(
				"installation_changed",
				windows
					? "Open the managed Quarterdeck app from the Start menu."
					: "Open the npm-managed Quarterdeck app in ~/Applications.",
			);
		if (options.version && options.version !== receipt.version)
			throw new DesktopInstallationError(
				"installation_changed",
				"The app and npm CLI versions differ. Quit Quarterdeck and run quarterdeck desktop install.",
			);
		if (options.owner && !sameDesktopOwner(options.owner, receipt.owner))
			throw new DesktopInstallationError(
				"owner_conflict",
				"Another npm prefix owns Quarterdeck. Run quarterdeck desktop install --replace-owner to explicitly transfer ownership.",
			);
		await validateDesktopInstallationOwner(receipt.owner);
		const appInfo = await lstat(payload);
		if (!appInfo.isDirectory() || appInfo.isSymbolicLink())
			throw new DesktopInstallationError(
				"installation_changed",
				"The managed app was replaced by a symbolic link or non-directory.",
			);
		const unchanged =
			purpose === "launch" &&
			dependencies.platform === "win32" &&
			receipt.windowsAppFingerprint !== undefined &&
			receipt.windowsLauncherSha256 !== undefined &&
			(await windowsDesktopTreeFingerprint(payload)) === receipt.windowsAppFingerprint &&
			(await desktopFileSha256(join(payload, "Quarterdeck.exe"))) === receipt.windowsLauncherSha256;
		if (!unchanged) {
			const identity = await timeWindows(`verify ${purpose} app bytes`, () =>
				inspectDesktopApp(payload, receipt.version, receipt.arch, dependencies),
			);
			if (
				identity.appTreeSha256 !== receipt.appTreeSha256 ||
				identity.appAsarSha256 !== receipt.appAsarSha256 ||
				identity.bundle.buildId !== receipt.buildId ||
				desktopBundleDistributionMode(identity.bundle) !== desktopReceiptDistributionMode(receipt) ||
				!desktopBuildsMatch(receipt.owner, identity.bundle, receipt.source)
			)
				throw new DesktopInstallationError(
					"installation_changed",
					"The app and recorded npm build no longer form a verified pair. Quit Quarterdeck and repair the npm installation.",
				);
		}
		if (receipt.release) {
			const mode = desktopReceiptDistributionMode(receipt);
			const expectedDistribution = await resolveDesktopReleaseDistribution(receipt.owner, dependencies.platform);
			if (
				(mode === "windows-unsigned" ? "windows-unsigned" : mode === "ad-hoc" ? "ad-hoc" : "signed-notarized") !==
				expectedDistribution
			)
				throw new DesktopInstallationError(
					"installation_changed",
					"The installed app's distribution trust differs from its owning npm release. Repair the matching pair.",
				);
			const manifestPath = join(dirname(record), "release-manifest.json");
			await verifyRetainedManifest(manifestPath, receipt);
		}
		if (receipt.signing.verified && receipt.signing.teamId)
			await verifyDesktopDeveloperSignature(appPath, receipt.signing.teamId, dependencies.runCommand);
		else if (desktopReceiptDistributionMode(receipt) === "ad-hoc")
			await verifyDesktopSignatureIntegrity(appPath, dependencies.runCommand);
		if (windows && (!isDeepStrictEqual(selected, await selection()) || (await desktopPathExists(journalPath))))
			throw new DesktopInstallationError(
				"installation_changed",
				"Windows activation changed during verification. Retry the launch.",
			);
		return {
			...result(receipt, record),
			...(selected
				? {
						physicalAppPath: payload,
						windowsSelectorSha256: windowsSelectorSha256(selected),
						...(purpose === "launch" && {
							windowsAdmissionIsolationSha256: await windowsIsolationDigest(root, receipt),
						}),
					}
				: {}),
		};
	}
	async function status(options: { owner?: DesktopInstallationOwner } = {}): Promise<DesktopInstallationStatus> {
		const pending = await desktopPathExists(journalPath);
		try {
			if (!(await desktopPathExists(receiptPath)) && !(await desktopPathExists(appPath)) && !pending)
				return { state: "missing", message: "The managed desktop app is not installed.", pending: false };
			const installation = await validate(options);
			const retired =
				windows && installation.physicalAppPath
					? await windowsRetirementStatus(windows).catch(() => ({ count: 0, bytes: 0, deferred: true }))
					: undefined;
			return {
				state: "ready",
				installation,
				message: "The npm CLI and desktop app are a verified pair.",
				pending,
				...(retired ? { retired } : {}),
			};
		} catch (error) {
			return {
				state:
					error instanceof DesktopInstallationError && error.code === "owner_conflict"
						? "owner_conflict"
						: pending
							? "incomplete"
							: "changed",
				message: error instanceof Error ? error.message : "The installation could not be verified.",
				pending,
			};
		}
	}
	async function ensure(options: EnsureDesktopInstallationOptions): Promise<DesktopInstallation> {
		if (!["darwin", "win32"].includes(dependencies.platform) || !["arm64", "x64"].includes(dependencies.arch))
			throw new DesktopInstallationError(
				"unsupported_platform",
				"The desktop app requires native macOS or Windows arm64 or x64.",
			);
		if (dependencies.platform === "darwin" && dependencies.arch === "x64") {
			let translated = false;
			try {
				translated =
					(await dependencies.runCommand("/usr/sbin/sysctl", ["-in", "sysctl.proc_translated"])).stdout.trim() ===
					"1";
			} catch {
				/* Intel macOS has no translation key. */
			}
			if (translated)
				throw new DesktopInstallationError(
					"unsupported_platform",
					"Use native arm64 Node on this Apple Silicon Mac, then rerun npm install or npm run link.",
				);
		}
		if (!desktopVersionSchema.safeParse(options.version).success)
			throw new DesktopInstallationError("invalid_version", "Desktop installation requires an exact npm version.");
		if (options.from === "")
			throw new DesktopInstallationError("invalid_artifact", "The --from option requires an explicit .app path.");
		const owner = options.owner ?? dependencies.owner ?? (await resolveDesktopInstallationOwner());
		if (owner.identity.version !== options.version)
			throw new DesktopInstallationError(
				"invalid_version",
				"The requested app version differs from its owning CLI.",
			);
		await validateDesktopInstallationOwner(owner);
		await ensureDesktopPrivateDirectory(root);
		await validateDesktopDirectoryAncestors(dirname(appPath));
		await mkdir(dirname(appPath), { recursive: true, mode: 0o755 });
		const parentInfo = await lstat(dirname(appPath));
		if (
			!parentInfo.isDirectory() ||
			parentInfo.isSymbolicLink() ||
			(process.platform !== "win32" && parentInfo.uid !== process.getuid?.())
		)
			throw new DesktopInstallationError(
				"installation_changed",
				"The Applications directory must be a real user-owned directory.",
			);
		const assertUpdatePredecessor = async () => {
			if (options.expectedWindowsLinkPredecessor !== undefined) {
				const selected = await selection();
				const actual =
					selected || (await readReceipt())
						? `${selected ? "selector" : "legacy"}:${await desktopFileSha256(receiptPath)}`
						: "absent";
				if (
					!windows ||
					!options.from ||
					actual !== options.expectedWindowsLinkPredecessor ||
					(await desktopPathExists(journalPath))
				)
					throw new DesktopInstallationError(
						"installation_changed",
						"The Windows installation changed while linking. Check the owning CLI and selected app before repeating the link.",
					);
			}
			if (
				options.expectedWindowsSelection &&
				(!windows ||
					(await desktopPathExists(journalPath)) ||
					!isDeepStrictEqual(await selection(), options.expectedWindowsSelection))
			)
				throw new DesktopInstallationError(
					"installation_changed",
					"The Windows installation changed after update approval. Verify the owning CLI and run quarterdeck desktop status before repairing the pair.",
				);
		};
		await assertUpdatePredecessor();
		const pending = await readJournal();
		let recoveredInstallId: string | undefined;
		if (pending) {
			assertJournalOwner(pending, owner, options.replaceOwner);
			const release = await acquire(await journalBootstrap(pending), lockPath);
			try {
				await assertUpdatePredecessor();
				recoveredInstallId = (await recoverPending(owner, options.replaceOwner)).installId;
				await reapDesktopStages(appPath, null);
			} finally {
				await release();
			}
		}
		if (!options.from && !options.expectedWindowsSelection && !(await desktopPathExists(journalPath))) {
			const current = await status({ owner });
			if (
				current.state === "ready" &&
				current.installation?.version === options.version &&
				(!windows || current.installation.physicalAppPath)
			) {
				if (!dependencies.presentation || current.installation.installId === recoveredInstallId)
					return current.installation;
				// Shortcut repair executes the installed helper and mutates the same link as uninstall.
				const bootstrap = desktopBootstrapPath(
					current.installation.physicalAppPath ?? appPath,
					dependencies.platform,
				);
				const release = await acquire(bootstrap, lockPath);
				try {
					const admitted = await validate({ owner, version: options.version });
					if (admitted.installId !== current.installation.installId)
						throw new DesktopInstallationError(
							"installation_changed",
							"The installation changed while shortcut repair was being admitted.",
						);
					await reapDesktopStages(appPath, null);
					await dependencies.presentation.install(appPath);
					if (windows) await collectWindowsGenerations(windows, bootstrap, false);
					return admitted;
				} finally {
					await release();
				}
			}
		}
		if (await desktopStageLimitReached(appPath)) {
			const pending = await readJournal();
			const { receipt: existing, payload } = await mutationPredecessor();
			let bootstrap: string | undefined;
			if (pending?.bootstrap) {
				assertJournalOwner(pending, owner, options.replaceOwner);
				bootstrap = await journalBootstrap(pending);
			} else if (existing && (await matches(payload, existing)))
				bootstrap = desktopBootstrapPath(payload, dependencies.platform);
			else if (options.from) {
				const source = await inspectDesktopApp(
					resolve(options.from),
					options.version,
					dependencies.arch as DesktopInstallationArchitecture,
					dependencies,
				);
				if (desktopBuildsMatch(owner, source.bundle, "local"))
					bootstrap = desktopBootstrapPath(source.appPath, dependencies.platform);
			}
			if (bootstrap) {
				const release = await acquire(bootstrap, lockPath);
				try {
					await assertUpdatePredecessor();
					await recoverPending(owner, options.replaceOwner);
					await reapDesktopStages(appPath, null);
				} finally {
					await release();
				}
			}
			if (!bootstrap || (await desktopStageLimitReached(appPath)))
				throw new DesktopInstallationError(
					"incomplete_installation",
					"Four private installer stages remain. Resolve interrupted installation staging before preparing another download.",
				);
		}
		const expected = windows ? await mutationPredecessor() : null;
		if (expected?.missing && options.expectedWindowsSelection)
			throw new DesktopInstallationError(
				"installation_changed",
				"The approved Windows payload is missing. Repair the exact pair before updating.",
			);
		if (expected?.receipt && lt(options.version, expected.receipt.version))
			throw new DesktopInstallationError(
				"invalid_version",
				`The installed Windows desktop is newer. Restore the owning CLI at ${expected.receipt.version} or later; downgrading may be incompatible with saved state.`,
			);
		const id = randomUUID();
		const { stage, directory } = await allocateStage(id, owner);
		let ownsJournal = false;
		let committed = false;
		let promoted = false;
		let journal: Journal | undefined;
		let releaseLock: (() => Promise<void>) | undefined;
		try {
			if (windows && (await desktopStageLimitReached(appPath, stage)))
				throw new DesktopInstallationError(
					"installation_in_use",
					"Four other installer stages were reserved. Wait for them to complete and retry.",
				);
			const prepared = await prepareDesktopInstallation(
				stage,
				appPath,
				owner,
				options,
				dependencies.arch as DesktopInstallationArchitecture,
				dependencies,
			);
			if (
				windows &&
				(await assertWindowsDispatcher(prepared.bootstrap, "candidate")) !== prepared.receipt.windowsLauncherSha256
			)
				throw new DesktopInstallationError("invalid_artifact", "The staged Windows admission helper changed.");
			releaseLock = await timeWindows("acquire installation admission", () => acquire(prepared.bootstrap, lockPath));
			await assertUpdatePredecessor();
			await recoverPending(owner, options.replaceOwner);
			await reapDesktopStages(appPath, stage);
			const previous = await mutationPredecessor();
			if (expected && !isDeepStrictEqual(previous, expected))
				throw new DesktopInstallationError(
					"installation_changed",
					"The selected Windows installation changed while staging. Retry against the current pair.",
				);
			const oldReceipt = previous.receipt;
			const oldAppPresent = await desktopPathExists(appPath);
			if (oldReceipt && !sameDesktopOwner(oldReceipt.owner, owner) && !options.replaceOwner)
				throw new DesktopInstallationError(
					"owner_conflict",
					"A different npm package slot owns Quarterdeck. Use --replace-owner to transfer it explicitly.",
				);
			if (
				oldReceipt &&
				!previous.missing &&
				oldAppPresent &&
				!(await timeWindows("verify current app before backup", () => matches(previous.payload, oldReceipt)))
			)
				throw new DesktopInstallationError(
					"installation_changed",
					"The current app changed. It was retained; inspect the installation before replacement.",
				);
			if (!oldReceipt && (await desktopPathExists(appPath)))
				throw new DesktopInstallationError(
					"installation_changed",
					`An unmanaged app occupies ${appPath}. Move it aside explicitly before installing.`,
				);
			await validateDesktopInstallationOwner(owner);
			if (windows) {
				if (previous.missing) {
					await removeMissingWindowsInstallation(windows, previous.missing, owner, prepared);
				}
				try {
					await assertWindowsStorageAvailable(windows, prepared.stagedApp);
				} catch (error) {
					// A full budget must be recoverable after the previous jobs exit, even
					// when npm has already changed and the selected pair cannot open.
					if (previous.missing || !previous.selected) throw error;
					await collectWindowsGenerations(windows, desktopBootstrapPath(previous.payload, "win32"), false);
					await assertWindowsStorageAvailable(windows, prepared.stagedApp);
				}
				try {
					await activateWindowsGeneration(
						windows,
						stage,
						prepared,
						previous.missing ? null : oldReceipt,
						previous.missing ? null : previous.selected,
					);
				} catch (error) {
					// Never erase staging after a potentially published intent, even if
					// reading the selector or journal itself fails.
					ownsJournal = true;
					ownsJournal = await desktopPathExists(journalPath);
					if (!ownsJournal || (await selection())?.installId !== prepared.receipt.installId) throw error;
				}
				// The activation owner has removed the intent and owns any remaining
				// private stage cleanup. Do not retry it after releasing admission.
				committed = true;
				const record = windowsReceiptPath(root, prepared.receipt.installId);
				const physicalAppPath = windowsPayloadPath(appPath, prepared.receipt.installId);
				if (!ownsJournal)
					await collectWindowsGenerations(windows, desktopBootstrapPath(physicalAppPath, "win32"), false);
				const published = await selection();
				if (!published || published.installId !== prepared.receipt.installId)
					throw new DesktopInstallationError(
						"installation_changed",
						"The activated Windows selection could not be confirmed.",
					);
				return {
					...result(prepared.receipt, record, ownsJournal),
					physicalAppPath,
					windowsSelectorSha256: windowsSelectorSha256(published),
				};
			}
			journal = {
				schemaVersion: 1,
				id,
				stage,
				oldReceipt,
				oldAppPresent,
				newReceipt: prepared.receipt,
				bootstrap: await storeBootstrap(stage, prepared.bootstrap),
			};
			if (oldReceipt?.release) {
				await verifyRetainedManifest(join(root, "release-manifest.json"), oldReceipt);
				await copyDesktopFileAtomic(
					join(root, "release-manifest.json"),
					join(stage, "previous-release-manifest.json"),
				);
			}
			// Publication may rename the journal successfully before its directory sync fails.
			// From this point, rollback owns the stage even if publication rejects.
			ownsJournal = true;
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
			await writeDesktopJson(receiptPath, prepared.receipt);
			committed = true;
			let cleanupPending = false;
			try {
				await timeWindows("install presentation", async () => dependencies.presentation?.install(appPath));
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
			return result(prepared.receipt, receiptPath, cleanupPending);
		} catch (error) {
			if (ownsJournal && journal && !committed) {
				try {
					// Live failures before the receipt commit roll back; crash recovery instead adopts an exact promoted pair.
					if (promoted && journal.newReceipt && (await matches(appPath, journal.newReceipt)))
						await rename(appPath, join(stage, "Quarterdeck.app"));
					const backup = join(stage, "backup.app");
					if (journal.oldReceipt && (await matches(backup, journal.oldReceipt))) await rename(backup, appPath);
					await syncDesktopDirectory(dirname(appPath));
					if (journal.oldReceipt) await writeDesktopJson(receiptPath, journal.oldReceipt);
					else await rm(receiptPath, { force: true });
					if (journal.oldReceipt)
						await restoreManifest(journal.oldReceipt, join(stage, "previous-release-manifest.json"));
					else await rm(join(root, "release-manifest.json"), { force: true });
					await cleanup(journal, directory);
				} catch {
					/* Preserve exact recovery candidates and original failure. */
				}
			}
			throw error;
		} finally {
			await releaseLock?.();
			if (
				!ownsJournal &&
				!committed &&
				(await desktopPathExists(stage)) &&
				!(await desktopPathExists(join(stage, "retain-mounted-stage.json")))
			)
				await removeDesktopStage(stage, directory);
		}
	}
	async function uninstall(
		options: { owner?: DesktopInstallationOwner; replaceOwner?: boolean } = {},
	): Promise<{ removed: boolean; message: string; cleanupPending?: boolean }> {
		const pending = await readJournal();
		const initial = pending ? null : await mutationPredecessor();
		const receipt = initial?.receipt;
		const missing = { removed: false, message: "No managed desktop app is installed." };
		if (!pending && !receipt) {
			if (windows && (await desktopPathExists(appPath)))
				throw new DesktopInstallationError(
					"installation_changed",
					"The Windows app has no verified selection. Its files were retained for inspection.",
				);
			return missing;
		}
		const owner = options.owner ?? dependencies.owner ?? (await resolveDesktopInstallationOwner());
		function assertUninstallOwner(receipt: ManagedDesktopInstallationReceipt): void {
			if (!sameDesktopOwner(owner, receipt.owner) && !options.replaceOwner)
				throw new DesktopInstallationError(
					"owner_conflict",
					"Another npm prefix owns this app; use desktop install --replace-owner to transfer it explicitly.",
				);
		}
		if (pending) assertJournalOwner(pending, owner, options.replaceOwner);
		else if (receipt) {
			assertUninstallOwner(receipt);
			if (!initial?.missing && !(await matches(initial?.payload ?? appPath, receipt)))
				throw new DesktopInstallationError(
					"installation_changed",
					"The app changed and was retained. No user state was removed.",
				);
		}
		const bootstrap = pending
			? await journalBootstrap(pending)
			: windows && initial?.missing
				? await missingWindowsUninstallBootstrap(windows, initial.missing)
				: desktopBootstrapPath(initial?.payload ?? appPath, dependencies.platform);
		const release = await acquire(bootstrap, lockPath);
		try {
			// Keep recovery and removal under the same lease. Never uninstall a replacement
			// that completed while we waited, even if it has the same owner and app bytes.
			const recovery = await recoverPending(owner, options.replaceOwner, { expectedJournal: pending });
			if (windows && initial?.missing) {
				await removeMissingWindowsInstallation(windows, initial.missing, owner);
				return {
					removed: true,
					message:
						"Removed verified remnants of the missing app. Projects, settings, and runtime state were preserved.",
				};
			}
			const { receipt: current, payload, selected } = await currentInstallation();
			if (pending && !current) return missing;
			if (current) assertUninstallOwner(current);
			if (!current || (!pending && !isDeepStrictEqual(current, receipt)) || !(await matches(payload, current)))
				throw new DesktopInstallationError(
					"installation_changed",
					"The installation changed while uninstall was being admitted.",
				);
			if (windows && selected) {
				if (!pending && !isDeepStrictEqual(initial?.selected, selected))
					throw new DesktopInstallationError("installation_changed", "The selection changed before removal.");
				await validateDesktopInstallationOwner(owner);
				const protectedStage = recovery.pending?.intent.stage;
				await reapDesktopStages(appPath, protectedStage ?? null);
				if (await desktopStageLimitReached(appPath, protectedStage))
					throw new DesktopInstallationError(
						"incomplete_installation",
						"Resolve interrupted installation stages before removing the Windows app.",
					);
				const helper = desktopBootstrapPath(payload, "win32");
				const releaseGeneration = await acquireGeneration(helper, selected.installId);
				try {
					await collectWindowsGenerations(windows, helper, true, recovery.pending);
					await uninstallWindowsGeneration(windows, current, selected);
					return {
						removed: true,
						message: "The managed app was removed. Projects, settings, and runtime state were preserved.",
					};
				} finally {
					await releaseGeneration();
				}
			}
			const id = randomUUID();
			const { stage, directory } = await allocateStage(id, owner);
			const journal: Journal = {
				schemaVersion: 1,
				id,
				stage,
				oldReceipt: current,
				newReceipt: null,
				bootstrap: await storeBootstrap(stage, desktopBootstrapPath(appPath, dependencies.platform)),
			};
			if (current.release) {
				await verifyRetainedManifest(join(root, "release-manifest.json"), current);
				await copyDesktopFileAtomic(
					join(root, "release-manifest.json"),
					join(stage, "previous-release-manifest.json"),
				);
			}
			await writeDesktopJson(journalPath, journal);
			await dependencies.presentation?.uninstall(await journalBootstrap(journal));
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
		} finally {
			await release();
		}
	}
	return {
		ensureDesktopInstallation: ensure,
		validateDesktopInstallation: (options?: DesktopValidationOptions) => validate(options),
		validateDesktopInstallationForLaunch: (options?: DesktopValidationOptions) => validate(options, "launch"),
		getDesktopInstallationStatus: status,
		uninstallDesktopInstallation: uninstall,
	};
}

function productionService() {
	const user = userInfo();
	if (
		user.uid === 0 ||
		process.env.SUDO_UID ||
		process.env.SUDO_USER ||
		(process.platform !== "win32" &&
			process.env.HOME !== undefined &&
			resolve(process.env.HOME) !== resolve(user.homedir))
	)
		throw new DesktopInstallationError(
			"unsupported_platform",
			"Desktop installation requires your own login profile and a user-owned npm prefix. Run it without sudo or a home override.",
		);
	return createDesktopInstallationService({
		platform: process.platform,
		arch: process.arch,
		managedRoot: desktopInstallationRoot(),
		appPath: desktopStableAppPath(),
		runCommand: runDesktopInstallCommand,
		download: downloadDesktopAsset,
		...(process.platform === "win32"
			? {
					presentation: {
						install: (path: string) => updateWindowsDesktopShortcut(join(path, "Quarterdeck.exe"), "install"),
						uninstall: (bootstrap: string) => updateWindowsDesktopShortcut(bootstrap, "remove"),
					},
				}
			: {}),
	});
}
export function ensureDesktopInstallation(options: EnsureDesktopInstallationOptions) {
	return productionService().ensureDesktopInstallation(options);
}
export function validateDesktopInstallation(options: DesktopValidationOptions = {}) {
	return productionService().validateDesktopInstallation(options);
}
export function validateDesktopInstallationForLaunch(options: DesktopValidationOptions = {}) {
	return productionService().validateDesktopInstallationForLaunch(options);
}
export function getDesktopInstallationStatus(options: { owner?: DesktopInstallationOwner } = {}) {
	return productionService().getDesktopInstallationStatus(options);
}
export function uninstallDesktopInstallation(
	options: { owner?: DesktopInstallationOwner; replaceOwner?: boolean } = {},
) {
	return productionService().uninstallDesktopInstallation(options);
}
