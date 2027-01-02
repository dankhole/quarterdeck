import {
	appendFileSync,
	constants,
	lstatSync,
	mkdirSync,
	realpathSync,
	renameSync,
	symlinkSync,
	truncateSync,
	writeFileSync,
} from "node:fs";
import type * as FsPromises from "node:fs/promises";
import { lstat, open } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { BULK_FS_CONCURRENCY } from "../../src/fs/bulk-fs-limit";
import {
	getWorkdirChanges,
	getWorkdirChangesForPaths,
	getWorkdirChangesFromRef,
	getWorkdirFileDiff,
} from "../../src/workdir/get-workdir-changes";
import { getGitSyncSummary, probeGitWorkdirState } from "../../src/workdir/git-probe";
import type * as GitUtils from "../../src/workdir/git-utils";
import { getGitStdout, resolveRepoRoot, runGit } from "../../src/workdir/git-utils";
import { createTempDir } from "../utilities/temp-dir";

vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof FsPromises>();
	return { ...actual, lstat: vi.fn(actual.lstat), open: vi.fn(actual.open) };
});
vi.mock("../../src/workdir/git-utils", async (importOriginal) => ({
	...(await importOriginal<typeof GitUtils>()),
	getGitStdout: vi.fn(),
	resolveRepoRoot: vi.fn(),
	runGit: vi.fn(),
}));

const isWindows = process.platform === "win32";
const mockOpen = vi.mocked(open);
let temp: ReturnType<typeof createTempDir>;
let repo: string;
let outside: string;

function mockStatus(records: string[], diff = ""): void {
	const status = ["# branch.oid (initial)", "# branch.head main", "# branch.upstream origin/main", ...records];
	vi.mocked(runGit).mockImplementation(async (_cwd, args) => {
		const stdout = args.includes("status") ? status.join("\0") : diff;
		return { ok: true, stdout, stderr: "", output: stdout, error: null, exitCode: 0, timedOut: false };
	});
}

beforeEach(() => {
	vi.clearAllMocks();
	temp = createTempDir("quarterdeck-git-probe-");
	const canonicalTemp = realpathSync.native(temp.path);
	repo = join(canonicalTemp, "checkout");
	outside = join(canonicalTemp, "outside");
	mkdirSync(repo);
	mkdirSync(outside);
	vi.mocked(resolveRepoRoot).mockResolvedValue(repo);
});

afterEach(async () => {
	await temp.cleanupAsync();
});

function mockChanges(untrackedPaths: string[]): void {
	vi.mocked(getGitStdout).mockImplementation(async (args) => {
		if (args.includes("ls-files")) return untrackedPaths.join("\0");
		return args.includes("rev-parse") ? "a".repeat(40) : "";
	});
}

