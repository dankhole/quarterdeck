import { existsSync, mkdirSync, realpathSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import type * as FsPromises from "node:fs/promises";
import { rm } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fsCalls = vi.hoisted(() => ({ active: 0, peak: 0 }));

vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof FsPromises>();
	const tracked =
		<Args extends unknown[], Result>(call: (...args: Args) => Promise<Result>) =>
		async (...args: Args): Promise<Result> => {
			fsCalls.active += 1;
			fsCalls.peak = Math.max(fsCalls.peak, fsCalls.active);
			try {
				return await call(...args);
			} finally {
				fsCalls.active -= 1;
			}
		};
	return {
		...actual,
		lstat: tracked(actual.lstat),
		readdir: tracked(actual.readdir),
		rm: vi.fn(tracked(actual.rm)),
	};
});

import { RECURSIVE_REMOVE_FS_CONCURRENCY, removeDirectoryWithRetries } from "../../src/fs/remove-path";
import { installRuntimeWriteAdmission, waitForRuntimeWriteQuiescence } from "../../src/state/runtime-write-admission";
import { createTempDir } from "../utilities/temp-dir";

let temp: ReturnType<typeof createTempDir>;

beforeEach(() => {
	temp = createTempDir("quarterdeck-remove-path-");
});

afterEach(() => {
	temp.cleanup();
});

function writeTree(root: string, directories: number, filesPerDirectory: number): void {
	for (let directory = 0; directory < directories; directory += 1) {
		const directoryPath = join(root, `d${directory}`, "nested");
		mkdirSync(directoryPath, { recursive: true });
		for (let file = 0; file < filesPerDirectory; file += 1) {
			writeFileSync(join(directoryPath, `f${file}`), "x");
		}
	}
}

