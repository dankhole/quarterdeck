import { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTaskNavigationStore } from "@/hooks/app/task-navigation-store";
import { useShortcutActions } from "@/hooks/settings/use-shortcut-actions";
import { SurfaceNavigationProvider, useSurfaceNavigationContext } from "@/providers/surface-navigation-provider";
import { getDetailTerminalTaskId } from "@/terminal/terminal-constants";
import { registerTerminalController } from "@/terminal/terminal-controller-registry";

const taskNavigation = createTaskNavigationStore();
const scope = vi.hoisted(() => ({ projectId: "project-1", taskId: "task-1", createdAt: 1, duplicate: false }));
const setSelectedTaskId = vi.hoisted(() => vi.fn());
const showAppToast = vi.hoisted(() => vi.fn());
vi.mock("@/providers/board-provider", () => ({
	useBoardContext: () => ({ selectedTaskId: scope.taskId, setSelectedTaskId }),
}));
vi.mock("@/providers/project-provider", () => ({
	useProjectNavigationContext: () => ({
		currentProjectId: scope.projectId,
		hasNoProjects: false,
		isProjectSwitching: false,
		projects: [],
	}),
}));
vi.mock("@/components/app-toaster", () => ({ showAppToast }));
vi.mock("@/runtime/runtime-config-query", () => ({ saveRuntimeConfig: vi.fn() }));

type Actions = ReturnType<typeof useShortcutActions>;
type Navigation = ReturnType<typeof useSurfaceNavigationContext>;
const prepareTerminalForShortcut = vi.fn(async () => ({ ok: false }));
const runTaskShortcut = vi.fn(async (_id: string) => {});

function Caller({
	events,
	onSnapshot,
}: {
	events: string[];
	onSnapshot: (actions: Actions, navigation: Navigation) => void;
}) {
	const navigation = useSurfaceNavigationContext();
	const actions = useShortcutActions({
		currentProjectId: scope.projectId,
		selectedTaskId: scope.taskId,
		selectedTaskCreatedAt: scope.createdAt,
		setMainView: (view) => {
			events.push(`activate:${view}`);
			navigation.setMainView(view);
		},
		legacyShortcutLabel: "Run",
		shortcuts: [
			{ id: "dev", label: "Run", command: "npm run dev" },
			{ label: "No ID", command: "not sent" },
			...(scope.duplicate ? [{ id: "duplicate", label: " RUN ", command: "npm test" }] : []),
		],
		refreshRuntimeProjectConfig: () => {},
		prepareTerminalForShortcut,
		runTaskShortcut,
	});
	useEffect(() => onSnapshot(actions, navigation), [actions, navigation, onSnapshot]);
	return null;
}

describe("task shortcut navigation", () => {
	let container: HTMLDivElement;
	let root: Root;
	let actions: Actions;
	let navigation: Navigation;
	let events: string[];
	let previousActEnvironment: boolean | undefined;
	const actEnvironment = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
	const render = async () =>
		act(async () => {
			root.render(
				<SurfaceNavigationProvider taskNavigation={taskNavigation}>
					<Caller
						events={events}
						onSnapshot={(nextActions, nextNavigation) => {
							actions = nextActions;
							navigation = nextNavigation;
						}}
					/>
				</SurfaceNavigationProvider>,
			);
		});

	beforeEach(() => {
		Object.assign(scope, { projectId: "project-1", taskId: "task-1", createdAt: 1, duplicate: false });
		vi.clearAllMocks();
		events = [];
		previousActEnvironment = actEnvironment.IS_REACT_ACT_ENVIRONMENT;
		actEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});
	afterEach(() => {
		act(() => root.unmount());
		container.remove();
		actEnvironment.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment;
	});

	it.each(["files", "git"] as const)(
		"reveals Terminal from %s and passes only the configured command ID",
		async (view) => {
			await render();
			act(() => navigation.setMainView(view));
			const input = vi.fn(() => true);
			const dispose = registerTerminalController(
				getDetailTerminalTaskId(scope.taskId),
				{ input, paste: input },
				{
					projectId: scope.projectId,
					sessionInstanceId: "occupied-shell",
				},
			);
			try {
				await act(async () => actions.handleRunShortcut({ id: "dev" }));
				expect(navigation.mainView).toBe("terminal");
				expect(events).toEqual(["activate:terminal"]);
				expect(runTaskShortcut).toHaveBeenCalledExactlyOnceWith("dev");
				expect(prepareTerminalForShortcut).not.toHaveBeenCalled();
				expect(input).not.toHaveBeenCalled();
				expect(setSelectedTaskId).not.toHaveBeenCalled();
			} finally {
				dispose();
			}
		},
	);

	it("runs only the explicit ID for duplicates and never falls back from a stale or removed ID", async () => {
		scope.duplicate = true;
		await render();
		const oldRun = actions.handleRunShortcut;
		await act(async () => oldRun({ id: "Run" }));
		await act(async () => oldRun({ id: "missing" }));
		expect(runTaskShortcut).not.toHaveBeenCalled();
		await act(async () => oldRun({ id: "duplicate" }));
		expect(runTaskShortcut).toHaveBeenCalledExactlyOnceWith("duplicate");
		scope.duplicate = false;
		await render();
		await act(async () => oldRun({ id: "duplicate" }));
		scope.projectId = "other-project";
		await render();
		await act(async () => oldRun({ id: "dev" }));
		expect(runTaskShortcut).toHaveBeenCalledTimes(1);
	});

	it("does not execute a task shortcut with no ID or use a retained callback for a recreated task", async () => {
		await render();
		act(() => navigation.setMainView("git"));
		const oldRun = actions.handleRunShortcut;
		await act(async () => oldRun({ id: "No ID" }));
		expect(runTaskShortcut).not.toHaveBeenCalled();
		expect(showAppToast).not.toHaveBeenCalled();
		scope.createdAt++;
		await render();
		await act(async () => oldRun({ id: "dev" }));
		expect(navigation.mainView).toBe("git");
		expect(runTaskShortcut).not.toHaveBeenCalled();
		expect(prepareTerminalForShortcut).not.toHaveBeenCalled();
	});
});
