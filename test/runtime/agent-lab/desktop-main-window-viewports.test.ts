import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Page } from "playwright-core";
import { describe, expect, it, vi } from "vitest";
import {
	captureDesktopCssScreenshot,
	type DesktopCssViewport,
	mainWindowViewports,
	readDesktopCssViewport,
	withDesktopCssViewport,
} from "../../../scripts/agent-lab/desktop-main-window-viewports";

function renderer() {
	const original = { width: 1180, height: 820 };
	let viewport = original;
	const send = vi.fn(async (method: string, metrics?: DesktopCssViewport) => {
		viewport =
			method === "Emulation.setDeviceMetricsOverride" && metrics
				? { width: metrics.width, height: metrics.height }
				: original;
	});
	const detach = vi.fn(async () => {});
	const newCDPSession = vi.fn(async () => ({ send, detach }));
	const waitForFunction = vi.fn(async (_predicate: unknown, expected: DesktopCssViewport) => {
		expect(viewport).toEqual(expected);
	});
	const screenshot = vi.fn(async () => pngSize(viewport.width, viewport.height));
	const page = {
		context: () => ({ newCDPSession }),
		evaluate: async () => viewport,
		waitForFunction,
		screenshot,
	} as unknown as Page;
	return { page, original, send, detach, newCDPSession, waitForFunction, screenshot };
}

function pngSize(width: number, height: number) {
	const png = Buffer.alloc(24);
	png.writeUInt32BE(width, 16);
	png.writeUInt32BE(height, 20);
	return png;
}

describe("main-window visual review", () => {
	it("captures the ordered design widths as CSS viewports and restores the native layout", async () => {
		const f = renderer();
		const dir = await mkdtemp(join(tmpdir(), "quarterdeck-viewport-test-"));
		try {
			const captures = await withDesktopCssViewport(f.page, async (size) => {
				const results = [];
				for (const [name, viewport] of Object.entries(mainWindowViewports)) {
					await size(viewport);
					const path = join(dir, `${name}.png`);
					const measured = await captureDesktopCssScreenshot(f.page, path, viewport);
					expect(await readFile(path)).toEqual(pngSize(viewport.width, viewport.height));
					results.push([name, measured]);
				}
				return results;
			});
			expect(captures).toEqual([
				["ideal", { width: 1920, height: 1080 }],
				["fullSupport", { width: 1440, height: 900 }],
				["minimum", { width: 1280, height: 720 }],
			]);
			expect(f.newCDPSession).toHaveBeenCalledExactlyOnceWith(f.page);
			expect(f.send.mock.calls).toEqual([
				...Object.values(mainWindowViewports).map((viewport) => [
					"Emulation.setDeviceMetricsOverride",
					{ ...viewport, deviceScaleFactor: 1, mobile: false },
				]),
				["Emulation.clearDeviceMetricsOverride"],
			]);
			expect(f.waitForFunction.mock.calls.map(([, viewport]) => viewport)).toEqual([
				...Object.values(mainWindowViewports),
				f.original,
			]);
			expect(f.detach).toHaveBeenCalledOnce();
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});

	it("does not capture if the measured CSS viewport does not match the preset", async () => {
		const f = renderer();
		await expect(captureDesktopCssScreenshot(f.page, "clamped.png", mainWindowViewports.ideal)).rejects.toThrow(
			"Unexpected CSS viewport",
		);
		expect(f.screenshot).not.toHaveBeenCalled();
	});

	it("does not write a clamped screenshot and still restores the layout after the failed capture", async () => {
		const f = renderer();
		const dir = await mkdtemp(join(tmpdir(), "quarterdeck-viewport-test-"));
		try {
			const path = join(dir, "clamped.png");
			f.screenshot.mockResolvedValueOnce(pngSize(f.original.width, f.original.height));
			await expect(
				withDesktopCssViewport(f.page, async (size) => {
					await size(mainWindowViewports.ideal);
					await captureDesktopCssScreenshot(f.page, path, mainWindowViewports.ideal);
				}),
			).rejects.toThrow("clamped.png");
			await expect(readFile(path)).rejects.toMatchObject({ code: "ENOENT" });
			expect(await readDesktopCssViewport(f.page)).toEqual(f.original);
			expect(f.send).toHaveBeenLastCalledWith("Emulation.clearDeviceMetricsOverride");
			expect(f.detach).toHaveBeenCalledOnce();
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});
});
