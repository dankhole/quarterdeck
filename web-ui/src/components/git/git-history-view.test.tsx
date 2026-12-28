import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GitHistoryView } from "@/components/git/git-history-view";
import type { UseGitHistoryDataResult } from "@/components/git/history/use-git-history-data";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { RuntimeGitCommit } from "@/runtime/types";
import { LocalStorageKey } from "@/storage/local-storage-store";
import { installTestClassicStyle } from "@/test-utils/classic-style";

const mockGitRefsPanel = vi.fn((_props: { panelWidth: number }) => <div data-testid="git-refs-panel" />);
const mockGitCommitListPanel = vi.fn((_props: { panelWidth: number }) => <div data-testid="git-commit-list-panel" />);
const cherryPickMutate = vi.hoisted(() => vi.fn(async () => ({ ok: true })));

vi.mock("@/runtime/trpc-client", () => ({
	getRuntimeTrpcClient: () => ({ project: { cherryPickCommit: { mutate: cherryPickMutate } } }),
}));

vi.mock("@/components/app-toaster", () => ({ showAppToast: vi.fn() }));

vi.mock("@/components/git/branch-select-dropdown", () => ({
	BranchSelectDropdown: ({
		options,
		onSelect,
		groupBranchesByFolder,
		ariaLabel,
	}: {
		options: { value: string }[];
		ariaLabel?: string;
		onSelect: (branch: string) => void;
		groupBranchesByFolder?: boolean;
	}) => (
		<button
			type="button"
			data-group-folders={groupBranchesByFolder}
			aria-label={ariaLabel}
			onClick={() => {
				const option = options[0];
				if (option) onSelect(option.value);
			}}
		>
			Choose landing branch
		</button>
	),
}));

vi.mock("@/components/git/history/git-refs-panel", () => ({
	GitRefsPanel: (props: { panelWidth: number }) => mockGitRefsPanel(props),
}));

vi.mock("@/components/git/history/git-commit-list-panel", () => ({
	GitCommitListPanel: (props: { panelWidth: number }) => mockGitCommitListPanel(props),
}));

vi.mock("@/components/git/history/git-commit-diff-panel", () => ({
	GitCommitDiffPanel: ({ renderHeader }: { renderHeader?: (fileTreeToggle: ReactNode) => ReactNode }) => (
		<div data-testid="git-commit-diff-panel">{renderHeader?.(<span>Changed files control</span>)}</div>
	),
}));

vi.mock("@/resize/layout-customizations", () => ({
	useLayoutResetEffect: () => {},
}));

function createGitHistory(): UseGitHistoryDataResult {
	return {
		viewMode: "working-copy",
		refs: [],
		activeRef: null,
		refsErrorMessage: null,
		isRefsLoading: false,
		workingCopyFileCount: 0,
		hasWorkingCopy: false,
		commits: [],
		totalCommitCount: 0,
		selectedCommitHash: null,
		selectedCommit: null,
		isLogLoading: false,
		isLoadingMoreCommits: false,
		logErrorMessage: null,
		diffSource: null,
		isDiffLoading: false,
		diffErrorMessage: null,
		selectedDiffPath: null,
		selectWorkingCopy: () => {},
		selectRef: () => {},
		selectCommit: () => {},
		selectDiffPath: () => {},
		loadMoreCommits: () => {},
		refresh: () => {},
	};
}

