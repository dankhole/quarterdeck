import { execFileSync } from "node:child_process";
import { constants } from "node:fs";
import type * as fileSystem from "node:fs/promises";
import {
	chmod,
	link,
	lstat,
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	realpath,
	rename,
	rm,
	symlink,
	unlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isNodeError } from "../../src/fs/node-error.js";
import { MARKDOWN_DOCUMENT_MAX_BYTES } from "../../src/shared/markdown-document-contract.js";
import {
	createMarkdownFile,
	hasMarkdownSuffix,
	MarkdownFileError,
	readMarkdownFile,
	resolveMarkdownDestination,
	saveMarkdownFile,
} from "../src/markdown-document-files.js";

const { openDocument, publishReplacement } = vi.hoisted(() => ({
	openDocument: vi.fn<typeof fileSystem.open>(),
	publishReplacement: vi.fn<typeof rename>(),
}));
vi.mock("node:fs/promises", async (importOriginal) => {
	const real = await importOriginal<typeof fileSystem>();
	return { ...real, open: openDocument, rename: publishReplacement };
});

it("allows only the two case-insensitive Markdown suffixes", () => {
	for (const name of ["README.md", "README.MarkDown"]) expect(hasMarkdownSuffix(name)).toBe(true);
	for (const name of [".md", "README.txt", "README.mdx", "README.md.txt"]) expect(hasMarkdownSuffix(name)).toBe(false);
});

