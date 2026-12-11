import { createHash } from "node:crypto";
import { type BigIntStats, constants, realpath } from "node:fs";
import { access, type FileHandle, link, lstat, mkdtemp, open, rename, rmdir, unlink } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, sep } from "node:path";
import { promisify } from "node:util";
import { isNodeError } from "../../src/fs/node-error.js";
import { MARKDOWN_DOCUMENT_MAX_BYTES } from "../../src/shared/markdown-document-contract.js";
import {
	applyMarkdownReplacementMetadata,
	type MarkdownReplacementMetadata,
	readMarkdownReplacementMetadata,
	verifyPrivateStagingMetadata,
} from "./markdown-document-files-metadata.js";

export interface MarkdownDiskFile {
	readonly path: string;
	readonly content: string;
}

export interface MarkdownDestination {
	readonly path: string;
}

type ErrorKind = "conflict" | "exists" | "too-large" | "invalid-file" | "failed";

const errors: Record<ErrorKind, string> = {
	conflict: "The Markdown file or its location changed on disk.",
	exists: "A file already exists at the selected location.",
	"too-large": "The Markdown file exceeds the size limit.",
	"invalid-file": "Choose a regular UTF-8 .md or .markdown file.",
	failed: "The Markdown file could not be read or written safely.",
};

export class MarkdownFileError extends Error {
	constructor(readonly kind: ErrorKind) {
		super(errors[kind]);
		this.name = "MarkdownFileError";
	}
}

type LineEnding = "\n" | "\r\n" | "\r";
type TextFormat = { readonly bom: boolean; readonly lineEnding: LineEnding };
type Directory = { readonly path: string; readonly stat: BigIntStats };
type Snapshot = {
	readonly directory: Directory;
	readonly stat: BigIntStats;
	readonly digest: string;
	readonly format: TextFormat;
};

// Only the main-process objects issued here carry a save capability. Copying
// their public fields (or supplying a different path) cannot authorize a write.
const snapshots = new WeakMap<MarkdownDiskFile, Snapshot>();
const destinationDirectories = new WeakMap<MarkdownDestination, Directory>();
// Unlike fs/promises.realpath, Darwin's native lookup returns the stored spelling on case-insensitive volumes.
const canonicalizePath = promisify(realpath.native);
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const NOFOLLOW_NONBLOCK = constants.O_NOFOLLOW | constants.O_NONBLOCK;
const PERMISSIONS = 0o777n;
const SPECIAL_PERMISSIONS = 0o7000n;
const NEW_FORMAT: TextFormat = { bom: false, lineEnding: "\n" };

export function hasMarkdownSuffix(path: string): boolean {
	const suffix = extname(path).toLowerCase();
	return suffix === ".md" || suffix === ".markdown";
}

function checkRequestedPath(path: string): void {
	if (
		process.platform !== "darwin" ||
		!isAbsolute(path) ||
		path.endsWith(sep) ||
		path.includes("\0") ||
		!hasMarkdownSuffix(path)
	)
		throw new MarkdownFileError("invalid-file");
}

function rethrow(error: unknown, invalidPath: ErrorKind): never {
	if (error instanceof MarkdownFileError) throw error;
	if (["ENOENT", "ENOTDIR", "ELOOP", "EISDIR", "ENXIO", "ENAMETOOLONG"].some((code) => isNodeError(error, code)))
		throw new MarkdownFileError(invalidPath);
	throw new MarkdownFileError("failed");
}

async function resolveDirectory(path: string): Promise<Directory> {
	const canonical = await canonicalizePath(path);
	const stat = await lstat(canonical, { bigint: true });
	if (!stat.isDirectory()) throw new MarkdownFileError("invalid-file");
	return { path: canonical, stat };
}

function sameFile(left: BigIntStats, right: BigIntStats): boolean {
	return left.dev === right.dev && left.ino === right.ino && left.birthtimeNs === right.birthtimeNs;
}

function sameContents(left: BigIntStats, right: BigIntStats): boolean {
	return sameFile(left, right) && left.size === right.size && left.mtimeNs === right.mtimeNs;
}

function samePermissions(left: BigIntStats, right: BigIntStats): boolean {
	return left.mode === right.mode && left.uid === right.uid && left.gid === right.gid;
}

