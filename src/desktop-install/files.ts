import { createHash } from "node:crypto";
import nodeFs from "node:fs";
import { createRequire } from "node:module";
import { isAbsolute, join, relative, sep } from "node:path";
import { Transform } from "node:stream";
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

/** Hash file content, link text and executable bits; never traverse framework aliases.
 * Windows staging can write the exact observed bytes into a new private copy as it hashes. */
export async function desktopAppTreeSha256(
	appPath: string,
	platform?: NodeJS.Platform,
	copyTo?: string,
): Promise<string> {
	const root = await realpath(appPath);
	if (!(await lstat(root)).isDirectory())
		throw new DesktopInstallationError("invalid_artifact", "The app must be a directory.");
	if (copyTo) {
		if (platform !== "win32") throw new Error("Only Windows app trees support copying during inspection.");
		if (contained(root, copyTo))
			throw new DesktopInstallationError("invalid_artifact", "The app source must not contain its private stage.");
		await ensurePrivateDirectory(copyTo);
	}
	const hash = createHash("sha256");
	let entries = 0;
	let bytes = 0;
	const pendingFiles: Promise<string>[] = [];
	const parallelFileStats = platform === "win32";
	// Overlap small file reads, but always feed digests to the hash in traversal order.
	const batchSize = 8;

	async function flushFiles(): Promise<void> {
		const results = await Promise.allSettled(pendingFiles.splice(0));
		for (const result of results) {
			if (result.status === "rejected") throw result.reason;
			hash.update(result.value);
		}
	}

	async function hashFile(path: string, name: string, metadata?: nodeFs.Stats): Promise<string> {
		metadata ??= await lstat(path);
		if (!metadata.isFile() || (parallelFileStats && metadata.nlink !== 1))
			throw new DesktopInstallationError("invalid_artifact", "The app changed while it was being verified.");
		bytes += metadata.size;
		if (bytes > 3 * 1024 * 1024 * 1024)
			throw new DesktopInstallationError("invalid_artifact", "The expanded app is too large.");
		const digest = copyTo
			? await copyPrivateFileAndHash(path, join(copyTo, name), metadata.size)
			: parallelFileStats && metadata.size <= smallFileLimit
				? createHash("sha256")
						.update(await readStableSmallFile(path, metadata.size))
						.digest("hex")
				: await desktopFileSha256(path);
		const after = await lstat(path);
		if (
			!after.isFile() ||
			(parallelFileStats && after.nlink !== 1) ||
			after.size !== metadata.size ||
			after.mtimeMs !== metadata.mtimeMs ||
			after.ino !== metadata.ino
		) {
			throw new DesktopInstallationError("invalid_artifact", "The app changed while it was being verified.");
		}
		return JSON.stringify(["file", name, (metadata.mode & 0o111) !== 0, metadata.size, digest]);
	}

	async function queueFile(result: Promise<string>): Promise<void> {
		// Traversal can reach another entry before this read settles.
		void result.catch(() => undefined);
		pendingFiles.push(result);
		if (pendingFiles.length === batchSize) await flushFiles();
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
			// Dirents only schedule likely regular files; lstat still establishes the type.
			if (parallelFileStats && child.isFile()) {
				await queueFile(hashFile(path, name));
				continue;
			}
			const metadata = await lstat(path);
			if (metadata.isSymbolicLink()) {
				if (parallelFileStats)
					throw new DesktopInstallationError(
						"invalid_artifact",
						"Windows app copies cannot contain reparse points.",
					);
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
				if (copyTo) await desktopPhysicalFileSystem.mkdir(join(copyTo, name), { mode: 0o700 });
				await visit(path);
			} else if (metadata.isFile()) {
				await queueFile(hashFile(path, name, metadata));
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

const smallFileLimit = 256 * 1024;

// Reading one extra byte detects growth without trusting a mutable file to fit the buffer.
async function readStableSmallFile(source: string, size: number): Promise<Buffer> {
	const buffer = Buffer.allocUnsafe(size + 1);
	const input = await desktopPhysicalFileSystem.open(source, "r");
	let offset = 0;
	try {
		while (offset < buffer.length) {
			const { bytesRead } = await input.read(buffer, offset, buffer.length - offset, offset);
			if (bytesRead === 0) break;
			offset += bytesRead;
		}
	} finally {
		await input.close();
	}
	if (offset !== size)
		throw new DesktopInstallationError("invalid_artifact", "An app file changed size while being read.");
	return buffer.subarray(0, size);
}

async function copyPrivateFileAndHash(source: string, destination: string, size: number): Promise<string> {
	const hash = createHash("sha256");
	const flags = { flags: "wx", mode: 0o600 } as const;
	if (size <= smallFileLimit) {
		const bytes = await readStableSmallFile(source, size);
		await desktopPhysicalFileSystem.writeFile(destination, bytes, flags);
		return hash.update(bytes).digest("hex");
	}
	let remaining = size;
	await pipeline(
		createReadStream(source, { highWaterMark: 1024 * 1024 }),
		new Transform({
			transform(chunk: Buffer, _encoding, done) {
				remaining -= chunk.length;
				if (remaining < 0)
					return done(new DesktopInstallationError("invalid_artifact", "The source app grew while being copied."));
				hash.update(chunk);
				done(null, chunk);
			},
			flush(done) {
				done(
					remaining === 0
						? undefined
						: new DesktopInstallationError("invalid_artifact", "The source app shrank while being copied."),
				);
			},
		}),
		physicalFs.createWriteStream(destination, flags),
	);
	return hash.digest("hex");
}

async function copyPrivateFile(source: string, destination: string, size: number): Promise<void> {
	if (size <= smallFileLimit) {
		await desktopPhysicalFileSystem.writeFile(destination, await readStableSmallFile(source, size), {
			flag: "wx",
			mode: 0o600,
		});
	} else {
		await pipeline(
			physicalFs.createReadStream(source, { highWaterMark: 1024 * 1024 }),
			physicalFs.createWriteStream(destination, { flags: "wx", mode: 0o600 }),
		);
	}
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

	async function transferFile(path: string, output: string, info?: nodeFs.Stats): Promise<void> {
		info ??= await lstat(path);
		if (!info.isFile())
			throw new DesktopInstallationError("invalid_artifact", "The source app changed while being copied.");
		bytes += info.size;
		if (bytes > 3 * 1024 * 1024 * 1024)
			throw new DesktopInstallationError("invalid_artifact", "The source app grew beyond the allowed size.");
		await copyPrivateFile(path, output, info.size);
	}

	async function queueCopy(transfer: Promise<void>): Promise<void> {
		// Traversal may still be checking the next entry when a transfer fails.
		void transfer.catch(() => undefined);
		pending.push(transfer);
		if (pending.length === batchSize) await flushCopies();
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
			if (entry.isFile()) {
				await queueCopy(transferFile(path, output));
				continue;
			}
			const info = await lstat(path);
			if (info.isSymbolicLink())
				throw new DesktopInstallationError("invalid_artifact", "Windows app copies cannot contain reparse points.");
			if (info.isDirectory()) {
				await desktopPhysicalFileSystem.mkdir(output, { mode: 0o700 });
				await copy(path, output);
			} else if (info.isFile()) {
				await queueCopy(transferFile(path, output, info));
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
