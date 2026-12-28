import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { GitHistoryView } from "@/components/git/git-history-view";
import { type UseGitHistoryDataResult, useGitHistoryData } from "@/components/git/history/use-git-history-data";
import type {
	RuntimeGitCommitDiffResponse,
	RuntimeGitLogResponse,
	RuntimeGitRefsResponse,
	RuntimeGitSyncSummary,
	RuntimeWorkdirChangesResponse,
} from "@/runtime/types";

const getGitRefsQueryMock = vi.hoisted(() => vi.fn());
const getGitLogQueryMock = vi.hoisted(() => vi.fn());
const getCommitDiffQueryMock = vi.hoisted(() => vi.fn());
const getChangesQueryMock = vi.hoisted(() => vi.fn());
const getWorkdirChangesQueryMock = vi.hoisted(() => vi.fn());
const getFileDiffQueryMock = vi.hoisted(() => vi.fn());

vi.mock("@/resize/layout-customizations", () => ({ useLayoutResetEffect: () => {} }));

vi.mock("@/runtime/trpc-client", () => ({
	getRuntimeTrpcClient: () => ({
		project: {
			getGitRefs: {
				query: getGitRefsQueryMock,
			},
			getGitLog: {
				query: getGitLogQueryMock,
			},
			getCommitDiff: {
				query: getCommitDiffQueryMock,
			},
			getChanges: {
				query: getChangesQueryMock,
			},
			getWorkdirChanges: {
				query: getWorkdirChangesQueryMock,
			},
			getFileDiff: { query: getFileDiffQueryMock },
		},
	}),
}));

let nextGeneratedAt = 1;

interface HookSnapshot {
	refs: string[];
	activeRefName: string | null;
	commits: string[];
	selectedCommitHash: string | null;
	isRefsLoading: boolean;
	isLogLoading: boolean;
	isDiffLoading: boolean;
	diffPaths: string[];
}

function createGitSummary(branch: string): RuntimeGitSyncSummary {
	return {
		currentBranch: branch,
		upstreamBranch: `origin/${branch}`,
		changedFiles: 0,
		additions: 0,
		deletions: 0,
		aheadCount: 0,
		behindCount: 0,
	};
}

function createRefsResponse(
	branch: string,
	hash: string,
	options?: { includeRemote?: boolean; remoteHash?: string },
): RuntimeGitRefsResponse {
	return {
		ok: true,
		refs: [
			{
				name: branch,
				type: "branch",
				hash,
				isHead: true,
				upstreamName: options?.includeRemote ? `origin/${branch}` : undefined,
				ahead: 0,
				behind: 0,
			},
			...(options?.includeRemote
				? [
						{
							name: `origin/${branch}`,
							type: "remote" as const,
							hash: options.remoteHash ?? hash,
							isHead: false,
						},
					]
				: []),
		],
	};
}

function createLogResponse(
	hashOrCommits: string | Array<{ hash: string; message: string; relation?: "selected" | "upstream" | "shared" }>,
	message?: string,
): RuntimeGitLogResponse {
	const commits =
		typeof hashOrCommits === "string"
			? [
					{
						hash: hashOrCommits,
						message: message ?? "Test commit",
					},
				]
			: hashOrCommits;

	return {
		ok: true,
		totalCount: commits.length,
		commits: commits.map((commit) => ({
			hash: commit.hash,
			shortHash: commit.hash.slice(0, 8),
			authorName: "Test User",
			authorEmail: "test@example.com",
			date: "2026-03-12T00:00:00.000Z",
			message: commit.message,
			parentHashes: [],
			relation: commit.relation,
		})),
	};
}

function createDiffResponse(hash: string): RuntimeGitCommitDiffResponse {
	return {
		ok: true,
		commitHash: hash,
		files: [{ path: `${hash}.ts`, status: "modified", additions: 1, deletions: 1, patch: "@@ -1 +1 @@\n-old\n+new" }],
	};
}

