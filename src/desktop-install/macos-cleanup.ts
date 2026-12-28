import { createHash } from "node:crypto";
import { type BigIntStats, constants } from "node:fs";
import { dirname, join } from "node:path";
import { DesktopInstallationError } from "./errors.js";
import { desktopFileSha256, desktopPhysicalFileSystem as fs } from "./files.js";
import { validateDesktopDirectoryAncestors } from "./path-safety.js";

function changed(): never {
	throw new DesktopInstallationError("installation_changed", "The app changed during cleanup; it was retained.");
}

function identity(info: BigIntStats): string {
	if (!info.ino) changed();
	const id = [info.dev, info.ino, info.birthtimeNs, info.uid, info.gid];
	// Child removal changes directory times; cleanup may also have enabled owner write access.
	if (info.isDirectory()) return [...id, info.mode & ~0o200n].join(":");
	if (!info.isFile() && !info.isSymbolicLink()) changed();
	// Unlinking another hard link can change ctime without changing the surviving file.
	return [...id, info.mode, info.size, info.mtimeNs].join(":");
}

/** Inventory physical paths only. Framework aliases can dangle once their targets have
 * been removed, so bind the link text itself rather than resolving it on resume. */
export async function macBundleInventory(path: string) {
	const stage = dirname(path);
	await validateDesktopDirectoryAncestors(stage);
	const { dev } = await fs.lstat(stage, { bigint: true });
	const entries: Array<{ path: string; id: string; seal: string }> = [];
	let count = 0;
	let bytes = 0n;
	async function visit(current: string): Promise<void> {
		const info = await fs.lstat(current, { bigint: true });
		// Same bounds as desktopAppTreeSha256, including one extra entry for the root.
		if (++count > 60_001 || info.dev !== dev || (current === path && !info.isDirectory())) changed();
		const id = identity(info);
		let content: string | undefined;
		if (info.isDirectory()) {
			for (const name of await fs.readdir(current)) await visit(join(current, name));
		} else if (info.isSymbolicLink()) content = await fs.readlink(current);
		else {
			bytes += info.size;
			if (bytes > 3n * 1024n ** 3n) changed();
			content = await desktopFileSha256(current);
		}
		if (identity(await fs.lstat(current, { bigint: true })) !== id) changed();
		const seal = createHash("sha256")
			.update(JSON.stringify([current, id, content]))
			.digest("hex");
		entries.push({ path: current, id, seal });
	}
	await visit(path);
	return entries;
}

/** Delete only freshly enumerated entries in post-order. Never follow links, change
 * file permissions or recursively remove children that appeared during cleanup. */
export async function removeMacBundleInventory(entries: Awaited<ReturnType<typeof macBundleInventory>>) {
	const ids = new Map(entries.map(({ path, id }) => [path, id]));
	for (const { path, id } of entries) {
		const parent = dirname(path);
		if (ids.has(parent)) {
			const info = await fs.lstat(parent, { bigint: true });
			if (identity(info) !== ids.get(parent)) changed();
			if (process.platform !== "win32" && !(info.mode & 0o200n)) {
				const dir = await fs.open(parent, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
				try {
					if (identity(await dir.stat({ bigint: true })) !== ids.get(parent)) changed();
					await dir.chmod(Number(info.mode) | 0o200);
				} finally {
					await dir.close();
				}
			}
		}
		const info = await fs.lstat(path, { bigint: true });
		if (identity(info) !== id) changed();
		if (info.isDirectory()) await fs.rmdir(path);
		else await fs.unlink(path);
	}
}
