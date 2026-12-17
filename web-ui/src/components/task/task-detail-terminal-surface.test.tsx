import { RECOMMENDED_PI_VERSION } from "@runtime-agent-catalog";
import { getRuntimeTaskWorkspaceTerminalId } from "@runtime-contract";
import { act, type ReactNode, useEffect, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TaskDetailTerminalProps } from "@/components/task/task-detail-screen";
import { TaskDetailTerminalSurface } from "@/components/task/task-detail-terminal-surface";
import type { ShellTerminalPanelProps } from "@/components/terminal/shell-terminal-panel";
import { TaskTerminalStatusRow } from "@/components/terminal/task-terminal-tab-chrome";
import type { CardDetailViewLayoutState, CardDetailViewTerminalState } from "@/hooks/board/use-card-detail-view";
import { useTaskTerminalControl } from "@/hooks/terminal/task-terminal-control";
import { AGENT_TAB, getTaskWorkspaceCommands, LEGACY_SHELL_TAB } from "@/hooks/terminal/task-workspace-tabs";
import { getDetailTerminalTaskId } from "@/terminal/terminal-constants";
import { registerTerminalController } from "@/terminal/terminal-controller-registry";
import { TERMINAL_THEME_COLORS } from "@/terminal/theme-colors";
import { createTestAgentDef } from "@/test-utils/runtime-config-factory";
import { createTestTaskSessionSummary } from "@/test-utils/task-session-factory";
import { createTestTaskWorkspaceTabs } from "@/test-utils/task-workspace-tabs-factory";
import type { BoardCard, BoardColumn, CardSelection } from "@/types";

const { mockAgentTerminalPanel, mockShellTerminalPanel, agentMount, agentUnmount } = vi.hoisted(() => ({
	mockAgentTerminalPanel: vi.fn(),
	mockShellTerminalPanel: vi.fn(),
	agentMount: vi.fn(),
	agentUnmount: vi.fn(),
}));

const terminalContext = vi.hoisted(() => ({
	isDetailTerminalExpanded: false,
	detailTerminalPaneHeight: 280,
	isDetailTerminalStarting: false,
	setDetailTerminalPaneHeight: vi.fn(),
	handleToggleDetailTerminal: vi.fn(),
	handleToggleExpandDetailTerminal: vi.fn(),
}));
vi.mock("@/providers/terminal-provider", () => ({ useTerminalContext: () => terminalContext }));
const copyToClipboard = vi.hoisted(() => vi.fn());
vi.mock("@/components/git/panels/context-menu-utils", () => ({ copyToClipboard }));
const config = { selectedAgentId: "pi", agents: [createTestAgentDef("pi")] };
vi.mock("@/providers/project-runtime-provider", () => ({
	useProjectRuntimeContext: () => ({ runtimeProjectConfig: config }),
}));

vi.mock("@/components/terminal", () => ({
	AgentTerminalPanel: (props: object) => {
		mockAgentTerminalPanel(props);
		useEffect(() => {
			agentMount();
			return () => {
				agentUnmount();
			};
		}, []);
		return <div data-testid="agent-terminal-panel" />;
	},
	ShellTerminalPanel: (props: ShellTerminalPanelProps) => {
		mockShellTerminalPanel(props);
		return (
			<>
				{props.renderHeader?.(() => {})}
				<div data-testid="shell-terminal-panel" />
			</>
		);
	},
}));

vi.mock("@/components/ui/tooltip", () => ({ Tooltip: ({ children }: { children: ReactNode }) => children }));

function createCard(id: string): BoardCard {
	return {
		id,
		title: "Task detail",
		prompt: `Task ${id}`,
		baseRef: "main",
		agentId: "codex",
		createdAt: 1,
		updatedAt: 1,
	};
}

function createSelection(): CardSelection {
	const card = createCard("task-1");
	const columns: BoardColumn[] = [{ id: "review", title: "Review", cards: [card] }];
	return {
		card,
		column: columns[0]!,
		allColumns: columns,
	};
}

function createLayoutState(): Pick<CardDetailViewLayoutState, "mainRowRef"> {
	return {
		mainRowRef: { current: null },
	};
}

function createTerminalState(): CardDetailViewTerminalState {
	return {
		onSessionSummary: () => {},
		isTaskTerminalEnabled: true,
		isSessionProcessless: false,
		pendingSessionLabel: null,
		onResumeSession: vi.fn(),
	};
}