function sameSnapshot(left: BigIntStats, right: BigIntStats): boolean {
	return (
		sameContents(left, right) &&
		left.ctimeNs === right.ctimeNs &&
		left.nlink === right.nlink &&
		samePermissions(left, right)
	);
}

async function isCurrentDirectory(directory: Directory): Promise<boolean> {
	const current = await lstat(directory.path, { bigint: true });
	return (
		current.isDirectory() &&
		sameFile(directory.stat, current) &&
		(await canonicalizePath(directory.path)) === directory.path
	);
}

async function assertDirectory(directory: Directory): Promise<void> {
	if (!(await isCurrentDirectory(directory))) throw new MarkdownFileError("conflict");
}

/** Capture the selected parent without following (or reserving) the destination leaf. */
export async function resolveMarkdownDestination(path: string): Promise<MarkdownDestination> {
	checkRequestedPath(path);
	try {
		const directory = await resolveDirectory(dirname(path));
		const destination: MarkdownDestination = Object.freeze({ path: join(directory.path, basename(path)) });
		destinationDirectories.set(destination, directory);
		return destination;
	} catch (error) {
		rethrow(error, "invalid-file");
	}
}

function digest(bytes: Buffer): string {
	return createHash("sha256").update(bytes).digest("hex");
}

function issue(path: string, content: string, snapshot: Snapshot): MarkdownDiskFile {
	const file: MarkdownDiskFile = Object.freeze({ path, content });
	snapshots.set(file, snapshot);
	return file;
}

async function readBytes(
	path: string,
	directory: Directory,
	expected?: { snapshot: Snapshot; metadata: "current" | "unchanged" },
): Promise<{ bytes: Buffer; stat: BigIntStats }> {
	await assertDirectory(directory);
	const named = await lstat(path, { bigint: true });
	if (!named.isFile()) throw new MarkdownFileError(expected ? "conflict" : "invalid-file");
	if (expected) {
		const { stat } = expected.snapshot;
		const matches =
			expected.metadata === "current"
				? sameFile(stat, named) && stat.size === named.size
				: sameSnapshot(stat, named);
		if (!matches) throw new MarkdownFileError("conflict");
	}
	const handle = await open(path, constants.O_RDONLY | NOFOLLOW_NONBLOCK);
	try {
		const before = await handle.stat({ bigint: true });
		if (!before.isFile() || !sameSnapshot(named, before)) throw new MarkdownFileError("conflict");
		if (before.size > MARKDOWN_DOCUMENT_MAX_BYTES) throw new MarkdownFileError("too-large");
		// Read at most the observed size plus one byte. A file growing under us
		// cannot turn this into an unbounded read, even if its reported size changes.
		const buffer = Buffer.alloc(Number(before.size) + 1);
		let length = 0;
		while (length < buffer.length) {
			const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
			if (!bytesRead) break;
			length += bytesRead;
		}
		const bytes = buffer.subarray(0, length);
		if (length > MARKDOWN_DOCUMENT_MAX_BYTES) throw new MarkdownFileError("too-large");
		if (
			length !== Number(before.size) ||
			!sameSnapshot(before, await handle.stat({ bigint: true })) ||
			!sameSnapshot(before, await lstat(path, { bigint: true })) ||
			(expected && expected.snapshot.digest !== digest(bytes))
		)
			throw new MarkdownFileError("conflict");
		await assertDirectory(directory);
		return { bytes, stat: before };
	} finally {
		await handle.close();
	}
}

function normalizeNewlines(text: string): string {
	return text.replace(/\r\n?/gu, "\n");
}

function validateText(text: string): void {
	if (/[\ud800-\udfff]/u.test(text)) throw new MarkdownFileError("invalid-file");
	for (let index = 0; index < text.length; index++) {
		const code = text.charCodeAt(index);
		if ((code < 32 && code !== 9 && code !== 10 && code !== 13) || code === 127)
			throw new MarkdownFileError("invalid-file");
	}
}

