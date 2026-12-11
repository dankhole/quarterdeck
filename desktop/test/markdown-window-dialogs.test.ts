import { type BrowserWindow, dialog } from "electron";
import { expect, it, vi } from "vitest";
import { MarkdownWindowDialogs } from "../src/markdown-window-dialogs.js";

vi.mock("electron", () => ({
	dialog: {
		showOpenDialog: vi.fn(),
		showSaveDialog: vi.fn(),
		showMessageBox: vi.fn(),
	},
}));

it("does not present unscripted native dialogs in Agent Lab but accepts main-process stubs", async () => {
	const dialogs = new MarkdownWindowDialogs(true);
	const parent = { isDestroyed: () => false } as BrowserWindow;
	expect(await dialogs.chooseOpen(parent)).toBeNull();
	expect(await dialogs.chooseSave(parent, "Untitled.md")).toBeNull();
	expect(await dialogs.confirmDiscard(parent, "Untitled.md")).toBe(false);
	expect(dialog.showOpenDialog).not.toHaveBeenCalled();
	expect(dialog.showSaveDialog).not.toHaveBeenCalled();
	expect(dialog.showMessageBox).not.toHaveBeenCalled();
	const original = { ...dialog };
	try {
		dialog.showOpenDialog = vi.fn().mockResolvedValue({ canceled: false, filePaths: ["/fixture/notes.md"] });
		dialog.showSaveDialog = vi.fn().mockResolvedValue({ canceled: false, filePath: "/fixture/copy.markdown" });
		dialog.showMessageBox = vi.fn().mockResolvedValue({ response: 1 });
		expect(await dialogs.chooseOpen(parent)).toBe("/fixture/notes.md");
		expect(await dialogs.chooseSave(parent, "notes.md")).toBe("/fixture/copy.markdown");
		expect(dialog.showSaveDialog).toHaveBeenCalledWith(
			parent,
			expect.objectContaining({ message: expect.stringContaining("does not replace existing files") }),
		);
		expect(await dialogs.confirmDiscard(parent, "notes.md", 1)).toBe(true);
		expect(dialog.showMessageBox).toHaveBeenCalledWith(
			parent,
			expect.objectContaining({ cancelId: 0, buttons: ["Keep Open", "Discard and Quit"] }),
		);
	} finally {
		Object.assign(dialog, original);
	}
});
