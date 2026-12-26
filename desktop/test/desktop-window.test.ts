import { EventEmitter } from "node:events";
import type { BrowserWindowConstructorOptions } from "electron";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DESKTOP_WINDOW_FULLSCREEN_CHANNEL } from "../src/desktop-ipc-channels.js";
import { createDesktopWindow } from "../src/desktop-window.js";

const windows = vi.hoisted(
	() =>
		[] as Array<
			EventEmitter & {
				options: BrowserWindowConstructorOptions;
				hide: ReturnType<typeof vi.fn>;
				isFullScreen: ReturnType<typeof vi.fn>;
				webContents: { mainFrame: { url: string; send: ReturnType<typeof vi.fn> } };
			}
		>,
);

vi.mock("electron", () => ({
	BrowserWindow: class extends EventEmitter {
		webContents = Object.assign(new EventEmitter(), {
			setWindowOpenHandler: vi.fn(),
			isDestroyed: () => false,
			mainFrame: { url: "app://quarterdeck/", send: vi.fn() },
		});
		hide = vi.fn();
		isFullScreen = vi.fn(() => false);
		constructor(readonly options: BrowserWindowConstructorOptions) {
			super();
			windows.push(this);
		}
	},
	shell: { openExternal: vi.fn() },
}));

describe("workspace window chrome", () => {
	afterEach(() => vi.unstubAllGlobals());

	function openWindow(platform: NodeJS.Platform, integratedTitleBar?: boolean) {
		vi.stubGlobal("process", Object.create(process, { platform: { value: platform } }));
		const renderer = createDesktopWindow({
			partition: "synthetic",
			preloadPath: "/synthetic/preload.cjs",
			isQuitting: () => false,
			isSynthetic: true,
			showWindow: false,
			integratedTitleBar,
			onSurfaceAction: vi.fn(),
			onRendererFailed: vi.fn(),
		});
		const window = windows.at(-1);
		if (!window) throw new Error("Desktop window was not constructed.");
		return { renderer, window };
	}

	it("merges the title bar and sends full-screen updates only to an admitted product document", () => {
		const { renderer, window } = openWindow("darwin", true);
		expect(window.options).toMatchObject({
			minWidth: 760,
			minHeight: 540,
			titleBarStyle: "hiddenInset",
			trafficLightPosition: { x: 14, y: 16 },
			webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false },
		});
		window.isFullScreen.mockReturnValue(true);
		expect(renderer.getMacWindowFullscreen?.()).toBe(true);
		const frame = window.webContents.mainFrame;
		window.emit("enter-full-screen");
		renderer.generation = "generation";
		renderer.documentId = "document";
		frame.url = "app://quarterdeck/__desktop/error";
		window.emit("enter-full-screen");
		expect(frame.send).not.toHaveBeenCalled();
		frame.url = "app://quarterdeck/";
		window.emit("enter-full-screen");
		window.emit("leave-full-screen");
		expect(frame.send.mock.calls).toEqual([
			[DESKTOP_WINDOW_FULLSCREEN_CHANNEL, { documentId: "document", fullscreen: true }],
			[DESKTOP_WINDOW_FULLSCREEN_CHANNEL, { documentId: "document", fullscreen: false }],
		]);
	});

	it("overlays native Windows controls without switching to a frameless window", () => {
		const { renderer, window } = openWindow("win32", true);
		expect(window.options).toMatchObject({
			titleBarStyle: "hidden",
			titleBarOverlay: { height: 46 },
			autoHideMenuBar: true,
		});
		expect(window.options.frame).toBeUndefined();
		expect(window.options.trafficLightPosition).toBeUndefined();
		expect(renderer.getMacWindowFullscreen).toBeUndefined();
	});

	it.each([
		["win32", false],
		["win32", undefined],
		["linux", true],
		["darwin", false],
	] as const)("leaves native title bars unchanged on %s (workspace opt-in: %s)", (platform, integratedTitleBar) => {
		const { renderer, window } = openWindow(platform, integratedTitleBar);
		expect(window.options.titleBarStyle).toBeUndefined();
		expect(window.options.titleBarOverlay).toBeUndefined();
		expect(window.options.trafficLightPosition).toBeUndefined();
		expect(renderer.getMacWindowFullscreen).toBeUndefined();
	});
});

