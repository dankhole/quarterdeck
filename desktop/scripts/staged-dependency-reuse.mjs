import { createHash, randomUUID } from "node:crypto";
import { lstat, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { sha256File } from "./checksums.mjs";

export function canReuseStagedDependencies(requested, command, platform, distribution) {
	return requested === true && command === "package" && platform === "win32" && distribution === "local";
}

export function hasReusableProductionLock(lock) {
	const packages = JSON.parse(lock).packages;
	return (
		!!packages &&
		Object.entries(packages).every(
			([path, entry]) =>
				path === "" ||
				entry.dev === true ||
				(!entry.link && typeof entry.integrity === "string" && /^https:\/\//u.test(entry.resolved ?? "")),
		)
	);
}

// Only exact, ordinary Windows npm trees can be reused. Hash files and names,
// including empty directories; never follow links into another dependency tree.
async function dependencyDigest(root) {
	if (!(await lstat(root)).isDirectory()) throw new Error("Expected a real production dependency tree.");
	const hash = createHash("sha256");
	async function visit(directory, relative) {
		const entries = await readdir(directory, { withFileTypes: true });
		entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
		const files = [];
		for (const entry of entries) {
			const path = join(directory, entry.name);
			const name = `${relative}${entry.name}`;
			if (entry.isDirectory()) {
				hash.update(JSON.stringify(["dir", name]));
				await visit(path, `${name}/`);
			} else if (entry.isFile()) {
				files.push([name, path]);
			} else {
				throw new Error("Non-regular dependency entry cannot be reused.");
			}
		}
		for (let i = 0; i < files.length; i += 32) {
			const batch = await Promise.all(
				files.slice(i, i + 32).map(async ([name, path]) => [name, await sha256File(path)]),
			);
			for (const item of batch) hash.update(JSON.stringify(["file", ...item]));
		}
	}
	await visit(root, "");
	return hash.digest("hex");
}

export async function readStagedDependencyReceipt(receiptPath) {
	try {
		if ((await lstat(receiptPath)).isFile()) return JSON.parse(await readFile(receiptPath, "utf8"));
	} catch {
		// Missing or malformed evidence is a cache miss, not staging authority.
	}
	return null;
}

export async function matchesStagedDependencies(root, receipt, key) {
	if (!receipt || receipt.key !== key || !/^[a-f0-9]{64}$/u.test(receipt.digest ?? "")) return false;
	try {
		return (await dependencyDigest(root)) === receipt.digest;
	} catch {
		return false;
	}
}

export async function recordStagedDependencies(root, receiptPath, key, verifiedReceipt) {
	let digest;
	try {
		digest = verifiedReceipt?.digest ?? (await dependencyDigest(root));
	} catch {
		return;
	}
	const temporary = `${receiptPath}.${randomUUID()}.tmp`;
	try {
		await writeFile(temporary, JSON.stringify({ key, digest }), { flag: "wx" });
		await rename(temporary, receiptPath);
	} finally {
		await rm(temporary, { force: true });
	}
}
