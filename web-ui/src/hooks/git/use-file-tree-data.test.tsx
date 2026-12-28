import { act, useMemo } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RuntimeListFilesRequest, RuntimeListFilesResponse } from "@/runtime/types";
import { fileTreePage } from "@/test-utils/file-tree";
import { resolveFileBrowserScope } from "./file-browser-scope";
import { type UseFileTreeDataResult, useFileTreeData } from "./use-file-tree-data";

const query = vi.hoisted(() => vi.fn());
vi.mock("@/runtime/trpc-client", () => ({ getRuntimeTrpcClient: () => ({ project: { listFiles: { query } } }) }));

let latest: UseFileTreeDataResult;
function Harness({
	taskId = null,
	browseRef = null,
	enabled = true,
	showGeneratedWorktrees,
}: {
	taskId?: string | null;
	browseRef?: string | null;
	enabled?: boolean;
	showGeneratedWorktrees?: boolean;
}) {
	const scope = useMemo(
		() => resolveFileBrowserScope({ projectId: "project", taskId, ref: browseRef, enabled }),
		[taskId, browseRef, enabled],
	);
	latest = useFileTreeData(scope, showGeneratedWorktrees);
	return null;
}

describe("useFileTreeData", () => {
	let root: Root;
	let container: HTMLDivElement;
	beforeEach(() => {
		vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
		vi.useFakeTimers();
		container = document.createElement("div");
		root = createRoot(container);
		query.mockReset();
		query.mockImplementation(async ({ directory }: RuntimeListFilesRequest) =>
			directory
				? fileTreePage({ directory, directories: [`${directory}/nested`], files: [`${directory}/one`] })
				: fileTreePage({ directories: ["src", "unopened"], nextCursor: "root-more" }),
		);
	});
	afterEach(async () => {
		await act(async () => root.unmount());
		vi.useRealTimers();
		vi.unstubAllGlobals();
	});
	it("loads only root then requested expansion, polls visible directories, and stops while inactive", async () => {
		await act(async () => root.render(<Harness />));
		expect(query.mock.calls.map(([request]) => request.directory)).toEqual([""]);
		await act(async () => latest.setExpandedDirectories(new Set(["src"])));
		expect(query.mock.calls.map(([request]) => request.directory)).toEqual(["", "src"]);
		expect(latest.files).toEqual(["src/one"]);
		await act(async () => latest.setExpandedDirectories(new Set(["src/nested"])));
		query.mockClear();
		await act(async () => vi.advanceTimersByTimeAsync(5_000));
		expect(query.mock.calls.map(([request]) => request.directory)).toEqual([""]);
		await act(async () => root.render(<Harness enabled={false} />));
		query.mockClear();
		await act(async () => vi.advanceTimersByTimeAsync(15_000));
		expect(query).not.toHaveBeenCalled();
	});
	it("keeps the tree inputs stable across unchanged polls but publishes status and fresh listings", async () => {
		const files = Array.from({ length: 1_000 }, (_, index) => `file-${index}`);
		query.mockImplementation(async () => fileTreePage({ files: [...files], directories: ["src"] }));
		await act(async () => root.render(<Harness />));
		const fileLists = new Set([latest.files]);
		const directoryLists = new Set([latest.directories]);
		for (let round = 0; round < 5; round++) {
			await act(async () => vi.advanceTimersByTimeAsync(5_000));
			fileLists.add(latest.files);
			directoryLists.add(latest.directories);
		}
		expect(query).toHaveBeenCalledTimes(6);
		expect([fileLists.size, directoryLists.size]).toEqual([1, 1]);

		query.mockRejectedValueOnce(new Error("offline"));
		await act(async () => vi.advanceTimersByTimeAsync(5_000));
		expect(latest.fileListError?.message).toBe("offline");
		expect(fileLists.has(latest.files)).toBe(true);
		query.mockResolvedValueOnce(fileTreePage({ files, directories: ["src"], mutable: false }));
		await act(async () => vi.advanceTimersByTimeAsync(5_000));
		expect(latest.fileListError).toBeNull();
		expect(latest.fileListData?.mutable).toBe(false);
		query.mockResolvedValueOnce(fileTreePage({ snapshotId: "fresh", files: ["new"] }));
		await act(async () => vi.advanceTimersByTimeAsync(5_000));
		expect(latest.files).toEqual(["new"]);
		expect(latest.directories).toEqual([]);
	});
	it("retains load-more pages during polling and resets them on a new snapshot", async () => {
		await act(async () => root.render(<Harness />));
		query.mockResolvedValueOnce(fileTreePage({ files: ["later"], nextCursor: "last" }));
		await act(async () => {
			await latest.loadDirectory("", true);
		});
		expect(latest.files).toContain("later");
		await act(async () => vi.advanceTimersByTimeAsync(5_000));
		expect(latest.files).toContain("later");
		expect(latest.directoryPages[""]?.data?.nextCursor).toBe("last");
		query.mockResolvedValueOnce(fileTreePage({ snapshotId: "reset", files: ["fresh"] }));
		await act(async () => vi.advanceTimersByTimeAsync(5_000));
		expect(latest.files).toEqual(["fresh"]);
	});
	it.each(["toggle", "task", "ref"])("ignores late %s-scope responses", async (change) => {
		let resolveOld!: (page: RuntimeListFilesResponse) => void;
		query.mockImplementationOnce(
			() =>
				new Promise<RuntimeListFilesResponse>((resolve) => {
					resolveOld = resolve;
				}),
		);
		await act(async () => root.render(<Harness />));
		await act(async () => {
			if (change === "toggle") root.render(<Harness showGeneratedWorktrees />);
			else
				root.render(
					<Harness taskId={change === "task" ? "task" : null} browseRef={change === "ref" ? "main" : null} />,
				);
		});
		await act(async () => resolveOld(fileTreePage({ files: ["stale"] })));
		expect(latest.files).not.toContain("stale");
		expect(query.mock.lastCall?.[0]).toMatchObject(
			change === "toggle" ? { showExcluded: true } : change === "task" ? { taskId: "task" } : { ref: "main" },
		);
	});
	it("defaults generated worktrees off and reloads when the saved preference changes", async () => {
		query.mockImplementation(async ({ showExcluded }: RuntimeListFilesRequest) =>
			fileTreePage({ files: showExcluded ? ["normal.txt", ".claude/worktrees/task/file.txt"] : ["normal.txt"] }),
		);
		await act(async () => root.render(<Harness />));
		expect(query.mock.lastCall?.[0].showExcluded).toBe(false);
		expect(latest.files).toEqual(["normal.txt"]);
		await act(async () => root.render(<Harness showGeneratedWorktrees />));
		expect(query.mock.lastCall?.[0].showExcluded).toBe(true);
		expect(latest.files).toContain(".claude/worktrees/task/file.txt");
		await act(async () => root.render(<Harness showGeneratedWorktrees={false} />));
		expect(query.mock.lastCall?.[0].showExcluded).toBe(false);
		expect(latest.files).toEqual(["normal.txt"]);
	});

	it("does not overlap slow polling rounds and does not poll read-only refs", async () => {
		await act(async () => root.render(<Harness />));
		let resolveSlow!: (page: RuntimeListFilesResponse) => void;
		query.mockImplementationOnce(
			() =>
				new Promise<RuntimeListFilesResponse>((resolve) => {
					resolveSlow = resolve;
				}),
		);
		const directories = latest.directories;
		await act(async () => vi.advanceTimersByTimeAsync(25_000));
		expect(query).toHaveBeenCalledTimes(2);
		expect(latest.directoryPages[""]?.loading).toBe(true);
		expect(latest.directories).toBe(directories);
		await act(async () => resolveSlow(fileTreePage({ directories: ["src"] })));
		await act(async () => vi.advanceTimersByTimeAsync(5_000));
		expect(query).toHaveBeenCalledTimes(3);
		await act(async () => root.render(<Harness browseRef="main" />));
		query.mockClear();
		await act(async () => vi.advanceTimersByTimeAsync(20_000));
		expect(query).not.toHaveBeenCalled();
	});
	it("restores loaded depth atomically when a poll expires after 35 seconds", async () => {
		await act(async () => root.render(<Harness />));
		query.mockResolvedValueOnce(fileTreePage({ files: ["page-two"], nextCursor: "old3" }));
		await act(async () => {
			await latest.loadDirectory("", true);
		});
		await act(async () => vi.advanceTimersByTimeAsync(30_000));
		let finish!: (page: RuntimeListFilesResponse) => void;
		query
			.mockResolvedValueOnce(fileTreePage({ snapshotId: "expired", files: ["fresh"], nextCursor: "fresh2" }))
			.mockImplementationOnce(
				() =>
					new Promise<RuntimeListFilesResponse>((resolve) => {
						finish = resolve;
					}),
			);
		await act(async () => vi.advanceTimersByTimeAsync(5_000));
		expect(latest.files).toContain("page-two");
		expect(query.mock.lastCall?.[0].cursor).toBe("fresh2");
		await act(async () => finish(fileTreePage({ snapshotId: "expired", files: ["page-two"], nextCursor: "fresh3" })));
		expect(latest.files).toEqual(["fresh", "page-two"]);
		expect(latest.directoryPages[""]?.data?.nextCursor).toBe("fresh3");
	});
	it("expires absent receipt insertions on complete parent proof without resurrecting them on later partial pages", async () => {
		await act(async () => root.render(<Harness />));
		await act(async () => latest.revealEntry("receipt.txt", "file"));
		query.mockResolvedValueOnce(fileTreePage({ snapshotId: "partial", nextCursor: "more" }));
		await act(async () => vi.advanceTimersByTimeAsync(5_000));
		expect(latest.files).toContain("receipt.txt");
		query.mockResolvedValueOnce(fileTreePage({ snapshotId: "complete" }));
		await act(async () => vi.advanceTimersByTimeAsync(5_000));
		expect(latest.files).not.toContain("receipt.txt");
		query.mockResolvedValueOnce(fileTreePage({ snapshotId: "partial-again", nextCursor: "more" }));
		await act(async () => vi.advanceTimersByTimeAsync(5_000));
		expect(latest.files).not.toContain("receipt.txt");
	});
});