describe("Git Changes checkout reads", () => {
	it.each<[string, (source: string, paths: string[]) => ReturnType<typeof getWorkdirChanges>]>([
		["the full checkout", getWorkdirChanges],
		["selected paths", getWorkdirChangesForPaths],
		["changes from a ref", (cwd) => getWorkdirChangesFromRef({ cwd, fromRef: "HEAD" })],
	])("does not read untracked links or redirected parents in %s", async (_label, poll) => {
		const outsideFile = join(outside, "outside.txt");
		const paths = ["nested/outside.txt", "regular.txt", ...(isWindows ? [] : ["file-link", "dangling-link"])];
		writeFileSync(outsideFile, "outside\nsecret\ntext");
		writeFileSync(join(repo, "regular.txt"), "regular\ntext");
		symlinkSync(outside, join(repo, "nested"), isWindows ? "junction" : "dir");
		if (!isWindows) {
			symlinkSync(outsideFile, join(repo, "file-link"));
			symlinkSync(join(outside, "missing.txt"), join(repo, "dangling-link"));
		}
		mockChanges(paths);

		const first = await poll(repo, paths);
		expect(first.files).toHaveLength(paths.length);
		for (const file of first.files) {
			expect(file).toMatchObject({ additions: file.path === "regular.txt" ? 2 : 0, newText: null });
		}
		expect(mockOpen).toHaveBeenCalledExactlyOnceWith(join(repo, "regular.txt"), expect.any(Number));
		expect(vi.mocked(lstat).mock.calls.some(([path]) => path === join(repo, "nested", "outside.txt"))).toBe(false);
		writeFileSync(outsideFile, "changed outside\n");
		const next = await poll(repo, paths);
		expect(next.files).toEqual(first.files);
	});

	it("reads no more than the admitted bytes and discards a changing file's count", async () => {
		const file = join(repo, "growing.txt");
		const initial = "first\nsecond";
		writeFileSync(file, initial);
		mockChanges(["growing.txt"]);
		const actual = await vi.importActual<typeof FsPromises>("node:fs/promises");
		const readLengths: number[] = [];
		mockOpen.mockImplementationOnce(async (path, flags) => {
			const handle = await actual.open(path, flags);
			const read = handle.read.bind(handle);
			handle.read = (async (buffer: Buffer, offset: number, length: number, position: number) => {
				if (readLengths.length === 0) appendFileSync(file, "\nthird\nlast");
				readLengths.push(length);
				return await read(buffer, offset, length, position);
			}) as typeof handle.read;
			return handle;
		});

		expect((await getWorkdirChanges(repo)).files).toMatchObject([{ additions: 0 }]);
		expect(readLengths).toEqual([Buffer.byteLength(initial)]);
		expect((await getWorkdirChanges(repo)).files).toMatchObject([{ additions: 4 }]);
	});

	it.skipIf(isWindows)("loads only link text for a working-tree symlink, including a dangling one", async () => {
		const text = "../outside/synthetic.txt";
		const link = join(repo, "file-link");
		symlinkSync(text, link);
		vi.mocked(getGitStdout).mockResolvedValue("old-link-text");

		const diff = () => getWorkdirFileDiff({ cwd: repo, path: "file-link", status: "modified" });
		expect(await diff()).toEqual({ path: "file-link", oldText: "old-link-text", newText: text });
		writeFileSync(join(outside, "synthetic.txt"), "must not be read");
		expect((await diff()).newText).toBe(text);
		expect(mockOpen).not.toHaveBeenCalled();
	});

	it("does not load a working-tree diff through a linked parent or outside the root", async () => {
		const outsideFile = join(outside, "file.txt");
		writeFileSync(outsideFile, "must not be read");
		symlinkSync(outside, join(repo, "nested"), isWindows ? "junction" : "dir");
		for (const path of ["nested/file.txt", "../outside/file.txt"]) {
			expect((await getWorkdirFileDiff({ cwd: repo, path, status: "untracked" })).newText).toBeNull();
		}
		expect(mockOpen).not.toHaveBeenCalled();
	});
});

