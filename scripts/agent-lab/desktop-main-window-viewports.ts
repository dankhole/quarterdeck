import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import type { Page } from "playwright-core";
import { withDesktopDeadline } from "./desktop-driver";

/** Ordered CSS review sizes, not native bounds or component breakpoints. See docs/conventions/ui-layout.md. */
export const mainWindowViewports = {
	ideal: { width: 1920, height: 1080 },
	fullSupport: { width: 1440, height: 900 },
	minimum: { width: 1280, height: 720 },
} as const;

export type DesktopCssViewport = Readonly<{ width: number; height: number }>;
type SetViewport = (viewport: DesktopCssViewport) => Promise<void>;

export function readDesktopCssViewport(page: Page): Promise<DesktopCssViewport> {
	return page.evaluate(() => ({
		width: Reflect.get(globalThis, "innerWidth") as number,
		height: Reflect.get(globalThis, "innerHeight") as number,
	}));
}

async function waitForViewport(page: Page, viewport: DesktopCssViewport): Promise<void> {
	await page.waitForFunction(
		({ width, height }) =>
			Reflect.get(globalThis, "innerWidth") === width && Reflect.get(globalThis, "innerHeight") === height,
		viewport,
		{ timeout: 5_000, polling: 100 },
	);
}

/** Verify CSS sizes independently of the host display, without changing native bounds or zoom. */
export async function withDesktopCssViewport<T>(page: Page, review: (setViewport: SetViewport) => Promise<T>) {
	const original = await readDesktopCssViewport(page);
	const cdp = await page.context().newCDPSession(page);
	try {
		return await review(async (viewport) => {
			await withDesktopDeadline(
				cdp.send("Emulation.setDeviceMetricsOverride", { ...viewport, deviceScaleFactor: 1, mobile: false }),
				`Set CSS viewport to ${viewport.width}x${viewport.height}`,
				5_000,
			);
			await waitForViewport(page, viewport);
		});
	} finally {
		try {
			await withDesktopDeadline(cdp.send("Emulation.clearDeviceMetricsOverride"), "Restore CSS viewport", 5_000);
			await waitForViewport(page, original);
		} finally {
			await cdp.detach();
		}
	}
}

export async function captureDesktopCssScreenshot(page: Page, path: string, expected?: DesktopCssViewport) {
	const viewport = await readDesktopCssViewport(page);
	if (expected) assert.deepEqual(viewport, expected, `Unexpected CSS viewport for ${path}`);
	const png = await page.screenshot({ animations: "disabled", scale: "css", timeout: 10_000 });
	// The PNG's IHDR proves this isn't just a clipped or resized native frame.
	assert.deepEqual({ width: png.readUInt32BE(16), height: png.readUInt32BE(20) }, viewport, path);
	await writeFile(path, png);
	return viewport;
}
