import { act, type ComponentProps, type ReactNode, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HomeView as HomeViewSurface } from "@/components/app/home-view";
import { GitView } from "@/components/git/deferred-repository-views";

const mocks = vi.hoisted(() => ({
	mainView: "board",
	sidebar: null as string | null,
	openGitHistory: vi.fn(),
	isGitHistoryOpen: false,
	loadedViews: [] as string[],
	gitView: vi.fn(),
	hasNoProjects: false,
	requestLocate: vi.fn(),
	checkAvailability: vi.fn(),
	pendingProjectId: null as string | null,
	boardProjectId: "saved-project",
	authoritativeBoardProjectId: null as string | null,
	isDocumentVisible: true,
	isTaskDestinationPending: false,
	isProjectSwitching: false,
	projectGit: null as { folderOnly?: boolean } | null,
	isRuntimeDisconnected: false,
	isProjectUnavailable: true,
	shellPanel: vi.fn(),
	closeHomeTerminal: vi.fn(),
	terminateHomeTerminal: vi.fn(),
	handleRestartHomeTerminal: vi.fn(),
}));

vi.mock("@/providers/project-provider", () => ({
	useProjectNavigationContext: () => ({
		currentProjectId: "saved-project",
		currentProjectAvailability: {
			status: mocks.isProjectUnavailable ? "unavailable" : "available",
			reason: "missing",
		},
		isRuntimeDisconnected: mocks.isRuntimeDisconnected,
		isProjectSwitching: mocks.isProjectSwitching,
		hasNoProjects: mocks.hasNoProjects,
	}),
	useProjectSyncContext: () => ({
		boardProjectId: mocks.boardProjectId,
		projectPath: "/missing/project",
		authoritativeBoardProjectId: mocks.authoritativeBoardProjectId,
		isDocumentVisible: mocks.isDocumentVisible,
		projectGit: mocks.projectGit,
	}),
}));
vi.mock("@/providers/project-management-context", () => ({ useProjectManagementContext: () => mocks }));
vi.mock("@/providers/project-runtime-provider", () => ({ useProjectRuntimeContext: () => ({}) }));
vi.mock("@/providers/board-provider", () => ({
	useBoardContext: () => ({
		board: { columns: [] },
		sessions: {},
		selectedTaskId: null,
	}),
}));
vi.mock("@/providers/git-provider", () => ({
	useGitContext: () => ({ homeFileBrowserData: { searchScope: null }, fileBrowserBranchActions: {} }),
}));
vi.mock("@/providers/interactions-provider", () => ({ useInteractionsContext: () => ({}) }));
vi.mock("@/providers/terminal-provider", () => ({
	useTerminalContext: () => ({
		showHomeBottomTerminal: true,
		homeTerminalTaskId: "__home_terminal__",
		closeHomeTerminal: mocks.closeHomeTerminal,
		terminateHomeTerminal: mocks.terminateHomeTerminal,
		handleRestartHomeTerminal: mocks.handleRestartHomeTerminal,
	}),
}));
vi.mock("@/providers/surface-navigation-provider", () => ({
	useSurfaceNavigationContext: () => ({
		mainView: mocks.mainView,
		isTaskDestinationPending: mocks.isTaskDestinationPending,
		sidebar: mocks.sidebar,
		openGitHistory: mocks.openGitHistory,
		isGitHistoryOpen: mocks.isGitHistoryOpen,
		setActiveFileSearchScope: () => {},
	}),
}));
vi.mock("@/components/board/quarterdeck-board", () => ({
	QuarterdeckBoard: ({ readOnly }: { readOnly: boolean }) => (
		<div data-read-only={String(readOnly)}>Saved task board</div>
	),
}));
vi.mock("@/components/git/conflict-banner", () => ({ ConflictBanner: () => <div>Conflict banner</div> }));
vi.mock("@/components/git/files-view", () => {
	mocks.loadedViews.push("files");
	return { FilesView: () => <div>Live files</div> };
});
vi.mock("@/components/git/git-view", () => {
	mocks.loadedViews.push("git");
	return {
		GitView: (props: { gitHistoryPanel?: ReactNode }) => {
			mocks.gitView(props);
			return <div>Live Git{props.gitHistoryPanel}</div>;
		},
	};
});
vi.mock("@/components/git/git-history-view", () => {
	mocks.loadedViews.push("history");
	return { GitHistoryView: () => <div>Commit list</div> };
});
vi.mock("@/components/git/panels/branch-selector-popover", () => ({
	BranchPillTrigger: () => null,
	BranchSelectorPopover: () => null,
}));
vi.mock("@/components/git/panels/scope-bar", () => ({ ScopeBar: () => null }));
vi.mock("@/components/terminal/shell-terminal-panel", () => ({
	ShellTerminalPanel: (props: object) => {
		mocks.shellPanel(props);
		return <div>Live shell</div>;
	},
}));
vi.mock("@/resize/resizable-bottom-pane", () => ({
	ResizableBottomPane: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));

function HomeView(props: Omit<ComponentProps<typeof HomeViewSurface>, "onSelectTask" | "activityBoard">) {
	return (
		<HomeViewSurface {...props} activityBoard={<div>Cross-project activity board</div>} onSelectTask={() => {}} />
	);
}

describe("HomeView", () => {
	let container: HTMLDivElement;
	let root: Root;
	beforeEach(() => {
		(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
		mocks.mainView = "board";
		mocks.sidebar = null;
		mocks.isGitHistoryOpen = false;
		mocks.gitView.mockClear();
		mocks.hasNoProjects = false;
		mocks.pendingProjectId = null;
		mocks.boardProjectId = "saved-project";
		mocks.authoritativeBoardProjectId = null;
		mocks.isDocumentVisible = true;
		mocks.isTaskDestinationPending = false;
		mocks.isProjectSwitching = false;
		mocks.projectGit = null;
		mocks.isRuntimeDisconnected = false;
		mocks.isProjectUnavailable = true;
		mocks.shellPanel.mockClear();
		mocks.requestLocate.mockReset();
		mocks.checkAvailability.mockReset();
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});
	afterEach(async () => {
		await act(async () => root.unmount());
		container.remove();
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
		vi.useRealTimers();
	});

	function preloadHarness() {
		vi.useFakeTimers();
		const visible = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
		const request = vi.fn<(callback: () => void) => number>().mockReturnValue(0);
		const cancel = vi.fn();
		vi.stubGlobal("requestIdleCallback", request);
		vi.stubGlobal("cancelIdleCallback", cancel);
		const preload = vi.spyOn(GitView, "preload").mockResolvedValue(undefined);
		mocks.isProjectUnavailable = false;
		mocks.authoritativeBoardProjectId = mocks.boardProjectId;
		mocks.projectGit = {};
		const render = (loading = false) =>
			act(() =>
				root.render(
					<StrictMode>
						<HomeView
							topBar={null}
							shouldShowProjectLoadingState={loading}
							editingTaskId={null}
							inlineTaskEditor={undefined}
							handleOpenEditTask={() => {}}
							homeGitSummary={null}
						/>
					</StrictMode>,
				),
			);
		return { render, request, cancel, preload, visible };
	}

	it.each(["all_tasks", "projects"])("only warms Git during idle after the live %s Board settles", (sidebar) => {
		const { render, request, preload } = preloadHarness();
		mocks.sidebar = sidebar;
		render(true);
		vi.advanceTimersByTime(2000);
		expect(request).not.toHaveBeenCalled();
		render();
		vi.advanceTimersByTime(500);
		expect(request).not.toHaveBeenCalled();
		render();
		vi.advanceTimersByTime(300);
		expect(request).toHaveBeenCalledOnce();
		expect(preload).not.toHaveBeenCalled();
		request.mock.calls[0]![0]();
		expect(preload).toHaveBeenCalledOnce();
		expect(mocks.gitView).not.toHaveBeenCalled();
	});

	it.each([
		{ authoritativeBoardProjectId: null },
		{ authoritativeBoardProjectId: "previous" },
		{ projectGit: null },
		{ projectGit: { folderOnly: true } },
		{ isProjectUnavailable: true },
		{ isRuntimeDisconnected: true },
		{ isProjectSwitching: true },
		{ isTaskDestinationPending: true },
		{ isDocumentVisible: false },
	])("cancels speculation when readiness changes: %j", (change) => {
		const { render, request, cancel, preload } = preloadHarness();
		render();
		vi.advanceTimersByTime(1000);
		Object.assign(mocks, change);
		render();
		expect(cancel).toHaveBeenCalledWith(0);
		vi.advanceTimersByTime(2000);
		expect(request).toHaveBeenCalledOnce();
		expect(preload).not.toHaveBeenCalled();
	});

	it("cancels pending work on exit and checks actual visibility at idle delivery", () => {
		const { render, request, cancel, preload, visible } = preloadHarness();
		render();
		act(() => root.render(null));
		vi.advanceTimersByTime(2000);
		expect(request).not.toHaveBeenCalled();
		render();
		vi.advanceTimersByTime(1000);
		visible.mockReturnValue("hidden");
		request.mock.calls[0]![0]();
		expect(preload).not.toHaveBeenCalled();
		act(() => root.render(null));
		expect(cancel).toHaveBeenCalledWith(0);
	});

	it.each(["files", "git", "board"])(
		"shows the preserved board from %s and offers recovery actions",
		async (mainView) => {
			mocks.mainView = mainView;
			await act(async () =>
				root.render(
					<HomeView
						topBar={<div>Top bar</div>}
						shouldShowProjectLoadingState
						editingTaskId={null}
						inlineTaskEditor={undefined}
						handleOpenEditTask={() => {}}
						homeGitSummary={null}
					/>,
				),
			);
			expect(container.textContent).toContain("Folder unavailable");
			expect(container.textContent).toContain("Your saved tasks and session history are preserved");
			expect(container.textContent).toContain("/missing/project");
			expect(container.querySelector('[data-read-only="true"]')?.textContent).toBe("Saved task board");
			expect(container.textContent).not.toMatch(/Live files|Live Git|Live shell|Conflict banner/);
			const buttons = [...container.querySelectorAll("button")];
			await act(async () => {
				buttons.find((button) => button.textContent === "Locate folder…")!.click();
				buttons.find((button) => button.textContent === "Check again")!.click();
			});
			expect(mocks.requestLocate).toHaveBeenCalledWith("saved-project");
			expect(mocks.checkAvailability).toHaveBeenCalledWith("saved-project");
		},
	);

	it("shows the Add Project action on the default Board when there are no projects", async () => {
		mocks.hasNoProjects = true;
		mocks.isProjectUnavailable = false;
		await act(async () =>
			root.render(
				<HomeView
					topBar={null}
					shouldShowProjectLoadingState={false}
					editingTaskId={null}
					inlineTaskEditor={undefined}
					handleOpenEditTask={() => {}}
					homeGitSummary={null}
				/>,
			),
		);
		expect(container.textContent).toContain("No projects yet");
		expect(container.querySelector("button")?.textContent).toBe("Add Project");
	});

	it("shows the Activity board only with Board and Activity selected", async () => {
		mocks.isProjectUnavailable = false;
		const render = (loading = false) =>
			act(async () =>
				root.render(
					<HomeView
						topBar={null}
						shouldShowProjectLoadingState={loading}
						editingTaskId={null}
						inlineTaskEditor={undefined}
						handleOpenEditTask={() => {}}
						homeGitSummary={null}
					/>,
				),
			);
		mocks.sidebar = "all_tasks";
		await render(true);
		expect(container.textContent).toContain("Cross-project activity board");
		expect(container.textContent).not.toContain("Saved task board");
		expect(mocks.loadedViews).not.toContain("files");

		mocks.mainView = "files";
		await render();
		expect(mocks.loadedViews).toContain("files");
		expect(container.textContent).toContain("Live files");
		expect(container.textContent).not.toContain("Cross-project activity board");

		mocks.mainView = "board";
		for (const sidebar of ["projects", "commit", null]) {
			mocks.sidebar = sidebar;
			await render();
			expect(container.textContent).toContain("Saved task board");
			expect(container.textContent).not.toContain("Live files");
			expect(container.textContent).not.toContain("Cross-project activity board");
		}
	});

	it("loads Git and History separately and lets the user leave while History loads", async () => {
		mocks.isProjectUnavailable = false;
		mocks.sidebar = "commit";
		const render = () =>
			root.render(
				<HomeView
					topBar={<div>Top bar</div>}
					shouldShowProjectLoadingState={false}
					editingTaskId={null}
					inlineTaskEditor={undefined}
					handleOpenEditTask={() => {}}
					homeGitSummary={null}
				/>,
			);
		await act(async () => render());
		expect(mocks.loadedViews).not.toContain("git");
		mocks.mainView = "git";
		await act(async () => render());
		expect(mocks.loadedViews).toContain("git");
		expect(mocks.loadedViews).not.toContain("history");
		expect(mocks.gitView).toHaveBeenCalledWith(
			expect.objectContaining({ commitPanelOpen: true, onOpenHistory: mocks.openGitHistory }),
		);

		mocks.isGitHistoryOpen = true;
		act(render);
		expect(container.textContent).toContain("Live Git");
		expect(container.textContent).not.toContain("Commit list");
		expect(container.textContent).toContain("Top bar");
		expect(container.textContent).toContain("Live shell");
		mocks.mainView = "board";
		act(render);
		await act(async () => vi.dynamicImportSettled());
		expect(mocks.loadedViews).toContain("history");
		expect(container.textContent).toContain("Saved task board");
		expect(container.textContent).not.toMatch(/Live Git|Commit list/);

		mocks.mainView = "git";
		await act(async () => render());
		expect(container.textContent).toContain("Commit list");
	});

	it("forwards separate hide, terminate and restart actions to the home shell", async () => {
		mocks.isProjectUnavailable = false;
		mocks.mainView = "board";
		await act(async () => {
			root.render(
				<HomeView
					topBar={null}
					shouldShowProjectLoadingState={false}
					editingTaskId={null}
					inlineTaskEditor={undefined}
					handleOpenEditTask={() => {}}
					homeGitSummary={null}
				/>,
			);
		});
		expect(mocks.shellPanel).toHaveBeenCalledWith(
			expect.objectContaining({
				onClose: mocks.closeHomeTerminal,
				onTerminate: mocks.terminateHomeTerminal,
				onRestart: mocks.handleRestartHomeTerminal,
			}),
		);
	});

	it("disables folder recovery actions while the runtime is disconnected", async () => {
		mocks.isRuntimeDisconnected = true;
		await act(async () =>
			root.render(
				<HomeView
					topBar={null}
					shouldShowProjectLoadingState={false}
					editingTaskId={null}
					inlineTaskEditor={undefined}
					handleOpenEditTask={() => {}}
					homeGitSummary={null}
				/>,
			),
		);
		const buttons = [...container.querySelectorAll("button")];
		expect(buttons).toHaveLength(2);
		await act(async () => {
			for (const button of buttons) {
				expect(button.disabled).toBe(true);
				button.click();
			}
		});
		expect(mocks.requestLocate).not.toHaveBeenCalled();
		expect(mocks.checkAvailability).not.toHaveBeenCalled();
	});

	it("waits for the correct saved board during a switch to an unavailable project, but shows recovery actions immediately", async () => {
		mocks.boardProjectId = "previous-project";
		await act(async () =>
			root.render(
				<HomeView
					topBar={null}
					shouldShowProjectLoadingState
					editingTaskId={null}
					inlineTaskEditor={undefined}
					handleOpenEditTask={() => {}}
					homeGitSummary={null}
				/>,
			),
		);
		expect(container.textContent).not.toContain("Saved task board");
		// The header and its recovery actions do not wait on a board for a project never cached this session.
		expect(container.textContent).toContain("Folder unavailable");
		const buttons = [...container.querySelectorAll("button")];
		expect(buttons.find((button) => button.textContent === "Locate folder…")).toBeDefined();
		expect(buttons.find((button) => button.textContent === "Check again")).toBeDefined();
	});
});
