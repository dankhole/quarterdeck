import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { getTerminalController } from "@/terminal/terminal-controller-registry";
import { createTaskNavigationStore } from "./task-navigation-store";
import { useAppActionModels } from "./use-app-action-models";

vi.mock("@/hooks/board", () => ({ useTitleActions: () => ({}) }));
vi.mock("@/terminal/terminal-controller-registry", () => ({ getTerminalController: vi.fn() }));
vi.mock("@/providers/project-provider", () => ({
	useProjectSyncContext: () => ({ authoritativeBoardProjectId: "example" }),
}));

it("blocks preview card actions until the current board is live and suppresses hints when navigation is unsettled", () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const root = createRoot(document.createElement("div"));
	type Input = Parameters<typeof useAppActionModels>[0];
	const handleCardSelect = vi.fn();
	const handleStartTask = vi.fn();
	const setMainView = vi.fn();
	const closeGitHistory = vi.fn();
	const taskNavigation = createTaskNavigationStore();
	let model!: ReturnType<typeof useAppActionModels>;
	function Harness({ project }: { project: Partial<Input["projectNavigation"]> }) {
		model = useAppActionModels({
			taskNavigation,
			projectNavigation: { currentProjectId: "example", ...project } as Input["projectNavigation"],
			projectNotifications: {} as Input["projectNotifications"],
			projectRuntime: {} as Input["projectRuntime"],
			board: {} as Input["board"],
			navigation: { setMainView, closeGitHistory } as unknown as Input["navigation"],
			interactions: { handleCardSelect, handleStartTask } as unknown as Input["interactions"],
		});
		return null;
	}
	try {
		act(() => root.render(<Harness project={{ currentProjectId: "unconfirmed" }} />));
		expect(model.stableCardActions.taskCardScope).toMatchObject({
			canUseCurrentBoard: false,
			canPrepareRenderer: true,
		});
		expect(model.stableCardActions.onStartTask).toBeUndefined();
		act(() => {
			model.handleCardSelectWithFocus("task");
			model.handleCardDoubleClick("task");
		});
		expect(handleCardSelect).not.toHaveBeenCalled();
		expect(setMainView).not.toHaveBeenCalled();
		expect(closeGitHistory).not.toHaveBeenCalled();
		act(() => root.render(<Harness project={{}} />));
		expect(model.stableCardActions.taskCardScope).toMatchObject({
			canUseCurrentBoard: true,
			canPrepareRenderer: true,
		});
		expect(model.stableCardActions.onStartTask).toBe(handleStartTask);
		act(() => model.handleCardSelectWithFocus("task"));
		expect(handleCardSelect).toHaveBeenCalledExactlyOnceWith("task");
		act(() => root.render(<Harness project={{ isProjectSwitching: true }} />));
		expect(model.stableCardActions.taskCardScope).toMatchObject({
			canUseCurrentBoard: false,
			canPrepareRenderer: false,
		});
		act(() => root.render(<Harness project={{ isRuntimeDisconnected: true }} />));
		expect(model.stableCardActions.taskCardScope).toMatchObject({
			canUseCurrentBoard: false,
			canPrepareRenderer: false,
		});
	} finally {
		act(() => root.unmount());
		vi.unstubAllGlobals();
	}
});

it("opens the chat from Board on double-click, with Tasks open and the terminal focused", async () => {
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
		mainView: "board",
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
		interactions: { handleCardSelect: vi.fn() } as unknown as Input["interactions"],
	} satisfies Input;
	let actions!: ReturnType<typeof useAppActionModels>;
	function Harness() {
		actions = useAppActionModels(input);
		return null;
	}

	try {
		await act(async () => root.render(<Harness />));
		await act(async () => actions.handleCardDoubleClick("linked-task"));
		expect(setMainView).toHaveBeenLastCalledWith("terminal", { showTasks: true });
		expect(input.interactions.handleCardSelect).toHaveBeenCalledWith("linked-task");
		expect(getTerminalController).toHaveBeenCalledWith("linked-task", { projectId: "example" });
		expect(focus).toHaveBeenCalledOnce();
	} finally {
		await act(async () => root.unmount());
		vi.unstubAllGlobals();
		vi.resetAllMocks();
	}
});
