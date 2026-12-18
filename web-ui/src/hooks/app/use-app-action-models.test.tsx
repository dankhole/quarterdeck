import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { getTerminalController } from "@/terminal/terminal-controller-registry";
import { createTaskNavigationStore } from "./task-navigation-store";
import { useAppActionModels } from "./use-app-action-models";

vi.mock("@/hooks/board", () => ({ useTitleActions: () => ({}) }));
vi.mock("@/terminal/terminal-controller-registry", () => ({ getTerminalController: vi.fn() }));
vi.mock("@/terminal/terminal-prewarm-policy", () => ({ getTerminalPrewarmPolicy: () => ({}) }));

it("focuses the agent for both Activity routes and Work, switching sidebars only when requested", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const animationFrame = vi.fn<typeof requestAnimationFrame>().mockImplementation((callback) => {
		callback(0);
		return 0;
	});
	vi.stubGlobal("requestAnimationFrame", animationFrame);
	const root = createRoot(document.createElement("div"));
	const focus = vi.fn();
	vi.mocked(getTerminalController).mockReturnValue({ input: () => true, paste: () => true, focus });
	type Input = Parameters<typeof useAppActionModels>[0];
	const setMainView = vi.fn<Input["navigation"]["setMainView"]>();
	const closeGitHistory = vi.fn<Input["navigation"]["closeGitHistory"]>();
	const navigation: Pick<Input["navigation"], "sidebar" | "mainView" | "setMainView" | "closeGitHistory"> = {
		sidebar: "all_tasks",
		mainView: "work",
		setMainView,
		closeGitHistory,
	};
	const input = {
		taskNavigation: createTaskNavigationStore(),
		projectNavigation: { currentProjectId: "example" } as Input["projectNavigation"],
		projectNotifications: {} as Input["projectNotifications"],
		projectRuntime: {} as Input["projectRuntime"],
		board: { selectedTaskId: "linked-task" } as Input["board"],
		navigation: navigation as Input["navigation"],
		interactions: {} as Input["interactions"],
	} satisfies Input;
	let actions!: ReturnType<typeof useAppActionModels>;
	function Harness() {
		actions = useAppActionModels(input);
		return null;
	}

	try {
		await act(async () => root.render(<Harness />));
		await act(async () => actions.handleOpenTaskTerminal("linked-task", "all-tasks"));
		expect(setMainView).toHaveBeenLastCalledWith("terminal", { showTasks: false });
		expect(getTerminalController).toHaveBeenCalledWith("linked-task", { projectId: "example" });
		expect(focus).toHaveBeenCalledOnce();

		await act(async () => actions.handleOpenTaskTerminal("linked-task", "activity-show-tasks"));
		expect(setMainView).toHaveBeenLastCalledWith("terminal", { showTasks: true });
		expect(focus).toHaveBeenCalledTimes(2);

		await act(async () => actions.handleOpenTaskTerminal("linked-task", "work"));
		expect(setMainView).toHaveBeenLastCalledWith("terminal", { showTasks: true });
		expect(focus).toHaveBeenCalledTimes(3);
	} finally {
		await act(async () => root.unmount());
		vi.unstubAllGlobals();
		vi.resetAllMocks();
	}
});
