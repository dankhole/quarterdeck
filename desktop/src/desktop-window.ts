import { type AppDetailsOptions, BrowserWindow } from "electron";
import { DESKTOP_WINDOW_FULLSCREEN_CHANNEL, type DesktopWindowFullscreen } from "./desktop-ipc-channels.js";
import { openDesktopExternalUrl } from "./desktop-shell-open.js";
import type { DesktopCloseReason } from "./quit-coordinator.js";
import type { ApprovedRenderer } from "./renderer-admission.js";
import { desktopUrl, externalWebUrl, isProductPage } from "./security-policy.js";
import { type DesktopSurfaceAction, desktopSurfaceAction } from "./startup-surface.js";
import { MIN_WINDOW_BOUNDS } from "./window-geometry.js";

export interface DesktopWindowOptions {
	partition: string;
	preloadPath: string;
	isQuitting: () => boolean;
	isSynthetic: boolean;
	showWindow: boolean;
	integratedTitleBar?: boolean;
	windowsAppDetails?: AppDetailsOptions;
	closeBehavior?: "hide" | "destroy" | "quit";
	onQuitRequested?: (reason: DesktopCloseReason) => void;
	title?: string;
	onSurfaceAction: (action: DesktopSurfaceAction, sender: ApprovedRenderer) => void;
	onRendererFailed: () => void;
	onDocumentNavigation?: () => void;
}

export function createDesktopWindow(options: DesktopWindowOptions): ApprovedRenderer {
	const macInsetTitleBar = process.platform === "darwin" && options.integratedTitleBar;
	const windowsTitleBarOverlay = process.platform === "win32" && options.integratedTitleBar;
	const window = new BrowserWindow({
		width: 1280,
		height: 860,
		minWidth: MIN_WINDOW_BOUNDS.width,
		minHeight: MIN_WINDOW_BOUNDS.height,
		show: options.showWindow && !options.windowsAppDetails,
		autoHideMenuBar: process.platform === "win32",
		backgroundColor: "#24292e",
		title: options.title ?? "Quarterdeck",
		// Center the 14px native buttons in the renderer’s 46px workspace header.
		...(macInsetTitleBar && { titleBarStyle: "hiddenInset", trafficLightPosition: { x: 14, y: 16 } }),
		...(windowsTitleBarOverlay && {
			titleBarStyle: "hidden",
			// Match the workspace header height. Let the renderer's dark theme show through.
			titleBarOverlay: { height: 46, color: "#00000000", symbolColor: "#e6edf3" },
		}),
		webPreferences: {
			preload: options.preloadPath,
			partition: options.partition,
			contextIsolation: true,
			sandbox: true,
			nodeIntegration: false,
			webSecurity: true,
			allowRunningInsecureContent: false,
			webviewTag: false,
			spellcheck: false,
		},
	});
	if (options.windowsAppDetails) {
		window.setAppDetails(options.windowsAppDetails);
		if (options.showWindow) window.show();
	}
	const renderer: ApprovedRenderer = { contents: window.webContents, generation: null };
	if (macInsetTitleBar) {
		renderer.getMacWindowFullscreen = () => window.isFullScreen();
		const sendFullscreen = (fullscreen: boolean): void => {
			if (!renderer.documentId || !renderer.generation || renderer.contents.isDestroyed()) return;
			const frame = renderer.contents.mainFrame;
			if (!isProductPage(frame.url)) return;
			const state: DesktopWindowFullscreen = { documentId: renderer.documentId, fullscreen };
			frame.send(DESKTOP_WINDOW_FULLSCREEN_CHANNEL, state);
		};
		window.on("enter-full-screen", () => sendFullscreen(true));
		window.on("leave-full-screen", () => sendFullscreen(false));
	}
	if (options.closeBehavior === "quit") {
		const requestQuit = (event: { preventDefault(): void }, reason: DesktopCloseReason): void => {
			if (options.isQuitting()) return;
			event.preventDefault();
			options.onQuitRequested?.(reason);
		};
		window.on("close", (event) => requestQuit(event, "quit"));
		// Windows can skip before-quit at logoff/restart. Veto the OS query and
		// attempt guarded local Quit; this does not resume a cancelled OS action.
		if (process.platform === "win32")
			window.on("query-session-end", (event) => requestQuit(event, "system_shutdown"));
	} else if (options.closeBehavior !== "destroy") {
		window.on("close", (event) => {
			if (options.isQuitting()) return;
			event.preventDefault();
			window.hide();
		});
	}
	const openExternal = (value: string): void => {
		const safe = externalWebUrl(value);
		if (safe && !options.isSynthetic) void openDesktopExternalUrl(safe).catch(() => undefined);
	};
	window.webContents.setWindowOpenHandler(({ url }) => {
		openExternal(url);
		return { action: "deny" };
	});
	window.webContents.on("will-frame-navigate", (event) => {
		const url = desktopUrl(event.url);
		if (!event.isMainFrame) {
			event.preventDefault();
			return;
		}
		const action = desktopSurfaceAction(event.url);
		if (action) {
			event.preventDefault();
			options.onSurfaceAction(action, renderer);
			return;
		}
		if (!url) {
			event.preventDefault();
			openExternal(event.url);
		} else {
			// Full-document product navigation shares the native reload draft gate. SPA history does not fire this event.
			event.preventDefault();
			options.onDocumentNavigation?.();
		}
	});
	window.webContents.on("will-redirect", (event) => event.preventDefault());
	window.webContents.on("will-attach-webview", (event) => event.preventDefault());
	window.webContents.on("render-process-gone", (_event, details) => {
		if (!options.isQuitting() && details.reason !== "clean-exit") options.onRendererFailed();
	});
	return renderer;
}

export function restoreDesktopWindow(renderer: ApprovedRenderer | null): void {
	if (!renderer || renderer.contents.isDestroyed()) return;
	const window = BrowserWindow.fromWebContents(renderer.contents);
	if (!window) return;
	if (window.isMinimized()) window.restore();
	window.show();
	window.focus();
}
