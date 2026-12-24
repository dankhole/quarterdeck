import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { useHotkeys } from "react-hotkeys-hook";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useAppHotkeys } from "@/hooks/app/use-app-hotkeys";
import { isMacPlatform } from "@/utils/platform";

vi.mock("react-hotkeys-hook", () => ({
	useHotkeys: vi.fn(),
}));

const mockUseHotkeys = vi.mocked(useHotkeys);

function HookHarness({
	handleNextWaitingAgent = () => {},
	...props
}: Omit<Parameters<typeof useAppHotkeys>[0], "handleNextWaitingAgent"> & {
	handleNextWaitingAgent?: () => void;
}): null {
	useAppHotkeys({ ...props, handleNextWaitingAgent });
	return null;
}

describe("useAppHotkeys", () => {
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
		mockUseHotkeys.mockReset();
	});

	afterEach(() => {
		act(() => {
			root.unmount();
		});
		container.remove();
		if (previousActEnvironment === undefined) {
			delete (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
		} else {
			(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
				previousActEnvironment;
		}
	});

	it("leaves removed shortcuts unbound", async () => {
		await act(async () => {
			root.render(
				<HookHarness
					selectedCard={null}
					canUseCreateTaskShortcut
					handleOpenCreateTask={() => {}}
					currentProjectId="test-project"
					handleToggleFileFinder={() => {}}
					handleToggleTextSearch={() => {}}
				/>,
			);
		});

		const gitHistoryCall = mockUseHotkeys.mock.calls.find(([shortcut]) => shortcut === "mod+g");
		const expandTerminalCall = mockUseHotkeys.mock.calls.find(([shortcut]) => shortcut === "mod+m");
		expect(gitHistoryCall).toBeUndefined();
		expect(expandTerminalCall).toBeUndefined();
		for (const shortcut of ["mod+j", "mod+shift+d", "mod+shift+s"]) {
			expect(mockUseHotkeys.mock.calls.some(([key]) => key === shortcut)).toBe(false);
		}
	});

	it("does not register the retired bulk-start shortcut", async () => {
		await act(async () => {
			root.render(
				<HookHarness
					selectedCard={null}
					canUseCreateTaskShortcut
					handleOpenCreateTask={() => {}}
					currentProjectId="test-project"
					handleToggleFileFinder={() => {}}
					handleToggleTextSearch={() => {}}
				/>,
			);
		});

		expect(mockUseHotkeys.mock.calls.some(([shortcut]) => shortcut === "mod+b")).toBe(false);
	});

	function dispatchCreateTaskShortcut(): KeyboardEvent {
		const event = new KeyboardEvent("keydown", {
			key: "c",
			code: "KeyC",
			altKey: true,
			bubbles: true,
			cancelable: true,
		});
		act(() => container.dispatchEvent(event));
		return event;
	}

	it("does not consume Alt+C when create-task shortcut is disabled", async () => {
		const handleOpenCreateTask = vi.fn();

		await act(async () => {
			root.render(
				<HookHarness
					selectedCard={null}
					canUseCreateTaskShortcut={false}
					handleOpenCreateTask={handleOpenCreateTask}
					currentProjectId="test-project"
					handleToggleFileFinder={() => {}}
					handleToggleTextSearch={() => {}}
				/>,
			);
		});

		expect(dispatchCreateTaskShortcut().defaultPrevented).toBe(false);
		expect(handleOpenCreateTask).not.toHaveBeenCalled();
	});

	it.each(["no-project", "unavailable", "offline", "onboarding", "frozen"])(
		"admits Next Waiting Agent independent of project availability, unless %s blocks the app",
		async (reason) => {
			const handleNextWaitingAgent = vi.fn();
			await act(async () =>
				root.render(
					<HookHarness
						selectedCard={null}
						canUseCreateTaskShortcut={false}
						canUseProjectActions={reason !== "unavailable"}
						currentProjectId={reason === "no-project" ? null : "project"}
						runtimeConnected={reason !== "offline"}
						onboarding={reason === "onboarding"}
						frozen={reason === "frozen"}
						handleNextWaitingAgent={handleNextWaitingAgent}
						handleOpenCreateTask={() => {}}
						handleToggleFileFinder={() => {}}
						handleToggleTextSearch={() => {}}
					/>,
				),
			);
			const event = new KeyboardEvent("keydown", {
				key: "J",
				code: "KeyJ",
				shiftKey: true,
				metaKey: isMacPlatform,
				ctrlKey: !isMacPlatform,
				bubbles: true,
				cancelable: true,
			});
			act(() => container.dispatchEvent(event));
			const expected = reason === "no-project" || reason === "unavailable";
			expect(event.defaultPrevented).toBe(expected);
			expect(handleNextWaitingAgent).toHaveBeenCalledTimes(Number(expected));
		},
	);

	it.each(["unavailable", "offline", "onboarding"])("blocks project keyboard actions while %s", async (reason) => {
		const projectAction = vi.fn();
		await act(async () =>
			root.render(
				<HookHarness
					selectedCard={null}
					canUseCreateTaskShortcut
					canUseProjectActions={reason !== "unavailable"}
					runtimeConnected={reason !== "offline"}
					onboarding={reason === "onboarding"}
					currentProjectId="unavailable-project"
					handleOpenCreateTask={projectAction}
					handleToggleFileFinder={projectAction}
					handleToggleTextSearch={projectAction}
				/>,
			),
		);
		expect(dispatchCreateTaskShortcut().defaultPrevented).toBe(false);
		act(() => {
			for (const shortcut of ["mod+p", "mod+shift+f"]) {
				const handler = mockUseHotkeys.mock.calls.find(([key]) => key === shortcut)?.[1];
				if (typeof handler !== "function") throw new Error(`Missing shortcut ${shortcut}`);
				(handler as () => void)();
			}
		});
		expect(projectAction).not.toHaveBeenCalled();
	});
});
