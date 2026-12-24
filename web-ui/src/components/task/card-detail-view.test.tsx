import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CardDetailView } from "@/components/task/card-detail-view";
import { TooltipProvider } from "@/components/ui/tooltip";
import { BoardContext, type BoardContextValue } from "@/providers/board-provider";
import { GitContext, type GitContextValue } from "@/providers/git-provider";
import { SurfaceNavigationContext, type SurfaceNavigationContextValue } from "@/providers/surface-navigation-provider";
import { BoardReplyDrafts } from "@/state/board-reply-drafts";
import { CardActionsProvider, type ReactiveCardState, type StableCardActions } from "@/state/card-actions-context";
import { TERMINAL_THEME_COLORS } from "@/terminal/theme-colors";
import { createTestTaskSessionSummary } from "@/test-utils/task-session-factory";
import { createTestTaskWorkspaceTabs } from "@/test-utils/task-workspace-tabs-factory";
import type { BoardCard, BoardColumn, CardSelection } from "@/types";

const mockUseRuntimeWorkdirChanges = vi.fn();
const { mockAgentTerminalPanel } = vi.hoisted(() => ({
	mockAgentTerminalPanel: vi.fn((_props: { panelBackgroundColor?: string; terminalBackgroundColor?: string }) => null),
}));

vi.mock("@/providers/interactions-provider", () => ({
	useInteractionsContext: () => ({ handleRestartTaskSession: vi.fn() }),
}));

vi.mock("@/providers/project-runtime-provider", () => ({
	useProjectRuntimeContext: () => ({ runtimeProjectConfig: null }),
}));

vi.mock("@/providers/project-provider", () => ({
	useProjectSyncContext: () => ({ projectGit: null }),
}));

vi.mock("react-hotkeys-hook", () => ({
	useHotkeys: () => {},
}));

vi.mock("@/components/git/conflict-banner", () => ({
	ConflictBanner: () => null,
}));

vi.mock("@/providers/terminal-provider", () => ({ useTerminalContext: () => ({}) }));

vi.mock("@/components/terminal/agent-terminal-panel", () => ({
	AgentTerminalPanel: mockAgentTerminalPanel,
}));

vi.mock("@/components/terminal/column-context-panel", () => ({
	ColumnContextPanel: () => <div data-testid="column-context-panel" />,
}));

vi.mock("@/components/git/panels/diff-viewer-panel", () => ({
	DiffViewerPanel: () => <div data-testid="diff-viewer-panel" />,
}));

vi.mock("@/components/git/panels/file-tree-panel", () => ({
	FileTreePanel: () => <div data-testid="file-tree-panel" />,
}));

