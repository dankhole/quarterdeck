import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GitCommitListPanel } from "@/components/git/history/git-commit-list-panel";
import type { RuntimeGitCommit } from "@/runtime/types";

type GitCommitListPanelProps = Parameters<typeof GitCommitListPanel>[0];

function createCommit(index: number): RuntimeGitCommit {
	return {
		hash: `commit-${index}`,
		shortHash: `c${index}`,
		authorName: `Author ${index}`,
		authorEmail: `author-${index}@example.com`,
		date: new Date(Date.now() - index * 60_000).toISOString(),
		message: `Commit message ${index}`,
		parentHashes: index === 0 ? [] : [`commit-${index - 1}`],
		relation: "shared",
	};
}

function createCommits(count: number): RuntimeGitCommit[] {
	return Array.from({ length: count }, (_, index) => createCommit(index));
}

describe("GitCommitListPanel", () => {
	let container: HTMLDivElement;
	let root: Root;
	let previousActEnvironment: boolean | undefined;
	let offsetHeightSpy: ReturnType<typeof vi.spyOn>;
	let offsetWidthSpy: ReturnType<typeof vi.spyOn>;

	beforeEach(() => {
		previousActEnvironment = (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean })
			.IS_REACT_ACT_ENVIRONMENT;
		(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
		offsetHeightSpy = vi
			.spyOn(HTMLDivElement.prototype, "offsetHeight", "get")
			.mockImplementation(function offsetHeight(this: HTMLDivElement) {
				return this.style.overflowY === "auto" ? 150 : 50;
			});
		offsetWidthSpy = vi.spyOn(HTMLDivElement.prototype, "offsetWidth", "get").mockReturnValue(320);
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => {
			root.unmount();
		});
		offsetHeightSpy.mockRestore();
		offsetWidthSpy.mockRestore();
		container.remove();
		if (previousActEnvironment === undefined) {
			delete (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
		} else {
			(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
				previousActEnvironment;
		}
	});

	function renderPanel(overrides: Partial<GitCommitListPanelProps> = {}): void {
		const commits = overrides.commits ?? createCommits(3);
		const props: GitCommitListPanelProps = {
			commits,
			totalCount: commits.length,
			selectedCommitHash: commits[0]?.hash ?? null,
			isLoading: false,
			isLoadingMore: false,
			canLoadMore: false,
			errorMessage: null,
			refs: [],
			panelWidth: 320,
			onSelectCommit: () => {},
			...overrides,
		};

		root.render(<GitCommitListPanel {...props} />);
	}

	function getScrollContainer(): HTMLDivElement {
		const scrollContainer = container.querySelector("div[tabindex='0']");
		expect(scrollContainer).toBeInstanceOf(HTMLDivElement);
		if (!(scrollContainer instanceof HTMLDivElement)) {
			throw new Error("Expected commit list scroll container.");
		}
		return scrollContainer;
	}

	it("renders fixed-height virtual rows and the end-of-history footer", async () => {
		await act(async () => {
			renderPanel({ commits: createCommits(3), totalCount: 3, canLoadMore: false });
		});

		const rows = Array.from(container.querySelectorAll<HTMLButtonElement>("[data-git-commit-row]"));
		expect(rows).toHaveLength(3);
		expect(rows[0]?.classList.contains("kb-selection-marker")).toBe(true);
		expect(rows[1]?.classList.contains("kb-selection-marker")).toBe(false);
		for (const row of rows) {
			expect(row.style.height).toBe("56px");
		}
		const end = Array.from(getScrollContainer().children).find((child) => child.textContent === "End of history");
		expect((end as HTMLElement | undefined)?.style.textAlign).toBe("left");
		expect(rows[0]?.textContent).toContain("just now");
		expect(rows[1]?.textContent).toContain("1m ago");
		expect(rows[2]?.textContent).toContain("2m ago");
	});

	it("puts the subject first and moves outlined ref chips from the metadata line to the subject line as the row widens", async () => {
		await act(async () =>
			renderPanel({
				selectedCommitHash: null,
				refs: [
					{ name: "main", type: "branch", hash: "commit-0", isHead: true },
					{ name: "origin/main", type: "remote", hash: "commit-0", isHead: false },
				],
			}),
		);
		const head = container.querySelector('[data-git-commit-row] [title="HEAD"]');
		const main = container.querySelector('[data-git-commit-row] [title="main"]');
		const remote = container.querySelector('[data-git-commit-row] [title="origin/main"]');
		const subject = container.querySelector('[data-git-commit-row] [title="Commit message 0"]');
		const subjectLine = subject?.parentElement;
		const refs = head?.parentElement;
		expect(subjectLine?.nextElementSibling).toBe(refs);
		expect(subjectLine?.classList.contains("col-span-2")).toBe(true);
		expect(subjectLine?.classList.contains("@min-[20rem]/history-commit:col-span-1")).toBe(true);
		expect(refs?.classList.contains("row-start-2")).toBe(true);
		expect(refs?.classList.contains("@min-[20rem]/history-commit:row-start-1")).toBe(true);
		expect(refs?.nextElementSibling?.textContent).toContain("Author 0");
		expect(head?.classList.contains("border-accent/60")).toBe(true);
		expect(head?.classList.contains("text-accent-hover")).toBe(true);
		for (const badge of [head, main, remote]) {
			expect(badge?.classList.contains("bg-transparent")).toBe(true);
		}
		expect(main?.classList.contains("kb-meta-text")).toBe(true);
		expect(remote?.classList.contains("text-readable-status-blue")).toBe(true);
	});

	it("reuses the same avatar color for an author and varies it for a different author", async () => {
		const commits = createCommits(3);
		commits[2]!.authorEmail = commits[0]!.authorEmail;
		commits[2]!.authorName = commits[0]!.authorName;
		await act(async () => renderPanel({ commits }));
		const colors = [
			...container.querySelectorAll<HTMLElement>('[data-git-commit-row] span[aria-hidden="true"][style]'),
		].map((avatar) => avatar.style.backgroundColor);
		expect(colors).toHaveLength(3);
		expect(colors[0]).toMatch(/^oklch\(0.65 0.12/u);
		expect(colors[2]).toBe(colors[0]);
		expect(colors[1]).not.toBe(colors[0]);
	});

	it("moves selection with arrow keys when the commit list has focus", async () => {
		const commits = createCommits(4);
		const onSelectCommit = vi.fn();

		await act(async () => {
			renderPanel({
				commits,
				totalCount: commits.length,
				selectedCommitHash: commits[1]?.hash ?? null,
				onSelectCommit,
			});
		});

		const scrollContainer = getScrollContainer();
		scrollContainer.focus();

		await act(async () => {
			scrollContainer.dispatchEvent(
				new KeyboardEvent("keydown", { key: "ArrowDown", code: "ArrowDown", bubbles: true }),
			);
		});

		expect(onSelectCommit).toHaveBeenCalledWith(commits[2]);
	});

	it("calls onLoadMore when the virtual range reaches the end", async () => {
		const commits = createCommits(30);
		const onLoadMore = vi.fn();

		await act(async () => {
			renderPanel({
				commits,
				totalCount: 60,
				canLoadMore: true,
				onLoadMore,
			});
		});

		expect(onLoadMore).not.toHaveBeenCalled();
		const scrollContainer = getScrollContainer();

		await act(async () => {
			Object.defineProperty(scrollContainer, "scrollTop", {
				configurable: true,
				writable: true,
				value: 1_400,
			});
			scrollContainer.dispatchEvent(new Event("scroll", { bubbles: true }));
			await Promise.resolve();
		});

		expect(onLoadMore).toHaveBeenCalledTimes(1);
	});

	it("does not call onLoadMore while the full loading state is active", async () => {
		const commits = createCommits(30);
		const onLoadMore = vi.fn();

		await act(async () => {
			renderPanel({
				commits,
				totalCount: 60,
				isLoading: true,
				canLoadMore: true,
				onLoadMore,
			});
		});

		expect(container.textContent).not.toContain("Commit message");
		const scrollContainer = getScrollContainer();

		await act(async () => {
			Object.defineProperty(scrollContainer, "scrollTop", {
				configurable: true,
				writable: true,
				value: 1_400,
			});
			scrollContainer.dispatchEvent(new Event("scroll", { bubbles: true }));
			await Promise.resolve();
		});

		expect(onLoadMore).not.toHaveBeenCalled();
	});

	it("renders loading and append-error footers inside the commit list", async () => {
		const commits = createCommits(3);
		const onLoadMore = vi.fn();

		await act(async () => {
			renderPanel({
				commits,
				totalCount: 8,
				canLoadMore: true,
				isLoadingMore: true,
				onLoadMore,
			});
		});

		expect(container.textContent).toContain("Loading more commits...");

		await act(async () => {
			renderPanel({
				commits,
				totalCount: 8,
				canLoadMore: true,
				errorMessage: "Network unavailable",
				onLoadMore,
			});
		});

		expect(container.textContent).toContain("Network unavailable");
		expect(container.textContent).not.toContain("Could not load commits");

		const retryButton = Array.from(container.querySelectorAll("button")).find(
			(button) => button.textContent === "Retry",
		);
		expect(retryButton).toBeInstanceOf(HTMLButtonElement);
		await act(async () => {
			retryButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
		});

		expect(onLoadMore).toHaveBeenCalledTimes(1);
	});
});
