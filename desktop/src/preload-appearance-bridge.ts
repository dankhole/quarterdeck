import type { DesktopAppearanceBridge } from "../../src/shared/desktop-appearance-contract.js";
import type { DesktopBootstrap } from "../../src/shared/desktop-bridge-contract.js";
import { DESKTOP_CLASSIC_STYLE_CHANNEL } from "./desktop-ipc-channels.js";
import type { PreloadIpc } from "./preload-bridge.js";

export function createDesktopAppearanceBridge(
	bootstrap: DesktopBootstrap,
	ipc: PreloadIpc,
	documentId: string,
	classicStyle: boolean,
	compare: boolean,
): DesktopAppearanceBridge {
	let currentStyle = classicStyle;
	const listeners = new Set<(style: boolean) => void>();
	// Catch updates between bootstrap and the renderer module's initialization.
	ipc.on(DESKTOP_CLASSIC_STYLE_CHANNEL, (_event, payload) => {
		if (
			payload &&
			typeof payload === "object" &&
			"documentId" in payload &&
			payload.documentId === documentId &&
			"classicStyle" in payload &&
			typeof payload.classicStyle === "boolean"
		) {
			currentStyle = payload.classicStyle;
			for (const listener of listeners) listener(currentStyle);
		}
	});
	return Object.freeze<DesktopAppearanceBridge>({
		getClassicStyle: () => currentStyle,
		onClassicStyleChanged: (listener) => {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		...(compare
			? {}
			: {
					setClassicStyle: async (next: boolean) => {
						if (typeof next !== "boolean") return false;
						try {
							return (
								(await ipc.invoke(DESKTOP_CLASSIC_STYLE_CHANNEL, {
									documentId,
									runtimeGeneration: bootstrap.runtimeGeneration,
									classicStyle: next,
								})) === true
							);
						} catch {
							return false;
						}
					},
				}),
	});
}
