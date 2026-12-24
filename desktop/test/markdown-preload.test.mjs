import { runInNewContext } from "node:vm";
import { build } from "esbuild";
import { expect, it, vi } from "vitest";
import {
	MARKDOWN_DOCUMENT_CHANNELS as channels,
	MARKDOWN_DOCUMENT_URL,
} from "../../src/shared/markdown-document-contract.ts";
import { markdownPreloadBuildOptions } from "../scripts/build-options.mjs";

it("bundles a sandbox-compatible wrapper limited to the exact top-level Markdown editor", async () => {
	const result = await build({ ...markdownPreloadBuildOptions, write: false, sourcemap: false });
	const initialize = (href, subframe = false) => {
		const exposed = new Map();
		const ipc = { invoke: vi.fn(), sendSync: vi.fn(() => true), on: vi.fn(), removeListener: vi.fn() };
		const window = { location: { href } };
		window.top = subframe ? {} : window;
		runInNewContext(result.outputFiles[0].text, {
			window,
			require: (name) => {
				expect(name).toBe("electron");
				return { contextBridge: { exposeInMainWorld: (key, value) => exposed.set(key, value) }, ipcRenderer: ipc };
			},
		});
		return { exposed, ipc };
	};
	expect(initialize("app://quarterdeck/index.html").exposed.size).toBe(0);
	expect(initialize(`${MARKDOWN_DOCUMENT_URL}#other`).exposed.size).toBe(0);
	expect(initialize(MARKDOWN_DOCUMENT_URL, true).exposed.size).toBe(0);
	const { exposed, ipc } = initialize(MARKDOWN_DOCUMENT_URL);
	expect([...exposed.keys()]).toEqual(["quarterdeckMarkdownDocument"]);
	const bridge = exposed.get("quarterdeckMarkdownDocument");
	expect(Object.keys(bridge).sort()).toEqual(["load", "onCommand", "reload", "save", "setDirty"]);
	bridge.load();
	bridge.save("draft", true);
	bridge.reload();
	expect(ipc.invoke.mock.calls).toEqual([[channels.load], [channels.save, "draft", true], [channels.reload]]);
	expect(bridge.setDirty(true)).toBe(true);
	expect(ipc.sendSync).toHaveBeenCalledWith(channels.dirty, true);
	const listener = vi.fn();
	const remove = bridge.onCommand(listener);
	const [channel, receive] = ipc.on.mock.calls[0];
	expect(channel).toBe(channels.command);
	receive({ sender: "Do not expose raw Electron events" }, { kind: "save-as" });
	expect(listener).toHaveBeenCalledExactlyOnceWith({ kind: "save-as" });
	remove();
	expect(ipc.removeListener).toHaveBeenCalledExactlyOnceWith(channels.command, receive);
});
