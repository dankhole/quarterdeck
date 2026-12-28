import { lstat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { type DesktopInstallationOwner, desktopBuildsMatch } from "../shared/desktop-installation-contract.js";
import { inspectDesktopApp } from "./app-identity.js";
import { DesktopInstallationError } from "./errors.js";
import { desktopAppTreeSha256, desktopFileSha256, readDesktopJson } from "./files.js";
import { verifyDesktopDeveloperSignature, verifyDesktopSignatureIntegrity } from "./macos.js";
import { desktopBundleDistributionMode, validateDesktopReleaseManifest } from "./metadata.js";
import { resolveDesktopReleaseDistribution, sameDesktopOwner, validateDesktopInstallationOwner } from "./owner.js";
import { validateDesktopDirectoryAncestors } from "./path-safety.js";
import {
	desktopReceiptDistributionMode,
	type ManagedDesktopInstallationReceipt,
	managedDesktopInstallationReceiptSchema,
} from "./receipt.js";
import { desktopPathExists } from "./transaction-files.js";
import type { DesktopInstallation, DesktopInstallationContext } from "./types.js";
import { windowsRetirementStatus } from "./windows-retirement-storage.js";
import {
	readWindowsSelection,
	selectedWindowsReceipt,
	windowsIsolationDigest,
	windowsPayloadPath,
	windowsReceiptPath,
	windowsSelectorSha256,
} from "./windows-selection.js";
import { timeWindowsDesktopPhase } from "./windows-timing.js";
import { windowsDesktopTreeFingerprint } from "./windows-tree-fingerprint.js";

export type DesktopValidationOptions = { owner?: DesktopInstallationOwner; version?: string; appPath?: string };

export interface DesktopInstallationStatus {
	state: "missing" | "ready" | "incomplete" | "owner_conflict" | "changed";
	installation?: DesktopInstallation;
	message: string;
	pending: boolean;
	retired?: Awaited<ReturnType<typeof windowsRetirementStatus>>;
}

export function installationResult(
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

export async function readInPlaceReceipt({
	root,
	receiptPath,
	appPath,
}: DesktopInstallationContext): Promise<ManagedDesktopInstallationReceipt | null> {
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

/** Launch and status never infer a replacement from missing files or an unfinished transaction. */
export async function currentInstallation(ctx: DesktopInstallationContext) {
	const { root, appPath, receiptPath, dependencies } = ctx;
	const selected = dependencies.platform === "win32" ? await readWindowsSelection(root) : null;
	const receipt = selected ? await selectedWindowsReceipt(root, appPath, selected) : await readInPlaceReceipt(ctx);
	return {
		selected,
		receipt,
		payload: selected ? windowsPayloadPath(appPath, selected.installId) : appPath,
		record: selected ? windowsReceiptPath(root, selected.installId) : receiptPath,
	};
}

export async function matchesDesktopTree(
	{ dependencies }: DesktopInstallationContext,
	path: string,
	receipt: ManagedDesktopInstallationReceipt | null,
): Promise<boolean> {
	if (!receipt || !(await desktopPathExists(path))) return false;
	const info = await lstat(path);
	return (
		info.isDirectory() &&
		!info.isSymbolicLink() &&
		(await desktopAppTreeSha256(path, dependencies.platform)) === receipt.appTreeSha256
	);
}

export async function verifyRetainedManifest(path: string, receipt: ManagedDesktopInstallationReceipt): Promise<void> {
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

export async function validateInstallation(
	ctx: DesktopInstallationContext,
	options: DesktopValidationOptions = {},
	purpose: "full" | "launch" = "full",
): Promise<DesktopInstallation> {
	const { root, appPath, journalPath, dependencies } = ctx;
	const windows = dependencies.platform === "win32";
	if (await desktopPathExists(journalPath))
		throw new DesktopInstallationError(
			"incomplete_installation",
			"An installation was interrupted. Quit Quarterdeck, then run quarterdeck desktop install to finish recovery.",
		);
	const { selected, receipt, payload, record } = await currentInstallation(ctx);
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
		const inspect = () => inspectDesktopApp(payload, receipt.version, receipt.arch, dependencies);
		const identity = windows
			? await timeWindowsDesktopPhase(`verify ${purpose} app bytes`, inspect)
			: await inspect();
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
	const isolation = selected && purpose === "launch" ? await windowsIsolationDigest(root, receipt) : undefined;
	if (
		windows &&
		(!isDeepStrictEqual(selected, await readWindowsSelection(root)) || (await desktopPathExists(journalPath)))
	)
		throw new DesktopInstallationError(
			"installation_changed",
			"Windows activation changed during verification. Retry the launch.",
		);
	return {
		...installationResult(receipt, record),
		...(selected
			? {
					physicalAppPath: payload,
					windowsSelectorSha256: windowsSelectorSha256(selected),
					...(purpose === "launch" && {
						windowsAdmissionIsolationSha256: isolation,
					}),
				}
			: {}),
	};
}

export async function installationStatus(
	ctx: DesktopInstallationContext,
	options: { owner?: DesktopInstallationOwner } = {},
): Promise<DesktopInstallationStatus> {
	const { receiptPath, appPath, journalPath, dependencies } = ctx;
	const pending = await desktopPathExists(journalPath);
	try {
		if (!(await desktopPathExists(receiptPath)) && !(await desktopPathExists(appPath)) && !pending)
			return { state: "missing", message: "The managed desktop app is not installed.", pending: false };
		const installation = await validateInstallation(ctx, options);
		const retired =
			dependencies.platform === "win32" && installation.physicalAppPath
				? await windowsRetirementStatus(ctx)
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