vi.mock("@/resize/resizable-bottom-pane", () => ({
	ResizableBottomPane: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));

vi.mock("@/runtime/use-runtime-project-changes", () => ({
	useRuntimeProjectChanges: (...args: unknown[]) => mockUseRuntimeWorkdirChanges(...args),
}));

vi.mock("@/stores/project-metadata-store", () => ({
	useTaskWorktreeStateVersionValue: () => 0,
	useTaskRepositoryInfoValue: () => null,
	useTaskRepositoryInfosValue: () => ({}),
	useTaskWorktreeInfoValue: () => null,
	useTaskWorktreeSnapshotValue: () => null,
	useHomeGitSummaryValue: () => null,
}));

vi.mock("@/resize/layout-customizations", () => ({
	useLayoutResetEffect: () => {},
}));

function createCard(id: string): BoardCard {
	return {
		id,
		title: null,
		prompt: `Task ${id}`,
		baseRef: "main",
		createdAt: 1,
		updatedAt: 1,
	};
}

function createSelection(): CardSelection {
	const card = createCard("task-1");
	const columns: BoardColumn[] = [
		{
			id: "review",
			title: "Review",
			cards: [card],
		},
		{
			id: "in_progress",
			title: "In Progress",
			cards: [],
		},
		{
			id: "trash",
			title: "Trash",
			cards: [],
		},
	];
	return {
		card,
		column: columns[0]!,
		allColumns: columns,
	};
}

/** Default new required props for CardDetailView */
const newRequiredProps = {
	projectPath: "/repo",
	sessionSummary: null,
	layoutProps: {
		mainView: "terminal" as const,
		sidebar: "task_column" as const,
		topBar: <div data-testid="top-bar" />,
		sidePanelRatio: 0.25,
		setSidePanelRatio: () => {},
	},
	sidePanelProps: {
		navigateToFile: () => {},
		onCardSelect: () => {},
	},
	repositoryProps: {
		fileEditorAutosaveMode: "off" as const,
		onDeselectTask: () => {},
	},
	terminalProps: {
		workspace: createTestTaskWorkspaceTabs(),
		bottomTerminalOpen: false,
		bottomTerminalTaskId: null,
		bottomTerminalSummary: null,
		onBottomTerminalClose: () => {},
	},
};

function requireSidePanelSeparator(container: HTMLElement): HTMLElement {
	const separator = container.querySelector('[aria-label="Resize side panel"]');
	if (!(separator instanceof HTMLElement)) {
		throw new Error("Expected a side panel resize separator.");
	}
	return separator;
}

function requireSidePanel(container: HTMLElement): HTMLElement {
	const separator = requireSidePanelSeparator(container);
	const panel = separator.previousElementSibling;
	if (!(panel instanceof HTMLElement)) {
		throw new Error("Expected a side panel element.");
	}
	return panel;
}

const noopStableActions: StableCardActions = {};
const noopReactiveState: ReactiveCardState = {
	moveToTrashLoadingById: {},
	isLlmGenerationDisabled: false,
};

const noopBoardContext: BoardContextValue = {
	replyDrafts: new BoardReplyDrafts(),
	board: { columns: [] },
	setBoard: () => {},
	presentLifecycleBoard: () => {},
	sessions: {},
	upsertSession: () => {},
	selectedTaskId: null,
	selectedCard: null,
	pendingTaskDestination: null,
	setSelectedTaskId: () => {},
	setSessions: () => {},
	fetchTaskWorktreeInfo: async () => null,
	sendTaskSessionInput: async () => ({ ok: true }),
	taskLifecycle: {
		clearTrash: async () => null,
		executeTaskLifecycle: async () => null,
		pendingTaskLifecycleById: {},
	},
	isInitialRuntimeLoad: false,
	isAwaitingProjectSnapshot: false,
};

const noopGitContext: GitContextValue = {
	runningGitAction: null,
	gitActionError: null,
	gitActionErrorTitle: "",
	clearGitActionError: () => {},
	gitHistory: {
		viewMode: "commit",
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
	},
	gitHistoryTaskScope: null,
	runGitAction: async () => {},
	resetGitActionState: () => {},
	taskGitActionLoadingByTaskId: {},
	onStashAndRetry: undefined,
	isStashAndRetryingPull: false,
	fileBrowserScopeMode: "contextual",
	fileBrowserResolvedScope: null,
	fileBrowserSwitchToHome: () => {},
	fileBrowserReturnToContextual: () => {},
	fileBrowserSelectBranchView: () => {},
	gitSyncTaskScope: undefined,
	fileBrowserBranchActions: {
		isBranchPopoverOpen: false,
		setBranchPopoverOpen: () => {},
		branches: null,
		isLoadingBranches: false,
		requestBranches: () => {},
		refetchBranches: async () => null,
		currentBranch: null,
		worktreeBranches: new Map(),
		checkoutDialogState: { type: "closed" },
		closeCheckoutDialog: () => {},
		createBranchDialogState: { type: "closed" },
		handleCreateBranchFrom: () => {},
		closeCreateBranchDialog: () => {},
		handleBranchCreated: () => {},
		handleSelectBranchView: () => {},
		handleCheckoutBranch: () => {},
		handleConfirmCheckout: () => {},
		handleStashAndCheckout: () => {},
		isStashingAndCheckingOut: false,
		mergeBranchDialogState: { type: "closed" },
		handleMergeBranch: () => {},
		handleConfirmMergeBranch: () => {},
		closeMergeBranchDialog: () => {},
		deleteBranchDialogState: { type: "closed" },
		handleDeleteBranch: () => {},
		handleConfirmDeleteBranch: () => {},
		closeDeleteBranchDialog: () => {},
		rebaseBranchDialogState: { type: "closed" },
		handleRebaseBranch: () => {},
		handleConfirmRebaseBranch: () => {},
		closeRebaseBranchDialog: () => {},
		renameBranchDialogState: { type: "closed" },
		handleRenameBranch: () => {},
		handleConfirmRenameBranch: () => {},
		closeRenameBranchDialog: () => {},
		resetToRefDialogState: { type: "closed" },
		handleResetToRef: () => {},
		handleConfirmResetToRef: () => {},
		closeResetToRefDialog: () => {},
	},
	topbarBranchActions: {
		isBranchPopoverOpen: false,
		setBranchPopoverOpen: () => {},
		branches: null,
		isLoadingBranches: false,
		requestBranches: () => {},
		refetchBranches: async () => null,
		currentBranch: null,
		worktreeBranches: new Map(),
		checkoutDialogState: { type: "closed" },
		closeCheckoutDialog: () => {},
		createBranchDialogState: { type: "closed" },
		handleCreateBranchFrom: () => {},
		closeCreateBranchDialog: () => {},
		handleBranchCreated: () => {},
		handleSelectBranchView: () => {},
		handleCheckoutBranch: () => {},
		handleConfirmCheckout: () => {},
		handleStashAndCheckout: () => {},
		isStashingAndCheckingOut: false,
		mergeBranchDialogState: { type: "closed" },
		handleMergeBranch: () => {},
		handleConfirmMergeBranch: () => {},
		closeMergeBranchDialog: () => {},
		deleteBranchDialogState: { type: "closed" },
		handleDeleteBranch: () => {},
		handleConfirmDeleteBranch: () => {},
		closeDeleteBranchDialog: () => {},
		rebaseBranchDialogState: { type: "closed" },
		handleRebaseBranch: () => {},
		handleConfirmRebaseBranch: () => {},
		closeRebaseBranchDialog: () => {},
		renameBranchDialogState: { type: "closed" },
		handleRenameBranch: () => {},
		handleConfirmRenameBranch: () => {},
		closeRenameBranchDialog: () => {},
		resetToRefDialogState: { type: "closed" },
		handleResetToRef: () => {},
		handleConfirmResetToRef: () => {},
		closeResetToRefDialog: () => {},
	},
	topbarBranchLabel: null,
	topbarDetachedWorktree: null,
	homeFileBrowserData: {
		files: null,
		directoryPages: {},
		setExpandedDirectories: () => {},
		loadDirectory: async () => null,
		directories: null,
		fileListError: null,
		contentScopeKey: "test-home",
		searchScope: { taskId: null },
		canMutateEntries: true,
		mutationBlockedReason: null,
		selectedPath: null,
		onSelectPath: () => {},
		onSelectNavigationTarget: () => {},
		fileContent: null,
		isContentLoading: false,
		isContentError: false,
		onCloseFile: () => {},
		isReadOnly: false,
		getFileContent: async () => null,
		reloadFileContent: async () => null,
		saveFileContent: async () => {
			throw new Error("not implemented");
		},
		createEntry: async () => {
			throw new Error("not implemented");
		},
		renameEntry: async () => {
			throw new Error("not implemented");
		},
		deleteEntry: async () => {
			throw new Error("not implemented");
		},
	},
};

const noopSurfaceNavigationContext: SurfaceNavigationContextValue = {
	isGitHistoryOpen: false,
	handleToggleGitHistory: () => {},
	openGitHistory: () => {},
	closeGitHistory: () => {},
	pendingCompareNavigation: null,
	pendingFileNavigation: null,
	openGitCompare: () => {},
	openAllTasks: () => {},
	clearPendingCompareNavigation: () => {},
	navigateToFile: () => {},
	clearPendingFileNavigation: () => {},
	navigateToGitView: () => {},
	activeFileSearchScope: { taskId: null },
	setActiveFileSearchScope: () => {},
	isTaskDestinationPending: false,
	commitTaskDestination: () => {},
	mainView: "board",
	sidebar: null,
	setMainView: () => {},
	toggleSidebar: () => {},
	visualMainView: "board",
	visualSidebar: null,
	sidePanelRatio: 0.15,
	setSidePanelRatio: () => {},
	resetSurfaceNavigationToDefaults: () => {},
};

function renderWithProviders(
	root: Root,
	ui: ReactNode,
	options: { surfaceNavigation?: Partial<SurfaceNavigationContextValue> } = {},
): void {
	root.render(
		<BoardContext.Provider value={noopBoardContext}>
			<SurfaceNavigationContext.Provider value={{ ...noopSurfaceNavigationContext, ...options.surfaceNavigation }}>
				<GitContext.Provider value={noopGitContext}>
					<CardActionsProvider stable={noopStableActions} reactive={noopReactiveState}>
						<TooltipProvider>{ui}</TooltipProvider>
					</CardActionsProvider>
				</GitContext.Provider>
			</SurfaceNavigationContext.Provider>
		</BoardContext.Provider>,
	);
}

describe("CardDetailView", () => {
	let container: HTMLDivElement;
	let root: Root;
	let previousActEnvironment: boolean | undefined;

	beforeEach(() => {
		window.localStorage.clear();
		previousActEnvironment = (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean })
			.IS_REACT_ACT_ENVIRONMENT;
		(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
		mockAgentTerminalPanel.mockClear();
		mockUseRuntimeWorkdirChanges.mockReturnValue({
			changes: {
				files: [
					{
						path: "src/example.ts",
						status: "modified",
						additions: 1,
						deletions: 0,
						oldText: "before\n",
						newText: "after\n",
					},
				],
			},
			isRuntimeAvailable: true,
		});
	});

	afterEach(() => {
		act(() => {
			root.unmount();
		});
		mockUseRuntimeWorkdirChanges.mockReset();
		mockAgentTerminalPanel.mockClear();
		vi.restoreAllMocks();
		container.remove();
		if (previousActEnvironment === undefined) {
			delete (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
		} else {
			(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
				previousActEnvironment;
		}
	});

	it("separates the themed panel frame from the fixed terminal background", async () => {
		await act(async () => {
			renderWithProviders(
				root,
				<CardDetailView
					selection={createSelection()}
					currentProjectId="project-1"
					{...newRequiredProps}
					sessionSummary={createTestTaskSessionSummary({ taskId: "task-1", pid: 1234 })}
				/>,
			);
		});

		const lastCall = mockAgentTerminalPanel.mock.calls.at(-1);
		expect(lastCall?.[0]).toMatchObject({
			panelBackgroundColor: "var(--color-surface-0)",
			terminalBackgroundColor: TERMINAL_THEME_COLORS.surfacePrimary,
		});
	});

	it("renders the side panel at the given ratio", async () => {
		await act(async () => {
			renderWithProviders(
				root,
				<CardDetailView
					selection={createSelection()}
					currentProjectId="project-1"
					{...newRequiredProps}
					layoutProps={{ ...newRequiredProps.layoutProps, sidePanelRatio: 0.3 }}
				/>,
			);
		});

		// Browser normalizes "30.0%" to "30%"
		expect(requireSidePanel(container).style.flex).toBe("0 0 max(clamp(14rem, 17vw, 15.5rem), 30%)");
	});

	it("leaves Activity to App and renders only the agent terminal in task detail", async () => {
		await act(async () =>
			renderWithProviders(
				root,
				<CardDetailView
					selection={createSelection()}
					currentProjectId="project-1"
					{...newRequiredProps}
					layoutProps={{ ...newRequiredProps.layoutProps, sidebar: "all_tasks" }}
				/>,
			),
		);
		expect(container.querySelector('[aria-label="Resize side panel"]')).toBeNull();
		expect(container.querySelector('section[aria-label="Task terminal"]')).not.toBeNull();
	});

	it("fires setSidePanelRatio on resize drag", async () => {
		const setSidePanelRatio = vi.fn();

		await act(async () => {
			renderWithProviders(
				root,
				<CardDetailView
					selection={createSelection()}
					currentProjectId="project-1"
					{...newRequiredProps}
					layoutProps={{ ...newRequiredProps.layoutProps, setSidePanelRatio }}
				/>,
			);
		});

		const separator = requireSidePanelSeparator(container);
		const dragHandle = separator.firstElementChild;
		expect(dragHandle).toBeInstanceOf(HTMLDivElement);
		if (!(dragHandle instanceof HTMLDivElement)) {
			throw new Error("Expected a draggable resize handle.");
		}

		await act(async () => {
			dragHandle.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, clientX: 160 }));
		});
		await act(async () => {
			window.dispatchEvent(new MouseEvent("mousemove", { clientX: 320 }));
			window.dispatchEvent(new MouseEvent("mouseup", { clientX: 320 }));
		});

		expect(setSidePanelRatio).toHaveBeenCalled();
	});

	it("registers the selected task file scope for global file search outside the files view", async () => {
		const setActiveFileSearchScope = vi.fn();

		await act(async () => {
			renderWithProviders(
				root,
				<CardDetailView selection={createSelection()} currentProjectId="project-1" {...newRequiredProps} />,
				{ surfaceNavigation: { setActiveFileSearchScope } },
			);
		});

		expect(setActiveFileSearchScope).toHaveBeenCalledWith({ taskId: "task-1", baseRef: "main" });
	});
});
