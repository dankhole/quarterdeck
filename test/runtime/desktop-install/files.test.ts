import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { copyDesktopTreePrivate, desktopAppTreeSha256 } from "../../../src/desktop-install/files.js";

let root: string;
let source: string;
let destination: string;

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "quarterdeck-private-copy-"));
	source = join(root, "source");
	destination = join(root, "stage");
	await mkdir(source);
});

afterEach(async () => {
	await rm(root, { force: true, recursive: true });
});

describe("private desktop tree copy", () => {
	it("copies multiple batches and the trailing files across directories", async () => {
		for (const directory of [source, join(source, "nested")]) {
			await mkdir(directory, { recursive: true });
			for (let i = 0; i < 19; i++) await writeFile(join(directory, `file-${i}`), `content-${i}`);
		}
		await mkdir(join(source, "empty"));
		await writeFile(join(source, "zero-bytes"), "");
		await writeFile(join(source, "large"), Buffer.alloc(1024 * 1024 + 1, 0xff));
		await copyDesktopTreePrivate(source, destination);
		const expected = await desktopAppTreeSha256(source);
		expect(await desktopAppTreeSha256(destination)).toBe(expected);
		expect(await desktopAppTreeSha256(destination, "win32")).toBe(expected);
		const combined = join(root, "combined");
		expect(await desktopAppTreeSha256(source, "win32", combined)).toBe(expected);
		expect(await desktopAppTreeSha256(combined, "win32")).toBe(expected);
		await writeFile(join(destination, "nested", "file-3"), "corrupt-3");
		expect(await desktopAppTreeSha256(destination, "win32")).not.toBe(expected);
	});

	it("rejects reparse points instead of copying the linked directory", async () => {
		const sibling = join(root, "sibling");
		await mkdir(sibling);
		await writeFile(join(sibling, "unrelated"), "do not copy");
		await symlink(sibling, join(source, "link"), "junction");
		await expect(copyDesktopTreePrivate(source, destination)).rejects.toMatchObject({ code: "invalid_artifact" });
		await expect(desktopAppTreeSha256(source, "win32", destination)).rejects.toMatchObject({
			code: "invalid_artifact",
		});
		await expect(readFile(join(destination, "link", "unrelated"))).rejects.toMatchObject({ code: "ENOENT" });
	});

	it("propagates a transfer failure without overwriting an existing file", async () => {
		await mkdir(destination);
		await writeFile(join(source, "collision"), "new bytes");
		await writeFile(join(destination, "collision"), "original bytes");
		await expect(copyDesktopTreePrivate(source, destination)).rejects.toMatchObject({ code: "EEXIST" });
		expect(await readFile(join(destination, "collision"), "utf8")).toBe("original bytes");
	});
});
