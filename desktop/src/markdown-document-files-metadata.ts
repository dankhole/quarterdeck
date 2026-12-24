import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);
const MAX_ATTRIBUTE_BYTES = 16 * 1024;
const PROVENANCE_ATTRIBUTE = "com.apple.provenance";
const TRANSFERABLE_ATTRIBUTES = new Set([
	"com.apple.FinderInfo",
	"com.apple.TextEncoding",
	"com.apple.lastuseddate#PS",
	"com.apple.metadata:_kMDItemUserTags",
	"com.apple.metadata:kMDItemDownloadedDate",
	"com.apple.metadata:kMDItemFinderComment",
	"com.apple.metadata:kMDItemWhereFroms",
	"com.apple.quarantine",
]);
const commandOptions = {
	encoding: "utf8",
	env: { LC_ALL: "C" },
	timeout: 3_000,
	killSignal: "SIGKILL",
	maxBuffer: 64 * 1024,
} as const;

type Attribute = { readonly name: string; readonly hex: string };
export type MarkdownReplacementMetadata = readonly Attribute[];

function unsupportedMetadata(): never {
	throw new Error("Cannot safely replace a file with this macOS filesystem metadata.");
}

async function listAttributes(path: string, type: "-" | "d"): Promise<Array<{ name: string; size: number }>> {
	// Node does not expose Darwin ACLs, file flags or extended attributes.
	// This fixed system command inspects metadata without following the leaf,
	// opening file data or copying resource forks. Numeric IDs and escaped
	// filenames keep its output independent of account names and filenames.
	const { stdout } = await run("/bin/ls", ["-ldOe@nb", path], commandOptions);
	const [header, ...rows] = stdout.trimEnd().split("\n");
	if (
		!header.startsWith(type) ||
		!/^.{10}[ @] +\d+ +\d+ +\d+ +- +\d+ /u.test(header) ||
		(header[10] === "@" && rows.length === 0)
	)
		unsupportedMetadata();
	const attributes: Array<{ name: string; size: number }> = [];
	for (const line of rows) {
		const match = /^\t(\S+)\t(\d+) *$/u.exec(line);
		if (!match) unsupportedMetadata(); // An ACL entry or unexpected output.
		const [, name, size] = match;
		// The OS sets its own provenance when creating a new inode. Don't copy
		// that kernel-owned value back (unlike the original download quarantine).
		if (name === PROVENANCE_ATTRIBUTE) continue;
		if (!TRANSFERABLE_ATTRIBUTES.has(name) || Number(size) > MAX_ATTRIBUTE_BYTES) unsupportedMetadata();
		attributes.push({ name, size: Number(size) });
	}
	return attributes;
}

async function readHex(path: string, name: string): Promise<string> {
	const { stdout } = await run("/usr/bin/xattr", ["-psx", name, path], commandOptions);
	const hex = stdout.replace(/\s/gu, "").toLowerCase();
	if (!/^(?:[\da-f]{2})*$/u.test(hex) || hex.length > 2 * MAX_ATTRIBUTE_BYTES) unsupportedMetadata();
	return hex;
}

/** Preserve ordinary Finder/download metadata without copying unbounded file data. */
export async function readMarkdownReplacementMetadata(path: string): Promise<MarkdownReplacementMetadata> {
	const attributes: Attribute[] = [];
	for (const { name, size } of await listAttributes(path, "-")) {
		const hex = await readHex(path, name);
		if (hex.length !== 2 * size) unsupportedMetadata();
		attributes.push({ name, hex });
	}
	return attributes;
}

export async function verifyPrivateStagingMetadata(path: string, type: "-" | "d"): Promise<void> {
	if ((await listAttributes(path, type)).length !== 0) unsupportedMetadata();
}

export async function applyMarkdownReplacementMetadata(
	path: string,
	attributes: MarkdownReplacementMetadata,
): Promise<void> {
	for (const { name, hex } of attributes) {
		await run("/usr/bin/xattr", ["-wsx", name, hex, path], commandOptions);
		if ((await readHex(path, name)) !== hex) unsupportedMetadata();
	}
}
