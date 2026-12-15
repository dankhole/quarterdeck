import { contextBridge, ipcRenderer } from "electron";
import { type DesktopBootstrap, QUARTERDECK_DESKTOP_BRIDGE_VERSION } from "../../src/shared/desktop-bridge-contract.js";
import { DESKTOP_BOOTSTRAP_CHANNEL, DESKTOP_WINDOW_FULLSCREEN_CHANNEL } from "./desktop-ipc-channels.js";
import { createDesktopAppearanceBridge } from "./preload-appearance-bridge.js";
import { createCompareDesktopBridge, createDesktopBridge, createDesktopCompareBridge } from "./preload-bridge.js";
import { createDesktopEnvironmentBridge } from "./preload-environment-bridge.js";
import { createDesktopUpdateBridge } from "./preload-update-bridge.js";

// The window state only changes CSS; none of this IPC is exposed to page scripts.
function installMacWindowChrome(documentId: string, initialFullscreen: boolean): void {
	let fullscreen = initialFullscreen;
	const apply = (): void => {
		if (document.documentElement)
			document.documentElement.dataset.macWindowChrome = fullscreen ? "fullscreen" : "windowed";
	};
	if (document.documentElement) apply();
	else {
		const observer = new MutationObserver(() => {
			if (!document.documentElement) return;
			observer.disconnect();
			apply();
		});
		observer.observe(document, { childList: true });
	}
	ipcRenderer.on(DESKTOP_WINDOW_FULLSCREEN_CHANNEL, (_event, state: unknown) => {
		if (
			state &&
			typeof state === "object" &&
			"documentId" in state &&
			state.documentId === documentId &&
			"fullscreen" in state &&
			typeof state.fullscreen === "boolean"
		) {
			fullscreen = state.fullscreen;
			apply();
		}
	});
}

// Startup/error pages deliberately receive no bridge.
if (
	window.location.protocol === "app:" &&
	window.location.host === "quarterdeck" &&
	!window.location.pathname.startsWith("/__desktop/")
) {
	const envelope: unknown = ipcRenderer.sendSync(DESKTOP_BOOTSTRAP_CHANNEL, {
		version: QUARTERDECK_DESKTOP_BRIDGE_VERSION,
	});
	if (
		envelope &&
		typeof envelope === "object" &&
		"bootstrap" in envelope &&
		"documentId" in envelope &&
		typeof envelope.documentId === "string"
	) {
		const compare = "role" in envelope && envelope.role === "compare";
		const bootstrap = envelope.bootstrap as DesktopBootstrap;
		if ("classicStyle" in envelope && typeof envelope.classicStyle === "boolean") {
			contextBridge.exposeInMainWorld(
				"quarterdeckDesktopAppearance",
				createDesktopAppearanceBridge(bootstrap, ipcRenderer, envelope.documentId, envelope.classicStyle, compare),
			);
		}
		contextBridge.exposeInMainWorld(
			"quarterdeckDesktop",
			compare
				? createCompareDesktopBridge(bootstrap)
				: createDesktopBridge(bootstrap, ipcRenderer, envelope.documentId),
		);
		if (!compare) {
			if ("macWindowFullscreen" in envelope && typeof envelope.macWindowFullscreen === "boolean") {
				installMacWindowChrome(envelope.documentId, envelope.macWindowFullscreen);
			}
			contextBridge.exposeInMainWorld(
				"quarterdeckDesktopCompare",
				createDesktopCompareBridge(bootstrap, ipcRenderer, envelope.documentId),
			);
			contextBridge.exposeInMainWorld(
				"quarterdeckDesktopEnvironment",
				createDesktopEnvironmentBridge(bootstrap, ipcRenderer, envelope.documentId),
			);
			contextBridge.exposeInMainWorld(
				"quarterdeckDesktopUpdates",
				createDesktopUpdateBridge(bootstrap, ipcRenderer, envelope.documentId),
			);
		}
	}
}
