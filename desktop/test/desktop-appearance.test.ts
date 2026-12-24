import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IpcMainInvokeEvent, WebContents } from "electron";
import { afterEach, describe, expect, it, vi } from "vitest";
import { installDesktopAppearance } from "../src/desktop-appearance.js";
import { DESKTOP_CLASSIC_STYLE_CHANNEL } from "../src/desktop-ipc-channels.js";
import type { ApprovedRenderer } from "../src/renderer-admission.js";
import { DesktopRendererRegistry } from "../src/renderer-registry.js";

function makeRenderer(id: number, url: string) {
	const send = vi.fn();
	const contents = { id, isDestroyed: () => false, mainFrame: { url, send } } as unknown as WebContents;
	const renderer: ApprovedRenderer = { contents, generation: "generation", documentId: `document-${id}` };
	const event = { sender: contents, senderFrame: contents.mainFrame } as IpcMainInvokeEvent;
	return { renderer, send, event };
}

const paths: string[] = [];
afterEach(() => {
	for (const path of paths.splice(0)) rmSync(path, { force: true, recursive: true });
});

function fixture() {
	const userDataPath = mkdtempSync(join(tmpdir(), "qd-desktop-appearance-"));
	paths.push(userDataPath);
	const handlers = new Map<string, (event: IpcMainInvokeEvent, payload: unknown) => unknown>();
	const ipc = {
		handle: (channel, handler) => handlers.set(channel, handler),
		removeHandler: (channel) => handlers.delete(channel),
	} satisfies Parameters<typeof installDesktopAppearance>[0]["ipc"];
	const main = makeRenderer(1, "app://quarterdeck/");
	const compare = makeRenderer(2, "app://quarterdeck/compare");
	const registry = new DesktopRendererRegistry(() => main.renderer);
	registry.addCompare({ ...compare.renderer, role: "compare", documentUrl: "app://quarterdeck/compare" });
	const install = () => installDesktopAppearance({ ipc, userDataPath, registry, getGeneration: () => "generation" });
	const set = (payload: unknown, event = main.event) => handlers.get(DESKTOP_CLASSIC_STYLE_CHANNEL)?.(event, payload);
	const request = { classicStyle: true, documentId: "document-1", runtimeGeneration: "generation" };
	return { userDataPath, main, compare, install, set, request };
}

describe("desktop appearance preference", () => {
	it("defaults off, publishes only saved values to each document, and survives reinitialization in both directions", () => {
		const { install, set, request, main, compare } = fixture();
		const initial = install();
		expect(initial.getClassicStyle()).toBe(false);
		expect(set(request)).toBe(true);
		expect(initial.getClassicStyle()).toBe(true);
		expect(main.send).toHaveBeenCalledWith(DESKTOP_CLASSIC_STYLE_CHANNEL, {
			documentId: "document-1",
			classicStyle: true,
		});
		expect(compare.send).toHaveBeenCalledWith(DESKTOP_CLASSIC_STYLE_CHANNEL, {
			documentId: "document-2",
			classicStyle: true,
		});
		initial.dispose();
		expect(set(request)).toBeUndefined();
		const relaunched = install();
		expect(relaunched.getClassicStyle()).toBe(true);
		expect(set({ ...request, classicStyle: false })).toBe(true);
		relaunched.dispose();
		expect(install().getClassicStyle()).toBe(false);
	});

	it("rejects Compare, subframes, stale documents, inactive generations, and non-Boolean input", () => {
		const { install, set, request, main, compare, userDataPath } = fixture();
		expect(install().getClassicStyle()).toBe(false);
		expect(set({ ...request, documentId: "document-2" }, compare.event)).toBe(false);
		expect(set(request, { ...main.event, senderFrame: null })).toBe(false);
		expect(set({ ...request, documentId: "retired-document" })).toBe(false);
		expect(set({ ...request, runtimeGeneration: "old-runtime" })).toBe(false);
		expect(set({ ...request, classicStyle: "true" })).toBe(false);
		expect(set({ ...request, path: "not-a-renderer-option" })).toBe(false);
		expect(main.send).not.toHaveBeenCalled();
		expect(compare.send).not.toHaveBeenCalled();
		expect(readdirSync(userDataPath)).toEqual([]);
	});

	it("treats invalid preferences as off and does not announce a failed save", () => {
		const { install, set, request, main, userDataPath } = fixture();
		writeFileSync(join(userDataPath, "ui-style"), "invalid\n");
		const appearance = install();
		expect(appearance.getClassicStyle()).toBe(false);
		rmSync(userDataPath, { recursive: true });
		expect(set(request)).toBe(false);
		expect(appearance.getClassicStyle()).toBe(false);
		expect(main.send).not.toHaveBeenCalled();
	});
});
