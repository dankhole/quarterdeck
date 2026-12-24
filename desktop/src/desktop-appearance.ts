import { randomUUID } from "node:crypto";
import { closeSync, fstatSync, openSync, readSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { IpcMain } from "electron";
import { z } from "zod";
import { DESKTOP_CLASSIC_STYLE_CHANNEL } from "./desktop-ipc-channels.js";
import { type ApprovedRenderer, isApprovedDocumentSender } from "./renderer-admission.js";
import type { DesktopRendererRegistry } from "./renderer-registry.js";
import { isProductPage } from "./security-policy.js";

const requestSchema = z.strictObject({
	documentId: z.string().min(1).max(128),
	runtimeGeneration: z.string().min(1).max(128),
	classicStyle: z.boolean(),
});

function readClassicStyle(path: string): boolean {
	const expected = "classic\n";
	try {
		const fd = openSync(path, "r");
		try {
			const info = fstatSync(fd);
			if (!info.isFile() || info.size !== expected.length) return false;
			const bytes = Buffer.alloc(expected.length);
			return readSync(fd, bytes) === bytes.length && bytes.toString() === expected;
		} finally {
			closeSync(fd);
		}
	} catch {
		return false;
	}
}

interface DesktopAppearanceOptions {
	ipc: Pick<IpcMain, "handle" | "removeHandler">;
	userDataPath: string;
	registry: DesktopRendererRegistry;
	getGeneration: () => string | null;
}

/** Owns one profile-local preference shared by the native window and its admitted renderers. */
export function installDesktopAppearance({ ipc, userDataPath, registry, getGeneration }: DesktopAppearanceOptions) {
	const path = join(userDataPath, "ui-style");
	let classicStyle = readClassicStyle(path);
	ipc.handle(DESKTOP_CLASSIC_STYLE_CHANNEL, (event, payload: unknown): boolean => {
		const request = requestSchema.safeParse(payload);
		const main = registry.get();
		const generation = getGeneration();
		if (
			!request.success ||
			!isApprovedDocumentSender(event, main, generation) ||
			request.data.documentId !== main?.documentId ||
			request.data.runtimeGeneration !== generation
		)
			return false;
		const next = request.data.classicStyle;
		if (next === classicStyle) return true;

		const temporary = `${path}.${randomUUID()}.tmp`;
		try {
			writeFileSync(temporary, next ? "classic\n" : "default\n", { flag: "wx", mode: 0o600 });
			renameSync(temporary, path);
		} catch {
			try {
				rmSync(temporary, { force: true });
			} catch {
				// A failed write leaves the currently applied preference unchanged.
			}
			return false;
		}
		classicStyle = next;
		for (const renderer of registry.list()) notifyRenderer(renderer, generation, next);
		return true;
	});
	return {
		getClassicStyle: () => classicStyle,
		dispose: () => ipc.removeHandler(DESKTOP_CLASSIC_STYLE_CHANNEL),
	};
}

function notifyRenderer(renderer: ApprovedRenderer, generation: string | null, classicStyle: boolean): void {
	if (!renderer.documentId || renderer.generation !== generation || renderer.contents.isDestroyed()) return;
	try {
		const frame = renderer.contents.mainFrame;
		if (isProductPage(frame.url)) {
			frame.send(DESKTOP_CLASSIC_STYLE_CHANNEL, { documentId: renderer.documentId, classicStyle });
		}
	} catch {
		// The document may have closed. Its next bootstrap receives the saved preference.
	}
}