describe.skipIf(process.platform !== "darwin")("standalone Markdown files on macOS", () => {
	let dir: string;
	let path: string;

	beforeEach(async () => {
		dir = await realpath(await mkdtemp(join(tmpdir(), "quarterdeck-markdown-files-")));
		path = join(dir, "README.md");
		const real = await vi.importActual<typeof fileSystem>("node:fs/promises");
		openDocument.mockImplementation(real.open);
		publishReplacement.mockImplementation(real.rename);
	});

	afterEach(async () => {
		openDocument.mockReset();
		publishReplacement.mockReset();
		await rm(dir, { recursive: true, force: true });
	});

	it("normalizes editor input and preserves the BOM, CRLF and original permissions through repeated saves", async () => {
		await writeFile(path, "\uFEFF# First\r\nsecond\r\n");
		await chmod(path, 0o640);
		const original = await readMarkdownFile(path);
		expect(original).toEqual({ path, content: "# First\nsecond\n" });
		const saved = await saveMarkdownFile(original, "# Changed\nnew\n");
		expect(saved.content).toBe("# Changed\nnew\n");
		expect(await readFile(path, "utf8")).toBe("\uFEFF# Changed\r\nnew\r\n");
		await saveMarkdownFile(saved, "last\n");
		expect(await readFile(path, "utf8")).toBe("\uFEFFlast\r\n");
		expect((await lstat(path)).mode & 0o777).toBe(0o640);
		expect(await readdir(dir)).toEqual(["README.md"]);
	});

	it.each([
		["LF", "one\ntwo\n", "edit\nline\n"],
		["CR", "one\rtwo\r", "edit\rline\r"],
		["mixed", "one\r\ntwo\nthree\r\n", "edit\r\nline\r\n"],
	])("preserves the %s convention when editing and never rewrites a no-op", async (_label, initial, expected) => {
		await writeFile(path, initial);
		const file = await readMarkdownFile(path);
		expect(await saveMarkdownFile(file, file.content)).toBe(file);
		expect(await readFile(path, "utf8")).toBe(initial);
		await saveMarkdownFile(file, "edit\nline\n");
		expect(await readFile(path, "utf8")).toBe(expected);
	});

	it("resolves a selected symlink once, never following it again for Save", async () => {
		const alias = join(dir, "alias.MARKDOWN");
		const elsewhere = join(dir, "elsewhere.md");
		await writeFile(path, "first");
		await writeFile(elsewhere, "elsewhere");
		await symlink(path, alias);
		const file = await readMarkdownFile(alias);
		expect(file.path).toBe(path);
		expect(file.path).toBe((await readMarkdownFile(path)).path);
		await unlink(alias);
		await symlink(elsewhere, alias);
		await saveMarkdownFile(file, "first, edited");
		expect(await readFile(path, "utf8")).toBe("first, edited");
		expect(await readFile(elsewhere, "utf8")).toBe("elsewhere");
	});

	it("uses the stored spelling of paths on a case-insensitive volume", async ({ skip }) => {
		const parent = join(dir, "Actual-Parent");
		const original = join(parent, "Actual-Name.MarkDown");
		await mkdir(parent);
		await writeFile(original, "original");
		const lowerCaseParent = join(dir, "actual-parent");
		const lowerCasePath = join(lowerCaseParent, "actual-name.markdown");
		try {
			await lstat(lowerCasePath);
		} catch (error) {
			if (!isNodeError(error, "ENOENT")) throw error;
			skip("The temporary volume is case-sensitive");
			return;
		}
		expect((await readMarkdownFile(lowerCasePath)).path).toBe(original);
		expect(await resolveMarkdownDestination(join(lowerCaseParent, "picked.md"))).toEqual({
			path: join(parent, "picked.md"),
		});
	});

	it("opens a moved file at its new canonical path, not the stale path", async () => {
		await writeFile(path, "original");
		const file = await readMarkdownFile(path);
		const moved = join(dir, "moved.md");
		await rename(path, moved);
		const reopened = await readMarkdownFile(moved);
		expect(reopened).toEqual({ path: moved, content: file.content });
		await expect(saveMarkdownFile(file, "stale edit")).rejects.toMatchObject({ kind: "conflict" });
		await saveMarkdownFile(reopened, "new edit");
		expect(await readFile(moved, "utf8")).toBe("new edit");
	});

	it("uses the approved canonical parent for new files and refuses every existing destination", async () => {
		const child = join(dir, "folder");
		const alias = join(dir, "parent-alias");
		await mkdir(child);
		await symlink(child, alias);
		const throughAlias = join(alias, "new.markdown");
		const canonical = join(child, "new.markdown");
		const destination = await resolveMarkdownDestination(throughAlias);
		expect(destination).toEqual({ path: canonical });
		await unlink(alias);
		await symlink(dir, alias);
		const created = await createMarkdownFile(destination, "# New\r\nhello\r");
		expect(created).toEqual({ path: canonical, content: "# New\nhello\n" });
		expect(await readFile(canonical, "utf8")).toBe(created.content);
		expect((await lstat(canonical)).mode & 0o777).toBe(0o600);
		await expect(createMarkdownFile(destination, "clobber")).rejects.toMatchObject({ kind: "exists" });
		const dangling = join(child, "dangling.md");
		await symlink("nothing", dangling);
		await expect(createMarkdownFile(await resolveMarkdownDestination(dangling), "clobber")).rejects.toMatchObject({
			kind: "exists",
		});
		expect((await lstat(dangling)).isSymbolicLink()).toBe(true);
		expect(await readFile(canonical, "utf8")).toBe(created.content);
		expect((await readdir(child)).sort()).toEqual(["dangling.md", "new.markdown"]);
	});

	it("rejects a destination whose selected parent was replaced by another directory", async () => {
		const parent = join(dir, "folder");
		const moved = join(dir, "moved-folder");
		await mkdir(parent);
		const destination = await resolveMarkdownDestination(join(parent, "new.md"));
		await rename(parent, moved);
		await mkdir(parent);
		await expect(createMarkdownFile(destination, "new")).rejects.toMatchObject({ kind: "conflict" });
		expect(await readdir(parent)).toEqual([]);
		expect(await readdir(moved)).toEqual([]);
	});

	it.each(["changed", "deleted"])("keeps the source BOM and dominant newlines in Save As when %s", async (change) => {
		await writeFile(path, "\uFEFFone\r\ntwo\nthree\r\n");
		const source = await readMarkdownFile(path);
		if (change === "changed") await writeFile(path, "an external edit\n");
		else await unlink(path);
		await expect(saveMarkdownFile(source, "keep my draft\n")).rejects.toMatchObject({ kind: "conflict" });
		const copy = join(dir, "my-draft.md");
		const created = await createMarkdownFile(await resolveMarkdownDestination(copy), "keep my draft\n", source);
		expect(created).toEqual({ path: copy, content: "keep my draft\n" });
		expect(await readFile(copy, "utf8")).toBe("\uFEFFkeep my draft\r\n");
	});

	it("exclusively publishes one complete file when creates race", async () => {
		const destination = await resolveMarkdownDestination(path);
		const contents = ["# a\n".repeat(4096), "# b\n".repeat(4096)];
		const results = await Promise.allSettled(contents.map((content) => createMarkdownFile(destination, content)));
		const winner = results.find((result) => result.status === "fulfilled");
		expect(results.filter(({ status }) => status === "fulfilled")).toHaveLength(1);
		expect(results.find((result) => result.status === "rejected")).toMatchObject({ reason: { kind: "exists" } });
		const bytes = await readFile(path, "utf8");
		expect(bytes).toBe(winner?.value.content);
		expect(contents).toContain(bytes);
		expect(await readdir(dir)).toEqual(["README.md"]);
	});

	it("detects changed contents, deletion, and a byte-identical replacement", async () => {
		await writeFile(path, "original");
		const file = await readMarkdownFile(path);
		await writeFile(path, "modified");
		await expect(saveMarkdownFile(file, "my edits")).rejects.toMatchObject({ kind: "conflict" });
		expect(await readFile(path, "utf8")).toBe("modified");
		await unlink(path);
		await expect(saveMarkdownFile(file, "my edits")).rejects.toMatchObject({ kind: "conflict" });
		await writeFile(path, "original");
		await expect(saveMarkdownFile(file, "my edits")).rejects.toMatchObject({ kind: "conflict" });
		expect(await readFile(path, "utf8")).toBe("original");
		expect(await readdir(dir)).toEqual(["README.md"]);
	});

	it("refuses an alternate path inferred from a copied capability", async () => {
		await writeFile(path, "original");
		const file = await readMarkdownFile(path);
		await expect(saveMarkdownFile({ ...file }, "forged")).rejects.toMatchObject({ kind: "invalid-file" });
		const alternate = join(dir, "elsewhere.md");
		await expect(saveMarkdownFile({ ...file, path: alternate }, "forged")).rejects.toBeInstanceOf(MarkdownFileError);
		const destination = await resolveMarkdownDestination(alternate);
		await expect(createMarkdownFile({ ...destination }, "forged")).rejects.toMatchObject({ kind: "invalid-file" });
		await expect(createMarkdownFile(destination, "forged", { ...file })).rejects.toMatchObject({
			kind: "invalid-file",
		});
		expect(await readdir(dir)).toEqual(["README.md"]);
	});

	it("does not follow a leaf or parent substituted after opening", async () => {
		const parent = join(dir, "folder");
		const oldParent = join(dir, "moved");
		const other = join(dir, "other");
		await mkdir(parent);
		await mkdir(other);
		const original = join(parent, "leaf.md");
		const target = join(other, "leaf.md");
		await writeFile(original, "original");
		await writeFile(target, "target");
		const file = await readMarkdownFile(original);
		await unlink(original);
		await symlink(target, original);
		await expect(saveMarkdownFile(file, "new")).rejects.toMatchObject({ kind: "conflict" });
		await rename(parent, oldParent);
		await symlink(other, parent);
		await expect(saveMarkdownFile(file, "new")).rejects.toMatchObject({ kind: "conflict" });
		expect(await readFile(target, "utf8")).toBe("target");
	});

	it("rejects nonregular files without a writer and refuses unsupported suffixes and encodings", async () => {
		await mkdir(join(dir, "folder.md"));
		execFileSync("/usr/bin/mkfifo", [path]);
		for (const invalid of [path, join(dir, "folder.md"), join(dir, "missing.md")]) {
			await expect(readMarkdownFile(invalid)).rejects.toMatchObject({ kind: "invalid-file" });
		}
		const unsupported = join(dir, "unsupported.mdx");
		const alias = join(dir, "alias.md");
		await writeFile(unsupported, "a valid string");
		await symlink(unsupported, alias);
		await expect(readMarkdownFile(alias)).rejects.toMatchObject({ kind: "invalid-file" });
		await expect(resolveMarkdownDestination(unsupported)).rejects.toMatchObject({ kind: "invalid-file" });
		await expect(resolveMarkdownDestination(join(dir, "missing", "new.md"))).rejects.toMatchObject({
			kind: "invalid-file",
		});
		await unlink(path);
		for (const bytes of [
			Buffer.from([0xc3, 0x28]),
			Buffer.from([0xff, 0xfe, 0x3e, 0xdf]),
			Buffer.from("# binary\0"),
		]) {
			await writeFile(path, bytes);
			await expect(readMarkdownFile(path)).rejects.toMatchObject({ kind: "invalid-file" });
		}
		const destination = await resolveMarkdownDestination(join(dir, "new.md"));
		await expect(createMarkdownFile(destination, "\ud800")).rejects.toMatchObject({ kind: "invalid-file" });
	});

	it("does not block when a regular file becomes a FIFO just before open", async () => {
		await writeFile(path, "original");
		const actual = await vi.importActual<typeof fileSystem>("node:fs/promises");
		openDocument.mockImplementationOnce(async (file, flags, mode) => {
			const required = constants.O_NOFOLLOW | constants.O_NONBLOCK;
			// Make a missing flag fail rather than leave the test waiting on a FIFO writer.
			if (typeof flags !== "number" || (flags & required) !== required) throw new Error("Unsafe open flags");
			await unlink(path);
			execFileSync("/usr/bin/mkfifo", [path]);
			return actual.open(file, flags, mode);
		});
		await expect(readMarkdownFile(path)).rejects.toMatchObject({ kind: "conflict" });
		expect((await lstat(path)).isFIFO()).toBe(true);
	});

	it("enforces the encoded byte limit including UTF-8, BOM and expanded CRLF", async () => {
		await writeFile(path, "é".repeat(MARKDOWN_DOCUMENT_MAX_BYTES / 2));
		expect((await readMarkdownFile(path)).content).toHaveLength(MARKDOWN_DOCUMENT_MAX_BYTES / 2);
		await writeFile(path, Buffer.alloc(MARKDOWN_DOCUMENT_MAX_BYTES + 1, "a"));
		await expect(readMarkdownFile(path)).rejects.toMatchObject({ kind: "too-large" });
		const destination = await resolveMarkdownDestination(join(dir, "large.md"));
		const tooLarge = "é".repeat(MARKDOWN_DOCUMENT_MAX_BYTES / 2 + 1);
		await expect(createMarkdownFile(destination, tooLarge)).rejects.toMatchObject({ kind: "too-large" });
		await writeFile(path, "\uFEFF# first\r\n");
		const file = await readMarkdownFile(path);
		await expect(saveMarkdownFile(file, `${"a".repeat(MARKDOWN_DOCUMENT_MAX_BYTES - 1)}\n`)).rejects.toMatchObject({
			kind: "too-large",
		});
		expect(await readdir(dir)).toEqual(["README.md"]);
	});

	it("leaves the original and removes its private staging data if publication fails", async () => {
		await writeFile(path, "original");
		publishReplacement.mockRejectedValueOnce(Object.assign(new Error("rename failed"), { code: "EACCES" }));
		const file = await readMarkdownFile(path);
		await expect(saveMarkdownFile(file, "edits")).rejects.toMatchObject({ kind: "failed" });
		expect(await readFile(path, "utf8")).toBe("original");
		expect(await readdir(dir)).toEqual(["README.md"]);
		await expect(saveMarkdownFile(file, "retry")).resolves.toMatchObject({ content: "retry" });
	});

	it("does not unlink a different file substituted for the private staging entry", async () => {
		await writeFile(path, "original");
		let stagedPath = "";
		const real = await vi.importActual<typeof fileSystem>("node:fs/promises");
		publishReplacement.mockImplementationOnce(async (from) => {
			stagedPath = String(from);
			await real.rename(stagedPath, `${stagedPath}-moved`);
			await writeFile(stagedPath, "substituted");
			throw Object.assign(new Error("rename failed"), { code: "EACCES" });
		});
		await expect(saveMarkdownFile(await readMarkdownFile(path), "edits")).rejects.toMatchObject({ kind: "failed" });
		expect(await readFile(path, "utf8")).toBe("original");
		expect(await readFile(stagedPath, "utf8")).toBe("substituted");
	});

	it("preserves download provenance and Finder tags byte-for-byte while editing", async () => {
		function plist(items: string[]): Buffer {
			return execFileSync("/usr/bin/plutil", ["-convert", "binary1", "-o", "-", "--", "-"], {
				input: JSON.stringify(items),
			});
		}
		const attributes = new Map([
			["com.apple.quarantine", Buffer.from("0081;12345678;Safari;")],
			["com.apple.metadata:kMDItemWhereFroms", plist(["https://example.org/README.md"])],
			["com.apple.metadata:_kMDItemUserTags", plist(["Blue\n4"])],
		]);
		await writeFile(path, "# Download\r\n");
		for (const [name, bytes] of attributes)
			execFileSync("/usr/bin/xattr", ["-wx", name, bytes.toString("hex"), path]);
		const file = await readMarkdownFile(path);
		await expect(saveMarkdownFile(file, "# Edited 🎉\n")).resolves.toMatchObject({ content: "# Edited 🎉\n" });
		expect(await readFile(path, "utf8")).toBe("# Edited 🎉\r\n");
		for (const [name, bytes] of attributes) {
			const raw = execFileSync("/usr/bin/xattr", ["-px", name, path], { encoding: "utf8" });
			expect(Buffer.from(raw.replace(/\s/gu, ""), "hex")).toEqual(bytes);
		}
	});

	it("preserves current permissions and a Finder attribute added after opening", async () => {
		await writeFile(path, "original");
		await chmod(path, 0o600);
		const file = await readMarkdownFile(path);
		await chmod(path, 0o640);
		const name = "com.apple.lastuseddate#PS";
		const hex = "02000000000000000000000000000000";
		execFileSync("/usr/bin/xattr", ["-wx", name, hex, path]);
		await expect(saveMarkdownFile(file, file.content)).resolves.toBe(file);
		await saveMarkdownFile(file, "my edit");
		expect(await readFile(path, "utf8")).toBe("my edit");
		expect((await lstat(path)).mode & 0o777).toBe(0o640);
		const current = execFileSync("/usr/bin/xattr", ["-px", name, path], { encoding: "utf8" });
		expect(current.replace(/\s/gu, "")).toBe(hex);
	});

	it("rejects a Finder attribute change during Save and does not overwrite it", async () => {
		await writeFile(path, "original");
		const file = await readMarkdownFile(path);
		const name = "com.apple.TextEncoding";
		const value = "UTF-8;134217984";
		const real = await vi.importActual<typeof fileSystem>("node:fs/promises");
		openDocument.mockImplementation(async (file, flags, mode) => {
			if (typeof flags === "number" && (flags & constants.O_CREAT) !== 0)
				execFileSync("/usr/bin/xattr", ["-w", name, value, path]);
			return real.open(file, flags, mode);
		});
		await expect(saveMarkdownFile(file, "my edit")).rejects.toMatchObject({ kind: "conflict" });
		expect(await readFile(path, "utf8")).toBe("original");
		expect(execFileSync("/usr/bin/xattr", ["-p", name, path], { encoding: "utf8" }).trim()).toBe(value);
		expect(await readdir(dir)).toEqual(["README.md"]);
	});

	it("refuses to split a hard link or discard unsupported metadata during replacement", async () => {
		await writeFile(path, "original");
		const alias = join(dir, "hardlink.md");
		await link(path, alias);
		expect((await readMarkdownFile(alias)).path).toBe(alias);
		await expect(saveMarkdownFile(await readMarkdownFile(path), "edits")).rejects.toMatchObject({ kind: "failed" });
		expect(await readFile(alias, "utf8")).toBe("original");
		await unlink(alias);
		execFileSync("/usr/bin/xattr", ["-w", "com.example.note", "keep this", path]);
		await expect(saveMarkdownFile(await readMarkdownFile(path), "edits")).rejects.toMatchObject({ kind: "failed" });
		expect(execFileSync("/usr/bin/xattr", ["-p", "com.example.note", path], { encoding: "utf8" }).trim()).toBe(
			"keep this",
		);
		execFileSync("/usr/bin/xattr", ["-d", "com.example.note", path]);
		execFileSync("/bin/chmod", ["+a", "everyone deny writeattr", path]);
		await expect(saveMarkdownFile(await readMarkdownFile(path), "edits")).rejects.toMatchObject({ kind: "failed" });
		expect(await readFile(path, "utf8")).toBe("original");
		expect(await readdir(dir)).toEqual(["README.md"]);
	});
});