describe("GitHistoryView", () => {
	let container: HTMLDivElement;
	let root: Root;
	let previousActEnvironment: boolean | undefined;
	let currentOffsetWidth: number;
	let offsetWidthSpy: ReturnType<typeof vi.spyOn>;

	beforeEach(() => {
		previousActEnvironment = (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean })
			.IS_REACT_ACT_ENVIRONMENT;
		(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
		currentOffsetWidth = 900;
		offsetWidthSpy = vi.spyOn(HTMLDivElement.prototype, "offsetWidth", "get").mockImplementation(function offsetWidth(
			this: HTMLDivElement,
		) {
			if (this.dataset.testid === "git-refs-panel") {
				return 0;
			}
			return currentOffsetWidth;
		});
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
		window.localStorage.clear();
		mockGitRefsPanel.mockClear();
		mockGitCommitListPanel.mockClear();
		cherryPickMutate.mockClear();
	});

	afterEach(() => {
		act(() => {
			root.unmount();
		});
		offsetWidthSpy.mockRestore();
		container.remove();
		window.localStorage.clear();
		mockGitRefsPanel.mockClear();
		mockGitCommitListPanel.mockClear();
		cherryPickMutate.mockClear();
		if (previousActEnvironment === undefined) {
			delete (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
		} else {
			(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
				previousActEnvironment;
		}
	});

	it("clamps displayed widths without overwriting persisted preferences on viewport resize", async () => {
		window.localStorage.setItem(LocalStorageKey.GitHistoryRefsPanelWidth, "400");
		window.localStorage.setItem(LocalStorageKey.GitHistoryCommitsPanelWidth, "500");

		await act(async () => {
			root.render(<GitHistoryView projectId="project-1" gitHistory={createGitHistory()} />);
		});

		expect(mockGitRefsPanel).toHaveBeenCalled();
		expect(mockGitCommitListPanel).toHaveBeenCalled();
		expect(mockGitRefsPanel.mock.calls.at(-1)?.[0]).toMatchObject({ panelWidth: 298 });
		expect(mockGitCommitListPanel.mock.calls.at(-1)?.[0]).toMatchObject({ panelWidth: 260 });
		expect(window.localStorage.getItem(LocalStorageKey.GitHistoryRefsPanelWidth)).toBe("400");
		expect(window.localStorage.getItem(LocalStorageKey.GitHistoryCommitsPanelWidth)).toBe("500");

		currentOffsetWidth = 1400;
		await act(async () => {
			window.dispatchEvent(new Event("resize"));
		});

		expect(mockGitRefsPanel.mock.calls.at(-1)?.[0]).toMatchObject({ panelWidth: 400 });
		expect(mockGitCommitListPanel.mock.calls.at(-1)?.[0]).toMatchObject({ panelWidth: 500 });
		expect(window.localStorage.getItem(LocalStorageKey.GitHistoryRefsPanelWidth)).toBe("400");
		expect(window.localStorage.getItem(LocalStorageKey.GitHistoryCommitsPanelWidth)).toBe("500");
	});

	it("gives commit subjects more default width without changing Classic or saving that default", async () => {
		const classic = installTestClassicStyle(false);
		currentOffsetWidth = 1400;
		try {
			await act(async () => root.render(<GitHistoryView projectId="project-1" gitHistory={createGitHistory()} />));
			expect(mockGitCommitListPanel.mock.lastCall?.[0].panelWidth).toBe(460);
			await act(async () => classic.set(true));
			expect(mockGitCommitListPanel.mock.lastCall?.[0].panelWidth).toBe(360);
			expect(window.localStorage.getItem(LocalStorageKey.GitHistoryCommitsPanelWidth)).toBeNull();
		} finally {
			await act(async () => classic.dispose());
		}
	});

	it("reclamps to the history region when a neighboring panel resizes without changing the viewport", async () => {
		let notifyResize: (() => void) | undefined;
		const disconnect = vi.fn();
		vi.stubGlobal(
			"ResizeObserver",
			class {
				constructor(update: () => void) {
					notifyResize = update;
				}
				observe() {}
				disconnect = disconnect;
			},
		);
		try {
			currentOffsetWidth = 1400;
			await act(async () => root.render(<GitHistoryView projectId="project-1" gitHistory={createGitHistory()} />));
			expect(mockGitCommitListPanel.mock.lastCall?.[0].panelWidth).toBe(460);
			currentOffsetWidth = 930;
			await act(async () => notifyResize?.());
			expect(mockGitCommitListPanel.mock.lastCall?.[0].panelWidth).toBe(368);
			currentOffsetWidth = 1400;
			await act(async () => notifyResize?.());
			expect(mockGitCommitListPanel.mock.lastCall?.[0].panelWidth).toBe(460);
			await act(async () => root.render(null));
			expect(disconnect).toHaveBeenCalledOnce();
		} finally {
			vi.unstubAllGlobals();
		}
	});

	it("keeps commit details mounted below the list in the responsive history region", async () => {
		await act(async () => root.render(<GitHistoryView projectId="project-1" gitHistory={createGitHistory()} />));
		const list = container.querySelector('[data-testid="git-commit-list-panel"]');
		const diff = container.querySelector('[data-testid="git-commit-diff-panel"]');
		const panes = container.querySelector('[data-testid="git-history-commit-panes"]');
		expect(list?.parentElement).toBe(panes);
		expect(diff?.parentElement).toBe(panes);
		expect(diff?.textContent).toBe("Working Copy ChangesChanged files control");
		expect(panes?.classList.contains("@max-[881px]/git-history:flex-col")).toBe(true);
		expect(list?.nextElementSibling?.classList.contains("@max-[881px]/git-history:hidden")).toBe(true);
	});

	it("reveals the timestamp on hover and focus without changing Classic", async () => {
		const commit: RuntimeGitCommit = {
			hash: "abc123456789",
			shortHash: "abc1234",
			authorName: "Test Author",
			authorEmail: "author@example.test",
			date: "2026-06-18T10:42:00.000Z",
			message: "Long commit subject ".repeat(12).trim(),
			parentHashes: ["parent"],
		};
		const classic = installTestClassicStyle(false);
		try {
			await act(async () =>
				root.render(
					<TooltipProvider>
						<GitHistoryView
							projectId="project-1"
							gitHistory={{ ...createGitHistory(), viewMode: "commit", selectedCommit: commit }}
						/>
					</TooltipProvider>,
				),
			);
			const header = container.querySelector(".kb-git-commit-header");
			const subject = header?.querySelector("h3");
			const hash = header?.querySelector<HTMLElement>("code.kb-git-commit-hash");
			expect(subject?.textContent).toBe(commit.message);
			expect(hash?.textContent).toBe(commit.shortHash);
			expect(hash?.parentElement?.textContent).toContain(commit.authorName);
			expect(header?.querySelector("time")).toBeNull();
			vi.useFakeTimers();
			try {
				await act(async () => {
					hash?.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, pointerType: "mouse" }));
					vi.advanceTimersByTime(500);
				});
				expect(document.querySelector<HTMLTimeElement>('[role="tooltip"] time')?.dateTime).toBe(commit.date);
			} finally {
				vi.useRealTimers();
			}
			await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
			expect(hash?.getAttribute("aria-describedby")).toBeNull();
			await act(async () => hash?.focus());
			const tooltipId = hash?.getAttribute("aria-describedby");
			const tooltipTime = document.getElementById(tooltipId ?? "")?.querySelector("time");
			expect(tooltipTime?.dateTime).toBe(commit.date);
			expect(tooltipTime?.textContent).toBe(
				new Date(commit.date).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }),
			);

			Object.defineProperties(subject!, { clientWidth: { value: 240 }, scrollWidth: { value: 900 } });
			await act(async () => subject?.focus());
			const subjectTooltipId = subject?.getAttribute("aria-describedby");
			expect(document.getElementById(subjectTooltipId ?? "")?.textContent).toBe(commit.message);

			await act(async () => classic.set(true));
			expect(container.querySelector(".kb-git-commit-header")).toBeNull();
			expect(container.querySelector("h3")?.textContent).toBe(commit.message);
			expect(container.querySelector("time")?.dateTime).toBe(commit.date);
			expect(container.querySelector("code")?.hasAttribute("tabindex")).toBe(false);
		} finally {
			await act(async () => classic.dispose());
		}
	});

	it.each([false, true])("passes folder grouping %s to the landing picker", async (groupBranchesByFolder) => {
		const commit: RuntimeGitCommit = {
			hash: "abc123456789",
			shortHash: "abc1234",
			authorName: "Test",
			authorEmail: "test@example.test",
			date: "2026-01-01T00:00:00.000Z",
			message: "Change",
			parentHashes: ["parent"],
		};
		await act(async () =>
			root.render(
				<TooltipProvider>
					<GitHistoryView
						projectId="project-1"
						groupBranchesByFolder={groupBranchesByFolder}
						gitHistory={{
							...createGitHistory(),
							viewMode: "commit",
							selectedCommit: commit,
							refs: [{ name: "feature/a", type: "branch", hash: "branch", isHead: false }],
						}}
					/>
				</TooltipProvider>,
			),
		);
		const landingPicker = container.querySelector("button[data-group-folders]");
		expect(landingPicker?.getAttribute("data-group-folders")).toBe(String(groupBranchesByFolder));
		const actions = landingPicker?.closest(".kb-git-commit-header-actions");
		expect(landingPicker?.getAttribute("aria-label")).toBe("Land on...");
		expect(actions?.querySelector('button[aria-label="Revert commit"]')?.textContent).toBe("Revert");
		expect(actions?.lastElementChild?.textContent).toBe("Changed files control");
	});

	it.each([null, { taskId: "task-a", baseRef: "main" }])(
		"requires confirmation each time a commit is landed (task scope: %j)",
		async (taskScope) => {
			const commit: RuntimeGitCommit = {
				hash: "abc123456789",
				shortHash: "abc1234",
				authorName: "Test Author",
				authorEmail: "author@example.test",
				date: "2026-01-01T00:00:00.000Z",
				message: "A change to land",
				parentHashes: ["parent123"],
			};
			const gitHistory: UseGitHistoryDataResult = {
				...createGitHistory(),
				viewMode: "commit",
				selectedCommit: commit,
				selectedCommitHash: commit.hash,
				refs: [{ name: "release", type: "branch", hash: "release123", isHead: false }],
				refresh: vi.fn(),
			};
			await act(async () => {
				root.render(
					<TooltipProvider>
						<GitHistoryView projectId="project-1" gitHistory={gitHistory} taskScope={taskScope} />
					</TooltipProvider>,
				);
			});

			async function clickButton(label: string): Promise<void> {
				const button = Array.from(document.querySelectorAll("button")).find((item) => item.textContent === label);
				expect(button).toBeDefined();
				await act(async () => button?.click());
			}

			await clickButton("Choose landing branch");
			expect(document.querySelector('[role="alertdialog"]')?.textContent).toContain("Land commit on branch");
			expect(cherryPickMutate).not.toHaveBeenCalled();

			await clickButton("Cancel");
			expect(document.querySelector('[role="alertdialog"]')).toBeNull();
			expect(cherryPickMutate).not.toHaveBeenCalled();

			await clickButton("Choose landing branch");
			expect(cherryPickMutate).not.toHaveBeenCalled();
			await clickButton("Land commit");

			expect(cherryPickMutate).toHaveBeenCalledExactlyOnceWith({
				commitHash: commit.hash,
				targetBranch: "release",
				taskScope,
			});
			expect(document.querySelector('[role="alertdialog"]')).toBeNull();
			expect(gitHistory.refresh).toHaveBeenCalledWith({ background: true });

			await clickButton("Choose landing branch");
			expect(document.querySelector('[role="alertdialog"]')).not.toBeNull();
			await clickButton("Cancel");
			expect(document.querySelector('[role="alertdialog"]')).toBeNull();
			expect(cherryPickMutate).toHaveBeenCalledTimes(1);
		},
	);
});
