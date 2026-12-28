import { act, type ComponentProps, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CompareBarProps } from "@/components/git/git-view-compare-bar";
import type { DiffViewerPanel } from "@/components/git/panels/diff-viewer-panel";
import type { DiffLineComment } from "@/components/git/panels/diff-viewer-utils";
import { TooltipProvider } from "@/components/ui/tooltip";
import { diffCodeNavigationUnavailableReason } from "@/hooks/git/diff-code-navigation";
import { createReviewDocument } from "@/hooks/git/review-document";
import type { RuntimeWorkdirFileChange } from "@/runtime/types";
import { installTestClassicStyle } from "@/test-utils/classic-style";
import { GitView } from "./git-view";

const mocks = vi.hoisted(() => ({
	open: vi.fn(),
	toast: vi.fn(),
	tab: "compare",
	sourceRef: "feature",
	targetRef: "main",
	includeUncommitted: true,
	threeDotDiff: false,
	compareBar: vi.fn(),
	setComments: vi.fn(),
	setActiveTab: vi.fn(),
	viewer: vi.fn(),
	comments: new Map<string, DiffLineComment>(),
	hasNoChanges: false,
	isChangesPending: false,
	isRefreshing: false,
	refresh: vi.fn(),
	retryFile: vi.fn(),
	activeFiles: [] as RuntimeWorkdirFileChange[] | null,
	changesError: null as string | null,
}));
vi.mock("@/components/compare-window/open-compare-window", () => ({ openCompareWindow: mocks.open }));
vi.mock("@/components/app-toaster", () => ({ showAppToast: mocks.toast }));
vi.mock("@/components/git/git-view-compare-bar", () => ({
	CompareBar: ({ trailingControls, ...props }: CompareBarProps) => {
		mocks.compareBar(props);
		return (
			<div role="group" aria-label="Comparison controls">
				{trailingControls}
			</div>
		);
	},
}));
vi.mock("@/components/git/panels/diff-viewer-panel", () => ({
	DiffViewerPanel: (props: ComponentProps<typeof DiffViewerPanel>) => {
		mocks.viewer(props);
		return null;
	},
}));
vi.mock("@/components/git/panels/file-tree-panel", () => ({
	FileTreePanel: () => <div data-testid="git-file-tree" />,
}));
vi.mock("@/hooks/git/use-git-view", () => ({
	useGitView: () => {
		const [fileTreeVisible, setFileTreeVisible] = useState(true);
		return {
			repositoryScope: { projectId: "project", taskId: null },
			activeTab: mocks.tab,
			setActiveTab: mocks.setActiveTab,
			fileTreeVisible,
			setFileTreeVisible,
			fileTreePercent: "31%",
			selectedPath: "src/app.ts",
			conflictResolution: { isActive: false },
			compare: {
				sourceRef: mocks.sourceRef,
				targetRef: mocks.targetRef,
				includeUncommitted: mocks.includeUncommitted,
				threeDotDiff: mocks.threeDotDiff,
			},
			hasCompareRefs: Boolean(mocks.sourceRef && mocks.targetRef),
			hasNoChanges: mocks.hasNoChanges,
			isChangesPending: mocks.isChangesPending,
			diffComments: mocks.comments,
			setDiffComments: mocks.setComments,
			reviewDraftKey: "window-scoped-review",
			activeFiles: mocks.activeFiles,
			enrichedFiles: mocks.activeFiles,
			isRuntimeAvailable: mocks.changesError === null,
			changesError: mocks.changesError,
			isRefreshing: mocks.isRefreshing,
			refresh: mocks.refresh,
			retryFile: mocks.retryFile,
		};
	},
}));

