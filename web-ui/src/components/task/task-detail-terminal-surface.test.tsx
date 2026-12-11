import { getRuntimeTaskWorkspaceTerminalId } from "@runtime-contract";
import { act, type ReactNode, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TaskDetailTerminalProps } from "@/components/task/task-detail-screen";
import { TaskDetailTerminalSurface } from "@/components/task/task-detail-terminal-surface";
import type { CardDetailViewLayoutState, CardDetailViewTerminalState } from "@/hooks/board/use-card-detail-view";
import { AGENT_TAB, LEGACY_SHELL_TAB } from "@/hooks/terminal/task-workspace-tabs";
import { registerTerminalController } from "@/terminal/terminal-controller-registry";
import { TERMINAL_THEME_COLORS } from "@/terminal/theme-colors";
import { createTestTaskSessionSummary } from "@/test-utils/task-session-factory";
import { createTestTaskWorkspaceTabs } from "@/test-utils/task-workspace-tabs-factory";
import type { BoardCard, BoardColumn, CardSelection } from "@/types";

const { mockAgentTerminalPanel, mockShellTerminalPanel, agentMount, agentUnmount } = vi.hoisted(() => ({
	mockAgentTerminalPanel: vi.fn(),
	mockShellTerminalPanel: vi.fn(),
	agentMount: vi.fn(),
	agentUnmount: vi.fn(),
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
	ShellTerminalPanel: (props: object) => {
		mockShellTerminalPanel(props);
		return <div data-testid="shell-terminal-panel" />;
	},
}));

vi.mock("@/components/ui/tooltip", () => ({ Tooltip: ({ children }: { children: ReactNode }) => children }));

function createCard(id: string): BoardCard {
	return {
		id,
		title: "Task detail",
		prompt: `Task ${id}`,
		baseRef: "main",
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
		bottomTerminalTaskId: bottomTerminalOpen ? "task-1" : null,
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

		expect(container.querySelector('[data-testid="agent-terminal-panel"]')).not.toBeNull();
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
			expect(container.textContent).toContain(selection.card.prompt);
			expect(mockAgentTerminalPanel).not.toHaveBeenCalled();
			const buttons = [...container.querySelectorAll("button")];
			await act(async () => buttons.find((button) => button.textContent === "Start task")!.click());
			await act(async () => buttons.find((button) => button.textContent === "Edit prompt")!.click());
			expect(onStartTask).toHaveBeenCalledExactlyOnceWith(selection.card.id);
			expect(onEditTask).toHaveBeenCalledExactlyOnceWith(selection.card);
			await render(<textarea aria-label="Edit task prompt" />);
			expect(container.querySelector("textarea")).not.toBeNull();
			expect(container.textContent).not.toContain("Saved prompt");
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
			expect(container.querySelector('[role="tabpanel"] button')).toBeNull();
			expect(mockAgentTerminalPanel).not.toHaveBeenCalled();
			expect(container.textContent).toContain("Saved prompt");
		},
	);

	it("only mounts the selected shell while keeping Agent available as a tab", async () => {
		const summary = createTestTaskSessionSummary({
			taskId: "task-1",
			pid: 1234,
			state: "awaiting_review",
			reviewReason: "hook",
		});
		await act(async () =>
			root.render(
				<TaskDetailTerminalSurface
					selection={createSelection()}
					currentProjectId="project-1"
					layoutState={createLayoutState()}
					terminalState={createTerminalState()}
					sessionSummary={summary}
					terminalProps={createTerminalProps(true)}
				/>,
			),
		);
		expect(mockAgentTerminalPanel).not.toHaveBeenCalled();
		expect(container.querySelector('[role="tab"]')?.textContent).toBe("Agent");
		expect(container.querySelector('[data-testid="shell-terminal-panel"]')).not.toBeNull();
		expect(container.textContent).not.toContain("Chat is not running");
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
		const render = (activeTab: string) =>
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
										summary,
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
		await render(AGENT_TAB);
		const testTab = [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find((tab) =>
			tab.textContent?.startsWith("Test"),
		);
		expect(testTab?.textContent).toContain("Exited 2");
		expect(container.querySelector('[data-testid="agent-terminal-panel"]')).not.toBeNull();
		expect(mockShellTerminalPanel).not.toHaveBeenCalled();
		await act(async () => testTab?.click());
		expect(selectTab).toHaveBeenCalledExactlyOnceWith("command:test");
		await render("command:test");
		expect(container.querySelector('[data-testid="agent-terminal-panel"]')).toBeNull();
		expect(mockShellTerminalPanel).toHaveBeenCalledWith(expect.objectContaining({ taskId, summary }));
		expect(container.textContent).toContain("Last run: exit 2");
		expect(container.textContent).toContain("Does not reflect later edits");
		expect(container.querySelector("time")?.dateTime).toBe(new Date(summary.updatedAt).toISOString());
		expect(startTab).not.toHaveBeenCalled();
	});

	it("renders the open shell with separate hide, terminate and restart callbacks", async () => {
		const terminalProps = createTerminalProps(true);
		await act(async () => {
			root.render(
				<TaskDetailTerminalSurface
					selection={createSelection()}
					currentProjectId="project-1"
					layoutState={createLayoutState()}
					terminalState={createTerminalState()}
					sessionSummary={null}
					terminalProps={terminalProps}
				/>,
			);
		});

		expect(container.querySelector('[role="tabpanel"]')).not.toBeNull();
		expect(container.querySelector('[data-testid="shell-terminal-panel"]')).not.toBeNull();
		expect(mockShellTerminalPanel).toHaveBeenCalledWith(
			expect.objectContaining({
				taskId: "task-1",
				projectId: "project-1",
				onClose: terminalProps.onBottomTerminalClose,
				onTerminate: terminalProps.onBottomTerminalTerminate,
				onRestart: terminalProps.onBottomTerminalRestart,
				panelBackgroundColor: "var(--color-surface-1)",
				terminalBackgroundColor: TERMINAL_THEME_COLORS.surfaceRaised,
			}),
		);
	});
});
