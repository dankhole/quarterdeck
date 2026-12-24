import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import { describe, expect, it, vi } from "vitest";
import { SlotResizeManager } from "@/terminal/slot-resize-manager";

function createFixture() {
	const terminal = new Terminal({ cols: 80, rows: 24 });
	const fitAddon = new FitAddon();
	const fit = vi.spyOn(fitAddon, "fit").mockImplementation(() => {});
	const element = document.createElement("div");
	const screen = document.createElement("div");
	screen.className = "xterm-screen";
	element.appendChild(screen);
	vi.spyOn(terminal, "element", "get").mockReturnValue(element);
	const screenBounds = vi.spyOn(screen, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 640, 432));
	const container = document.createElement("div");
	const bounds = vi.spyOn(container, "getBoundingClientRect");
	const sendControlMessage = vi.fn(() => true);
	const reportGeometry = vi.fn();
	const scroll = vi.spyOn(terminal, "scrollToBottom").mockImplementation(() => {});
	const manager = new SlotResizeManager(terminal, fitAddon, {
		getConnectedTaskId: () => "task-1",
		getStageContainer: () => container,
		getVisibleContainer: () => null,
		sendControlMessage,
		reportGeometry,
	});
	return { terminal, manager, fit, bounds, screenBounds, scroll, reportGeometry, sendControlMessage };
}

describe("SlotResizeManager", () => {
	it.each([
		[0, 432],
		[640, 0],
		[7, 432],
		[640, 17],
	])("skips fitting and sending for a %s × %s pane and retries when a cell fits", (width, height) => {
		const { terminal, manager, fit, bounds, scroll, reportGeometry, sendControlMessage } = createFixture();
		try {
			bounds.mockReturnValue(new DOMRect(0, 0, width, height));
			manager.pendingScrollToBottom = true;
			manager.force();
			expect(fit).not.toHaveBeenCalled();
			expect(reportGeometry).not.toHaveBeenCalled();
			expect(sendControlMessage).not.toHaveBeenCalled();
			expect(scroll).not.toHaveBeenCalled();

			bounds.mockReturnValue(new DOMRect(0, 0, 640, 432));
			manager.request();
			expect(fit).toHaveBeenCalledOnce();
			expect(scroll).toHaveBeenCalledOnce();
			expect(reportGeometry).toHaveBeenCalledExactlyOnceWith("task-1", { cols: 80, rows: 24 });
			expect(sendControlMessage).toHaveBeenCalledExactlyOnceWith({
				type: "resize",
				cols: 80,
				rows: 24,
				pixelWidth: 640,
				pixelHeight: 432,
				force: undefined,
			});
		} finally {
			terminal.dispose();
		}
	});

	it("does not report the previous dimensions before the xterm renderer has measured its cells", () => {
		const { terminal, manager, fit, bounds, screenBounds, sendControlMessage } = createFixture();
		try {
			bounds.mockReturnValue(new DOMRect(0, 0, 640, 432));
			screenBounds.mockReturnValue(new DOMRect());
			manager.request();
			expect(fit).not.toHaveBeenCalled();
			expect(sendControlMessage).not.toHaveBeenCalled();
		} finally {
			terminal.dispose();
		}
	});
});
