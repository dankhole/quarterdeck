import { randomUUID } from "node:crypto";
import { lstat, mkdir, rename, rm } from "node:fs/promises";
import { userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { isWindowsDowngrade } from "../../desktop/scripts/windows-installation-policy.mjs";
import {
	type DesktopInstallationIdentity,
	type DesktopInstallationOwner,
	desktopBuildsMatch,
	sameDesktopInstallation,
} from "../shared/desktop-installation-contract.js";
import {
	acquireDesktopMutation,
	desktopInstallationRoot,
	desktopStableAppPath,
	ensureDesktopPrivateDirectory,
	validateDesktopDirectoryAncestors,
} from "./admission.js";
import { inspectDesktopApp } from "./app-identity.js";
import { DesktopInstallationError } from "./errors.js";
import { desktopFileSha256 } from "./files.js";
import { createInPlaceTransactions } from "./in-place-transaction.js";
import {
	currentInstallation,
	type DesktopValidationOptions,
	installationResult,
	installationStatus,
	matchesDesktopTree,
	readInPlaceReceipt,
	validateInstallation,
} from "./installation-inspection.js";
import { assertJournalOwner, journalBootstrap, type PendingJournal, readJournal } from "./installation-journal.js";
import { desktopBootstrapPath } from "./layout.js";
import { runDesktopInstallCommand } from "./macos.js";
import { downloadDesktopAsset } from "./network.js";
import { resolveDesktopInstallationOwner, sameDesktopOwner, validateDesktopInstallationOwner } from "./owner.js";
import { prepareDesktopInstallation } from "./prepare.js";
import {
	desktopVersionSchema,
	type ManagedDesktopInstallationReceipt,
	managedDesktopInstallationReceiptFilename,
} from "./receipt.js";
import { desktopStageLimitReached, reapDesktopStages, removeDesktopStage, writeDesktopStageOwner } from "./staging.js";
import { desktopPathExists, syncDesktopDirectory } from "./transaction-files.js";
import type {
	DesktopInstallation,
	DesktopInstallationArchitecture,
	DesktopInstallationContext,
	DesktopInstallationDependencies,
	EnsureDesktopInstallationOptions,
} from "./types.js";
import {
	activateWindowsGeneration,
	type CompleteWindowsRecovery,
	recoverWindowsActivation,
	uninstallWindowsGeneration,
} from "./windows-activation.js";
import type { WindowsActivationJournal } from "./windows-activation-journal.js";
import {
	missingWindowsUninstallBootstrap,
	readMissingWindowsInstallation,
	recoverMissingWindowsInstallation,
	removeMissingWindowsInstallation,
} from "./windows-missing-installation.js";
import { assertWindowsStorageAvailable, collectWindowsGenerations } from "./windows-retirement.js";
import {
	assertWindowsDispatcher,
	readWindowsSelection,
	windowsPayloadPath,
	windowsReceiptPath,
	windowsSelectorSha256,
} from "./windows-selection.js";
import { updateWindowsDesktopShortcut } from "./windows-shortcut.js";
import { timeWindowsDesktopPhase } from "./windows-timing.js";

export type { DesktopInstallationOwner } from "../shared/desktop-installation-contract.js";
export { getDesktopAdmissionDescriptor, validateDesktopNativeAdmission } from "./admission.js";
export { DesktopInstallationError } from "./errors.js";
export type { DesktopInstallationStatus } from "./installation-inspection.js";
export type { ResolveDesktopInstallationOwnerOptions } from "./owner.js";
export { resolveDesktopInstallationOwner } from "./owner.js";
export type { DesktopInstallation, DesktopInstallationProgress, EnsureDesktopInstallationOptions } from "./types.js";

/** All mutation effects are confined to a fixed app and private metadata tree. Tests supply isolated paths. */
export function createDesktopInstallationService(dependencies: DesktopInstallationDependencies) {
	const root = resolve(dependencies.managedRoot);
	const appPath = resolve(dependencies.appPath ?? join(dirname(root), "Applications/Quarterdeck.app"));
	const receiptPath = join(root, managedDesktopInstallationReceiptFilename);
	const journalPath = join(root, "transaction.json");
	const lockPath = join(root, "admission.lock");
	const acquire = dependencies.acquireMutation ?? acquireDesktopMutation;
	const ctx: DesktopInstallationContext = { root, appPath, receiptPath, journalPath, dependencies };
	const inPlace = createInPlaceTransactions(ctx);
	const windows = dependencies.platform === "win32" ? ctx : null;
	const selection = () => (windows ? readWindowsSelection(root) : Promise.resolve(null));
	const acquireGeneration = (bootstrap: string, id: string) =>
		acquire(bootstrap, join(root, `generation-${z.uuidv4().lowercase().parse(id)}.lock`));

	// A missing payload can authorize only journaled repair. Launch and status
	// always require the full currentInstallation proof.
	async function mutationPredecessor() {
		const missing = windows ? await readMissingWindowsInstallation(windows) : null;
		if (!missing) return { ...(await currentInstallation(ctx)), missing: null };
		const selected = missing.previousSelector;
		return {
			selected,
			receipt: missing.oldReceipt,
			missing,
			payload: selected ? windowsPayloadPath(appPath, selected.installId) : appPath,
		};
	}

	function timeWindows<T>(phase: string, run: () => Promise<T>): Promise<T> {
		return dependencies.platform === "win32" ? timeWindowsDesktopPhase(phase, run) : run();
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
			return { id, stage, directory };
		} finally {
			await rm(allocation, { recursive: true, force: true });
		}
	}

	async function recoverPending(
		owner: DesktopInstallationOwner,
		replaceOwner?: boolean,
		uninstall?: { expectedJournal: PendingJournal | null },
	): Promise<{
		presented?: DesktopInstallationIdentity;
		pending?: { intent: WindowsActivationJournal; complete: CompleteWindowsRecovery };
	}> {
		const journal = await readJournal(ctx);
		if (uninstall && !isDeepStrictEqual(journal, uninstall.expectedJournal))
			throw new DesktopInstallationError(
				"installation_changed",
				"The pending installation changed during admission.",
			);
		if (!journal) return {};
		// A different installer may have published a transaction while we were waiting for admission.
		assertJournalOwner(journal, owner, replaceOwner);
		// The slot itself can change while we wait. Even a committed uninstall can
		// still delete a backup and consume its journal during recovery.
		await validateDesktopInstallationOwner(owner);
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
					? await acquireGeneration(await journalBootstrap(ctx, journal), journal.oldReceipt.installId)
					: undefined;
			try {
				const { complete, presented } = await recoverWindowsActivation(
					windows,
					journal,
					uninstall ? "uninstall" : "repair",
				);
				return {
					...(presented
						? {
								presented: {
									installId: presented.installId,
									windowsSelectorSha256: windowsSelectorSha256(presented),
								},
							}
						: {}),
					...(complete ? { pending: { intent: journal, complete } } : {}),
				};
			} finally {
				await release?.();
			}
		}
		const { installId } = await inPlace.recover(journal, owner, replaceOwner, Boolean(uninstall));
		return !uninstall && installId ? { presented: { installId } } : {};
	}

	async function validateRequest(options: EnsureDesktopInstallationOptions) {
		const { arch } = dependencies;
		if (!["darwin", "win32"].includes(dependencies.platform) || (arch !== "arm64" && arch !== "x64"))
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
		return { owner, arch } as const;
	}

	async function assertUpdatePredecessor(options: EnsureDesktopInstallationOptions) {
		if (options.expectedWindowsLinkPredecessor !== undefined) {
			const selected = await selection();
			const actual =
				selected || (await readInPlaceReceipt(ctx))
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
	}

	/** Recovery before staging needs its own lease. It never reserves the subsequent install. */
	async function recoverBeforeStaging(
		bootstrap: string,
		owner: DesktopInstallationOwner,
		options: EnsureDesktopInstallationOptions,
	) {
		const release = await acquire(bootstrap, lockPath);
		try {
			await assertUpdatePredecessor(options);
			const { presented } = await recoverPending(owner, options.replaceOwner);
			await reapDesktopStages(appPath, null);
			return presented;
		} finally {
			await release();
		}
	}

	async function repairCurrent(owner: DesktopInstallationOwner, options: EnsureDesktopInstallationOptions) {
		const pending = await readJournal(ctx);
		let presented: DesktopInstallationIdentity | undefined;
		if (pending) {
			assertJournalOwner(pending, owner, options.replaceOwner);
			presented = await recoverBeforeStaging(await journalBootstrap(ctx, pending), owner, options);
		}
		if (options.from || options.expectedWindowsSelection || (await desktopPathExists(journalPath))) return;
		const { state, installation } = await installationStatus(ctx, { owner });
		if (state !== "ready" || installation?.version !== options.version || (windows && !installation.physicalAppPath))
			return;
		if (!dependencies.presentation || sameDesktopInstallation(installation, presented)) return installation;

		// Shortcut repair executes the installed helper and mutates the same link as uninstall.
		const bootstrap = desktopBootstrapPath(installation.physicalAppPath ?? appPath, dependencies.platform);
		const release = await acquire(bootstrap, lockPath);
		try {
			const admitted = await validateInstallation(ctx, { owner, version: options.version });
			if (!sameDesktopInstallation(installation, admitted))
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

	async function ensureStageCapacity(
		owner: DesktopInstallationOwner,
		options: EnsureDesktopInstallationOptions,
		arch: DesktopInstallationArchitecture,
	) {
		if (!(await desktopStageLimitReached(appPath))) return;
		const pending = await readJournal(ctx);
		const { receipt: existing, payload } = await mutationPredecessor();
		let bootstrap: string | undefined;
		if (pending?.bootstrap) {
			assertJournalOwner(pending, owner, options.replaceOwner);
			bootstrap = await journalBootstrap(ctx, pending);
		} else if (existing && (await matchesDesktopTree(ctx, payload, existing)))
			bootstrap = desktopBootstrapPath(payload, dependencies.platform);
		else if (options.from) {
			const source = await inspectDesktopApp(resolve(options.from), options.version, arch, dependencies);
			if (desktopBuildsMatch(owner, source.bundle, "local"))
				bootstrap = desktopBootstrapPath(source.appPath, dependencies.platform);
		}
		if (bootstrap) await recoverBeforeStaging(bootstrap, owner, options);
		if (!bootstrap || (await desktopStageLimitReached(appPath)))
			throw new DesktopInstallationError(
				"incomplete_installation",
				"Four private installer stages remain. Resolve interrupted installation staging before preparing another download.",
			);
	}

	async function ensure(options: EnsureDesktopInstallationOptions): Promise<DesktopInstallation> {
		const { owner, arch } = await validateRequest(options);
		await assertUpdatePredecessor(options);
		const repaired = await repairCurrent(owner, options);
		if (repaired) return repaired;
		await ensureStageCapacity(owner, options, arch);
		const expected = windows ? await mutationPredecessor() : null;
		if (expected?.missing && options.expectedWindowsSelection)
			throw new DesktopInstallationError(
				"installation_changed",
				"The approved Windows payload is missing. Repair the exact pair before updating.",
			);
		if (expected?.receipt && isWindowsDowngrade(options.version, expected.receipt.version))
			throw new DesktopInstallationError(
				"invalid_version",
				`The installed Windows desktop is newer. Restore the owning CLI at ${expected.receipt.version} or later; downgrading may be incompatible with saved state.`,
			);
		const id = randomUUID();
		const allocation = await allocateStage(id, owner);
		const { stage, directory } = allocation;
		let publishing = false;
		let releaseLock: (() => Promise<void>) | undefined;
		try {
			if (windows && (await desktopStageLimitReached(appPath, stage)))
				throw new DesktopInstallationError(
					"installation_in_use",
					"Four other installer stages were reserved. Wait for them to complete and retry.",
				);
			const prepared = await prepareDesktopInstallation(stage, appPath, owner, options, arch, dependencies);
			if (
				windows &&
				(await assertWindowsDispatcher(prepared.bootstrap, "candidate")) !== prepared.receipt.windowsLauncherSha256
			)
				throw new DesktopInstallationError("invalid_artifact", "The staged Windows admission helper changed.");
			releaseLock = await timeWindows("acquire installation admission", () => acquire(prepared.bootstrap, lockPath));
			await assertUpdatePredecessor(options);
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
				!(await timeWindows("verify current app before backup", () =>
					matchesDesktopTree(ctx, previous.payload, oldReceipt),
				))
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
				publishing = true;
				const { selection: published, cleanupPending } = await activateWindowsGeneration(
					windows,
					stage,
					prepared,
					previous.missing ? null : oldReceipt,
					previous.missing ? null : previous.selected,
				);
				const physicalAppPath = windowsPayloadPath(appPath, prepared.receipt.installId);
				if (!cleanupPending)
					await collectWindowsGenerations(windows, desktopBootstrapPath(physicalAppPath, "win32"), false);
				if (!isDeepStrictEqual(published, await selection()))
					throw new DesktopInstallationError(
						"installation_changed",
						"The activated Windows selection could not be confirmed.",
					);
				return {
					...installationResult(
						prepared.receipt,
						windowsReceiptPath(root, prepared.receipt.installId),
						cleanupPending,
					),
					physicalAppPath,
					windowsSelectorSha256: windowsSelectorSha256(published),
				};
			}
			publishing = true;
			return await inPlace.install(allocation, prepared, oldReceipt, oldAppPresent, options);
		} catch (error) {
			// Once publication starts only the journal can authorize recovery. Check before
			// releasing admission, and do not touch staging if the journal is unreadable.
			if (
				(!publishing || !(await desktopPathExists(journalPath))) &&
				(await desktopPathExists(stage)) &&
				!(await desktopPathExists(join(stage, "retain-mounted-stage.json")))
			)
				await removeDesktopStage(stage, directory);
			throw error;
		} finally {
			await releaseLock?.();
		}
	}

	async function uninstall(
		options: { owner?: DesktopInstallationOwner; replaceOwner?: boolean } = {},
	): Promise<{ removed: boolean; message: string; cleanupPending?: boolean }> {
		const pending = await readJournal(ctx);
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
			if (!initial?.missing && !(await matchesDesktopTree(ctx, initial?.payload ?? appPath, receipt)))
				throw new DesktopInstallationError(
					"installation_changed",
					"The app changed and was retained. No user state was removed.",
				);
		}
		const bootstrap = pending
			? await journalBootstrap(ctx, pending)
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
			const { receipt: current, payload, selected } = await currentInstallation(ctx);
			if (pending && !current) return missing;
			if (current) assertUninstallOwner(current);
			if (
				!current ||
				(!pending && !isDeepStrictEqual(current, receipt)) ||
				!(await matchesDesktopTree(ctx, payload, current))
			)
				throw new DesktopInstallationError(
					"installation_changed",
					"The installation changed while uninstall was being admitted.",
				);
			await validateDesktopInstallationOwner(owner);
			if (windows && selected) {
				if (!pending && !isDeepStrictEqual(initial?.selected, selected))
					throw new DesktopInstallationError("installation_changed", "The selection changed before removal.");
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
			return await inPlace.uninstall(await allocateStage(randomUUID(), owner), current);
		} finally {
			await release();
		}
	}
	return {
		ensureDesktopInstallation: ensure,
		validateDesktopInstallation: (options?: DesktopValidationOptions) => validateInstallation(ctx, options),
		validateDesktopInstallationForLaunch: (options?: DesktopValidationOptions) =>
			validateInstallation(ctx, options, "launch"),
		getDesktopInstallationStatus: (options?: { owner?: DesktopInstallationOwner }) =>
			installationStatus(ctx, options),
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
