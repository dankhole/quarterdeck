import { act, type ComponentProps, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HomeView as HomeViewSurface } from "@/components/app/home-view";

const mocks = vi.hoisted(() => ({
	mainView: "board",
	sidebar: null as string | null,
	openGitHistory: vi.fn(),
	gitView: vi.fn(),
	hasNoProjects: false,
	requestLocate: vi.fn(),
	checkAvailability: vi.fn(),
	pendingProjectId: null as string | null,
	boardProjectId: "saved-project",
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
		hasNoProjects: mocks.hasNoProjects,
	}),
	useProjectSyncContext: () => ({
		boardProjectId: mocks.boardProjectId,
		projectPath: "/missing/project",
		projectGit: null,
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
		sidebar: mocks.sidebar,
		openGitHistory: mocks.openGitHistory,
		setActiveFileSearchScope: () => {},
	}),
}));
vi.mock("@/components/app/top-bar", () => ({ GitBranchStatusControl: () => null }));
vi.mock("@/components/board", () => ({
	QuarterdeckBoard: ({ readOnly }: { readOnly: boolean }) => (
		<div data-read-only={String(readOnly)}>Saved task board</div>
	),
}));
vi.mock("@/components/git", () => ({
	ConflictBanner: () => <div>Conflict banner</div>,
	FilesView: () => <div>Live files</div>,
	GitView: (props: object) => {
		mocks.gitView(props);
		return <div>Live Git</div>;
	},
	GitHistoryView: () => <div>Git history</div>,
}));
vi.mock("@/components/git/panels", () => ({
	BranchPillTrigger: () => null,
	BranchSelectorPopover: () => null,
	ScopeBar: () => null,
}));
vi.mock("@/components/terminal", () => ({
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
		mocks.gitView.mockClear();
		mocks.hasNoProjects = false;
		mocks.pendingProjectId = null;
		mocks.boardProjectId = "saved-project";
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

		mocks.mainView = "files";
		await render();
		expect(container.textContent).toContain("Live files");
		expect(container.textContent).not.toContain("Cross-project activity board");

		mocks.mainView = "board";
		for (const sidebar of ["projects", "commit", null]) {
			mocks.sidebar = sidebar;
			await render();
			expect(container.textContent).toContain("Saved task board");
			expect(container.textContent).not.toContain("Cross-project activity board");
		}
	});

	it("passes the open Commit panel and named History action to Home Git", async () => {
		mocks.isProjectUnavailable = false;
		mocks.mainView = "git";
		mocks.sidebar = "commit";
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
		expect(mocks.gitView).toHaveBeenCalledWith(
			expect.objectContaining({ commitPanelOpen: true, onOpenHistory: mocks.openGitHistory }),
		);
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
