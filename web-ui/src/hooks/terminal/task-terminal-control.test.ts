// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import { resolveTaskTerminalControl } from "@/hooks/terminal/task-terminal-control";

describe("task terminal toggle", () => {
	it("reveals an unpinned Git pane before opening the workspace", () => {
		const onToggle = vi.fn();
		const togglePanel = vi.fn();
		const openTerminalView = vi.fn();
		const control = resolveTaskTerminalControl({
			mainView: "git",
			panelOpen: false,
			gitPin: { pinned: false, paneId: "terminal", onToggle },
			openTerminalView,
			togglePanel,
		});
		expect(control.visible).toBe(false);
		control.toggle();
		expect(onToggle).toHaveBeenCalledBefore(togglePanel);
		expect(togglePanel).toHaveBeenCalledOnce();
		expect(openTerminalView).not.toHaveBeenCalled();
	});

	it("hides rather than unpinning an open workspace alongside Git", () => {
		const onToggle = vi.fn();
		const togglePanel = vi.fn();
		const control = resolveTaskTerminalControl({
			mainView: "git",
			panelOpen: true,
			gitPin: { pinned: true, paneId: "terminal", onToggle },
			openTerminalView: vi.fn(),
			togglePanel,
		});
		expect(control.visible).toBe(true);
		control.toggle();
		expect(togglePanel).toHaveBeenCalledOnce();
		expect(onToggle).not.toHaveBeenCalled();
	});

	it.each(["files", "git"] as const)("opens the Terminal view from %s when there is no pin control", (mainView) => {
		const openTerminalView = vi.fn();
		const togglePanel = vi.fn();
		const control = resolveTaskTerminalControl({
			mainView,
			panelOpen: true,
			gitPin: null,
			openTerminalView,
			togglePanel,
		});
		expect(control.visible).toBe(false);
		control.toggle();
		expect(openTerminalView).toHaveBeenCalledOnce();
		expect(togglePanel).not.toHaveBeenCalled();
	});
});