describe("removeDirectoryWithRetries", () => {
	it("removes a nested tree, files, and missing paths", async () => {
		const tree = join(temp.path, "tree");
		writeTree(tree, 5, 5);
		await removeDirectoryWithRetries(tree);
		expect(existsSync(tree)).toBe(false);

		const file = join(temp.path, "file.txt");
		writeFileSync(file, "x");
		await removeDirectoryWithRetries(file);
		expect(existsSync(file)).toBe(false);

		await expect(removeDirectoryWithRetries(join(temp.path, "missing"))).resolves.toBeUndefined();
		await expect(removeDirectoryWithRetries(join(temp.path, "missing"), { force: false })).rejects.toMatchObject({
			code: "ENOENT",
		});
	});

	it("removes symlinks without following them", async () => {
		const outside = join(temp.path, "outside");
		mkdirSync(outside);
		writeFileSync(join(outside, "keep.txt"), "keep");
		const tree = join(temp.path, "tree");
		mkdirSync(tree);
		const type = process.platform === "win32" ? "junction" : "dir";
		symlinkSync(outside, join(tree, "linked-dir"), type);
		const rootLink = join(temp.path, "root-link");
		symlinkSync(outside, rootLink, type);

		await removeDirectoryWithRetries(tree);
		await removeDirectoryWithRetries(rootLink);

		expect(existsSync(tree)).toBe(false);
		expect(existsSync(rootLink)).toBe(false);
		expect(existsSync(join(outside, "keep.txt"))).toBe(true);
	});

	it("caps in-flight filesystem calls so large trees cannot monopolize the shared thread pool", async () => {
		const tree = join(temp.path, "tree");
		writeTree(tree, 20, 20);
		fsCalls.active = 0;
		fsCalls.peak = 0;

		await Promise.all([removeDirectoryWithRetries(tree), removeDirectoryWithRetries(join(temp.path, "missing"))]);

		expect(existsSync(tree)).toBe(false);
		expect(fsCalls.peak).toBeGreaterThan(0);
		expect(fsCalls.peak).toBeLessThanOrEqual(RECURSIVE_REMOVE_FS_CONCURRENCY);
	});

	it("keeps a failed removal tracked until its blocked sibling settles", async () => {
		const tree = join(temp.path, "tree");
		writeTree(tree, 1, 2);
		const failure = new Error("entry removal failed");
		let release!: () => void;
		const blocked = new Promise<void>((resolve) => {
			release = resolve;
		});
		const siblingStarted = new Promise<void>((resolve) => {
			vi.mocked(rm)
				.mockRejectedValueOnce(failure)
				.mockImplementationOnce(() => {
					// Let the first rejection propagate before checking the still-blocked write.
					setImmediate(resolve);
					return blocked;
				});
		});
		const uninstall = installRuntimeWriteAdmission({ canonicalStateHome: temp.path, isCurrent: () => true });
		const settled = vi.fn();
		const idle = vi.fn();
		const removal = removeDirectoryWithRetries(tree).then(settled, settled);
		const quiescence = waitForRuntimeWriteQuiescence(temp.path).then(idle);
		try {
			await siblingStarted;
			expect(idle).not.toHaveBeenCalled();
			expect(settled).not.toHaveBeenCalled();
		} finally {
			release();
			await Promise.all([removal, quiescence]);
			uninstall();
		}
		expect(settled).toHaveBeenCalledWith(failure);
		expect(existsSync(tree)).toBe(true);
	});

	it("rechecks the write lease when queued removals enter the filesystem lane", async () => {
		const tree = join(temp.path, "tree");
		writeTree(tree, 1, 3);
		let current = true;
		const dispose = installRuntimeWriteAdmission({ canonicalStateHome: temp.path, isCurrent: () => current });
		vi.mocked(rm)
			.mockClear()
			.mockImplementationOnce(async () => {
				current = false;
			});
		try {
			await expect(removeDirectoryWithRetries(tree, { lane: "background" })).rejects.toMatchObject({
				code: "RuntimeWriteAdmissionDenied",
			});
			expect(rm).toHaveBeenCalledOnce();
		} finally {
			dispose();
		}
	});

	it("refuses a redirected ancestor between queued entries in a guarded removal", async () => {
		const home = realpathSync.native(temp.path);
		const root = join(home, "staging");
		const outside = join(home, "outside");
		const tree = join(root, "tree");
		writeTree(tree, 1, 2);
		writeTree(join(outside, "tree"), 1, 2);
		vi.mocked(rm)
			.mockClear()
			.mockImplementationOnce(async () => {
				renameSync(root, `${root}-saved`);
				symlinkSync(outside, root, process.platform === "win32" ? "junction" : "dir");
			});
		await expect(
			removeDirectoryWithRetries(tree, { lane: "background", requirePhysicalDirectory: true }),
		).rejects.toThrow("redirected directory");
		expect(rm).toHaveBeenCalledOnce();
		for (const file of ["f0", "f1"]) {
			expect(existsSync(join(outside, "tree", "d0", "nested", file))).toBe(true);
		}
	});

	it("rechecks ownership before retrying a guarded removal", async () => {
		const home = realpathSync.native(temp.path);
		const tree = join(home, "tree");
		writeTree(tree, 1, 1);
		let current = true;
		const dispose = installRuntimeWriteAdmission({ canonicalStateHome: home, isCurrent: () => current });
		vi.mocked(rm)
			.mockClear()
			.mockImplementationOnce(async () => {
				current = false;
				throw Object.assign(new Error("busy"), { code: "EBUSY" });
			});
		try {
			await expect(
				removeDirectoryWithRetries(tree, { lane: "background", requirePhysicalDirectory: true }),
			).rejects.toMatchObject({
				code: "RuntimeWriteAdmissionDenied",
			});
			expect(rm).toHaveBeenCalledOnce();
		} finally {
			dispose();
		}
	});

	it("stops issuing filesystem calls once aborted and leaves the remaining tree", async () => {
		const tree = join(temp.path, "tree");
		writeTree(tree, 5, 5);
		const controller = new AbortController();
		controller.abort();

		await expect(
			removeDirectoryWithRetries(tree, { lane: "background", signal: controller.signal }),
		).rejects.toMatchObject({ name: "AbortError" });
		expect(existsSync(tree)).toBe(true);
	});
});