function createWorkdirChangesResponse(...paths: string[]): RuntimeWorkdirChangesResponse {
	return {
		repoRoot: "/tmp/project",
		generatedAt: nextGeneratedAt++,
		files: paths.map((path) => ({
			path,
			status: "modified",
			additions: 1,
			deletions: 1,
			oldText: null,
			newText: null,
		})),
	};
}

async function flushPromises(): Promise<void> {
	await Promise.resolve();
	await Promise.resolve();
	await Promise.resolve();
}

function HookHarness({
	taskScope,
	enabled = true,
	branch,
	onRender,
}: {
	taskScope: { taskId: string; baseRef: string } | null;
	enabled?: boolean;
	branch?: string;
	onRender: (snapshot: HookSnapshot, result: UseGitHistoryDataResult) => void;
}): null {
	const gitHistory = useGitHistoryData({
		projectId: "project-1",
		taskScope,
		gitSummary: createGitSummary(branch ?? (taskScope ? "task-branch" : "main")),
		enabled,
	});

	onRender(
		{
			refs: gitHistory.refs.map((ref) => ref.name),
			activeRefName: gitHistory.activeRef?.name ?? null,
			commits: gitHistory.commits.map((commit) => commit.hash),
			selectedCommitHash: gitHistory.selectedCommitHash,
			isRefsLoading: gitHistory.isRefsLoading,
			isLogLoading: gitHistory.isLogLoading,
			isDiffLoading: gitHistory.isDiffLoading,
			diffPaths: gitHistory.diffSource?.files.map((file) => file.path) ?? [],
		},
		gitHistory,
	);

	return null;
}

