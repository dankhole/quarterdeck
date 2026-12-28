import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GitCommitDiffPanel, type GitCommitDiffSource } from "@/components/git/history/git-commit-diff-panel";
import { TooltipProvider } from "@/components/ui/tooltip";
import { LocalStorageKey } from "@/storage/local-storage-store";

vi.mock("@/resize/layout-customizations", () => ({
	useLayoutResetEffect: () => {},
}));

function createRect(top: number): DOMRect {
	return {
		x: 0,
		y: top,
		width: 600,
		height: 24,
		top,
		right: 600,
		bottom: top + 24,
		left: 0,
		toJSON: () => ({}),
	};
}

describe("GitCommitDiffPanel", () => {
	let container: HTMLDivElement;
	let root: Root;
	let previousActEnvironment: boolean | undefined;

	beforeEach(() => {
		previousActEnvironment = (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean })
			.IS_REACT_ACT_ENVIRONMENT;
		(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
		window.localStorage.clear();
	});

	afterEach(() => {
		act(() => {
			root.unmount();
		});
		vi.restoreAllMocks();
		window.localStorage.clear();
		container.remove();
		if (previousActEnvironment === undefined) {
			delete (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
		} else {
			(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
				previousActEnvironment;
		}
	});

	it("scrolls to selected files using section position relative to the diff scroll container", async () => {
		const diffSource: GitCommitDiffSource = {
			type: "commit",
			files: [
				{
					path: "src/a.ts",
					status: "modified",
					additions: 1,
					deletions: 0,
					patch: "@@ -1 +1 @@\n-const a = 1;\n+const a = 2;\n",
				},
				{
					path: "src/b.ts",
					status: "modified",
					additions: 1,
					deletions: 0,
					patch: "@@ -1 +1 @@\n-const b = 1;\n+const b = 2;\n",
				},
			],
		};

		await act(async () => {
			root.render(
				<GitCommitDiffPanel
					reviewScope={{
						repository: { projectId: "test", taskId: null },
						revisions: { kind: "commit", base: "a", head: "b" },
					}}
					diffSource={diffSource}
					isLoading={false}
					errorMessage={null}
					selectedPath={null}
					onSelectPath={() => {}}
					renderHeader={(fileTreeToggle) => <div style={{ height: 28 }}>{fileTreeToggle}</div>}
				/>,
			);
		});

		const sections = Array.from(container.querySelectorAll("section"));
		expect(sections).toHaveLength(2);

		const scrollContainer = sections[0]?.parentElement;
		expect(scrollContainer).toBeInstanceOf(HTMLDivElement);
		if (!(scrollContainer instanceof HTMLDivElement)) {
			throw new Error("Expected a diff scroll container.");
		}

		Object.defineProperty(scrollContainer, "scrollTop", {
			configurable: true,
			writable: true,
			value: 200,
		});
		Object.defineProperty(scrollContainer, "clientTop", {
			configurable: true,
			value: 1,
		});
		Object.defineProperty(sections[1]!, "offsetTop", {
			configurable: true,
			value: 700,
		});

		vi.spyOn(scrollContainer, "getBoundingClientRect").mockReturnValue(createRect(100));
		vi.spyOn(sections[0]!, "getBoundingClientRect").mockReturnValue(createRect(140));
		vi.spyOn(sections[1]!, "getBoundingClientRect").mockReturnValue(createRect(460));

		const originalGetComputedStyle = window.getComputedStyle.bind(window);
		vi.spyOn(window, "getComputedStyle").mockImplementation((element: Element) => {
			if (element === scrollContainer) {
				return Object.assign({}, originalGetComputedStyle(element), { paddingTop: "12px" }) as CSSStyleDeclaration;
			}
			return originalGetComputedStyle(element);
		});

		await act(async () => {
			root.render(
				<GitCommitDiffPanel
					reviewScope={{
						repository: { projectId: "test", taskId: null },
						revisions: { kind: "commit", base: "a", head: "b" },
					}}
					diffSource={diffSource}
					isLoading={false}
					errorMessage={null}
					selectedPath="src/b.ts"
					onSelectPath={() => {}}
					renderHeader={(fileTreeToggle) => <div style={{ height: 28 }}>{fileTreeToggle}</div>}
				/>,
			);
		});

		expect(scrollContainer.scrollTop).toBe(547);
	});

	it.each([
		[null, false],
		["0.42", true],
	] as const)("restores the changed-files pane (%s, compact: %s)", async (savedWidth, compactHeaderActions) => {
		const key = LocalStorageKey.GitDiffFileTreePanelRatio;
		if (savedWidth) window.localStorage.setItem(key, savedWidth);
		const diffSource: GitCommitDiffSource = {
			type: "commit",
			files: ["docs/notes.md", "src/replay.ts"].map((path) => ({
				path,
				status: "modified",
				additions: 1,
				deletions: 1,
				patch: "@@ -1 +1 @@\n-old\n+new\n",
			})),
		};
		const selectPath = vi.fn();
		await act(async () => {
			root.render(
				<TooltipProvider>
					<GitCommitDiffPanel
						reviewScope={{
							repository: { projectId: "test", taskId: null },
							revisions: { kind: "commit", base: "a", head: "b" },
						}}
						diffSource={diffSource}
						isLoading={false}
						selectedPath="src/replay.ts"
						onSelectPath={selectPath}
						compactHeaderActions={compactHeaderActions}
					/>
				</TooltipProvider>,
			);
		});

		const toggle = container.querySelector<HTMLButtonElement>("button[aria-controls]")!;
		const tree = document.getElementById(toggle.getAttribute("aria-controls")!)!;
		const splitter = '[role="separator"][aria-label="Resize git diff panels"]';
		const diff = container.querySelector("[data-diff-scroll-container]");
		const selectedFile = tree.querySelector('button[aria-current="true"]');
		const docs = Array.from(tree.querySelectorAll("button")).find((button) => button.textContent === "docs")!;
		act(() => docs.click());
		const preferredWidth = tree.style.flexBasis;
		expect(Number.parseFloat(preferredWidth)).toBe(savedWidth ? 42 : 30);
		expect(toggle.textContent).toBe("Hide changed files");
		expect(toggle.getAttribute("aria-label")).toBe(compactHeaderActions ? "Hide changed files" : null);
		expect(toggle.getAttribute("aria-expanded")).toBe("true");
		expect(diff?.hasAttribute("data-file-tree-hidden")).toBe(false);
		expect(selectedFile?.textContent).toContain("replay.ts");

		await act(async () => toggle.focus());
		if (compactHeaderActions) {
			expect(document.querySelector('[role="tooltip"]')?.textContent).toBe("Hide changed files");
		}
		act(() => toggle.click());
		expect(document.activeElement).toBe(toggle);
		expect(toggle.textContent).toBe("Show changed files");
		expect(toggle.getAttribute("aria-label")).toBe(compactHeaderActions ? "Show changed files" : null);
		expect(toggle.getAttribute("aria-expanded")).toBe("false");
		expect(diff?.getAttribute("data-file-tree-hidden")).toBe("true");
		expect(tree.hidden).toBe(true);
		expect(container.querySelector(splitter)).toBeNull();
		expect(diff?.querySelector('button[aria-current="true"]')?.textContent).toContain("src/replay.ts");
		const inactiveHeader = diff!.querySelector('[title="docs/notes.md"]')!.closest("button")!;
		act(() => inactiveHeader.click());
		expect(inactiveHeader.getAttribute("aria-expanded")).toBe("false");
		expect(selectPath).not.toHaveBeenCalled();

		act(() => toggle.click());
		expect(tree.hidden).toBe(false);
		expect(diff?.hasAttribute("data-file-tree-hidden")).toBe(false);
		expect(tree.style.flexBasis).toBe(preferredWidth);
		expect(container.querySelector(splitter)).not.toBeNull();
		expect(docs.getAttribute("aria-expanded")).toBe("false");
		expect(tree.querySelector('button[aria-current="true"]')).toBe(selectedFile);
		expect(window.localStorage.getItem(key)).toBe(savedWidth);
		expect(selectPath).not.toHaveBeenCalled();

		act(() => docs.click());
		const documentFile = Array.from(tree.querySelectorAll("button")).find((button) =>
			button.textContent?.includes("notes.md"),
		);
		act(() => documentFile?.click());
		expect(selectPath).toHaveBeenCalledExactlyOnceWith("docs/notes.md");
	});

	it("only marks the requested file as loading and renders deletions and empty text as settled", async () => {
		const diffSource: GitCommitDiffSource = {
			type: "working-copy",
			generatedAt: 1,
			files: [
				{ path: "gone.txt", status: "deleted", additions: 0, deletions: 1, oldText: null, newText: null },
				{ path: "empty.txt", status: "modified", additions: 0, deletions: 1, oldText: null, newText: null },
			],
		};
		async function render(selectedPath: string, oldText: string | null, newText: string | null, isLoading = false) {
			await act(async () => {
				root.render(
					<GitCommitDiffPanel
						reviewScope={{
							repository: { projectId: "test", taskId: null },
							revisions: { kind: "working-copy", base: "HEAD", head: "WORKTREE" },
						}}
						diffSource={diffSource}
						workingCopyDiff={{ oldText, newText, isLoading, isError: false }}
						isLoading={false}
						selectedPath={selectedPath}
						onSelectPath={() => {}}
					/>,
				);
			});
			return Array.from(container.querySelectorAll("[data-review-document]"), (entry) => entry.textContent);
		}
		const idle = "Select this file to load its diff.";
		expect(await render("gone.txt", null, null, true)).toEqual(["Loading diff…", idle]);
		expect(await render("gone.txt", "deleted line", null)).toEqual([expect.stringContaining("deleted line"), idle]);
		expect(await render("empty.txt", "removed line", "")).toEqual([idle, expect.stringContaining("removed line")]);
		expect(await render("empty.txt", "", "")).toEqual([idle, "No textual diff available."]);
	});

	it.each([
		["modified", null, "after", false],
		["modified", "before", null, false],
		["renamed", null, "after", false],
		["renamed", "before", null, false],
		["renamed", "", "after", true],
		["modified", "before", "", true],
		["added", null, "after", true],
		["untracked", null, "after", true],
		["deleted", "before", null, true],
		["added", "before", null, false],
		["untracked", "before", null, false],
		["deleted", null, "after", false],
	] as const)("checks required %s sides (old: %s, new: %s)", async (status, oldText, newText, readable) => {
		const path = "file.txt";
		await act(async () => {
			root.render(
				<GitCommitDiffPanel
					reviewScope={{
						repository: { projectId: "test", taskId: null },
						revisions: { kind: "working-copy", base: "HEAD", head: "WORKTREE" },
					}}
					diffSource={{
						type: "working-copy",
						generatedAt: 1,
						files: [{ path, status, additions: 1, deletions: 1, oldText: null, newText: null }],
					}}
					workingCopyDiff={{ oldText, newText, isLoading: false, isError: false }}
					isLoading={false}
					selectedPath={path}
					onSelectPath={() => {}}
				/>,
			);
		});
		const diff = container.querySelector("[data-review-document]")?.textContent;
		if (readable) expect(diff).toContain(oldText || newText);
		else expect(diff).toBe("No textual diff available.");
	});

	it("shows only the file header for binary paths", async () => {
		const diffSource: GitCommitDiffSource = {
			type: "commit",
			files: [
				{
					path: "assets/logo.png",
					status: "modified",
					additions: 0,
					deletions: 0,
					patch: "Binary files a/assets/logo.png and b/assets/logo.png differ\n",
				},
			],
		};

		await act(async () => {
			root.render(
				<GitCommitDiffPanel
					reviewScope={{
						repository: { projectId: "test", taskId: null },
						revisions: { kind: "commit", base: "a", head: "b" },
					}}
					diffSource={diffSource}
					isLoading={false}
					errorMessage={null}
					selectedPath={null}
					onSelectPath={() => {}}
				/>,
			);
		});

		expect(container.textContent).toContain("assets/logo.png");
		expect(container.textContent).toContain("Binary");
		expect(container.textContent).not.toContain("No textual diff available.");
		expect(container.querySelector(".kb-diff-row")).toBeNull();
	});
});
