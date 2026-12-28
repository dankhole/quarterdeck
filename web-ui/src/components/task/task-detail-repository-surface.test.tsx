import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TaskDetailMainContent } from "@/components/task/task-detail-main-content";
import { TaskDetailRepositorySurface } from "@/components/task/task-detail-repository-surface";
import type {
	TaskDetailLayoutProps,
	TaskDetailRepositoryProps,
	TaskDetailTerminalProps,
} from "@/components/task/task-detail-screen";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { CardDetailViewLayoutState, CardDetailViewRepositoryState } from "@/hooks/board/use-card-detail-view";
import type { UseBranchActionsResult } from "@/hooks/git/use-branch-actions";
import type { UseFileBrowserDataResult } from "@/hooks/git/use-file-browser-data";
import { resolveTaskTerminalControl, useGitTerminalPin } from "@/hooks/terminal/task-terminal-control";
import { taskWorkspaceScopeKey } from "@/hooks/terminal/task-workspace-tabs";
import type { RuntimeConfigResponse } from "@/runtime/types";
import { createTestRuntimeConfigResponse } from "@/test-utils/runtime-config-factory";
import type { BoardCard, BoardColumn, CardSelection } from "@/types";

function TestTerminalToggle({
	scope,
	mainView,
	panelOpen,
	togglePanel,
	openTerminalView,
}: {
	scope: string;
	mainView: TaskDetailLayoutProps["mainView"];
	panelOpen: boolean;
	togglePanel: () => void;
	openTerminalView: () => void;
}) {
	const gitPin = useGitTerminalPin(scope);
	const control = resolveTaskTerminalControl({ mainView, panelOpen, gitPin, togglePanel, openTerminalView });
	return (
		<button
			type="button"
			data-terminal-toggle
			data-registered-pin={Boolean(gitPin)}
			aria-label={control.visible ? "Hide shell" : "Open terminal"}
			onClick={control.toggle}
		/>
	);
}

const mockProjectRuntime = vi.hoisted(() => ({ config: null as RuntimeConfigResponse | null }));

const { mockGitView, mockFilesView, mockBranchPillTrigger, mockBranchSelectorPopover, mockScopeBar } = vi.hoisted(
	() => ({
		mockGitView: vi.fn(),
		mockFilesView: vi.fn(),
		mockBranchPillTrigger: vi.fn(),
		mockBranchSelectorPopover: vi.fn(),
		mockScopeBar: vi.fn(),
	}),
);

vi.mock("@/providers/board-provider", () => ({
	useBoardContext: () => ({ sendTaskSessionInput: vi.fn(async () => ({ ok: true })) }),
}));

vi.mock("@/providers/project-runtime-provider", () => ({
	useProjectRuntimeContext: () => ({ runtimeProjectConfig: mockProjectRuntime.config }),
}));

vi.mock("@/providers/task-agent-context-provider", () => ({
	TaskAgentContextProvider: ({ children }: { children: ReactNode }) => (
		<div data-testid="task-agent-context">{children}</div>
	),
}));

vi.mock("@/components/git/conflict-banner", () => ({ ConflictBanner: () => null }));
vi.mock("@/components/git/git-view", () => ({
	GitView: ({ workspaceAction, ...props }: { workspaceAction?: ReactNode }) => {
		mockGitView(props);
		return <div data-testid="git-view">{workspaceAction}</div>;
	},
}));
vi.mock("@/components/git/files-view", () => ({
	FilesView: ({ scopeBar, showScopeBar = true, ...props }: { scopeBar: ReactNode; showScopeBar?: boolean }) => {
		mockFilesView({ showScopeBar, ...props });
		return <div data-testid="files-view">{showScopeBar ? scopeBar : null}</div>;
	},
}));

vi.mock("@/components/task/task-detail-terminal-surface", () => ({
	TaskDetailTerminalSurface: ({
		placement,
		terminalProps,
	}: {
		placement?: string;
		terminalProps: TaskDetailTerminalProps;
	}) => (
		<div
			data-testid="terminal-view"
			data-placement={placement}
			data-workspace-open={terminalProps.bottomTerminalOpen}
		>
			{terminalProps.workspace.activeTab}
		</div>
	),
}));