function decode(bytes: Buffer): { content: string; format: TextFormat } {
	let text: string;
	try {
		text = utf8.decode(bytes);
	} catch {
		throw new MarkdownFileError("invalid-file");
	}
	validateText(text);
	const bom = text.startsWith("\uFEFF");
	if (bom) text = text.slice(1);
	// Mixed endings retain their exact bytes on no-op saves; edits use the
	// dominant ending, with the first encountered breaking a tie.
	const counts = new Map<LineEnding, number>();
	for (const [ending] of text.matchAll(/\r\n|\r|\n/gu)) {
		const eol = ending as LineEnding;
		counts.set(eol, (counts.get(eol) ?? 0) + 1);
	}
	let lineEnding: LineEnding = "\n";
	let most = 0;
	for (const [ending, count] of counts) {
		if (count > most) {
			lineEnding = ending;
			most = count;
		}
	}
	return { content: normalizeNewlines(text), format: { bom, lineEnding } };
}

function normalizeEdit(text: string): string {
	if (text.length > 2 * MARKDOWN_DOCUMENT_MAX_BYTES) throw new MarkdownFileError("too-large");
	const content = normalizeNewlines(text);
	if (content.length > MARKDOWN_DOCUMENT_MAX_BYTES) throw new MarkdownFileError("too-large");
	validateText(content);
	return content;
}

function encode(content: string, previous: TextFormat): { format: TextFormat; bytes: Buffer } {
	// If the text literally starts with U+FEFF, emit a separate BOM so the
	// leading character survives the next read as text.
	const format = { ...previous, bom: previous.bom || content.startsWith("\uFEFF") };
	const encoded = `${format.bom ? "\uFEFF" : ""}${content.replaceAll("\n", format.lineEnding)}`;
	if (Buffer.byteLength(encoded) > MARKDOWN_DOCUMENT_MAX_BYTES) throw new MarkdownFileError("too-large");
	return { format, bytes: Buffer.from(encoded) };
}

export async function readMarkdownFile(path: string): Promise<MarkdownDiskFile> {
	checkRequestedPath(path);
	try {
		// Resolve the user-selected alias once. Subsequent saves are always to
		// the approved canonical path, even if that alias is later retargeted.
		const canonical = await canonicalizePath(path);
		checkRequestedPath(canonical);
		const directory = await resolveDirectory(dirname(canonical));
		const { bytes, stat } = await readBytes(canonical, directory);
		const { content, format } = decode(bytes);
		return issue(canonical, content, { directory, stat, digest: digest(bytes), format });
	} catch (error) {
		rethrow(error, "invalid-file");
	}
}

async function inspectWritableOriginal(path: string, expected: Snapshot) {
	await assertDirectory(expected.directory);
	const current = await lstat(path, { bigint: true });
	if (!sameSnapshot(expected.stat, current)) throw new MarkdownFileError("conflict");
	// Replacing one name of a hard-linked file silently forks its contents.
	if (current.nlink !== 1n || (current.mode & SPECIAL_PERMISSIONS) !== 0n) throw new MarkdownFileError("failed");
	await access(path, constants.W_OK);
	return readMarkdownReplacementMetadata(path);
}

async function cleanStage(directory: Directory, path: string, identity?: BigIntStats): Promise<void> {
	// Never recursively remove a directory or unlink a substituted entry.
	// If the directory moved, leave it alone rather than clean a different one.
	try {
		if (!(await isCurrentDirectory(directory))) return;
		if (identity) {
			const named = await lstat(path, { bigint: true }).catch((error: unknown) => {
				if (!isNodeError(error, "ENOENT")) throw error;
				return null;
			});
			if (named?.isFile() && sameFile(named, identity)) await unlink(path);
		}
		if (await isCurrentDirectory(directory)) await rmdir(directory.path);
	} catch {
		// A successful publication is not rolled back to clean up a temp entry.
	}
}

