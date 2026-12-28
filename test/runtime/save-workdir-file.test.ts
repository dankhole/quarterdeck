import { chmodSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
	MAX_WORKDIR_FILE_EDIT_SIZE,
	readWorkdirFile,
	saveWorkdirFile,
	WORKDIR_FILE_TOO_LARGE_TO_EDIT_MESSAGE,
	WorkdirFileConflictError,
} from "../../src/workdir";
import { initGitRepository } from "../utilities/git-env";
import { useProcessTestBudget } from "../utilities/process-test-budget";
import { createTempDir } from "../utilities/temp-dir";
import { listPagedWorkdirFiles } from "../utilities/workdir-listing";

useProcessTestBudget();

function requireContentHash(contentHash: string | undefined): string {
	expect(contentHash).toBeTruthy();
	return contentHash ?? "";
}

describe("workdir file editing", () => {
	it("reads valid file names with leading spaces", async () => {
		const { path: repoPath, cleanup } = createTempDir("quarterdeck-read-leading-space-");
		try {
			writeFileSync(join(repoPath, " leading.txt"), "content\n", "utf8");

			const loaded = await readWorkdirFile(repoPath, " leading.txt");

			expect(loaded.content).toBe("content\n");
		} finally {
			cleanup();
		}
	});

	it("reads valid file names that begin with two dots", async () => {
		const { path: repoPath, cleanup } = createTempDir("quarterdeck-read-dot-prefix-");
		try {
			writeFileSync(join(repoPath, "..notes"), "content\n", "utf8");

			const loaded = await readWorkdirFile(repoPath, "..notes");

			expect(loaded.content).toBe("content\n");
		} finally {
			cleanup();
		}
	});

	it("rejects reads that traverse outside the worktree", async () => {
		const { path: repoPath, cleanup } = createTempDir("quarterdeck-read-workdir-traversal-");
		try {
			await expect(readWorkdirFile(repoPath, "../outside.txt")).rejects.toThrow(
				"Path resolves outside the worktree.",
			);
		} finally {
			cleanup();
		}
	});

	it("rejects reads through a directory link that escapes the worktree", async () => {
		const { path: repoPath, cleanup } = createTempDir("quarterdeck-read-workdir-link-");
		const { path: outsidePath, cleanup: cleanupOutside } = createTempDir("quarterdeck-read-workdir-outside-");
		try {
			writeFileSync(join(outsidePath, "secret.txt"), "secret\n", "utf8");
			symlinkSync(outsidePath, join(repoPath, "linked"), process.platform === "win32" ? "junction" : "dir");

			await expect(readWorkdirFile(repoPath, "linked/secret.txt")).rejects.toThrow(
				"Path resolves outside the worktree.",
			);
		} finally {
			cleanup();
			cleanupOutside();
		}
	});

	it("saves text files when the loaded content hash still matches", async () => {
		const { path: repoPath, cleanup } = createTempDir("quarterdeck-save-workdir-file-");
		try {
			mkdirSync(join(repoPath, "src"), { recursive: true });
			writeFileSync(join(repoPath, "src", "app.ts"), "const value = 1;\n", "utf8");

			const loaded = await readWorkdirFile(repoPath, "src/app.ts");
			const loadedHash = requireContentHash(loaded.contentHash);

			const saved = await saveWorkdirFile(repoPath, "src/app.ts", "const value = 2;\n", loadedHash);

			expect(readFileSync(join(repoPath, "src", "app.ts"), "utf8")).toBe("const value = 2;\n");
			expect(saved).toMatchObject({
				content: "const value = 2;\n",
				language: "typescript",
				binary: false,
				truncated: false,
				editable: true,
			});
			expect(saved.contentHash).toBeTruthy();
			expect(saved.contentHash).not.toBe(loaded.contentHash);
		} finally {
			cleanup();
		}
	});

	it.each([".gitignore", "nested/.gitignore"])("refreshes a warm file listing after saving %s", async (ignorePath) => {
		const { path: repoPath, cleanup } = createTempDir("quarterdeck-save-ignore-listing-");
		try {
			initGitRepository(repoPath);
			const prefix = ignorePath.startsWith("nested/") ? "nested/" : "";
			mkdirSync(join(repoPath, prefix, "dist"), { recursive: true });
			writeFileSync(join(repoPath, ignorePath), "", "utf8");
			writeFileSync(join(repoPath, prefix, "dist", "output.txt"), "output\n", "utf8");
			expect(await listPagedWorkdirFiles(repoPath)).toContain(`${prefix}dist/output.txt`);
			const loaded = await readWorkdirFile(repoPath, ignorePath);

			await saveWorkdirFile(repoPath, ignorePath, "dist/\n", requireContentHash(loaded.contentHash));

			expect(await listPagedWorkdirFiles(repoPath)).not.toContain(`${prefix}dist/output.txt`);
		} finally {
			cleanup();
		}
	});

	it("retains a warm file listing during ordinary autosaves", async () => {
		const { path: repoPath, cleanup } = createTempDir("quarterdeck-save-autosave-listing-");
		try {
			writeFileSync(join(repoPath, "note.txt"), "before\n", "utf8");
			expect(await listPagedWorkdirFiles(repoPath)).toEqual(["note.txt"]);
			const loaded = await readWorkdirFile(repoPath, "note.txt");
			writeFileSync(join(repoPath, "external.txt"), "external\n", "utf8");

			await saveWorkdirFile(repoPath, "note.txt", "after\n", requireContentHash(loaded.contentHash));

			expect(await listPagedWorkdirFiles(repoPath)).toEqual(["note.txt"]);
		} finally {
			cleanup();
		}
	});

	it("rejects saves when the file changed after it was opened", async () => {
		const { path: repoPath, cleanup } = createTempDir("quarterdeck-save-workdir-conflict-");
		try {
			writeFileSync(join(repoPath, "app.ts"), "const value = 1;\n", "utf8");
			const loaded = await readWorkdirFile(repoPath, "app.ts");
			const loadedHash = requireContentHash(loaded.contentHash);
			writeFileSync(join(repoPath, "app.ts"), "const value = 99;\n", "utf8");

			await expect(saveWorkdirFile(repoPath, "app.ts", "const value = 2;\n", loadedHash)).rejects.toBeInstanceOf(
				WorkdirFileConflictError,
			);
			expect(readFileSync(join(repoPath, "app.ts"), "utf8")).toBe("const value = 99;\n");
		} finally {
			cleanup();
		}
	});

	it("preserves executable permissions when saving scripts", async () => {
		if (process.platform === "win32") {
			return;
		}
		const { path: repoPath, cleanup } = createTempDir("quarterdeck-save-workdir-mode-");
		try {
			const scriptPath = join(repoPath, "script.sh");
			writeFileSync(scriptPath, "#!/usr/bin/env bash\necho before\n", "utf8");
			chmodSync(scriptPath, 0o755);
			const loaded = await readWorkdirFile(repoPath, "script.sh");
			const loadedHash = requireContentHash(loaded.contentHash);

			await saveWorkdirFile(repoPath, "script.sh", "#!/usr/bin/env bash\necho after\n", loadedHash);

			expect(statSync(scriptPath).mode & 0o777).toBe(0o755);
		} finally {
			cleanup();
		}
	});

	it.each([
		["legacy encoding", Buffer.from("636166e90a", "hex"), /UTF-8/],
		["truncated UTF-8", Buffer.concat([Buffer.alloc(9000, 65), Buffer.from([0xf0, 0x9f])]), /UTF-8/],
		["late NUL", Buffer.from(`${"a".repeat(9000)}\0`), /binary/],
	] as const)("refuses %s on read and even a matching-hash save", async (_, bytes, reason) => {
		const { path: repoPath, cleanup } = createTempDir("quarterdeck-unsupported-text-");
		try {
			const path = join(repoPath, "file.txt");
			writeFileSync(path, bytes);
			const loaded = await readWorkdirFile(repoPath, "file.txt");
			expect(loaded).toMatchObject({ editable: false, content: "", size: bytes.length });
			expect(loaded.editBlockedReason).toMatch(reason);
			await expect(
				saveWorkdirFile(repoPath, "file.txt", "new", requireContentHash(loaded.contentHash)),
			).rejects.toThrow(reason);
			expect(readFileSync(path).equals(bytes)).toBe(true);
		} finally {
			cleanup();
		}
	});

	it("round trips UTF-8 BOM, literal replacement characters and multibyte text, rejecting lossy submissions", async () => {
		const { path: repoPath, cleanup } = createTempDir("quarterdeck-utf8-text-");
		try {
			const path = join(repoPath, "file.txt");
			const original = "\uFEFFcafé \uFFFD 🐈\r\n";
			writeFileSync(path, original);
			const loaded = await readWorkdirFile(repoPath, "file.txt");
			expect(loaded).toMatchObject({ editable: true, content: original });
			const hash = requireContentHash(loaded.contentHash);
			for (const invalid of ["a\0b", "\uD800", "\uDC00"]) {
				await expect(saveWorkdirFile(repoPath, "file.txt", invalid, hash)).rejects.toThrow(/UTF-8/);
				expect(readFileSync(path)).toEqual(Buffer.from(original));
			}
			const edited = `${loaded.content}追加`;
			const saved = await saveWorkdirFile(repoPath, "file.txt", edited, hash);
			expect(readFileSync(path)).toEqual(Buffer.from(edited));
			expect(saved).toEqual(await readWorkdirFile(repoPath, "file.txt"));
		} finally {
			cleanup();
		}
	});

	it("rejects binary files", async () => {
		const { path: repoPath, cleanup } = createTempDir("quarterdeck-save-workdir-binary-");
		try {
			writeFileSync(join(repoPath, "image.bin"), Buffer.from([0x00, 0x01, 0x02]));
			const loaded = await readWorkdirFile(repoPath, "image.bin");
			const loadedHash = requireContentHash(loaded.contentHash);

			await expect(saveWorkdirFile(repoPath, "image.bin", "text", loadedHash)).rejects.toThrow(
				"Cannot edit binary files.",
			);
		} finally {
			cleanup();
		}
	});

	it("opens files over the edit limit read-only", async () => {
		const { path: repoPath, cleanup } = createTempDir("quarterdeck-read-too-large-to-edit-");
		try {
			const content = `${"a".repeat(MAX_WORKDIR_FILE_EDIT_SIZE + 1)}\n`;
			writeFileSync(join(repoPath, "large.ts"), content, "utf8");

			const loaded = await readWorkdirFile(repoPath, "large.ts");

			expect(loaded.content).toBe(content);
			expect(loaded.truncated).toBe(false);
			expect(loaded.editable).toBe(false);
			expect(loaded.editBlockedReason).toBe(WORKDIR_FILE_TOO_LARGE_TO_EDIT_MESSAGE);
			expect(loaded.contentHash).toBeTruthy();
		} finally {
			cleanup();
		}
	});

	it("opens skipped workdir paths read-only and rejects saves to them", async () => {
		const { path: repoPath, cleanup } = createTempDir("quarterdeck-save-workdir-skipped-");
		try {
			mkdirSync(join(repoPath, ".git"), { recursive: true });
			writeFileSync(join(repoPath, ".git", "config"), "[core]\nrepositoryformatversion = 0\n", "utf8");

			const loaded = await readWorkdirFile(repoPath, ".git/config");
			const loadedHash = requireContentHash(loaded.contentHash);

			expect(loaded.editable).toBe(false);
			expect(loaded.editBlockedReason).toBe("Cannot modify skipped workdir paths.");
			await expect(saveWorkdirFile(repoPath, ".git/config", "[core]\n", loadedHash)).rejects.toThrow(
				"Cannot modify skipped workdir paths.",
			);
			expect(readFileSync(join(repoPath, ".git", "config"), "utf8")).toBe("[core]\nrepositoryformatversion = 0\n");
		} finally {
			cleanup();
		}
	});

	it("rejects saves over the edit limit", async () => {
		const { path: repoPath, cleanup } = createTempDir("quarterdeck-save-too-large-to-edit-");
		try {
			const content = `${"a".repeat(MAX_WORKDIR_FILE_EDIT_SIZE + 1)}\n`;
			writeFileSync(join(repoPath, "large.ts"), content, "utf8");
			const loaded = await readWorkdirFile(repoPath, "large.ts");
			const loadedHash = requireContentHash(loaded.contentHash);

			await expect(saveWorkdirFile(repoPath, "large.ts", "const value = 2;\n", loadedHash)).rejects.toThrow(
				WORKDIR_FILE_TOO_LARGE_TO_EDIT_MESSAGE,
			);
		} finally {
			cleanup();
		}
	});

	it("reads full text files over the old 1MB viewer limit", async () => {
		const { path: repoPath, cleanup } = createTempDir("quarterdeck-read-large-workdir-file-");
		try {
			const content = `${"a".repeat(1_048_576 + 10)}\n`;
			writeFileSync(join(repoPath, "large.ts"), content, "utf8");

			const loaded = await readWorkdirFile(repoPath, "large.ts");

			expect(loaded.content).toBe(content);
			expect(loaded.truncated).toBe(false);
			expect(loaded.editable).toBe(true);
			expect(loaded.contentHash).toBeTruthy();
		} finally {
			cleanup();
		}
	});
});
