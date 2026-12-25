import { createHash } from "node:crypto";
import nodeFs from "node:fs";
import { createRequire } from "node:module";
import { isAbsolute, join, relative, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import { ensurePrivateDirectory } from "../core/private-directory.js";
import { DesktopInstallationError } from "./errors.js";

// Electron's normal fs virtualizes app.asar as a directory. Installer identity
// must validate physical metadata and hash the same physical bytes.
const physicalFs = process.versions.electron
	? (createRequire(import.meta.url)("original-fs") as typeof nodeFs)
	: nodeFs;
export const desktopPhysicalFileSystem = physicalFs.promises;
const { createReadStream } = physicalFs;
const { chmod, lstat, readdir, readFile, readlink, realpath } = desktopPhysicalFileSystem;

export async function desktopFileSha256(path: string): Promise<string> {
	const hash = createHash("sha256");
	for await (const chunk of createReadStream(path, { highWaterMark: 1024 * 1024 })) hash.update(chunk);
	return hash.digest("hex");
}

export async function readDesktopJson(path: string, maximumBytes = 128 * 1024): Promise<unknown> {
	const metadata = await lstat(path);
	if (!metadata.isFile() || metadata.size > maximumBytes) {
		throw new DesktopInstallationError("invalid_artifact", "Desktop metadata must be a bounded regular file.");
	}
	try {
		const bytes = await readFile(path);
		if (bytes.length > maximumBytes) throw new Error("Metadata grew while reading.");
		return JSON.parse(bytes.toString("utf8")) as unknown;
	} catch {
		throw new DesktopInstallationError("invalid_artifact", "Desktop metadata could not be read safely.");
	}
}

function contained(root: string, target: string): boolean {
	const path = relative(root, target);
	return path === "" || (!isAbsolute(path) && path !== ".." && !path.startsWith(`..${sep}`));
}

/** Hash file content, link text and executable bits; never traverse framework aliases. */
export async function desktopAppTreeSha256(appPath: string): Promise<string> {
	const root = await realpath(appPath);
	if (!(await lstat(root)).isDirectory())
		throw new DesktopInstallationError("invalid_artifact", "The app must be a directory.");
	const hash = createHash("sha256");
	let entries = 0;
	let bytes = 0;
	const pendingFiles: Promise<string>[] = [];
	// Overlap small file reads, but always feed digests to the hash in traversal order.
	const batchSize = 8;

	async function flushFiles(): Promise<void> {
		const results = await Promise.allSettled(pendingFiles.splice(0));
		for (const result of results) {
			if (result.status === "rejected") throw result.reason;
			hash.update(result.value);
		}
	}

	async function hashFile(path: string, name: string, metadata: nodeFs.Stats): Promise<string> {
		const digest = await desktopFileSha256(path);
		const after = await lstat(path);
		if (after.size !== metadata.size || after.mtimeMs !== metadata.mtimeMs || after.ino !== metadata.ino) {
			throw new DesktopInstallationError("invalid_artifact", "The app changed while it was being verified.");
		}
		return JSON.stringify(["file", name, (metadata.mode & 0o111) !== 0, metadata.size, digest]);
	}

	async function visit(directory: string): Promise<void> {
		const children = (await readdir(directory, { withFileTypes: true })).sort((left, right) =>
			left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
		);
		for (const child of children) {
			if (++entries > 60_000)
				throw new DesktopInstallationError("invalid_artifact", "The app contains too many files.");
			const path = join(directory, child.name);
			const name = relative(root, path);
			const metadata = await lstat(path);
			if (metadata.isSymbolicLink()) {
				await flushFiles();
				if (!contained(root, await realpath(path))) {
					throw new DesktopInstallationError(
						"invalid_artifact",
						"The app contains an external or invalid symbolic link.",
					);
				}
				hash.update(JSON.stringify(["link", name, await readlink(path)]));
			} else if (metadata.isDirectory()) {
				await flushFiles();
				hash.update(JSON.stringify(["directory", name]));
				await visit(path);
			} else if (metadata.isFile()) {
				bytes += metadata.size;
				if (bytes > 3 * 1024 * 1024 * 1024)
					throw new DesktopInstallationError("invalid_artifact", "The expanded app is too large.");
				const result = hashFile(path, name, metadata);
				// Traversal can reach another entry before this read settles.
				void result.catch(() => undefined);
				pendingFiles.push(result);
				if (pendingFiles.length === batchSize) await flushFiles();
			} else {
				throw new DesktopInstallationError("invalid_artifact", "The app contains a special filesystem entry.");
			}
		}
	}
	try {
		await visit(root);
		await flushFiles();
	} finally {
		await Promise.allSettled(pendingFiles);
	}
	return hash.digest("hex");
}

/** Only call for our copied app/stage, never for the caller's source app. */
export async function setDesktopTreeWritable(path: string, writable: boolean): Promise<void> {
	const metadata = await lstat(path);
	if (metadata.isSymbolicLink()) return;
	if (writable) await chmod(path, metadata.mode | 0o200);
	if (metadata.isDirectory()) {
		for (const entry of await readdir(path, { withFileTypes: true })) {
			if (!entry.isSymbolicLink()) await setDesktopTreeWritable(join(path, entry.name), writable);
		}
	}
	if (!writable) await chmod(path, metadata.mode & ~0o222);
}

/** Copy into inherited private ACLs; Windows CopyFile can clone the source's broader DACL. */
export async function copyDesktopTreePrivate(source: string, destination: string): Promise<void> {
	await ensurePrivateDirectory(destination);
	let entries = 0;
	let bytes = 0;
	// Overlap small-file copies without opening streams for the whole app tree.
	const pending: Promise<void>[] = [];
	const batchSize = 16;

	async function flushCopies(): Promise<void> {
		for (const result of await Promise.allSettled(pending.splice(0))) {
			if (result.status === "rejected") throw result.reason;
		}
	}

	async function copy(from: string, to: string): Promise<void> {
		for (const entry of await readdir(from, { withFileTypes: true })) {
			if (++entries > 60000)
				throw new DesktopInstallationError(
					"invalid_artifact",
					"The source app grew beyond the allowed file count.",
				);
			const path = join(from, entry.name),
				output = join(to, entry.name);
			const info = await lstat(path);
			if (info.isSymbolicLink())
				throw new DesktopInstallationError("invalid_artifact", "Windows app copies cannot contain reparse points.");
			if (info.isDirectory()) {
				await desktopPhysicalFileSystem.mkdir(output, { mode: 0o700 });
				await copy(path, output);
			} else if (info.isFile()) {
				bytes += info.size;
				if (bytes > 3 * 1024 * 1024 * 1024)
					throw new DesktopInstallationError("invalid_artifact", "The source app grew beyond the allowed size.");
				const transfer = pipeline(
					physicalFs.createReadStream(path),
					physicalFs.createWriteStream(output, { flags: "wx", mode: 0o600 }),
				);
				// Traversal may still be checking the next entry when a transfer fails.
				void transfer.catch(() => undefined);
				pending.push(transfer);
				if (pending.length === batchSize) await flushCopies();
			} else
				throw new DesktopInstallationError(
					"invalid_artifact",
					"The source app contains a special filesystem entry.",
				);
		}
	}
	try {
		await copy(source, destination);
		await flushCopies();
	} finally {
		// The caller can remove the stage on failure; never leave writes running.
		await Promise.allSettled(pending);
	}
}