async function publish(
	path: string,
	directory: Directory,
	bytes: Buffer,
	replacement?: { readonly snapshot: Snapshot; readonly metadata: MarkdownReplacementMetadata },
): Promise<BigIntStats> {
	await assertDirectory(directory);
	// Private same-filesystem staging makes the content inaccessible through
	// the temp name, even after applying the original file's mode.
	const temporary = await mkdtemp(join(directory.path, ".quarterdeck-markdown-"));
	const stage = { path: temporary, stat: await lstat(temporary, { bigint: true }) };
	const stagedFile = join(temporary, "document");
	let handle: FileHandle | undefined;
	let identity: BigIntStats | undefined;
	try {
		let prepared: BigIntStats;
		try {
			if ((stage.stat.mode & 0o7777n) !== 0o700n) throw new MarkdownFileError("failed");
			await assertDirectory(stage);
			await verifyPrivateStagingMetadata(temporary, "d");
			handle = await open(
				stagedFile,
				constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW_NONBLOCK,
				0o600,
			);
			identity = await handle.stat({ bigint: true });
			await verifyPrivateStagingMetadata(stagedFile, "-");
			await handle.writeFile(bytes);
			if (replacement) {
				await applyMarkdownReplacementMetadata(stagedFile, replacement.metadata);
				const original = replacement.snapshot.stat;
				if (identity.uid !== original.uid || identity.gid !== original.gid)
					await handle.chown(Number(original.uid), Number(original.gid));
				await handle.chmod(Number(original.mode & PERMISSIONS));
			}
			await handle.sync();
			prepared = await handle.stat({ bigint: true });
			if (replacement) {
				if (!samePermissions(prepared, replacement.snapshot.stat)) throw new MarkdownFileError("failed");
				// Check bytes after staging as well as file identity and metadata.
				await readBytes(path, directory, { snapshot: replacement.snapshot, metadata: "unchanged" });
			}
			await assertDirectory(stage);
			if (!sameSnapshot(prepared, await lstat(stagedFile, { bigint: true })))
				throw new MarkdownFileError("conflict");
			await assertDirectory(directory);
			if (replacement) {
				// POSIX rename isn't compare-and-swap. Recheck as late as possible;
				// an uncooperative writer can still race the final rename syscall.
				if (!sameSnapshot(replacement.snapshot.stat, await lstat(path, { bigint: true })))
					throw new MarkdownFileError("conflict");
				await rename(stagedFile, path);
			} else {
				try {
					await link(stagedFile, path);
				} catch (error) {
					if (isNodeError(error, "EEXIST")) throw new MarkdownFileError("exists");
					throw error;
				}
			}
		} finally {
			await cleanStage(stage, stagedFile, identity);
		}
		await assertDirectory(directory);
		const saved = await handle.stat({ bigint: true });
		if (
			saved.nlink !== 1n ||
			!sameContents(prepared, saved) ||
			!samePermissions(prepared, saved) ||
			!sameSnapshot(saved, await lstat(path, { bigint: true }))
		)
			throw new MarkdownFileError("conflict");
		return saved;
	} finally {
		await handle?.close().catch(() => undefined);
	}
}

export async function saveMarkdownFile(file: MarkdownDiskFile, content: string): Promise<MarkdownDiskFile> {
	const expected = snapshots.get(file);
	if (!expected) throw new MarkdownFileError("invalid-file");
	try {
		const { path } = file;
		const { directory } = expected;
		const normalized = normalizeEdit(content);
		// Finder and other tools can update metadata without touching document
		// bytes. Accept those changes before Save, then fence the fresh snapshot.
		const original = await readBytes(path, directory, { snapshot: expected, metadata: "current" });
		if (normalized === file.content) return file;
		const snapshot = { ...expected, stat: original.stat };
		const { bytes, format } = encode(normalized, snapshot.format);
		const metadata = await inspectWritableOriginal(path, snapshot);
		const stat = await publish(path, directory, bytes, { snapshot, metadata });
		return issue(path, normalized, { directory, stat, digest: digest(bytes), format });
	} catch (error) {
		rethrow(error, "conflict");
	}
}

export async function createMarkdownFile(
	destination: MarkdownDestination,
	content: string,
	source?: MarkdownDiskFile,
): Promise<MarkdownDiskFile> {
	const directory = destinationDirectories.get(destination);
	const sourceSnapshot = source && snapshots.get(source);
	if (!directory || (source && !sourceSnapshot)) throw new MarkdownFileError("invalid-file");
	const { path } = destination;
	try {
		await assertDirectory(directory);
		const existing = await lstat(path).catch((error: unknown) => {
			if (!isNodeError(error, "ENOENT")) throw error;
			return null;
		});
		if (existing) throw new MarkdownFileError("exists");
		const normalized = normalizeEdit(content);
		// Save As also rescues conflicted drafts. Use the format already issued
		// with the source capability rather than reading its path again.
		const { bytes, format } = encode(normalized, sourceSnapshot?.format ?? NEW_FORMAT);
		const stat = await publish(path, directory, bytes);
		return issue(path, normalized, { directory, stat, digest: digest(bytes), format });
	} catch (error) {
		rethrow(error, "conflict");
	}
}