function createTerminalProps(bottomTerminalOpen = false): TaskDetailTerminalProps {
	return {
		workspace: createTestTaskWorkspaceTabs({ activeTab: bottomTerminalOpen ? LEGACY_SHELL_TAB : AGENT_TAB }),
		bottomTerminalOpen,
		bottomTerminalTaskId: getDetailTerminalTaskId("task-1"),
		bottomTerminalSummary: null,
		onBottomTerminalClose: vi.fn(),
		onBottomTerminalTerminate: vi.fn(),
		bottomTerminalAgentCommand: "npm test",
		onBottomTerminalSendAgentCommand: () => {},
		onBottomTerminalRestart: () => {},
	};
}

describe("TaskDetailTerminalSurface", () => {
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
		mockAgentTerminalPanel.mockClear();
		mockShellTerminalPanel.mockClear();
		agentMount.mockClear();
		agentUnmount.mockClear();
		config.agents = [createTestAgentDef("pi")];
		copyToClipboard.mockClear();
		terminalContext.isDetailTerminalExpanded = false;
		terminalContext.isDetailTerminalStarting = false;
		terminalContext.handleToggleDetailTerminal.mockClear();
		terminalContext.handleToggleExpandDetailTerminal.mockClear();
		terminalContext.setDetailTerminalPaneHeight.mockClear();
	});

	afterEach(() => {
		act(() => {
			root.unmount();
		});
		container.remove();
		mockAgentTerminalPanel.mockClear();
		mockShellTerminalPanel.mockClear();
		if (previousActEnvironment === undefined) {
			delete (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
		} else {
			(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
				previousActEnvironment;
		}
	});

	it("themes the task agent panel frame without changing the terminal background", async () => {
		const summary = createTestTaskSessionSummary({ taskId: "task-1", pid: 1234 });
		await act(async () => {
			root.render(
				<TaskDetailTerminalSurface
					selection={createSelection()}
					currentProjectId="project-1"
					layoutState={createLayoutState()}
					terminalState={createTerminalState()}
					sessionSummary={summary}
					terminalProps={createTerminalProps(false)}
				/>,
			);
		});

		expect(
			container.querySelector('[role="region"][aria-label="Agent terminal"] [data-testid="agent-terminal-panel"]'),
		).not.toBeNull();
		expect(mockAgentTerminalPanel).toHaveBeenCalledWith(
			expect.objectContaining({
				taskId: "task-1",
				projectId: "project-1",
				panelBackgroundColor: "var(--color-surface-0)",
				terminalBackgroundColor: TERMINAL_THEME_COLORS.surfacePrimary,
			}),
		);
	});

	it.each([false, true])(
		"shows the saved prompt with explicit actions and no terminal (stale chat: %s)",
		async (staleChat) => {
			const sessionSummary = staleChat
				? createTestTaskSessionSummary({ taskId: "task-1", startedAt: 0, pid: 1234 })
				: null;
			const onStartTask = vi.fn();
			const onEditTask = vi.fn();
			const selection = createSelection();
			if (staleChat) delete selection.card.agentId;
			const render = async (inlineTaskEditor?: ReactNode) =>
				act(async () =>
					root.render(
						<TaskDetailTerminalSurface
							selection={selection}
							currentProjectId="project-1"
							layoutState={createLayoutState()}
							terminalState={createTerminalState()}
							sessionSummary={sessionSummary}
							terminalProps={createTerminalProps()}
							onEditTask={onEditTask}
							onStartTask={onStartTask}
							inlineTaskEditor={inlineTaskEditor}
						/>,
					),
				);
			await render();
			expect(container.querySelector("h2")?.textContent).toBe(selection.card.title);
			expect(container.textContent).toContain(`Not started · ${staleChat ? "Pi" : "Codex"} · from main`);
			expect(container.textContent).toContain(selection.card.prompt);
			expect(mockAgentTerminalPanel).not.toHaveBeenCalled();
			const buttons = [...container.querySelectorAll("button")];
			await act(async () => buttons.find((button) => button.textContent === "Start task")!.click());
			await act(async () => buttons.find((button) => button.textContent === "Edit prompt")!.click());
			expect(onStartTask).toHaveBeenCalledExactlyOnceWith(selection.card.id);
			expect(onEditTask).toHaveBeenCalledExactlyOnceWith(selection.card);
			await render(<textarea aria-label="Edit task prompt" />);
			expect(container.querySelector("textarea")).not.toBeNull();
			expect(container.textContent).not.toContain("Not started");
		},
	);

	it("offers explicit resume above the retained terminal for a saved processless chat", async () => {
		const terminalState = { ...createTerminalState(), isSessionProcessless: true };
		const summary = createTestTaskSessionSummary({
			taskId: "task-1",
			pid: null,
			state: "awaiting_review",
			reviewReason: "hook",
			resumeSessionId: "saved-session",
			sessionInstanceId: "stopped-pty",
		});
		await act(async () =>
			root.render(
				<TaskDetailTerminalSurface
					selection={createSelection()}
					currentProjectId="project-1"
					layoutState={createLayoutState()}
					terminalState={terminalState}
					sessionSummary={summary}
					terminalProps={createTerminalProps()}
				/>,
			),
		);
		expect(container.textContent).toContain("Chat is not running");
		expect(container.querySelector('[data-testid="agent-terminal-panel"]')).not.toBeNull();
		expect(terminalState.onResumeSession).not.toHaveBeenCalled();
		const resumeButton = [...container.querySelectorAll("button")].find(
			(button) => button.textContent === "Resume chat",
		);
		expect(resumeButton?.textContent).toBe("Resume chat");
		const focus = vi.fn();
		const unregister = registerTerminalController(
			"task-1",
			{ input: () => false, paste: () => false, focus },
			{ projectId: "project-1", sessionInstanceId: "stopped-pty" },
		);
		try {
			expect(focus).not.toHaveBeenCalled();
			await act(async () => resumeButton?.click());
			expect(focus).toHaveBeenCalledOnce();
			expect(terminalState.onResumeSession).toHaveBeenCalledTimes(1);
		} finally {
			unregister();
		}
	});

	it("explains a stopped Pi chat's version mismatch without blocking a fresh resume check", async () => {
		const terminalState = { ...createTerminalState(), isSessionProcessless: true };
		const render = async (agentId: "pi" | "codex") =>
			act(async () =>
				root.render(
					<TaskDetailTerminalSurface
						selection={createSelection()}
						currentProjectId="project-1"
						layoutState={createLayoutState()}
						terminalState={terminalState}
						sessionSummary={createTestTaskSessionSummary({
							taskId: "task-1",
							agentId,
							pid: null,
							resumeSessionId: "saved",
						})}
						terminalProps={createTerminalProps()}
					/>,
				),
			);
		config.agents = [
			createTestAgentDef("pi", { status: "upgrade_required", installed: false, detectedVersion: "99.0.0" }),
		];
		await render("codex");
		expect(container.textContent).not.toContain("99.0.0");
		await render("pi");
		const status = container.querySelector('[role="status"]');
		expect(status?.textContent).toContain("doesn’t support Pi 99.0.0");
		const command = `npm install -g --ignore-scripts @earendil-works/pi-coding-agent@${RECOMMENDED_PI_VERSION}`;
		expect(status?.querySelector("code")?.textContent).toBe(command);
		await act(async () => status?.querySelector("button")?.click());
		expect(copyToClipboard).toHaveBeenCalledExactlyOnceWith(command, "Install command");
		expect(terminalState.onResumeSession).not.toHaveBeenCalled();
		await act(async () =>
			[...container.querySelectorAll("button")].find((button) => button.textContent === "Resume chat")?.click(),
		);
		expect(terminalState.onResumeSession).toHaveBeenCalledOnce();
		config.agents = [createTestAgentDef("pi")];
		await render("pi");
		expect(container.textContent).toContain("Chat is not running");
		expect(container.textContent).not.toContain("Copy command");
		expect(agentMount).toHaveBeenCalledOnce();
	});

	it.each([false, true])(
		"shows pending launch progress without a second resume action (processless: %s)",
		async (isSessionProcessless) => {
			await act(async () =>
				root.render(
					<TaskDetailTerminalSurface
						selection={createSelection()}
						currentProjectId="project-1"
						layoutState={createLayoutState()}
						terminalState={{
							...createTerminalState(),
							isSessionProcessless,
							pendingSessionLabel: "Preparing worktree",
						}}
						sessionSummary={null}
						terminalProps={createTerminalProps()}
					/>,
				),
			);
			expect(container.querySelector('[role="status"]')?.textContent).toContain("Preparing worktree");
			expect(container.querySelector("button")).toBeNull();
			expect(mockAgentTerminalPanel).not.toHaveBeenCalled();
			expect(container.querySelector("h2")?.textContent).toBe("Task detail");
		},
	);

	it("leaves the agent viewer in place when the shell panel opens, expands and closes", async () => {
		const summary = createTestTaskSessionSummary({ taskId: "task-1", pid: 1234 });
		const terminalProps = createTerminalProps(true);
		const legacySummary = createTestTaskSessionSummary({
			taskId: getDetailTerminalTaskId("task-1"),
			taskCreatedAt: 1,
			sessionInstanceId: "shell-launch",
			pid: 2345,
		});
		const render = (open: boolean, currentProjectId = "project-1") =>
			act(async () =>
				root.render(
					<TaskDetailTerminalSurface
						selection={createSelection()}
						currentProjectId={currentProjectId}
						layoutState={createLayoutState()}
						terminalState={createTerminalState()}
						sessionSummary={summary}
						terminalProps={{ ...terminalProps, bottomTerminalOpen: open, bottomTerminalSummary: legacySummary }}
					/>,
				),
			);
		await render(false);
		const agent = container.querySelector('[data-testid="agent-terminal-panel"]');
		expect(agent).not.toBeNull();
		expect(container.querySelector('[role="tablist"]')).toBeNull();
		await render(true);
		expect(container.querySelector('[data-testid="agent-terminal-panel"]')).toBe(agent);
		expect(mockAgentTerminalPanel).toHaveBeenLastCalledWith(expect.objectContaining({ autoFocus: false }));
		expect(mockShellTerminalPanel).toHaveBeenLastCalledWith(expect.objectContaining({ autoFocus: true }));
		expect(container.querySelector('[role="tab"]')?.getAttribute("aria-label")).toBe("Shell — Running");
		const shell = container.querySelector('[data-testid="shell-terminal-panel"]');
		expect(shell).not.toBeNull();
		expect(agent?.closest('[data-terminal-input-pane="agent"]')).not.toBeNull();
		expect(shell?.closest('[data-terminal-input-pane="auxiliary"]')).not.toBeNull();
		expect(container.querySelector('[data-input-target="agent"]')?.textContent?.trim()).toBe("Agent chat");
		expect(container.querySelector('[data-input-target="auxiliary"]')?.textContent).toBe("Shell");
		expect(container.querySelector('[data-input-target="none"]')?.textContent).toBe("No input");
		const separator = container.querySelector('[role="separator"]');
		const availableArea = separator?.parentElement?.parentElement;
		if (!availableArea || !separator) throw new Error("Expected the resizable bottom pane.");
		Object.defineProperty(availableArea, "clientHeight", { value: 600 });
		await act(async () => separator.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true })));
		expect(terminalContext.setDetailTerminalPaneHeight).toHaveBeenCalledExactlyOnceWith(304);
		await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Expand terminal"]')?.click());
		expect(terminalContext.handleToggleExpandDetailTerminal).toHaveBeenCalledOnce();
		terminalContext.isDetailTerminalExpanded = true;
		await render(true);
		expect(container.querySelector('[data-testid="shell-terminal-panel"]')).toBe(shell);
		expect(
			container.querySelector('section[aria-label="Task terminals"]')?.parentElement?.classList.contains("absolute"),
		).toBe(true);
		expect(agent?.parentElement?.hasAttribute("inert")).toBe(true);
		expect(container.querySelector(".kb-terminal-input-target")).toBeNull();
		expect(container.querySelector('[data-testid="agent-terminal-panel"]')).toBe(agent);
		await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Hide shell"]')?.click());
		expect(terminalProps.onBottomTerminalClose).toHaveBeenCalledOnce();
		await render(false);
		expect(container.querySelector('[data-testid="shell-terminal-panel"]')).toBeNull();
		expect(container.querySelector('[data-testid="agent-terminal-panel"]')).toBe(agent);
		expect(agent?.parentElement).toBe(document.activeElement);
		expect(agentMount).toHaveBeenCalledOnce();
		expect(agentUnmount).not.toHaveBeenCalled();
		expect(terminalProps.onBottomTerminalTerminate).not.toHaveBeenCalled();
		terminalContext.isDetailTerminalExpanded = false;
		await render(true, "other-project");
		expect(agentUnmount).toHaveBeenCalledOnce();
		expect(mockAgentTerminalPanel).toHaveBeenLastCalledWith(expect.objectContaining({ autoFocus: true }));
		expect(mockShellTerminalPanel).toHaveBeenLastCalledWith(expect.objectContaining({ autoFocus: false }));
	});

	it.each([
		{ initiallyOpen: false, interruptFocus: false },
		{ initiallyOpen: true, interruptFocus: false },
		{ initiallyOpen: false, interruptFocus: true },
	])(
		"hands Shell focus across Files navigation (panel open: $initiallyOpen, focus interrupted: $interruptFocus)",
		async ({ initiallyOpen, interruptFocus }) => {
			const selection = createSelection();
			const agent = createTestTaskSessionSummary({ taskId: selection.card.id, pid: 1234 });
			const shell = createTestTaskSessionSummary({
				taskId: getDetailTerminalTaskId(selection.card.id),
				taskCreatedAt: selection.card.createdAt,
				sessionInstanceId: "shell-launch",
				pid: 2345,
			});
			const surface = (panelOpen: boolean) => (
				<TaskDetailTerminalSurface
					selection={selection}
					currentProjectId="project-1"
					layoutState={createLayoutState()}
					terminalState={createTerminalState()}
					sessionSummary={agent}
					terminalProps={{ ...createTerminalProps(panelOpen), bottomTerminalSummary: shell }}
				/>
			);
			function TopBarAndView() {
				const [mainView, setMainView] = useState<"files" | "terminal">("files");
				const [panelOpen, setPanelOpen] = useState(initiallyOpen);
				const control = useTaskTerminalControl({
					mainView,
					projectId: "project-1",
					task: selection.card,
					panelOpen,
					openTerminalView: () => {
						if (interruptFocus) window.dispatchEvent(new Event("blur"));
						setMainView("terminal");
					},
					togglePanel: () => setPanelOpen((current) => !current),
				});
				return mainView === "files" ? (
					<button type="button" onClick={control.toggle}>
						Open terminal
					</button>
				) : (
					surface(panelOpen)
				);
			}
			await act(async () => root.render(<TopBarAndView />));
			expect(mockAgentTerminalPanel).not.toHaveBeenCalled();
			await act(async () => container.querySelector("button")?.click());
			expect(mockShellTerminalPanel).toHaveBeenLastCalledWith(
				expect.objectContaining({ autoFocus: !interruptFocus }),
			);
			expect(mockAgentTerminalPanel).toHaveBeenLastCalledWith(expect.objectContaining({ autoFocus: false }));

			// A later visit to the same chat is not another explicit Shell activation.
			await act(async () => root.render(surface(true)));
			expect(mockShellTerminalPanel).toHaveBeenLastCalledWith(expect.objectContaining({ autoFocus: false }));
			expect(mockAgentTerminalPanel).toHaveBeenLastCalledWith(expect.objectContaining({ autoFocus: true }));
		},
	);

	it("leaves focus with Activity when mounting the agent terminal from a panel row", async () => {
		await act(async () =>
			root.render(
				<TaskDetailTerminalSurface
					selection={createSelection()}
					currentProjectId="project-1"
					layoutState={createLayoutState()}
					terminalState={createTerminalState()}
					sessionSummary={createTestTaskSessionSummary({ taskId: "task-1", pid: 1234 })}
					terminalProps={{ ...createTerminalProps(), autoFocusAgent: false }}
				/>,
			),
		);
		expect(mockAgentTerminalPanel).toHaveBeenCalledWith(expect.objectContaining({ autoFocus: false }));
	});

	it("preserves the same terminal and its output across process exit and resume", async () => {
		const terminalState = createTerminalState();
		const summary = createTestTaskSessionSummary({
			taskId: "task-1",
			pid: 1234,
			state: "awaiting_review",
			reviewReason: "hook",
			resumeSessionId: "saved-session",
		});
		async function render(isSessionProcessless: boolean): Promise<void> {
			await act(async () =>
				root.render(
					<TaskDetailTerminalSurface
						selection={createSelection()}
						currentProjectId="project-1"
						layoutState={createLayoutState()}
						terminalState={{ ...terminalState, isSessionProcessless }}
						sessionSummary={{ ...summary, pid: isSessionProcessless ? null : 1234 }}
						terminalProps={createTerminalProps()}
					/>,
				),
			);
		}
		await render(false);
		const terminal = container.querySelector('[data-testid="agent-terminal-panel"]');
		if (!terminal) throw new Error("Expected an agent terminal.");
		// Simulate provider output held in the terminal's own DOM, outside React.
		terminal.textContent = "Provider fatal exit detail";
		await render(true);
		expect(container.querySelector('[data-testid="agent-terminal-panel"]')).toBe(terminal);
		expect(container.textContent).toContain("Provider fatal exit detail");
		expect(container.textContent).toContain("Chat is not running");
		expect(container.querySelector('[data-testid="shell-terminal-panel"]')).toBeNull();
		await render(false);
		expect(container.querySelector('[data-testid="agent-terminal-panel"]')).toBe(terminal);
		expect(container.textContent).not.toContain("Chat is not running");
		expect(agentMount).toHaveBeenCalledTimes(1);
		expect(agentUnmount).not.toHaveBeenCalled();
	});

	it.each([
		["/projects/repo/", "/projects/repo", "project root"],
		["/private/var/folders/tmp/project", "/var/folders/tmp/project", "project root"],
		["C:\\Projects\\Repo", "c:/projects/repo/", "project root"],
		["C:\\projects\\repo\\worktrees\\checkout-fix", "C:\\projects\\repo", "checkout-fix"],
	] as const)("shortens the shell workspace label for %s", async (workspacePath, projectRootPath, label) => {
		await act(async () =>
			root.render(
				<TaskTerminalStatusRow
					status={{ label: "Running", tone: "running" }}
					busy={false}
					workspacePath={workspacePath}
					projectRootPath={projectRootPath}
				/>,
			),
		);
		const workspace = container.querySelector(`[title=${JSON.stringify(workspacePath)}]`);
		expect(workspace?.textContent).toBe(`· ${label}`);
		expect(workspace?.closest(".kb-meta-text")).not.toBeNull();
		expect(container.querySelector('[role="status"]')?.textContent).toBe("Running");
		expect(container.textContent).toContain(`Running · ${label}`);
		expect(container.querySelector('[role="status"]')?.classList.contains("text-readable-status-green")).toBe(true);
		expect(container.textContent).not.toContain(workspacePath);
	});

	it("shows the command only for duplicate labels within a Run or Test menu and selects by ID", async () => {
		const runShortcut = vi.fn(async () => {});
		const terminalProps = createTerminalProps(true);
		terminalProps.workspace = createTestTaskWorkspaceTabs({
			runShortcut,
			configuredCommands: getTaskWorkspaceCommands([
				{ id: "app", label: "Server", command: "npm run app" },
				{ id: "api", label: "server", kind: "run", command: "npm run api" },
				{ id: "server-test", label: "Server", kind: "test", command: "npm test" },
			]),
		});
		await act(async () =>
			root.render(
				<TaskDetailTerminalSurface
					selection={createSelection()}
					currentProjectId="project-1"
					layoutState={createLayoutState()}
					terminalState={createTerminalState()}
					sessionSummary={null}
					terminalProps={terminalProps}
					placement="git"
				/>,
			),
		);
		const openMenu = async (label: string) => {
			const trigger = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
				(button) => button.textContent === label,
			);
			await act(async () => trigger?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
			return [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];
		};
		const runs = await openMenu("Run");
		expect(runs.map((item) => item.querySelector("code")?.textContent)).toEqual(["npm run app", "npm run api"]);
		expect(runs.map((item) => item.title)).toEqual(["Server\nnpm run app", "server\nnpm run api"]);
		for (const key of ["Enter", " "]) {
			const heldKey = new KeyboardEvent("keydown", { key, repeat: true, bubbles: true, cancelable: true });
			await act(async () => runs[0]?.dispatchEvent(heldKey));
			expect(heldKey.defaultPrevented).toBe(true);
		}
		expect(runShortcut).not.toHaveBeenCalled();
		await act(async () => runs[1]?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
		expect(runShortcut).toHaveBeenCalledExactlyOnceWith("api");

		const tests = await openMenu("Test");
		expect(tests.map((item) => item.textContent)).toEqual(["Server"]);
		expect(tests[0]?.querySelector("code")).toBeNull();
		await act(async () => tests[0]?.click());
		expect(runShortcut.mock.calls).toEqual([["api"], ["server-test"]]);
	});

	it("shows a visible exit label and attaches the retained command viewer only when selected", async () => {
		const taskId = getRuntimeTaskWorkspaceTerminalId("task-1", "command", "test");
		const summary = createTestTaskSessionSummary({
			taskId,
			pid: null,
			sessionInstanceId: "last-test",
			exitCode: 2,
			updatedAt: 1_750_000_000_000,
		});
		const selectTab = vi.fn();
		const startTab = vi.fn();
		const render = (activeTab: string, terminalSummary = summary) =>
			act(async () =>
				root.render(
					<TaskDetailTerminalSurface
						selection={createSelection()}
						currentProjectId="project-1"
						layoutState={createLayoutState()}
						terminalState={createTerminalState()}
						sessionSummary={createTestTaskSessionSummary({ taskId: "task-1", pid: 1234 })}
						terminalProps={{
							...createTerminalProps(true),
							workspace: createTestTaskWorkspaceTabs({
								activeTab,
								selectTab,
								startTab,
								tabs: [
									{
										id: "test",
										terminalId: taskId,
										label: "Test",
										kind: "command",
										summary: terminalSummary,
										error: null,
										pending: null,
									},
								],
							}),
						}}
						placement="git"
					/>,
				),
			);
		await render(LEGACY_SHELL_TAB);
		const shellTab = container.querySelector<HTMLButtonElement>('[role="tab"][aria-label="Shell — Not started"]');
		const testTab = container.querySelector<HTMLButtonElement>('[role="tab"][aria-label="Test — Exited 2"]');
		expect(testTab?.textContent).toBe("Test");
		expect(testTab?.title).toBe("Test — Exited 2");
		expect(testTab?.querySelector(".bg-card-error-icon")).not.toBeNull();
		expect(mockShellTerminalPanel).not.toHaveBeenCalled();
		await act(async () => {
			shellTab?.focus();
			shellTab?.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true }));
		});
		expect(document.activeElement).toBe(testTab);
		expect(testTab?.tabIndex).toBe(0);
		expect(shellTab?.getAttribute("aria-selected")).toBe("true");
		await act(async () => testTab?.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })));
		expect(document.activeElement).toBe(shellTab);
		expect(selectTab).not.toHaveBeenCalled();
		await act(async () => testTab?.click());
		expect(selectTab).toHaveBeenCalledExactlyOnceWith("command:test");
		await render("command:test");
		expect(container.querySelector('[data-testid="agent-terminal-panel"]')).toBeNull();
		expect(mockShellTerminalPanel).toHaveBeenCalledWith(expect.objectContaining({ taskId, summary }));
		expect(container.querySelector('[role="status"]')?.textContent).toBe("Exited 2");
		expect(container.querySelector('[role="status"]')?.classList.contains("text-readable-status-red")).toBe(true);
		expect(container.textContent).toContain("Last run:");
		expect(container.textContent).toContain("Does not reflect later edits");
		expect(container.querySelector("time")?.dateTime).toBe(new Date(summary.updatedAt).toISOString());
		await render("command:test", { ...summary, exitCode: 143, reviewReason: "interrupted" });
		expect(container.querySelector('[role="tab"][aria-label="Test — Stopped"] .bg-card-error-icon')).toBeNull();
		expect(container.querySelector('[role="status"]')?.textContent).toBe("Stopped");
		expect(container.querySelector('[role="status"]')?.classList.contains("text-readable-status-red")).toBe(false);
		expect(startTab).not.toHaveBeenCalled();
	});

	it("uses the selected terminal name and excludes retained output from keyboard targets", async () => {
		const terminalId = getRuntimeTaskWorkspaceTerminalId("task-1", "shell", "logs");
		const render = (pid: number | null) =>
			act(async () => {
				const terminalProps = createTerminalProps(true);
				terminalProps.workspace = createTestTaskWorkspaceTabs({
					activeTab: "shell:logs",
					tabs: [
						{
							id: "logs",
							terminalId,
							kind: "shell",
							label: "Service logs",
							summary: createTestTaskSessionSummary({ taskId: terminalId, sessionInstanceId: "logs", pid }),
							pending: null,
							error: null,
						},
					],
				});
				root.render(
					<TaskDetailTerminalSurface
						selection={createSelection()}
						currentProjectId="project-1"
						layoutState={createLayoutState()}
						terminalState={createTerminalState()}
						sessionSummary={createTestTaskSessionSummary({ taskId: "task-1", pid: 1234 })}
						terminalProps={terminalProps}
					/>,
				);
			});
		await render(2345);
		expect(container.querySelector('[data-input-target="auxiliary"]')?.textContent).toBe("Service logs");
		expect(container.querySelector('[data-terminal-input-pane="auxiliary"]')).not.toBeNull();
		await render(null);
		expect(container.querySelector('[data-terminal-input-pane="auxiliary"]')).toBeNull();
		expect(container.querySelector('[data-terminal-input-pane="agent"]')).not.toBeNull();
	});

	it("keeps the new-shell and rename dialog available without starting a shell", async () => {
		const startTab = vi.fn();
		const terminalProps = createTerminalProps(true);
		const shell = {
			id: "scratch",
			terminalId: "scratch-terminal",
			kind: "shell" as const,
			label: "Scratch",
			summary: null,
			pending: null,
			error: null,
		};
		terminalProps.workspace = createTestTaskWorkspaceTabs({ activeTab: "shell:scratch", tabs: [shell], startTab });
		await act(async () =>
			root.render(
				<TaskDetailTerminalSurface
					selection={createSelection()}
					currentProjectId="project-1"
					layoutState={createLayoutState()}
					terminalState={createTerminalState()}
					sessionSummary={null}
					terminalProps={terminalProps}
				/>,
			),
		);
		const terminals = container.querySelector('section[aria-label="Task terminals"]');
		const status = terminals?.querySelector('[role="status"]');
		expect(status?.textContent).toBe("Not started");
		expect(status?.parentElement?.textContent).toContain("Start this shell to open a prompt.");
		await act(async () => terminals?.querySelector<HTMLButtonElement>('[aria-label="New shell tab"]')?.click());
		expect(document.querySelector('[role="dialog"]')?.textContent).toContain("New shell tab");
		const cancel = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find(
			(button) => button.textContent === "Cancel",
		);
		await act(async () => cancel?.click());
		const menu = container.querySelector<HTMLButtonElement>('[aria-label="Shell tab options"]');
		await act(async () => menu?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
		const rename = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
			(item) => item.textContent === "Rename tab",
		);
		await act(async () => rename?.click());
		expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Rename shell tab");
		expect(document.querySelector<HTMLInputElement>('[role="dialog"] input')?.value).toBe("Scratch");
		expect(startTab).not.toHaveBeenCalled();
	});

	it("starts the legacy shell only on Start and moves one viewer between main and pinned Git", async () => {
		const terminalProps = createTerminalProps(true);
		const startTab = vi.fn();
		const shellId = getDetailTerminalTaskId("task-1");
		const agentSummary = createTestTaskSessionSummary({ taskId: "task-1", pid: 1234 });
		const running = createTestTaskSessionSummary({
			taskId: shellId,
			taskCreatedAt: 1,
			pid: 2345,
			sessionInstanceId: "shell-launch",
		});
		const render = (
			placement: "main" | "git",
			bottomTerminalSummary: TaskDetailTerminalProps["bottomTerminalSummary"] = null,
			bottomTerminalOpen = true,
		) =>
			act(async () =>
				root.render(
					<TaskDetailTerminalSurface
						placement={placement}
						selection={createSelection()}
						currentProjectId="project-1"
						layoutState={createLayoutState()}
						terminalState={createTerminalState()}
						sessionSummary={agentSummary}
						terminalProps={{
							...terminalProps,
							bottomTerminalSummary,
							bottomTerminalOpen,
							workspace: { ...terminalProps.workspace, startTab },
						}}
					/>,
				),
			);
		const button = (text: string) =>
			[...container.querySelectorAll("button")].find((entry) => entry.textContent === text);
		await render("main");
		expect(container.querySelector('[data-testid="shell-terminal-panel"]')).toBeNull();
		expect(startTab).not.toHaveBeenCalled();
		await act(async () => button("Start")?.click());
		expect(startTab).toHaveBeenCalledExactlyOnceWith(LEGACY_SHELL_TAB);
		terminalContext.isDetailTerminalStarting = true;
		await render("main");
		const viewer = container.querySelector('[data-testid="shell-terminal-panel"]');
		expect(viewer).not.toBeNull();
		terminalContext.isDetailTerminalStarting = false;
		await render("main", running);
		expect(container.querySelector('[data-testid="shell-terminal-panel"]')).toBe(viewer);
		await render("git", running);
		expect(container.querySelector(".kb-terminal-input-target")).toBeNull();
		expect(container.querySelector('[data-testid="agent-terminal-panel"]')).toBeNull();
		expect(container.querySelector('[data-testid="shell-terminal-panel"]')).toBe(viewer);
		await act(async () => button("Terminate shell")?.click());
		expect(terminalProps.onBottomTerminalTerminate).toHaveBeenCalledOnce();
		expect(terminalProps.onBottomTerminalClose).not.toHaveBeenCalled();

		await render("git", running, false);
		expect(container.querySelector('[data-testid="agent-terminal-panel"]')).not.toBeNull();
		await act(async () => button("Show task terminals")?.click());
		expect(terminalContext.handleToggleDetailTerminal).toHaveBeenCalledOnce();
		await render("git", running);
		expect(container.querySelector('[role="tab"][aria-selected="true"]')).toBe(document.activeElement);
		expect(startTab).toHaveBeenCalledOnce();
	});
});
