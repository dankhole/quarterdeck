import { afterAll, describe, expect, it, vi } from "vitest";
import type { DesktopAppearanceBridge } from "../../src/shared/desktop-appearance-contract.js";
import { DESKTOP_CLASSIC_STYLE_CHANNEL } from "../src/desktop-ipc-channels.js";

const preload = vi.hoisted(() => {
	vi.stubGlobal("window", { location: new URL("app://quarterdeck/project-1?surface=compare") });
	return {
		expose: vi.fn(),
		on: vi.fn((_channel: string, _listener: (event: unknown, payload: unknown) => void) => undefined),
		sendSync: vi.fn().mockReturnValue({
			role: "compare",
			classicStyle: true,
			documentId: "compare-document",
			bootstrap: {
				runtimeOrigin: "http://127.0.0.1:12345",
				runtimeGeneration: "generation-1",
				capabilities: { desktop: true, nativeDialogs: false, nativeNotifications: false },
			},
		}),
	};
});
vi.mock("electron", () => ({
	contextBridge: { exposeInMainWorld: preload.expose },
	ipcRenderer: { sendSync: preload.sendSync, on: preload.on },
}));

import "../src/preload.js";

const exposed = [...preload.expose.mock.calls];
const requests = [...preload.sendSync.mock.calls];
const subscriptions = [...preload.on.mock.calls];
afterAll(() => vi.unstubAllGlobals());

describe("Compare preload entry", () => {
	it("exposes only bootstrap and read-only appearance, without native commands, updates, environment or window creation", () => {
		expect(requests).toHaveLength(1);
		expect(exposed.map(([name]) => name)).toEqual(["quarterdeckDesktopAppearance", "quarterdeckDesktop"]);
		const [, bridge] = exposed[1];
		expect(Object.getOwnPropertyNames(bridge).sort()).toEqual(["bootstrap", "version"]);
		expect(bridge.bootstrap.runtimeGeneration).toBe("generation-1");
	});

	it("accepts Boolean style updates for this exact Compare document, without a write method", () => {
		const appearance: DesktopAppearanceBridge = exposed[0][1];
		expect(appearance.getClassicStyle()).toBe(true);
		expect(appearance.setClassicStyle).toBeUndefined();
		const [channel, receive] = subscriptions[0];
		expect(channel).toBe(DESKTOP_CLASSIC_STYLE_CHANNEL);
		const listener = vi.fn();
		const stop = appearance.onClassicStyleChanged(listener);
		receive({}, { documentId: "stale", classicStyle: false });
		receive({}, { documentId: "compare-document", classicStyle: "false" });
		expect(listener).not.toHaveBeenCalled();
		receive({}, { documentId: "compare-document", classicStyle: false });
		expect(appearance.getClassicStyle()).toBe(false);
		expect(listener).toHaveBeenCalledWith(false);
		stop();
		receive({}, { documentId: "compare-document", classicStyle: true });
		expect(listener).toHaveBeenCalledTimes(1);
	});
});
