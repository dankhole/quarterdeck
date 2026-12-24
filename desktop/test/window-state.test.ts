import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BrowserWindow } from "electron";
import { expect, it, vi } from "vitest";
import { bindWindowState } from "../src/window-state.js";

vi.mock("electron", () => ({
	screen: {
		getAllDisplays: () => [{ workArea: { x: 0, y: 0, width: 1800, height: 1100 } }],
		getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1800, height: 1100 } }),
		on: vi.fn(),
		off: vi.fn(),
	},
}));

function makeWindow() {
	return Object.assign(new EventEmitter(), {
		setBounds: vi.fn(),
		maximize: vi.fn(),
		setFullScreen: vi.fn(),
		getNormalBounds: () => ({ x: 20, y: 20, width: 860, height: 640 }),
		isDestroyed: () => false,
		isFullScreen: () => false,
		isMaximized: () => false,
	});
}

it("a document-only launch neither shows a saved fullscreen board nor rewrites state on Quit", async () => {
	const temp = await mkdtemp(join(tmpdir(), "quarterdeck-window-state-"));
	try {
		const path = join(temp, "window-state.json");
		const saved = {
			version: 1,
			bounds: { x: 50, y: 60, width: 1200, height: 800 },
			maximized: true,
			fullscreen: true,
		};
		await writeFile(path, JSON.stringify(saved));
		const hidden = makeWindow();
		bindWindowState(hidden as unknown as BrowserWindow, path, { deferUntilShown: true });
		expect(hidden.setBounds).not.toHaveBeenCalled();
		expect(hidden.maximize).not.toHaveBeenCalled();
		expect(hidden.setFullScreen).not.toHaveBeenCalled();
		hidden.emit("close");
		hidden.emit("closed");
		expect(JSON.parse(await readFile(path, "utf8"))).toEqual(saved);

		const opened = makeWindow();
		bindWindowState(opened as unknown as BrowserWindow, path, { deferUntilShown: true });
		opened.emit("show");
		opened.emit("show");
		expect(opened.setBounds).toHaveBeenCalledExactlyOnceWith(saved.bounds);
		expect(opened.maximize).toHaveBeenCalledOnce();
		expect(opened.setFullScreen).toHaveBeenCalledExactlyOnceWith(true);
		opened.emit("close");
		opened.emit("closed");
		expect(JSON.parse(await readFile(path, "utf8"))).toMatchObject({ fullscreen: false, maximized: false });
	} finally {
		await rm(temp, { recursive: true, force: true });
	}
});