describe("useGitHistoryData", () => {
	let container: HTMLDivElement;
	let root: Root;
	let previousActEnvironment: boolean | undefined;

	beforeEach(() => {
		getGitRefsQueryMock.mockReset();
		getGitLogQueryMock.mockReset();
		getCommitDiffQueryMock.mockReset();
		getChangesQueryMock.mockReset();
		getWorkdirChangesQueryMock.mockReset();
		getFileDiffQueryMock.mockReset();
		nextGeneratedAt = 1;

		getGitRefsQueryMock.mockImplementation(async (taskScope: { taskId: string; baseRef: string } | null) =>
			taskScope ? createRefsResponse("task-branch", "taskhash1") : createRefsResponse("main", "homehash1"),
		);
		getGitLogQueryMock.mockImplementation(
			async ({ taskScope }: { taskScope?: { taskId: string; baseRef: string } | null }) =>
				taskScope ? createLogResponse("taskhash1", "Task commit") : createLogResponse("homehash1", "Home commit"),
		);
		getCommitDiffQueryMock.mockImplementation(async ({ commitHash }: { commitHash: string }) =>
			createDiffResponse(commitHash),
		);
		getChangesQueryMock.mockImplementation(async () => createWorkdirChangesResponse());
		getWorkdirChangesQueryMock.mockImplementation(async () => createWorkdirChangesResponse());

		previousActEnvironment = (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean })
			.IS_REACT_ACT_ENVIRONMENT;
		(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => {
			root.unmount();
		});
		container.remove();
		if (previousActEnvironment === undefined) {
			delete (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
		} else {
			(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
				previousActEnvironment;
		}
	});

	it("rejects retained refresh callbacks from another task or an earlier activation", async () => {
		getChangesQueryMock.mockImplementation(async ({ taskId }: { taskId: string }) =>
			createWorkdirChangesResponse(`${taskId}.txt`),
		);
		let latest!: UseGitHistoryDataResult;
		function History({ taskScope, enabled }: { taskScope: { taskId: string; baseRef: string }; enabled: boolean }) {
			latest = useGitHistoryData({ projectId: "project-1", gitSummary: null, taskScope, enabled });
			return null;
		}
		const taskA = { taskId: "a", baseRef: "main" };
		const taskB = { taskId: "b", baseRef: "main" };
		await act(async () => root.render(<History taskScope={taskA} enabled />));
		const refreshA = latest.refresh;
		await act(async () => root.render(<History taskScope={taskB} enabled />));
		await act(async () => latest.selectWorkingCopy());
		expect(latest.diffSource?.files[0]?.path).toBe("b.txt");
		const refreshB = latest.refresh;
		getChangesQueryMock.mockClear();
		getGitRefsQueryMock.mockClear();
		getGitLogQueryMock.mockClear();
		await act(async () => refreshA());
		expect(latest.diffSource?.files[0]?.path).toBe("b.txt");
		expect(getChangesQueryMock).not.toHaveBeenCalled();
		expect(getGitRefsQueryMock).not.toHaveBeenCalled();
		expect(getGitLogQueryMock).not.toHaveBeenCalled();

		await act(async () => root.render(<History taskScope={taskB} enabled={false} />));
		await act(async () => root.render(<History taskScope={taskB} enabled />));
		getChangesQueryMock.mockClear();
		await act(async () => refreshB({ background: true }));
		expect(getChangesQueryMock).not.toHaveBeenCalled();
		await act(async () => latest.refresh({ background: true }));
		expect(getChangesQueryMock).toHaveBeenCalledExactlyOnceWith(taskB);
	});

	async function openWorkingCopy(...paths: string[]) {
		getWorkdirChangesQueryMock.mockImplementation(async () => createWorkdirChangesResponse(...paths));
		let latest!: UseGitHistoryDataResult;
		function History() {
			latest = useGitHistoryData({
				projectId: "project-1",
				gitSummary: { ...createGitSummary("main"), changedFiles: paths.length },
			});
			return <GitHistoryView projectId="project-1" gitHistory={latest} />;
		}
		await act(async () => root.render(<History />));
		await act(async () => latest.selectWorkingCopy());
		return () => latest;
	}

	it("expands tree selections and loads inactive headers with the tree hidden", async () => {
		getFileDiffQueryMock.mockImplementation(async ({ path }: { path: string }) => ({
			path,
			oldText: "before",
			newText: `after ${path}`,
		}));
		const history = await openWorkingCopy("a.txt", "b.txt", "c.txt");
		const [a, , c] = container.querySelectorAll<HTMLButtonElement>(".kb-diff-file-header");
		if (!a || !c) throw new Error("Missing file headers");
		const treeToggle = container.querySelector<HTMLButtonElement>(
			".kb-git-working-copy-header button[aria-controls]",
		)!;
		const tree = document.getElementById(treeToggle.getAttribute("aria-controls")!)!;
		const selectInTree = (path: string) => tree.querySelector(`[title="${path}"]`)!.closest("button")!.click();
		await act(async () => a.click());
		expect(a.getAttribute("aria-expanded")).toBe("false");
		await act(async () => selectInTree("b.txt"));
		await act(async () => selectInTree("a.txt"));
		expect(a.getAttribute("aria-expanded")).toBe("true");
		expect(a.parentElement?.textContent).toContain("after a.txt");
		await act(async () => a.click());
		await act(async () => selectInTree("a.txt"));
		expect(a.getAttribute("aria-expanded")).toBe("true");
		await act(async () => treeToggle.click());
		expect(tree.hidden).toBe(true);
		expect(getFileDiffQueryMock).toHaveBeenCalledTimes(2);
		expect(c.getAttribute("aria-label")).toBe("Load diff for c.txt");
		await act(async () => c.click());
		expect(history().selectedDiffPath).toBe("c.txt");
		expect(c.getAttribute("aria-expanded")).toBe("true");
		expect(c.parentElement?.textContent).toContain("after c.txt");
		expect(getFileDiffQueryMock).toHaveBeenCalledTimes(3);
	});

	it("refreshes a selected working-copy diff on new list generations and settles unavailable reads", async () => {
		const path = "notes.txt";
		getFileDiffQueryMock
			.mockResolvedValueOnce({ path, oldText: "old", newText: "first" })
			.mockResolvedValueOnce({ path, oldText: "old", newText: "second" })
			.mockRejectedValueOnce(new Error("read failed"))
			.mockResolvedValueOnce({ path, oldText: null, newText: null });
		const history = await openWorkingCopy(path);
		const panel = () => container.querySelector("[data-diff-scroll-container]")?.textContent;
		expect(panel()).toContain("first");
		await act(async () => history().refresh({ background: true }));
		expect(panel()).toContain("second");
		expect(panel()).not.toContain("first");
		await act(async () => history().refresh({ background: true }));
		expect(panel()).toContain("Could not load diff.");
		expect(panel()).not.toContain("Loading diff");
		await act(async () => history().refresh({ background: true }));
		expect(panel()).toContain("No textual diff available.");
		expect(panel()).not.toContain("Loading diff");
		expect(getFileDiffQueryMock).toHaveBeenCalledTimes(4);
	});

	it("refreshes refs and history after the checkout summary changes branches", async () => {
		let latest!: UseGitHistoryDataResult;
		const onRender = (_snapshot: HookSnapshot, result: UseGitHistoryDataResult) => {
			latest = result;
		};
		await act(async () => {
			root.render(<HookHarness taskScope={null} onRender={onRender} />);
			await flushPromises();
		});
		expect(latest.activeRef?.name).toBe("main");

		getGitRefsQueryMock.mockResolvedValue(createRefsResponse("feature/new", "newhash1"));
		getGitLogQueryMock.mockResolvedValue(createLogResponse("newhash1", "New branch commit"));
		await act(async () => {
			root.render(<HookHarness taskScope={null} branch="feature/new" onRender={onRender} />);
			await flushPromises();
		});

		expect(latest.activeRef?.name).toBe("feature/new");
		expect(latest.selectedCommitHash).toBe("newhash1");
		expect(latest.commits.map((commit) => commit.hash)).toEqual(["newhash1"]);
		expect(getGitLogQueryMock).toHaveBeenLastCalledWith(
			expect.objectContaining({ ref: "feature/new", refs: ["feature/new"] }),
			expect.anything(),
		);
	});

	it("does not expose home git history data during a task scope transition", async () => {
		const snapshots: HookSnapshot[] = [];

		await act(async () => {
			root.render(
				<HookHarness
					taskScope={null}
					onRender={(snapshot) => {
						snapshots.push(snapshot);
					}}
				/>,
			);
			await flushPromises();
		});

		const settledHomeSnapshot = snapshots.at(-1);
		expect(settledHomeSnapshot).toMatchObject({
			refs: ["main"],
			activeRefName: "main",
			commits: ["homehash1"],
		});

		const firstTaskScopeSnapshotIndex = snapshots.length;
		await act(async () => {
			root.render(
				<HookHarness
					taskScope={{
						taskId: "task-1",
						baseRef: "main",
					}}
					onRender={(snapshot) => {
						snapshots.push(snapshot);
					}}
				/>,
			);
			await flushPromises();
		});

		const transitionSnapshot = snapshots[firstTaskScopeSnapshotIndex];
		expect(transitionSnapshot).toMatchObject({
			refs: [],
			activeRefName: null,
			commits: [],
			selectedCommitHash: null,
			isRefsLoading: true,
			isLogLoading: true,
			isDiffLoading: true,
			diffPaths: [],
		});
	});

	it("hides the previous commit immediately and rejects delayed diff responses after rapid selection", async () => {
		const log = createLogResponse([
			{ hash: "homehash1", message: "First" },
			{ hash: "second", message: "Second" },
			{ hash: "third", message: "Third" },
		]);
		getGitLogQueryMock.mockResolvedValue(log);
		const [, second, third] = log.commits;
		if (!second || !third) throw new Error("Missing commit fixtures");
		let latest!: UseGitHistoryDataResult;
		const snapshots: HookSnapshot[] = [];
		await act(async () => {
			root.render(
				<HookHarness
					taskScope={null}
					onRender={(snapshot, result) => {
						snapshots.push(snapshot);
						latest = result;
					}}
				/>,
			);
			await flushPromises();
		});
		expect(snapshots.at(-1)?.diffPaths).toEqual(["homehash1.ts"]);
		let finishSecond!: (response: RuntimeGitCommitDiffResponse) => void;
		getCommitDiffQueryMock.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					finishSecond = resolve;
				}),
		);
		const start = snapshots.length;
		await act(async () => {
			latest.selectCommit(second);
		});
		expect(snapshots.slice(start).every((snapshot) => snapshot.diffPaths.length === 0)).toBe(true);
		await act(async () => {
			latest.selectCommit(third);
			await flushPromises();
		});
		expect(snapshots.at(-1)?.diffPaths).toEqual(["third.ts"]);
		await act(async () => {
			finishSecond(createDiffResponse("second"));
			await flushPromises();
		});
		expect(snapshots.at(-1)?.diffPaths).toEqual(["third.ts"]);
	});

	it("reports loading on the first render before git history queries resolve", async () => {
		const snapshots: HookSnapshot[] = [];

		await act(async () => {
			root.render(
				<HookHarness
					taskScope={null}
					onRender={(snapshot) => {
						snapshots.push(snapshot);
					}}
				/>,
			);
		});

		const firstSnapshot = snapshots[0];
		expect(firstSnapshot).toMatchObject({
			refs: [],
			activeRefName: null,
			commits: [],
			selectedCommitHash: null,
			isRefsLoading: true,
			isLogLoading: true,
			isDiffLoading: true,
		});
	});

	it("clears cached refs and diff data when the panel closes so reopen starts cleanly", async () => {
		const snapshots: HookSnapshot[] = [];

		await act(async () => {
			root.render(
				<HookHarness
					taskScope={null}
					onRender={(snapshot) => {
						snapshots.push(snapshot);
					}}
				/>,
			);
			await flushPromises();
		});

		expect(snapshots.at(-1)).toMatchObject({
			refs: ["main"],
			activeRefName: "main",
			commits: ["homehash1"],
			selectedCommitHash: "homehash1",
			isRefsLoading: false,
			isLogLoading: false,
			isDiffLoading: false,
		});

		await act(async () => {
			root.render(
				<HookHarness
					taskScope={null}
					enabled={false}
					onRender={(snapshot) => {
						snapshots.push(snapshot);
					}}
				/>,
			);
			await flushPromises();
		});

		const snapshotsBeforeReopen = snapshots.length;
		await act(async () => {
			root.render(
				<HookHarness
					taskScope={null}
					enabled={true}
					onRender={(snapshot) => {
						snapshots.push(snapshot);
					}}
				/>,
			);
		});

		const reopenSnapshot = snapshots[snapshotsBeforeReopen];
		expect(reopenSnapshot).toMatchObject({
			refs: [],
			activeRefName: null,
			commits: [],
			selectedCommitHash: null,
			isRefsLoading: true,
			isLogLoading: true,
			isDiffLoading: true,
		});
	});

	it("loads the active branch together with its upstream remote when both refs are available", async () => {
		getGitRefsQueryMock.mockResolvedValue(createRefsResponse("main", "homehash1", { includeRemote: true }));

		await act(async () => {
			root.render(<HookHarness taskScope={null} onRender={() => {}} />);
			await flushPromises();
		});

		expect(getGitLogQueryMock).toHaveBeenCalledWith(
			expect.objectContaining({
				ref: "main",
				refs: ["main", "origin/main"],
			}),
			expect.anything(),
		);
	});

	it("selects the checked out branch head by default when the remote has newer commits", async () => {
		const snapshots: HookSnapshot[] = [];

		getGitRefsQueryMock.mockResolvedValue(
			createRefsResponse("main", "homehash1", {
				includeRemote: true,
				remoteHash: "remotehash1",
			}),
		);
		getGitLogQueryMock.mockResolvedValue(
			createLogResponse([
				{ hash: "remotehash1", message: "Remote commit", relation: "upstream" },
				{ hash: "homehash1", message: "Local head", relation: "selected" },
				{ hash: "basehash1", message: "Base commit", relation: "shared" },
			]),
		);

		await act(async () => {
			root.render(
				<HookHarness
					taskScope={null}
					onRender={(snapshot) => {
						snapshots.push(snapshot);
					}}
				/>,
			);
			await flushPromises();
		});

		expect(snapshots.at(-1)).toMatchObject({
			activeRefName: "main",
			commits: ["remotehash1", "homehash1", "basehash1"],
			selectedCommitHash: "homehash1",
		});
	});
});