vi.mock("@/components/git/panels/branch-selector-popover", () => ({
	BranchPillTrigger: (props: {
		label: string;
		detachedWorktreeBaseRef?: string | null;
		detachedWorktreeHeadCommit?: string | null;
	}) => {
		mockBranchPillTrigger(props);
		return <div data-testid="branch-pill-trigger">{props.label}</div>;
	},
	BranchSelectorPopover: ({
		trigger,
		...props
	}: {
		trigger: ReactNode;
		detachedWorktreeBaseRef?: string | null;
		detachedWorktreeHeadCommit?: string | null;
	}) => {
		mockBranchSelectorPopover(props);
		return <div data-testid="branch-selector">{trigger}</div>;
	},
}));
vi.mock("@/components/git/panels/scope-bar", () => ({
	ScopeBar: ({
		branchPillSlot,
		...props
	}: {
		branchPillSlot?: ReactNode;
		taskIsDetached?: boolean;
		isDetachedHead?: boolean;
	}) => {
		mockScopeBar(props);
		return <div data-testid="scope-bar">{branchPillSlot}</div>;
	},
}));

function createCard(id: string): BoardCard {
	return {
		id,
		title: "Task detail",
		prompt: `Task ${id}`,
		baseRef: "main",
		createdAt: 1,
		updatedAt: 1,
		branch: "feature/task-detail",
		workingDirectory: "/tmp/task-detail",
	};
}

function createSelection(): CardSelection {
	const card = createCard("task-1");
	const columns: BoardColumn[] = [
		{ id: "in_progress", title: "In Progress", cards: [card] },
		{ id: "review", title: "Review", cards: [] },
		{ id: "trash", title: "Trash", cards: [] },
	];
	return {
		card,
		column: columns[0]!,
		allColumns: columns,
	};
}

function createBranchActions(): UseBranchActionsResult {
	return {
		isBranchPopoverOpen: false,
		setBranchPopoverOpen: () => {},
		branches: null,
		isLoadingBranches: false,
		requestBranches: () => {},
		refetchBranches: async () => null,
		currentBranch: "feature/task-detail",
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
	};
}

function createFileBrowserData(): UseFileBrowserDataResult {
	return {
		files: null,
		directoryPages: {},
		setExpandedDirectories: () => {},
		loadDirectory: async () => null,
		directories: null,
		fileListError: null,
		contentScopeKey: "test-task",
		searchScope: { taskId: "task-1", baseRef: "main" },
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
	};
}

function createRepositoryState(): CardDetailViewRepositoryState {
	return {
		board: { columns: [] },
		taskRepositoryInfo: null,
		taskWorktreeSnapshot: null,
		homeGitSummary: null,
		taskScopeMode: "contextual",
		taskResolvedScope: null,
		taskReturnToContextual: () => {},
		taskBranchActions: createBranchActions(),
		fileBrowserData: createFileBrowserData(),
		pillBranchLabel: "feature/task-detail",
		isGitHistoryOpen: false,
		onToggleGitHistory: () => {},
		pendingCompareNavigation: null,
		onCompareNavigationConsumed: () => {},
		onOpenGitCompare: () => {},
		pendingFileNavigation: null,
		onFileNavigationConsumed: () => {},
		navigateToFile: () => {},
		navigateToGitView: () => {},
		runGitAction: async () => {},
		handleSendToTerminal: async () => ({ ok: true }),
	};
}

function createLayoutState(): CardDetailViewLayoutState {
	return {
		detailLayoutRef: { current: null },
		mainRowRef: { current: null },
		handleSidePanelSeparatorMouseDown: () => {},
		sidePanelPercent: "25%",
		isTaskSidePanelOpen: true,
	};
}

function createRepositoryProps(): TaskDetailRepositoryProps {
	return {
		gitHistoryPanel: <div data-testid="git-history-panel" />,
		pinnedBranches: ["main"],
		onTogglePinBranch: () => {},
		fileEditorAutosaveMode: "off",
		onDeselectTask: () => {},
	};
}