describe("GitView Compare pop-out", () => {
	let container: HTMLDivElement;
	let root: Root;
	let diffPaneWidth: number;
	beforeEach(() => {
		(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
		vi.clearAllMocks();
		diffPaneWidth = 900;
		vi.spyOn(Element.prototype, "clientWidth", "get").mockImplementation(function (this: Element) {
			return this.hasAttribute("data-diff-layout-pane") ? diffPaneWidth : 1440;
		});
		mocks.tab = "compare";
		mocks.sourceRef = "feature";
		mocks.targetRef = "main";
		mocks.includeUncommitted = true;
		mocks.threeDotDiff = false;
		mocks.comments = new Map();
		mocks.hasNoChanges = false;
		mocks.isChangesPending = false;
		mocks.isRefreshing = false;
		mocks.activeFiles = [];
		mocks.changesError = null;
		mocks.open.mockResolvedValue(undefined);
	});
	afterEach(() => {
		act(() => root.unmount());
		container.remove();
		vi.restoreAllMocks();
	});
	async function render(overrides: Partial<ComponentProps<typeof GitView>> = {}) {
		await act(async () =>
			root.render(
				<TooltipProvider>
					<GitView currentProjectId="project" selectedCard={null} {...overrides} />
				</TooltipProvider>,
			),
		);
	}
	it.each([true, false])("isolates Commit tree visibility from the normal preference (%s)", async (normalVisible) => {
		const tree = () => container.querySelector('[data-testid="git-file-tree"]');
		const pane = () => container.querySelector("[data-diff-layout-pane]");
		const toggle = (action: "Show" | "Hide") =>
			container.querySelector<HTMLButtonElement>(`[aria-label="${action} file tree"]`)!;
		await render();
		if (!normalVisible) await act(async () => toggle("Hide").click());
		expect(Boolean(tree())).toBe(normalVisible);

		await render({ commitPanelOpen: true });
		expect(tree()).toBeNull();
		expect(toggle("Show").getAttribute("aria-expanded")).toBe("false");
		expect(pane()?.hasAttribute("data-file-tree-hidden")).toBe(true);
		await act(async () => toggle("Show").click());
		expect(pane()?.hasAttribute("data-file-tree-hidden")).toBe(false);
		expect(tree()?.parentElement?.style.flexBasis).toBe("31%");
		await act(async () => toggle("Hide").click());
		expect(tree()).toBeNull();
		await act(async () => toggle("Show").click());

		await render();
		expect(Boolean(tree())).toBe(normalVisible);
		await render({ commitPanelOpen: true });
		expect(tree()).toBeNull();
	});

	it("refreshes inline Compare from its toolbar without resetting the selected file or draft", async () => {
		mocks.comments.set("draft", {
			filePath: "src/app.ts",
			lineNumber: 1,
			lineText: "new line",
			variant: "added",
			comment: "Keep editing",
			editing: true,
		});
		const button = () => container.querySelector<HTMLButtonElement>('button[aria-label="Refresh review"]');
		await render();
		expect(button()?.closest('[role="group"][aria-label="Comparison controls"]')).not.toBeNull();
		await act(async () => button()?.click());
		expect(mocks.refresh).toHaveBeenCalledOnce();
		expect(mocks.viewer).toHaveBeenLastCalledWith(
			expect.objectContaining({
				selectedPath: "src/app.ts",
				comments: mocks.comments,
				onRetryFile: mocks.retryFile,
			}),
		);
		expect(mocks.setComments).not.toHaveBeenCalled();
		mocks.isRefreshing = true;
		await render();
		expect(button()?.disabled).toBe(true);
		mocks.isRefreshing = false;
		mocks.targetRef = "";
		await render();
		expect(button()?.disabled).toBe(true);
		mocks.tab = "uncommitted";
		await render();
		expect(button()).toBeNull();
	});

	it.each(["home", "task"] as const)("only shows totals from the loaded comparison in %s Git", async (scope) => {
		const card = {
			id: "task",
			title: "Task",
			prompt: "Review task",
			baseRef: "main",
			createdAt: 123,
			updatedAt: 123,
		};
		const column = { id: "review" as const, title: "Review", cards: [card] };
		const props = {
			selectedCard: scope === "home" ? null : { card, column, allColumns: [column] },
			changeSummarySlot: <span>3 files +11 −4</span>,
		};
		const totals = () => container.querySelector('[aria-label="Comparison totals"]');

		mocks.activeFiles = [
			{ path: "example.ts", status: "modified", oldText: null, newText: null, additions: 3, deletions: 1 },
			{ path: "other.ts", status: "modified", oldText: null, newText: null, additions: 4, deletions: 2 },
		];
		await render(props);
		expect(totals()?.textContent).toBe("2 files +7 −3");
		expect(container.textContent).not.toContain("3 files +11 −4");

		mocks.includeUncommitted = false;
		mocks.activeFiles = null;
		mocks.isChangesPending = true;
		await render(props);
		expect(totals()).toBeNull();
		expect(container.textContent).not.toContain("3 files +11 −4");

		mocks.isChangesPending = false;
		mocks.changesError = "Unknown ref";
		await render(props);
		expect(container.querySelector('[role="alert"]')?.textContent).toContain("Could not load comparison");
		expect(totals()).toBeNull();

		mocks.changesError = null;
		mocks.activeFiles = [];
		mocks.hasNoChanges = true;
		await render(props);
		expect(totals()?.textContent).toBe("0 files");

		mocks.isRefreshing = true;
		await render(props);
		expect(totals()?.textContent).toBe("0 files");

		mocks.tab = "uncommitted";
		await render(props);
		expect(totals()).toBeNull();
		expect(container.textContent).toContain("3 files +11 −4");
	});

	it("shows a refresh failure without hiding the last loaded comparison or disabling another try", async () => {
		mocks.activeFiles = [
			{ path: "src/app.ts", status: "modified", oldText: "old", newText: "new", additions: 1, deletions: 1 },
		];
		await render();
		mocks.changesError = "Git could not resolve the target ref";
		await render();
		expect(container.querySelector('[role="alert"]')?.textContent).toContain("Showing the last loaded review");
		expect(container.querySelector('[aria-label="Comparison totals"]')?.textContent).toBe("1 file +1 −1");
		expect(mocks.viewer).toHaveBeenLastCalledWith(
			expect.objectContaining({ selectedPath: "src/app.ts", projectFiles: mocks.activeFiles }),
		);
		expect(container.querySelector<HTMLButtonElement>('button[aria-label="Refresh review"]')?.disabled).toBe(false);
	});

	it("keeps the History action and detached context without repeating the branch control", async () => {
		const onOpenHistory = vi.fn();
		const branchStatusSlot = <span>Repeated branch name</span>;
		await render({ onOpenHistory, branchStatusSlot });
		expect(container.textContent).not.toContain("Repeated branch name");
		const history = container.querySelector<HTMLButtonElement>('[aria-label="Open Git history"]');
		await act(async () => history?.click());
		expect(onOpenHistory).toHaveBeenCalledOnce();

		await render({ onOpenHistory, branchStatusSlot, detachedCheckout: { label: "detached from main" } });
		expect(container.textContent).toContain("detached from main");
		expect(container.textContent).not.toContain("Repeated branch name");
	});

	it("keeps the Classic branch control and tree layout", async () => {
		const classic = installTestClassicStyle();
		try {
			await render({ commitPanelOpen: true, onOpenHistory: vi.fn(), branchStatusSlot: <span>Classic branch</span> });
			expect(container.querySelector('[data-testid="git-file-tree"]')).not.toBeNull();
			expect(container.textContent).toContain("Classic branch");
			expect(container.querySelector('[aria-label="Open Git history"]')).toBeNull();
		} finally {
			await act(async () => classic.dispose());
		}
	});

	it("closes History when the Commit list requests a working diff", async () => {
		const onCloseHistory = vi.fn();
		await render({
			onCloseHistory,
			gitHistoryPanel: <div>History</div>,
			pendingFileNavigation: { targetView: "git", filePath: "src/a.ts" },
		});
		expect(onCloseHistory).toHaveBeenCalledOnce();
	});

	it("uses keyboard-accessible review tabs with inline Task links and details below the toolbar", async () => {
		mocks.tab = "uncommitted";
		await act(async () =>
			root.render(
				<TooltipProvider>
					<GitView
						currentProjectId="project"
						selectedCard={null}
						changeSummarySlot={<span>3 files +12 -1</span>}
						taskLinks={(layout) =>
							layout?.(<button type="button">Task links</button>, <div>Task link details</div>)
						}
					/>
				</TooltipProvider>,
			),
		);
		const tabs = container.querySelectorAll<HTMLButtonElement>('[role="tab"]');
		const [uncommitted, compare] = tabs;
		expect(uncommitted?.getAttribute("aria-selected")).toBe("true");
		expect(uncommitted?.tabIndex).toBe(0);
		expect(compare?.tabIndex).toBe(-1);
		const panel = container.querySelector('[role="tabpanel"]');
		expect(uncommitted?.getAttribute("aria-controls")).toBe(panel?.id);
		expect(panel?.getAttribute("aria-labelledby")).toBe(uncommitted?.id);
		const tablist = uncommitted?.closest('[role="tablist"]');
		expect(tablist?.nextElementSibling?.textContent).toBe("3 files +12 -1");
		expect(tablist?.parentElement?.textContent).toContain("Task links");
		expect(tablist?.parentElement?.nextElementSibling?.textContent).toBe("Task link details");
		expect(tablist?.parentElement?.nextElementSibling?.nextElementSibling).toBe(panel);
		await act(async () => {
			uncommitted?.focus();
			uncommitted?.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
		});
		expect(mocks.setActiveTab).toHaveBeenLastCalledWith("compare");
		expect(document.activeElement).toBe(compare);
	});

	it("moves keyboard focus into History and returns it to the toolbar when closed", async () => {
		function Review() {
			const [open, setOpen] = useState(false);
			return (
				<GitView
					currentProjectId="project"
					selectedCard={null}
					onOpenHistory={() => setOpen(true)}
					onCloseHistory={() => setOpen(false)}
					gitHistoryPanel={open ? <div>History contents</div> : undefined}
				/>
			);
		}
		await act(async () =>
			root.render(
				<TooltipProvider>
					<Review />
				</TooltipProvider>,
			),
		);
		const getButton = (label: string) => container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
		await act(async () => getButton("Open Git history").click());
		expect(document.activeElement).toBe(getButton("Close history"));
		await act(async () => getButton("Close history").click());
		expect(document.activeElement).toBe(getButton("Open Git history"));
	});

	it("gives history its own toolbar and closes it through the caller’s existing action", async () => {
		const closeHistory = vi.fn();
		await act(async () =>
			root.render(
				<TooltipProvider>
					<GitView
						currentProjectId="project"
						selectedCard={null}
						gitHistoryPanel={<div>History contents</div>}
						onCloseHistory={closeHistory}
					/>
				</TooltipProvider>,
			),
		);
		expect(container.querySelector('[role="tablist"]')).toBeNull();
		expect(container.querySelector('[role="region"][aria-label="Git history"]')?.textContent).toBe(
			"History contents",
		);
		const close = container.querySelector<HTMLButtonElement>('[aria-label="Close history"]');
		await act(async () => close?.click());
		expect(closeHistory).toHaveBeenCalledOnce();
	});

	it.each([
		{ tab: "compare", includeUncommitted: false, threeDotDiff: false },
		{ tab: "compare", includeUncommitted: true, threeDotDiff: true },
		{ tab: "uncommitted", includeUncommitted: false, threeDotDiff: true },
	])("changes only layout for $tab ($includeUncommitted, $threeDotDiff), preserving drafts", async (options) => {
		mocks.tab = options.tab;
		mocks.includeUncommitted = options.includeUncommitted;
		mocks.threeDotDiff = options.threeDotDiff;
		mocks.comments.set("draft", {
			filePath: "src/app.ts",
			lineNumber: 1,
			lineText: "old line",
			variant: "removed",
			comment: "Keep this open edit",
			editing: true,
		});
		await render();
		const initial = mocks.viewer.mock.calls.at(-1)![0] as ComponentProps<typeof DiffViewerPanel>;
		const initialCompare = mocks.compareBar.mock.calls.at(-1)?.[0];
		const select = container.querySelector<HTMLSelectElement>('select[aria-label="Diff layout"]')!;
		expect(select.value).toBe("split");
		expect(initial.viewMode).toBe("split");
		expect(Array.from(select.options, (option) => option.text)).toEqual(["Unified", "Split", "Resulting file"]);
		for (const layout of ["resulting", "unified", "split"] as const) {
			await act(async () => {
				select.value = layout;
				select.dispatchEvent(new Event("change", { bubbles: true }));
			});
			const next = mocks.viewer.mock.calls.at(-1)![0] as ComponentProps<typeof DiffViewerPanel>;
			expect(next).toEqual({ ...initial, viewMode: layout });
			expect(next.comments).toBe(mocks.comments);
			expect(next.reviewDraftKey).toBe("window-scoped-review");
			expect(next.comments.get("draft")).toMatchObject({ comment: "Keep this open edit", editing: true });
			expect(mocks.compareBar.mock.calls.at(-1)?.[0]).toEqual(initialCompare);
		}
		expect(mocks.setComments).not.toHaveBeenCalled();
	});

	it("uses a narrow diff pane, not the window, and keeps the layout across tab changes and resizing", async () => {
		diffPaneWidth = 640;
		await render();
		const select = container.querySelector<HTMLSelectElement>('select[aria-label="Diff layout"]')!;
		expect(select.value).toBe("unified");
		diffPaneWidth = 900;
		mocks.tab = "uncommitted";
		await render();
		expect(select.value).toBe("unified");
		await act(async () => {
			select.value = "split";
			select.dispatchEvent(new Event("change", { bubbles: true }));
		});
		diffPaneWidth = 640;
		mocks.tab = "compare";
		await render();
		expect(select.value).toBe("split");
	});

	it("keeps the layout local when switching main tabs without transferring it to a pop-out", async () => {
		await render();
		const select = container.querySelector<HTMLSelectElement>('select[aria-label="Diff layout"]')!;
		await act(async () => {
			select.value = "resulting";
			select.dispatchEvent(new Event("change", { bubbles: true }));
		});
		mocks.tab = "uncommitted";
		await render();
		expect((mocks.viewer.mock.calls.at(-1)![0] as ComponentProps<typeof DiffViewerPanel>).viewMode).toBe("resulting");
		await act(async () =>
			container.querySelector<HTMLButtonElement>('[aria-label="Pop out Uncommitted review"]')?.click(),
		);
		expect(mocks.open.mock.calls[0]?.[0]).not.toHaveProperty("viewMode");
	});

	it("captures the current project, refs, flags and selected path", async () => {
		await render();
		await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Pop out Compare"]')?.click());
		expect(mocks.open).toHaveBeenCalledWith({
			projectId: "project",
			taskId: null,
			sourceRef: "feature",
			targetRef: "main",
			includeUncommitted: true,
			threeDotDiff: false,
			selectedPath: "src/app.ts",
		});
	});
	it("disables opening until both refs are selected", async () => {
		mocks.targetRef = "";
		await render();
		expect(container.querySelector<HTMLButtonElement>('[aria-label="Pop out Compare"]')?.disabled).toBe(true);
	});
	it("opens Uncommitted as HEAD versus live working copy, independently of Compare refs", async () => {
		mocks.tab = "uncommitted";
		mocks.sourceRef = "";
		mocks.targetRef = "";
		await render();
		const button = container.querySelector<HTMLButtonElement>('[aria-label="Pop out Uncommitted review"]');
		expect(button?.disabled).toBe(false);
		await act(async () => button?.click());
		expect(mocks.open).toHaveBeenCalledWith({
			projectId: "project",
			taskId: null,
			reviewMode: "uncommitted",
			sourceRef: "HEAD",
			targetRef: "HEAD",
			includeUncommitted: true,
			threeDotDiff: false,
			selectedPath: "src/app.ts",
		});
	});

	it.each(["compare", "uncommitted"])("captures the task incarnation when opening %s", async (tab) => {
		mocks.tab = tab;
		const card = {
			id: "task",
			title: "Task",
			prompt: "Review task",
			baseRef: "main",
			createdAt: 123,
			updatedAt: 123,
		};
		const column = { id: "review" as const, title: "Review", cards: [card] };
		await act(async () =>
			root.render(
				<TooltipProvider>
					<GitView currentProjectId="project" selectedCard={{ card, column, allColumns: [column] }} />
				</TooltipProvider>,
			),
		);
		const label = tab === "compare" ? "Pop out Compare" : "Pop out Uncommitted review";
		await act(async () => container.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)?.click());
		expect(mocks.open).toHaveBeenCalledWith(expect.objectContaining({ taskId: "task", taskCreatedAt: 123 }));
	});

	it.each(["success", "failure"])(
		"leaves main comment drafts and ownership untouched on pop-out %s",
		async (outcome) => {
			mocks.comments.set("draft", {
				filePath: "src/app.ts",
				lineNumber: 1,
				lineText: "x",
				variant: "added",
				comment: "Keep this draft",
				editing: false,
			});
			if (outcome === "failure") mocks.open.mockRejectedValue(new Error("Blocked"));
			await render();
			await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Pop out Compare"]')?.click());
			expect(mocks.comments.get("draft")?.comment).toBe("Keep this draft");
			const props = mocks.viewer.mock.calls.at(-1)?.[0] as ComponentProps<typeof DiffViewerPanel>;
			expect(props.comments).toBe(mocks.comments);
			expect(props.reviewDraftKey).toBe("window-scoped-review");
			expect(mocks.open.mock.calls[0]?.[0]).not.toHaveProperty("comments");
		},
	);
	it("distinguishes a committed WORKTREE branch from live Compare content and Uncommitted", async () => {
		mocks.sourceRef = "WORKTREE";
		const currentDocument = () => {
			const props = mocks.viewer.mock.calls.at(-1)?.[0] as ComponentProps<typeof DiffViewerPanel>;
			return createReviewDocument(
				props.reviewScope,
				{ path: "src/app.ts" },
				{ kind: "text", oldText: "old()", newText: "identical()" },
			);
		};
		await render();
		const live = currentDocument();
		expect(live.revisions).toMatchObject({ kind: "compare", head: "WORKTREE", headSource: "live-worktree" });
		expect(diffCodeNavigationUnavailableReason(live)).toBeNull();
		mocks.includeUncommitted = false;
		await render();
		const historical = currentDocument();
		expect(historical.revisions).toMatchObject({ kind: "compare", head: "WORKTREE", headSource: "revision" });
		expect(diffCodeNavigationUnavailableReason(historical)).toContain("historical");
		expect(historical.key).not.toBe(live.key);
		mocks.tab = "uncommitted";
		await render();
		const uncommitted = currentDocument();
		expect(uncommitted.revisions).toMatchObject({ kind: "working-copy", headSource: "live-worktree" });
		expect(diffCodeNavigationUnavailableReason(uncommitted)).toBeNull();
	});
	it.each(["empty", "missing-refs", "pending"] as const)(
		"keeps drafts and their owner key reachable when %s",
		async (state) => {
			mocks.comments.set("a.ts:added:1", {
				filePath: "a.ts",
				lineNumber: 1,
				lineText: "old anchor",
				variant: "added",
				comment: "Retain me",
				editing: false,
			});
			mocks.hasNoChanges = state === "empty";
			mocks.isChangesPending = state === "pending";
			if (state === "missing-refs") mocks.targetRef = "";
			await render();
			expect(mocks.viewer).toHaveBeenCalled();
			const props = mocks.viewer.mock.calls.at(-1)?.[0] as ComponentProps<typeof DiffViewerPanel>;
			expect(props.comments).toBe(mocks.comments);
			expect(props.reviewDraftKey).toBe("window-scoped-review");
			expect(props.projectFiles).toEqual(state === "empty" ? [] : null);
		},
	);
	it("reports opening failure without leaving the button busy", async () => {
		mocks.open.mockRejectedValue(new Error("Allow popups"));
		await render();
		const button = container.querySelector<HTMLButtonElement>('[aria-label="Pop out Compare"]');
		await act(async () => button?.click());
		expect(mocks.toast).toHaveBeenCalledWith(expect.objectContaining({ message: "Allow popups", intent: "danger" }));
		expect(button?.disabled).toBe(false);
	});
});
