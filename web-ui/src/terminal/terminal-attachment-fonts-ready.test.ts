import { afterEach, describe, expect, it, vi } from "vitest";
import { SlotRenderer } from "@/terminal/slot-renderer";
import { TerminalAttachmentController } from "@/terminal/terminal-attachment-controller";

vi.mock("@/terminal/slot-socket-manager", () => ({
	SlotSocketManager: class {
		hasIoSocket = false;
		hasControlSocket = false;
		isIoOpen = false;
		closeAll = vi.fn();
		resetConnectionState = vi.fn();
	},
}));

describe("terminal attachment with fonts already loaded", () => {
	afterEach(() => vi.restoreAllMocks());

	it("constructs when the renderer opens synchronously during viewport construction", () => {
		// Fonts already loaded: the renderer opens inside the viewport constructor,
		// before the controller has created its session handle.
		vi.spyOn(SlotRenderer.prototype, "openWhenFontsReady").mockImplementation((onOpened: () => void) => onOpened());
		let controller: TerminalAttachmentController | null = null;
		expect(() => {
			controller = new TerminalAttachmentController(
				1,
				{ cursorColor: "#ffffff", terminalBackgroundColor: "#000000" },
				{ isDisposed: () => false },
			);
		}).not.toThrow();
		expect(controller).not.toBeNull();
		(controller as TerminalAttachmentController | null)?.dispose();
	});
});