describe("TaskDetailRepositorySurface", () => {
	let container: HTMLDivElement;
	let root: Root;
	let previousActEnvironment: boolean | undefined;

	beforeEach(() => {
		mockProjectRuntime.config = null;
		previousActEnvironment = (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean })
			.IS_REACT_ACT_ENVIRONMENT;
		(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
		mockGitView.mockClear();
		mockFilesView.mockClear();
		mockBranchPillTrigger.mockClear();
		mockBranchSelectorPopover.mockClear();
		mockScopeBar.mockClear();
	});

	afterEach(() => {
		act(() => {
			root.unmount();
		});
		mockGitView.mockClear();
		mockFilesView.mockClear();
		mockBranchPillTrigger.mockClear();
		mockBranchSelectorPopover.mockClear();
		mockScopeBar.mockClear();
		container.remove();
		if (previousActEnvironment === undefined) {
			delete (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
		} else {
			(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
				previousActEnvironment;
		}
	});

	it("routes the git view through the repository-owned surface", async () => {
		const selection = createSelection();
		const repositoryProps = createRepositoryProps();

		await act(async () => {
			root.render(
				<TooltipProvider>
					<TaskDetailRepositorySurface
						detailLayout={createLayoutState()}
						repositoryState={createRepositoryState()}
						repositoryProps={repositoryProps}
						selection={selection}
						currentProjectId="project-1"
						sessionSummary={null}
						mainView="git"
					/>
				</TooltipProvider>,
			);
		});

		expect(container.querySelector('[data-testid="git-view"]')).not.toBeNull();
		expect(mockGitView).toHaveBeenCalledWith(
			expect.objectContaining({
				currentProjectId: "project-1",
				groupBranchesByFolder: false,
				selectedCard: selection,
				gitHistoryPanel: repositoryProps.gitHistoryPanel,
				pinnedBranches: repositoryProps.pinnedBranches,
				onTogglePinBranch: repositoryProps.onTogglePinBranch,
			}),
		);
	});

	it("reveals the Git pin from the top bar and moves the same viewer without replacing the review", async () => {
		const selection = createSelection();
		const togglePanel = vi.fn();
		const openTerminalView = vi.fn();
		const terminalProps: TaskDetailTerminalProps = {
			workspace: {
				activeTab: "agent",
				tabs: [],
				configuredCommands: [],
				canAddShell: false,
				selectTab: vi.fn(),
				saveShell: () => null,
				removeShell: vi.fn(),
				startTab: vi.fn(),
				stopTab: vi.fn(),
				runShortcut: vi.fn(async () => {}),
			},
			bottomTerminalOpen: false,
			bottomTerminalTaskId: null,
			bottomTerminalSummary: null,
			onBottomTerminalClose: vi.fn(),
		};
		const render = async (
			mainView: TaskDetailLayoutProps["mainView"],
			activeTab = "agent",
			createdAt = selection.card.createdAt,
		) => {
			await act(async () =>
				root.render(
					<TooltipProvider>
						<TaskDetailMainContent
							selection={{ ...selection, card: { ...selection.card, createdAt } }}
							currentProjectId="project-1"
							sessionSummary={null}
							layoutState={createLayoutState()}
							layoutProps={{
								mainView,
								sidebar: "commit",
								topBar: (
									<TestTerminalToggle
										scope={taskWorkspaceScopeKey("project-1", selection.card.id, createdAt)}
										mainView={mainView}
										panelOpen={activeTab !== "agent"}
										togglePanel={togglePanel}
										openTerminalView={openTerminalView}
									/>
								),
								sidePanelRatio: 0.25,
								setSidePanelRatio: vi.fn(),
							}}
							repositoryState={createRepositoryState()}
							repositoryProps={createRepositoryProps()}
							terminalState={{
								isTaskTerminalEnabled: true,
								isSessionProcessless: false,
								pendingSessionLabel: null,
								onSessionSummary: vi.fn(),
								onResumeSession: vi.fn(),
							}}
							terminalProps={{
								...terminalProps,
								bottomTerminalOpen: activeTab !== "agent",
								workspace: { ...terminalProps.workspace, activeTab },
							}}
						/>
					</TooltipProvider>,
				),
			);
		};
		const git = () => container.querySelector<HTMLElement>('[data-testid="git-view"]');
		const terminals = () => container.querySelectorAll<HTMLElement>('[data-testid="terminal-view"]');
		const pin = () => container.querySelector<HTMLButtonElement>('[aria-label="Pin terminal in Git"]');
		const toggle = () => container.querySelector<HTMLButtonElement>("[data-terminal-toggle]");

		await render("terminal");
		expect(git()).toBeNull();
		expect(mockGitView).not.toHaveBeenCalled();
		expect(mockFilesView).not.toHaveBeenCalled();
		expect(toggle()?.dataset.registeredPin).toBe("false");
		await render("git", "command:dev");
		expect(mockGitView).toHaveBeenLastCalledWith(expect.objectContaining({ commitPanelOpen: true }));
		const review = git();
		expect(review).not.toBeNull();
		expect(terminals()).toHaveLength(0);
		expect(toggle()?.getAttribute("aria-label")).toBe("Open terminal");
		await act(async () => toggle()?.click());
		expect(pin()?.getAttribute("aria-pressed")).toBe("true");
		expect(toggle()?.getAttribute("aria-label")).toBe("Hide shell");
		expect(togglePanel).not.toHaveBeenCalled();
		expect(openTerminalView).not.toHaveBeenCalled();
		const viewer = terminals()[0];
		expect(viewer?.dataset.placement).toBe("git");
		for (const activeTab of ["agent", "command:dev", "command:test"]) {
			await render("git", activeTab);
			expect(git()).toBe(review);
			expect(terminals()).toHaveLength(1);
			expect(terminals()[0]).toBe(viewer);
			expect(viewer?.textContent).toBe(activeTab);
			expect(viewer?.dataset.workspaceOpen).toBe(String(activeTab !== "agent"));
		}
		await render("terminal", "command:test");
		expect(review?.closest('[style*="display: none"]')).not.toBeNull();
		expect(toggle()?.dataset.registeredPin).toBe("false");
		expect(terminals()).toHaveLength(1);
		expect(terminals()[0]).toBe(viewer);
		expect(viewer?.dataset.placement).toBe("main");
		await render("git", "command:test");
		expect(review?.closest('[style*="display: none"]')).toBeNull();
		expect(git()).toBe(review);
		expect(viewer?.dataset.placement).toBe("git");
		await act(async () => pin()?.click());
		expect(git()).toBe(review);
		expect(terminals()).toHaveLength(0);

		await render("files");
		expect(container.querySelector('[data-testid="files-view"]')).not.toBeNull();
		expect(review?.closest('[style*="display: none"]')).not.toBeNull();
		expect(toggle()?.dataset.registeredPin).toBe("false");
		await render("git");
		expect(container.querySelector('[data-testid="files-view"]')).toBeNull();
		expect(git()).toBe(review);
		expect(toggle()?.dataset.registeredPin).toBe("true");
		await act(async () => pin()?.click());
		await render("git", "agent", selection.card.createdAt + 1);
		expect(pin()?.getAttribute("aria-pressed")).toBe("false");
		expect(git()).not.toBe(review);
		expect(terminals()).toHaveLength(0);
	});

	it("publishes a stable Git pin, so an ancestor subscriber does not re-render it in a loop", async () => {
		const selection = createSelection();
		const scope = taskWorkspaceScopeKey("project-1", selection.card.id, selection.card.createdAt);
		let ancestorRenders = 0;
		// Mirrors App-level subscribers: each ancestor render passes fresh props down.
		function AncestorSubscriber() {
			useGitTerminalPin(scope);
			ancestorRenders += 1;
			return (
				<TaskDetailMainContent
					selection={{ ...selection }}
					currentProjectId="project-1"
					sessionSummary={null}
					layoutState={createLayoutState()}
					layoutProps={{
						mainView: "git",
						sidebar: null,
						topBar: null,
						sidePanelRatio: 0.25,
						setSidePanelRatio: vi.fn(),
					}}
					repositoryState={createRepositoryState()}
					repositoryProps={createRepositoryProps()}
					terminalState={{
						isTaskTerminalEnabled: true,
						isSessionProcessless: false,
						pendingSessionLabel: null,
						onSessionSummary: vi.fn(),
						onResumeSession: vi.fn(),
					}}
					terminalProps={{
						workspace: {
							activeTab: "agent",
							tabs: [],
							configuredCommands: [],
							canAddShell: false,
							selectTab: vi.fn(),
							saveShell: () => null,
							removeShell: vi.fn(),
							startTab: vi.fn(),
							stopTab: vi.fn(),
							runShortcut: vi.fn(async () => {}),
						},
						bottomTerminalOpen: false,
						bottomTerminalTaskId: null,
						bottomTerminalSummary: null,
						onBottomTerminalClose: vi.fn(),
					}}
				/>
			);
		}
		await act(async () =>
			root.render(
				<TooltipProvider>
					<AncestorSubscriber />
				</TooltipProvider>,
			),
		);
		expect(container.querySelector('[aria-label="Pin terminal in Git"]')).not.toBeNull();
		expect(ancestorRenders).toBeLessThan(5);
	});

	it.each([
		["enabled", true],
		["disabled", false],
		["older runtime without the setting", undefined],
	] as const)("passes branch grouping to task Git and the Files scope picker: %s", async (_label, enabled) => {
		mockProjectRuntime.config = createTestRuntimeConfigResponse({ groupBranchesByFolder: enabled ?? false });
		if (enabled === undefined) Reflect.deleteProperty(mockProjectRuntime.config, "groupBranchesByFolder");
		const repositoryState = createRepositoryState();
		repositoryState.taskResolvedScope = { type: "branch_view", ref: "feature/nested/fix", projectId: "project-1" };
		repositoryState.taskScopeMode = "branch_view";
		repositoryState.pillBranchLabel = "feature/nested/fix";
		const props = {
			detailLayout: createLayoutState(),
			repositoryState,
			repositoryProps: createRepositoryProps(),
			selection: createSelection(),
			currentProjectId: "project-1",
			sessionSummary: null,
		};
		await act(async () =>
			root.render(
				<TooltipProvider>
					<TaskDetailRepositorySurface {...props} mainView="git" />
				</TooltipProvider>,
			),
		);
		expect(mockGitView).toHaveBeenCalledWith(expect.objectContaining({ groupBranchesByFolder: enabled ?? false }));
		await act(async () =>
			root.render(
				<TooltipProvider>
					<TaskDetailRepositorySurface {...props} mainView="files" />
				</TooltipProvider>,
			),
		);
		expect(mockBranchSelectorPopover).toHaveBeenCalledWith(
			expect.objectContaining({ groupBranchesByFolder: enabled ?? false }),
		);
	});

	it("routes the files view through the repository-owned surface", async () => {
		const selection = createSelection();

		await act(async () => {
			root.render(
				<TooltipProvider>
					<TaskDetailRepositorySurface
						detailLayout={createLayoutState()}
						repositoryState={createRepositoryState()}
						repositoryProps={createRepositoryProps()}
						selection={selection}
						currentProjectId="project-1"
						sessionSummary={null}
						mainView="files"
					/>
				</TooltipProvider>,
			);
		});

		expect(container.querySelector('[data-testid="files-view"]')).not.toBeNull();
		expect(container.querySelector('[data-testid="scope-bar"]')).toBeNull();
		expect(container.querySelector('[data-testid="branch-selector"]')).toBeNull();
		expect(mockFilesView).toHaveBeenCalledWith(
			expect.objectContaining({
				showScopeBar: false,
				fileEditorAutosaveMode: "off",
				rootPath: "/tmp/task-detail",
				scopeKey: "task-1-contextual",
			}),
		);
	});

	it("uses assigned metadata identity for detached task file roots", async () => {
		const selection = createSelection();
		const repositoryState = createRepositoryState();
		repositoryState.taskRepositoryInfo = {
			taskId: selection.card.id,
			path: "/tmp/assigned-worktree",
			exists: true,
			baseRef: selection.card.baseRef,
			branch: null,
			isDetached: true,
			headCommit: "deadbeef12345678",
		};

		await act(async () => {
			root.render(
				<TooltipProvider>
					<TaskDetailRepositorySurface
						detailLayout={createLayoutState()}
						repositoryState={repositoryState}
						repositoryProps={createRepositoryProps()}
						selection={selection}
						currentProjectId="project-1"
						sessionSummary={null}
						mainView="files"
					/>
				</TooltipProvider>,
			);
		});

		expect(mockFilesView).toHaveBeenCalledWith(
			expect.objectContaining({
				rootPath: "/tmp/assigned-worktree",
			}),
		);
	});

	it("passes the detached checkout cue and History action without needing a duplicate Git branch button", async () => {
		const selection = createSelection();
		const repositoryState = createRepositoryState();
		repositoryState.onToggleGitHistory = vi.fn();
		repositoryState.taskRepositoryInfo = {
			taskId: selection.card.id,
			path: "/tmp/assigned-worktree",
			exists: true,
			baseRef: selection.card.baseRef,
			branch: null,
			isDetached: true,
			headCommit: "deadbeef12345678",
		};

		await act(async () => {
			root.render(
				<TooltipProvider>
					<TaskDetailRepositorySurface
						detailLayout={createLayoutState()}
						repositoryState={repositoryState}
						repositoryProps={createRepositoryProps()}
						selection={selection}
						currentProjectId="project-1"
						sessionSummary={null}
						mainView="git"
					/>
				</TooltipProvider>,
			);
		});

		expect(mockGitView).toHaveBeenCalledWith(
			expect.objectContaining({
				detachedCheckout: expect.objectContaining({
					label: "detached from main",
					tooltip: expect.stringContaining("deadbeef"),
				}),
				onOpenHistory: repositoryState.onToggleGitHistory,
			}),
		);
	});

	it.each(["git", "files"] as const)(
		"scopes %s to the retained workspace without needing a chat",
		async (mainView) => {
			const selection = createSelection();
			const render = (card: BoardCard) =>
				act(async () => {
					root.render(
						<TooltipProvider>
							<TaskDetailRepositorySurface
								detailLayout={createLayoutState()}
								repositoryState={createRepositoryState()}
								repositoryProps={createRepositoryProps()}
								selection={{ ...selection, card, column: { id: "review", title: "Review", cards: [card] } }}
								currentProjectId="project-1"
								sessionSummary={null}
								mainView={mainView}
							/>
						</TooltipProvider>,
					);
				});
			await render(selection.card);
			expect(
				container.querySelector(`[data-testid="task-agent-context"] [data-testid="${mainView}-view"]`),
			).not.toBeNull();
			await render({ ...selection.card, workingDirectory: null });
			expect(container.querySelector('[data-testid="task-agent-context"]')).toBeNull();
		},
	);

	it("does not call shared checkout detached HEAD an independent task worktree", async () => {
		const selection = createSelection();
		selection.card = {
			...selection.card,
			branch: null,
			useWorktree: false,
			workingDirectory: null,
		};
		const repositoryState = createRepositoryState();
		repositoryState.homeGitSummary = {
			currentBranch: null,
			upstreamBranch: null,
			changedFiles: 0,
			additions: 0,
			deletions: 0,
			aheadCount: 0,
			behindCount: 0,
		};
		repositoryState.pillBranchLabel = "detached HEAD";

		await act(async () => {
			root.render(
				<TooltipProvider>
					<TaskDetailRepositorySurface
						detailLayout={createLayoutState()}
						repositoryState={repositoryState}
						repositoryProps={createRepositoryProps()}
						selection={selection}
						currentProjectId="project-1"
						sessionSummary={null}
						mainView="files"
					/>
				</TooltipProvider>,
			);
		});

		expect(mockFilesView).toHaveBeenCalledWith(expect.objectContaining({ showScopeBar: false }));
		expect(mockScopeBar).not.toHaveBeenCalled();
		expect(mockBranchSelectorPopover).not.toHaveBeenCalled();
		expect(mockBranchPillTrigger).not.toHaveBeenCalled();
	});

	it("keeps detached task tooltip off branch-view pill labels", async () => {
		const selection = createSelection();
		const repositoryState = createRepositoryState();
		repositoryState.taskResolvedScope = { type: "branch_view", ref: "origin/main", projectId: "project-1" };
		repositoryState.taskScopeMode = "branch_view";
		repositoryState.pillBranchLabel = "origin/main";
		repositoryState.taskRepositoryInfo = {
			taskId: selection.card.id,
			path: "/tmp/assigned-worktree",
			exists: true,
			baseRef: selection.card.baseRef,
			branch: null,
			isDetached: true,
			headCommit: "deadbeef12345678",
		};

		await act(async () => {
			root.render(
				<TooltipProvider>
					<TaskDetailRepositorySurface
						detailLayout={createLayoutState()}
						repositoryState={repositoryState}
						repositoryProps={createRepositoryProps()}
						selection={selection}
						currentProjectId="project-1"
						sessionSummary={null}
						mainView="files"
					/>
				</TooltipProvider>,
			);
		});

		expect(mockBranchSelectorPopover).toHaveBeenCalledWith(
			expect.objectContaining({
				detachedWorktreeBaseRef: "main",
				detachedWorktreeHeadCommit: "deadbeef12345678",
			}),
		);
		expect(mockBranchPillTrigger).toHaveBeenCalledWith(
			expect.objectContaining({
				label: "origin/main",
				detachedWorktreeBaseRef: undefined,
				detachedWorktreeHeadCommit: undefined,
			}),
		);
	});
});
