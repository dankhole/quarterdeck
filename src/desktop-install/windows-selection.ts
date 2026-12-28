import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { z } from "zod";
import { WINDOWS_ADMISSION_ISOLATION_PATH } from "../../desktop/scripts/desktop-resource-paths.mjs";
import {
	windowsDispatcherCapabilities,
	windowsInstallationLimits,
	windowsSelectorBytes,
} from "../../desktop/scripts/windows-installation-policy.mjs";
import { DesktopInstallationError } from "./errors.js";
import { desktopFileSha256, desktopPhysicalFileSystem as fs } from "./files.js";
import { validateDesktopReleaseManifest } from "./metadata.js";
import { validateDesktopDirectoryAncestors } from "./path-safety.js";
import {
	desktopSha256Schema,
	type ManagedDesktopInstallationReceipt,
	managedDesktopInstallationReceiptFilename,
	managedDesktopInstallationReceiptSchema,
} from "./receipt.js";
import { desktopPathExists } from "./transaction-files.js";
import type { DesktopInstallationDependencies } from "./types.js";

export interface WindowsInstallationContext {
	root: string;
	appPath: string;
	dependencies: DesktopInstallationDependencies;
}

// This is also the native dispatcher's fixed-width wire format. Field order,
// tabs and the trailing LF are part of the contract (see writeDesktopJson).
const installationId = z.uuidv4().lowercase();
export const windowsSelectionSchema = z.strictObject({
	schemaVersion: z.literal(3),
	installId: installationId,
	receiptSha256: desktopSha256Schema,
	dispatcherSha256: desktopSha256Schema,
	hostSha256: desktopSha256Schema,
});
export type WindowsSelection = z.infer<typeof windowsSelectionSchema>;

export function windowsSelectorSha256(selected: WindowsSelection): string {
	return createHash("sha256")
		.update(windowsSelectorBytes(windowsSelectionSchema.parse(selected)))
		.digest("hex");
}

export function windowsPayloadPath(appPath: string, id: string): string {
	return join(appPath, "versions", installationId.parse(id), "app");
}

export function windowsReceiptPath(root: string, id: string): string {
	return join(root, "generations", installationId.parse(id), "receipt.json");
}

function changed(): never {
	throw new DesktopInstallationError(
		"installation_changed",
		"The Windows desktop selection or its verified files changed. Keep the installation intact and repair the exact npm pair.",
	);
}

async function regularFile(path: string, limit?: number): Promise<void> {
	await validateDesktopDirectoryAncestors(dirname(path));
	const stat = await fs.lstat(path);
	if (!stat.isFile() || stat.nlink !== 1 || (limit !== undefined && stat.size > limit)) changed();
}

async function metadata(path: string) {
	await regularFile(path, windowsInstallationLimits.metadataBytes);
	const bytes = await fs.readFile(path);
	if (bytes.length > windowsInstallationLimits.metadataBytes) changed();
	try {
		return { bytes, value: JSON.parse(bytes.toString("utf8")) as unknown };
	} catch {
		return changed();
	}
}

/** Shipped updaters parse public receipts strictly. Pin the new resource through
 * the existing manifest digest, never an extra field on a release receipt. */
export async function windowsIsolationDigest(root: string, receipt: ManagedDesktopInstallationReceipt) {
	if (!receipt.release) return receipt.windowsAdmissionIsolationSha256;
	const path = join(dirname(windowsReceiptPath(root, receipt.installId)), "release-manifest.json");
	const { bytes, value } = await metadata(path);
	if (createHash("sha256").update(bytes).digest("hex") !== receipt.release.manifestSha256) changed();
	const manifest = validateDesktopReleaseManifest(value, receipt.version, receipt.arch, "windows-unsigned");
	return manifest.checksums[WINDOWS_ADMISSION_ISOLATION_PATH];
}

/** Absent and verified legacy receipts are the only states without a selector. */
export async function readWindowsSelection(root: string): Promise<WindowsSelection | null> {
	const path = join(root, managedDesktopInstallationReceiptFilename);
	await validateDesktopDirectoryAncestors(root);
	if (!(await desktopPathExists(path))) return null;
	const { bytes, value } = await metadata(path);
	if (managedDesktopInstallationReceiptSchema.safeParse(value).success) return null;
	const parsed = windowsSelectionSchema.safeParse(value);
	if (!parsed.success || !bytes.equals(windowsSelectorBytes(parsed.data))) changed();
	return parsed.data;
}

