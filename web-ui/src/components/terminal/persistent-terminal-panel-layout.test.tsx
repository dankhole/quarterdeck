import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
	PersistentTerminalPanelLayout,
	type PersistentTerminalSessionControls,
} from "@/components/terminal/persistent-terminal-panel-layout";
import { TooltipProvider } from "@/components/ui/tooltip";

function createSessionControls(
	overrides: Partial<PersistentTerminalSessionControls> = {},
): PersistentTerminalSessionControls {
	return {
		clearTerminal: vi.fn(),
		containerRef: { current: null },
		isLoading: false,
		lastError: null,
		...overrides,
	};
}

describe("PersistentTerminalPanelLayout", () => {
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

	it("keeps clear and close controls without manual re-sync in the compact header", async () => {
		const sessionControls = createSessionControls();

		await act(async () => {
			root.render(
				<TooltipProvider>
					<PersistentTerminalPanelLayout taskId="task-1" sessionControls={sessionControls} onClose={() => {}} />
				</TooltipProvider>,
			);
		});

		expect(container.querySelector('[aria-label="Re-sync terminal content"]')).toBeNull();

		await act(async () => {
			container.querySelector<HTMLButtonElement>('[aria-label="Clear terminal"]')?.click();
		});

		expect(sessionControls.clearTerminal).toHaveBeenCalledTimes(1);
		expect(container.querySelector<HTMLButtonElement>('[aria-label="Close terminal"]')).toBeInstanceOf(
			HTMLButtonElement,
		);
	});

	it("keeps the compact header hidden when no close control is provided", async () => {
		const sessionControls = createSessionControls();

		await act(async () => {
			root.render(
				<TooltipProvider>
					<PersistentTerminalPanelLayout taskId="task-1" sessionControls={sessionControls} />
				</TooltipProvider>,
			);
		});

		expect(container.querySelector("button")).toBeNull();
	});
});