describe("trusted startup surface navigation", () => {
	afterEach(() => vi.unstubAllGlobals());

	it.each(["close", "query-session-end"])("guards Windows %s until shutdown is confirmed", (eventName) => {
		vi.stubGlobal("process", Object.create(process, { platform: { value: "win32" } }));
		let quitting = false;
		const onQuitRequested = vi.fn();
		createDesktopWindow({
			partition: "synthetic",
			preloadPath: "/synthetic/preload.cjs",
			isQuitting: () => quitting,
			isSynthetic: true,
			showWindow: false,
			closeBehavior: "quit",
			onQuitRequested,
			onSurfaceAction: vi.fn(),
			onRendererFailed: vi.fn(),
		});
		const window = windows.at(-1);
		if (!window) throw new Error("Desktop window was not constructed.");
		const event = { preventDefault: vi.fn() };
		window.emit(eventName, event);
		expect(event.preventDefault).toHaveBeenCalledOnce();
		expect(onQuitRequested).toHaveBeenCalledOnce();
		expect(window.hide).not.toHaveBeenCalled();
		quitting = true;
		const confirmed = { preventDefault: vi.fn() };
		window.emit(eventName, confirmed);
		expect(confirmed.preventDefault).not.toHaveBeenCalled();
		expect(onQuitRequested).toHaveBeenCalledOnce();
	});

	it("leaves Windows session-ending authority with the main window, not read-only viewers", () => {
		vi.stubGlobal("process", Object.create(process, { platform: { value: "win32" } }));
		const onQuitRequested = vi.fn();
		createDesktopWindow({
			partition: "synthetic",
			preloadPath: "/synthetic/preload.cjs",
			isQuitting: () => false,
			isSynthetic: true,
			showWindow: false,
			closeBehavior: "destroy",
			onQuitRequested,
			onSurfaceAction: vi.fn(),
			onRendererFailed: vi.fn(),
		});
		const viewer = windows.at(-1);
		if (!viewer) throw new Error("Desktop viewer was not constructed.");
		const event = { preventDefault: vi.fn() };
		viewer.emit("query-session-end", event);
		viewer.emit("close", event);
		expect(event.preventDefault).not.toHaveBeenCalled();
		expect(onQuitRequested).not.toHaveBeenCalled();
	});

	it("passes the exact originating renderer for a main-frame recovery action", () => {
		const onSurfaceAction = vi.fn();
		const renderer = createDesktopWindow({
			partition: "synthetic",
			preloadPath: "/synthetic/preload.cjs",
			isQuitting: () => false,
			isSynthetic: true,
			showWindow: false,
			onSurfaceAction,
			onRendererFailed: vi.fn(),
		});
		const event = { url: "app://quarterdeck/__desktop/recover", isMainFrame: true, preventDefault: vi.fn() };
		renderer.contents.emit("will-frame-navigate", event);
		expect(event.preventDefault).toHaveBeenCalledOnce();
		expect(onSurfaceAction).toHaveBeenCalledExactlyOnceWith("recover", renderer);
	});

	it("rejects subframes and action arguments before reaching main", () => {
		const onSurfaceAction = vi.fn();
		const renderer = createDesktopWindow({
			partition: "synthetic",
			preloadPath: "/synthetic/preload.cjs",
			isQuitting: () => false,
			isSynthetic: true,
			showWindow: false,
			onSurfaceAction,
			onRendererFailed: vi.fn(),
		});
		for (const event of [
			{ url: "app://quarterdeck/__desktop/recover", isMainFrame: false, preventDefault: vi.fn() },
			{ url: "app://quarterdeck/__desktop/recover?command=anything", isMainFrame: true, preventDefault: vi.fn() },
			{ url: "app://quarterdeck/__desktop/recover#confirmed", isMainFrame: true, preventDefault: vi.fn() },
		]) {
			renderer.contents.emit("will-frame-navigate", event);
			expect(event.preventDefault).toHaveBeenCalledOnce();
		}
		expect(onSurfaceAction).not.toHaveBeenCalled();
	});
});
