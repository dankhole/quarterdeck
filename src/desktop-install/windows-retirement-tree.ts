import { createHash } from "node:crypto";
import type { BigIntStats } from "node:fs";
import { basename, dirname, join } from "node:path";
import {
	safeWindowsDirectoryEntries,
	windowsDispatcherNames,
	windowsInstallationLimits,
} from "../../desktop/scripts/windows-installation-policy.mjs";
import { DesktopInstallationError } from "./errors.js";
import { desktopFileSha256, desktopPhysicalFileSystem as fs } from "./files.js";
import { validateDesktopDirectoryAncestors } from "./path-safety.js";
import { desktopPathExists } from "./transaction-files.js";

export function retain(): never {
	throw new DesktopInstallationError(
		"installation_changed",
		"Windows generation ownership or contents could not be verified. Keep the app and installation records intact for inspection.",
	);
}

function identity(info: BigIntStats): string {
	if (info.dev === 0n || info.ino === 0n || info.birthtimeNs <= 0n || info.isSymbolicLink()) retain();
	const id = [info.dev, info.ino, info.birthtimeNs];
	// Child removal changes directory timestamps. File contents must remain immutable.
	if (info.isDirectory()) return `d:${id.join(":")}`;
	if (!info.isFile() || info.nlink !== 1n) retain();
	return `f:${[...id, info.size, info.ctimeNs, info.mtimeNs].join(":")}`;
}

// On Windows libuv reports FILE_ATTRIBUTE_REPARSE_POINT in directory entries
// even for tags that lstat treats as ordinary files. Check both independently.
async function checkListedEntry(path: string): Promise<void> {
	if (process.platform !== "win32" || dirname(path) === path) return;
	const entries = await fs.readdir(dirname(path), { withFileTypes: true });
	const entry = entries.find((item) => item.name === basename(path));
	if (!entry || !(entry.isDirectory() || entry.isFile())) retain();
}

export async function directoryIdentity(path: string, device?: bigint) {
	await validateDesktopDirectoryAncestors(path);
	await checkListedEntry(path);
	const info = await fs.lstat(path, { bigint: true });
	if (!info.isDirectory() || (device !== undefined && info.dev !== device)) retain();
	if (process.platform === "win32" && (await fs.realpath(path)).toLowerCase() !== path.toLowerCase()) retain();
	return { id: identity(info), device: info.dev };
}

export async function fileIdentity(path: string, device: bigint): Promise<string> {
	await checkListedEntry(path);
	const info = await fs.lstat(path, { bigint: true });
	if (!info.isFile() || info.dev !== device) retain();
	return identity(info);
}

export async function safeNames(path: string): Promise<string[]> {
	const entries = await fs.readdir(path, { withFileTypes: true });
	if (!safeWindowsDirectoryEntries(entries)) retain();
	return entries.map(({ name }) => name);
}

interface Entry {
	path: string;
	id: string;
	seal: string;
}

/** No persisted name becomes a deletion target. Re-enumerate physical entries on every
 * attempt, including after a crash. Bind each survivor to its path, ID and contents. */
export async function inventory(
	path: string,
	device: bigint,
	sealFiles = false,
	layout: "tree" | "selected-backup" = "tree",
) {
	// Only the stable root copies are outside the payload budget. The payload's
	// own launchers, and every file in a legacy backup, still count against it.
	const dispatchers = layout === "selected-backup" ? windowsDispatcherNames.map((name) => join(path, name)) : [];
	let dispatcherBytes = 0;
	let payloadBytes = 0;
	let count = 0;
	const entries: Entry[] = [];
	async function visit(current: string): Promise<void> {
		if (++count > windowsInstallationLimits.inventoryEntries || current.length > windowsInstallationLimits.pathLength)
			retain();
		const info = await fs.lstat(current, { bigint: true });
		const id = identity(info);
		if (info.dev !== device) retain();
		let digest: string | undefined;
		if (info.isDirectory()) {
			for (const name of await safeNames(current)) await visit(join(current, name));
		} else {
			const size = Number(info.size);
			if (!Number.isSafeInteger(size) || size < 0) retain();
			if (dispatchers.includes(current)) {
				if (size > windowsInstallationLimits.dispatcherBytes) retain();
				dispatcherBytes += size;
			} else {
				payloadBytes += size;
				if (payloadBytes > windowsInstallationLimits.payloadBytes) retain();
			}
			if (sealFiles) digest = await desktopFileSha256(current);
		}
		if (sealFiles) {
			if (identity(await fs.lstat(current, { bigint: true })) !== id) retain();
			const seal = createHash("sha256")
				.update(JSON.stringify([current, id, digest]))
				.digest("hex");
			entries.push({ path: current, id, seal });
		}
	}
	await validateDesktopDirectoryAncestors(dirname(path));
	await checkListedEntry(path);
	await visit(path);
	return { entries, bytes: payloadBytes + dispatcherBytes };
}

/** Post-order only; never use recursive rm, including for an authorized partial tree. */
export async function removeInventory(entries: Entry[]): Promise<void> {
	const ids = new Map(entries.map(({ path, id }) => [path, id]));
	for (const { path, id } of entries) {
		const parent = dirname(path);
		if (ids.has(parent) && identity(await fs.lstat(parent, { bigint: true })) !== ids.get(parent)) retain();
		const info = await fs.lstat(path, { bigint: true });
		if (identity(info) !== id) retain();
		if (info.isDirectory()) await fs.rmdir(path);
		else await fs.unlink(path);
	}
	if (entries.length && (await desktopPathExists(entries[entries.length - 1].path))) retain();
}
