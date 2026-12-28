import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RuntimeFileDiffResponse, RuntimeWorkdirFileChange } from "@/runtime/types";
import {
	type UseFileDiffContentOptions,
	type UseFileDiffContentResult,
	useFileDiffContent,
} from "@/runtime/use-file-diff-content";

const getFileDiff = vi.hoisted(() => vi.fn<() => Promise<RuntimeFileDiffResponse>>());
vi.mock("@/runtime/trpc-client", () => ({
	getRuntimeTrpcClient: () => ({ project: { getFileDiff: { query: getFileDiff } } }),
}));

function file(path: string, contentRevision?: string): RuntimeWorkdirFileChange {
	return { path, contentRevision, status: "modified", additions: 1, deletions: 1, oldText: null, newText: null };
}

function diff(path: string, newText = path): RuntimeFileDiffResponse {
	return { path, oldText: "original", newText };
}

function deferDiff() {
	let resolve!: (response: RuntimeFileDiffResponse) => void;
	getFileDiff.mockReturnValueOnce(
		new Promise((finish) => {
			resolve = finish;
		}),
	);
	return (response: RuntimeFileDiffResponse) => act(async () => resolve(response));
}

const loading = { oldText: null, newText: null, isLoading: true };

describe("useFileDiffContent", () => {
	let root: Root;
	let renders: UseFileDiffContentResult[];

	function Harness(props: UseFileDiffContentOptions) {
		renders.push(useFileDiffContent(props));
		return null;
	}

	async function select(
		selectedFile: RuntimeWorkdirFileChange | null,
		options: Partial<UseFileDiffContentOptions> = {},
	) {
		renders = [];
		await act(async () => {
			root.render(
				<Harness
					projectId="project"
					taskId={null}
					baseRef={null}
					mode="working_copy"
					selectedFile={selectedFile}
					{...options}
				/>,
			);
		});
		return renders.at(-1);
	}

	beforeEach(() => {
		vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
		root = createRoot(document.createElement("div"));
		getFileDiff.mockReset();
	});

	afterEach(() => {
		act(() => root.unmount());
		vi.unstubAllGlobals();
	});

	it("hides A immediately on switching to B and ignores late B after a cache hit on A", async () => {
		getFileDiff.mockResolvedValueOnce(diff("a"));
		await select(file("a"));
		const finishB = deferDiff();
		await select(file("b"));
		expect(renders[0]).toMatchObject(loading);
		expect(renders.at(-1)).toMatchObject(loading);
		await select(file("a"));
		await finishB(diff("b"));
		expect(renders.at(-1)).toMatchObject({ newText: "a", isLoading: false });
		expect(getFileDiff).toHaveBeenCalledTimes(2);
	});

	it("masks previous scope content on the first render and cancels on deselection", async () => {
		getFileDiff.mockResolvedValueOnce(diff("a", "home"));
		await select(file("a"));
		const task = { taskId: "task", baseRef: "main" };
		const finish = deferDiff();
		await select(file("a"), task);
		expect(renders[0]).toMatchObject(loading);
		await select(null, task);
		await finish(diff("a", "abandoned"));
		expect(renders.at(-1)).toMatchObject({ ...loading, isLoading: false });
		getFileDiff.mockResolvedValueOnce(diff("a", "task"));
		expect(await select(file("a"), task)).toMatchObject({ newText: "task" });
	});

	it("uses each file revision across list refreshes, including files not selected during a refresh", async () => {
		getFileDiff.mockResolvedValueOnce(diff("a")).mockResolvedValueOnce(diff("b"));
		await select(file("a", "a1"), { changesGeneratedAt: 1 });
		await select(file("b", "b1"), { changesGeneratedAt: 1 });
		await select(file("b", "b1"), { changesGeneratedAt: 2 });
		expect(getFileDiff).toHaveBeenCalledTimes(2);
		getFileDiff.mockResolvedValueOnce(diff("a", "new a"));
		expect(await select(file("a", "a2"), { changesGeneratedAt: 2 })).toMatchObject({ newText: "new a" });
		expect(renders[0]).toMatchObject(loading);
		getFileDiff.mockResolvedValueOnce(diff("a", "newest a"));
		expect(await select(file("a", "a3"), { changesGeneratedAt: 2 })).toMatchObject({ newText: "newest a" });
		expect(getFileDiff).toHaveBeenCalledTimes(4);
	});

	it("checks the generation on every revisionless cache hit, even after a refresh with no selection", async () => {
		getFileDiff.mockResolvedValueOnce(diff("a")).mockResolvedValueOnce(diff("b"));
		await select(file("a"), { changesGeneratedAt: 1 });
		await select(file("b"), { changesGeneratedAt: 1 });
		await select(null, { changesGeneratedAt: 2 });
		getFileDiff.mockResolvedValueOnce(diff("b", "new b")).mockResolvedValueOnce(diff("a", "new a"));
		expect(await select(file("b"), { changesGeneratedAt: 2 })).toMatchObject({ newText: "new b" });
		expect(await select(file("a"), { changesGeneratedAt: 2 })).toMatchObject({ newText: "new a" });
		expect(getFileDiff).toHaveBeenCalledTimes(4);
	});

	it("rejects late reads for an older revision of the same path and retries errors on reselection", async () => {
		const finish = deferDiff();
		await select(file("a", "v1"));
		getFileDiff.mockRejectedValueOnce(new Error("read failed"));
		await select(file("a", "v2"));
		await finish(diff("a", "obsolete"));
		expect(renders.at(-1)).toMatchObject({ ...loading, isLoading: false, isError: true });
		await select(null);
		getFileDiff.mockResolvedValueOnce(diff("a", "recovered"));
		expect(await select(file("a", "v2"))).toMatchObject({ newText: "recovered", isError: false });
	});

	it("keeps equivalent in-flight reads but supersedes changed rename inputs", async () => {
		const renamed = { ...file("a", "v1"), status: "renamed" as const, previousPath: "old" };
		const finish = deferDiff();
		await select(renamed);
		await select({ ...renamed });
		expect(getFileDiff).toHaveBeenCalledOnce();
		getFileDiff.mockResolvedValueOnce(diff("a", "new rename"));
		await select({ ...renamed, previousPath: "other" });
		await finish(diff("a", "old rename"));
		expect(renders.at(-1)).toMatchObject({ newText: "new rename" });
	});
});