describe("Git metadata file inspection", () => {
	it("preserves line counts and reuses them only for unchanged regular files", async () => {
		const nested = join(repo, "nested");
		mkdirSync(nested);
		const file = join(nested, " leading.txt");
		writeFileSync(file, "one\ntwo\n");
		writeFileSync(join(nested, "empty.txt"), "");
		mockStatus(["? nested/ leading.txt", "? nested/empty.txt"], "2\t1\ttracked.txt\n");

		const probe = await probeGitWorkdirState(repo);
		expect(probe.pathFingerprints).toContainEqual(expect.objectContaining({ path: "nested/ leading.txt", size: 8 }));
		expect(vi.mocked(lstat).mock.calls.filter(([path]) => path === nested)).toHaveLength(1);
		expect(await getGitSyncSummary(repo, { probe })).toMatchObject({ changedFiles: 2, additions: 5, deletions: 1 });
		expect(mockOpen).toHaveBeenCalledTimes(2);
		mockOpen.mockClear();
		expect(await getGitSyncSummary(repo)).toMatchObject({ additions: 5, deletions: 1 });
		expect(mockOpen).not.toHaveBeenCalled();

		writeFileSync(file, "replacement");
		expect(await getGitSyncSummary(repo)).toMatchObject({ additions: 3, deletions: 1 });
		expect(mockOpen).toHaveBeenCalledTimes(1);
	});

	it.skipIf(isWindows)(
		"fingerprints link entries without opening external, internal or dangling targets",
		async () => {
			const outsideFile = join(outside, "outside.txt");
			const insideFile = join(repo, "inside.txt");
			writeFileSync(outsideFile, "outside\n");
			writeFileSync(insideFile, "inside\n");
			symlinkSync(outsideFile, join(repo, "external-link"));
			symlinkSync(insideFile, join(repo, "internal-link"));
			symlinkSync(join(outside, "missing.txt"), join(repo, "dangling-link"));
			mockStatus(["? external-link", "? internal-link", "? dangling-link"]);

			const probe = await probeGitWorkdirState(repo);
			expect(probe.changedFiles).toBe(3);
			for (const fp of probe.pathFingerprints) {
				expect(fp).toMatchObject({ regularFileId: null, size: lstatSync(join(repo, fp.path)).size });
			}
			writeFileSync(outsideFile, "outside changed\nsecond line\n");
			expect((await probeGitWorkdirState(repo)).stateToken).toBe(probe.stateToken);
			expect((await getGitSyncSummary(repo, { probe })).additions).toBe(0);
			expect(mockOpen).not.toHaveBeenCalled();
		},
	);

	it("never inspects children of a linked directory or non-contained status paths", async () => {
		const outsideFile = join(outside, "outside.txt");
		const link = join(repo, "linked");
		writeFileSync(outsideFile, "outside\n");
		writeFileSync(join(repo, "inside.txt"), "inside\n");
		symlinkSync(outside, link, isWindows ? "junction" : "dir");
		mockStatus([
			"1 .D N... 100644 100644 000000 abc123 def456 linked/outside.txt",
			"? linked/outside.txt",
			"? ../outside/outside.txt",
			"? placeholder/../inside.txt",
			`? ${outsideFile}`,
			...(isWindows ? ["? linked\\outside.txt", "? C:outside.txt", "? inside.txt:stream"] : []),
		]);

		const probe = await probeGitWorkdirState(repo);
		expect(probe.pathFingerprints.every((entry) => entry.size === null)).toBe(true);
		expect(vi.mocked(lstat).mock.calls.map(([path]) => path)).toEqual([repo, link]);
		expect((await getGitSyncSummary(repo, { probe })).additions).toBe(0);
		expect(mockOpen).not.toHaveBeenCalled();
	});

	it("does not retry a missing or non-regular fingerprint as a readable path", async () => {
		mkdirSync(join(repo, "directory"));
		mockStatus(["? missing.txt", "? directory"]);
		const probe = await probeGitWorkdirState(repo);
		expect(probe.pathFingerprints).toContainEqual(expect.objectContaining({ path: "missing.txt", size: null }));
		writeFileSync(join(repo, "missing.txt"), "appeared after probing");

		expect((await getGitSyncSummary(repo, { probe })).additions).toBe(0);
		expect(mockOpen).not.toHaveBeenCalled();
	});

	it("rechecks the parents before opening after an earlier probe", async () => {
		const parent = join(repo, "nested");
		const file = join(parent, "file.txt");
		mkdirSync(parent);
		writeFileSync(file, "inside\n");
		mockStatus(["? nested/file.txt"]);
		const probe = await probeGitWorkdirState(repo);
		// Even the original file must not be read through a replaced directory.
		const moved = join(outside, "moved");
		renameSync(parent, moved);
		symlinkSync(moved, parent, isWindows ? "junction" : "dir");
		vi.mocked(lstat).mockClear();

		expect((await getGitSyncSummary(repo, { probe })).additions).toBe(0);
		expect(vi.mocked(lstat).mock.calls.map(([path]) => path)).toEqual([repo, parent]);
		expect(mockOpen).not.toHaveBeenCalled();
	});

	it("does not fingerprint or open files through a replaced checkout ancestor", async () => {
		const ancestor = join(repo, "ancestor");
		const checkout = join(ancestor, "checkout");
		mkdirSync(checkout, { recursive: true });
		vi.mocked(resolveRepoRoot).mockResolvedValue(checkout);
		writeFileSync(join(checkout, "file.txt"), "inside\n");
		mockStatus(["? file.txt"]);
		const probe = await probeGitWorkdirState(checkout);
		const moved = join(outside, "ancestor");
		renameSync(ancestor, moved);
		symlinkSync(moved, ancestor, isWindows ? "junction" : "dir");
		vi.mocked(lstat).mockClear();

		expect((await getGitSyncSummary(checkout, { probe })).additions).toBe(0);
		expect((await probeGitWorkdirState(checkout)).pathFingerprints[0]?.size).toBeNull();
		expect(vi.mocked(lstat).mock.calls.map(([path]) => path)).toEqual([checkout, checkout]);
		expect(mockOpen).not.toHaveBeenCalled();
	});

	it("skips removed or replaced files before opening them", async () => {
		const file = join(repo, "file.txt");
		const removed = join(repo, "removed.txt");
		const replaced = join(repo, "replaced.txt");
		writeFileSync(file, "inside\n");
		writeFileSync(removed, "inside\n");
		writeFileSync(replaced, "inside\n");
		mockStatus(["? file.txt", "? removed.txt", "? replaced.txt"]);
		const probe = await probeGitWorkdirState(repo);
		renameSync(file, join(outside, "moved.txt"));
		renameSync(removed, join(outside, "removed.txt"));
		renameSync(replaced, join(outside, "replaced.txt"));
		mkdirSync(file);
		writeFileSync(replaced, "outside");

		expect((await getGitSyncSummary(repo, { probe })).additions).toBe(0);
		expect(mockOpen).not.toHaveBeenCalled();
	});

	it.skipIf(isWindows)("uses a no-follow, nonblocking open even when the leaf changes after lstat", async () => {
		const file = join(repo, "file.txt");
		writeFileSync(file, "one\ntwo");
		mockStatus(["? file.txt"]);
		const actual = await vi.importActual<typeof FsPromises>("node:fs/promises");
		mockOpen.mockImplementationOnce(async (path, flags) => {
			const moved = join(outside, "moved.txt");
			renameSync(file, moved);
			symlinkSync(moved, file);
			return await actual.open(path, flags);
		});

		expect((await getGitSyncSummary(repo)).additions).toBe(0);
		expect(mockOpen).toHaveBeenCalledExactlyOnceWith(
			file,
			constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
		);
	});

	it.each(["leaf", "parent"])(
		"closes an opened file without reading if its %s changed during open",
		async (changed) => {
			const parent = join(repo, "nested");
			const file = join(parent, "file.txt");
			mkdirSync(parent);
			writeFileSync(file, "one\ntwo");
			mockStatus(["? nested/file.txt"]);
			const actual = await vi.importActual<typeof FsPromises>("node:fs/promises");
			let readCalls = -1;
			let closeCalls = 0;
			mockOpen.mockImplementationOnce(async (path, flags) => {
				if (changed === "leaf") {
					renameSync(file, join(outside, "original.txt"));
					writeFileSync(file, "replace");
				} else {
					// Keep the leaf identity and metadata identical, but move it outside the checkout.
					const moved = join(outside, "nested");
					renameSync(parent, moved);
					symlinkSync(moved, parent, isWindows ? "junction" : "dir");
				}
				const handle = await actual.open(path, flags);
				const read = vi.spyOn(handle, "read");
				const close = handle.close.bind(handle);
				vi.spyOn(handle, "close").mockImplementation(async () => {
					readCalls = read.mock.calls.length;
					closeCalls += 1;
					await close();
				});
				return handle;
			});

			expect((await getGitSyncSummary(repo)).additions).toBe(0);
			expect(closeCalls).toBe(1);
			expect(readCalls).toBe(0);
		},
	);

	it("skips oversized files and skips the whole read pass above the file-count cap", async () => {
		const large = join(repo, "large.txt");
		writeFileSync(large, "oversized\n");
		truncateSync(large, 1024 * 1024 + 1);
		writeFileSync(join(repo, "small.txt"), "one\ntwo");
		mockStatus(["? large.txt", "? small.txt"]);
		const probe = await probeGitWorkdirState(repo);
		expect(
			(await getGitSyncSummary(repo, { probe: { ...probe, untrackedPaths: Array(2_001).fill("small.txt") } }))
				.additions,
		).toBe(0);
		expect(mockOpen).not.toHaveBeenCalled();
		expect((await getGitSyncSummary(repo, { probe })).additions).toBe(2);
		expect(mockOpen).toHaveBeenCalledExactlyOnceWith(join(repo, "small.txt"), expect.any(Number));
	});

	it("bounds concurrent untracked handles across simultaneous summaries", async () => {
		const records = Array.from({ length: 8 }, (_, index) => {
			const name = `${index}.txt`;
			writeFileSync(join(repo, name), "one\ntwo");
			return `? ${name}`;
		});
		mockStatus(records);
		const probe = await probeGitWorkdirState(repo);
		const actual = await vi.importActual<typeof FsPromises>("node:fs/promises");
		let active = 0;
		let peak = 0;
		mockOpen.mockImplementation(async (...args) => {
			active += 1;
			peak = Math.max(peak, active);
			const handle = await actual.open(...args);
			const close = handle.close.bind(handle);
			vi.spyOn(handle, "close").mockImplementation(async () => {
				await close();
				active -= 1;
			});
			return handle;
		});
		try {
			const summaries = await Promise.all([getGitSyncSummary(repo, { probe }), getGitSyncSummary(repo, { probe })]);
			expect(summaries.map((summary) => summary.additions)).toEqual([16, 16]);
			expect(peak).toBeGreaterThan(0);
			expect(peak).toBeLessThanOrEqual(BULK_FS_CONCURRENCY);
			expect(active).toBe(0);
		} finally {
			mockOpen.mockImplementation(actual.open);
		}
	});
});