async function readDispatcher(path: string) {
	await regularFile(path, windowsInstallationLimits.dispatcherBytes);
	const bytes = await fs.readFile(path);
	const { supportsSelector, forwardsSelector } = windowsDispatcherCapabilities(bytes);
	if (!supportsSelector)
		throw new DesktopInstallationError(
			"invalid_artifact",
			"The Windows launcher does not support versioned installations. Rebuild or install a matching desktop candidate.",
		);
	return {
		sha256: createHash("sha256").update(bytes).digest("hex"),
		forwardsSelector,
	};
}

function requireCurrentCandidate(dispatcher: Awaited<ReturnType<typeof readDispatcher>>): void {
	if (!dispatcher.forwardsSelector)
		throw new DesktopInstallationError(
			"invalid_artifact",
			"The Windows candidate cannot forward the selector digest. Rebuild the desktop candidate or install a matching newer release.",
		);
}

export async function assertWindowsDispatcher(
	path: string,
	purpose: "verify" | "candidate" = "verify",
): Promise<string> {
	const dispatcher = await readDispatcher(path);
	if (purpose === "candidate") requireCurrentCandidate(dispatcher);
	return dispatcher.sha256;
}

async function dispatcherIdentity(appPath: string) {
	const dispatcher = await readDispatcher(join(appPath, "Quarterdeck.exe"));
	if ((await assertWindowsDispatcher(join(appPath, "Quarterdeck-watch.exe"))) !== dispatcher.sha256) changed();
	return dispatcher;
}

/** New payloads must work behind the stable pair we actually keep. The journal pins
 * the candidate helper and both identical dispatchers by hash, not just by protocol. */
export async function assertWindowsActivationDispatchers(
	appPath: string,
	candidatePath: string,
	bootstrapSha256: string,
	previous: WindowsSelection | null,
	phase: "activate" | "recover",
): Promise<void> {
	const candidate = await readDispatcher(candidatePath);
	if (candidate.sha256 !== bootstrapSha256) changed();
	const stable = previous ? await dispatcherIdentity(appPath) : candidate;
	if (previous && stable.sha256 !== previous.dispatcherSha256) changed();
	// Recovery only finishes an already committed selection. A verified pre-capability
	// transaction can finish cleanup, but it cannot authorize a new activation.
	if (phase === "recover" && !candidate.forwardsSelector && !stable.forwardsSelector) return;
	requireCurrentCandidate(candidate);
	if (!stable.forwardsSelector)
		throw new DesktopInstallationError(
			"installation_changed",
			"The installed Windows launcher cannot forward the selector digest. Quit Quarterdeck and finish all commands using its builds. From an external terminal, run quarterdeck desktop uninstall with the owning CLI, then run quarterdeck desktop install or npm run link to install the new launcher.",
		);
}

export async function createWindowsSelection(
	root: string,
	appPath: string,
	installId: string,
): Promise<WindowsSelection> {
	const receipt = windowsReceiptPath(root, installId);
	const host = join(windowsPayloadPath(appPath, installId), "host", "Quarterdeck.exe");
	await regularFile(receipt, windowsInstallationLimits.metadataBytes);
	await regularFile(host);
	return {
		schemaVersion: 3,
		installId,
		receiptSha256: await desktopFileSha256(receipt),
		dispatcherSha256: (await dispatcherIdentity(appPath)).sha256,
		hostSha256: await desktopFileSha256(host),
	};
}

/** Read and hash the same receipt bytes; never discover a generation by enumeration. */
export async function selectedWindowsReceipt(root: string, appPath: string, selection: WindowsSelection) {
	const receiptPath = windowsReceiptPath(root, selection.installId);
	const { bytes, value } = await metadata(receiptPath);
	const parsed = managedDesktopInstallationReceiptSchema.safeParse(value);
	if (
		!parsed.success ||
		parsed.data.installId !== selection.installId ||
		parsed.data.appPath !== appPath ||
		createHash("sha256").update(bytes).digest("hex") !== selection.receiptSha256 ||
		(await dispatcherIdentity(appPath)).sha256 !== selection.dispatcherSha256
	)
		changed();
	const payload = windowsPayloadPath(appPath, selection.installId);
	const host = join(payload, "host", "Quarterdeck.exe");
	await regularFile(host);
	if ((await desktopFileSha256(host)) !== selection.hostSha256) changed();
	return parsed.data;
}
