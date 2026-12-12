import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Locator, Page } from "playwright-core";
import { APP_THEMES, type AppThemeId } from "../../web-ui/src/theme/theme-catalog";
import { openDesktopCompareReview, popOutDesktopCompare, stageDesktopCompareChange } from "./desktop-compare-window";
import { type DesktopLabDriver, withDesktopDeadline } from "./desktop-driver";
import type { DesktopMenuEvaluationModule } from "./desktop-evaluation-types";
import { openDesktopPrimaryProject } from "./desktop-renderer-recovery";
import { desktopSettingsButton, openDesktopSettings } from "./desktop-settings";
import { writeJsonAtomic } from "./paths";

const initialTheme = "quarterdeck" satisfies AppThemeId;
const persistenceTheme = "blue-gray" satisfies AppThemeId;
// Apply the text contrast gate to the new presets, not the legacy palettes.
const contrastThemes: ReadonlySet<AppThemeId> = new Set(["catppuccin-mocha", "gruvbox-dark"]);
const minimumTextContrast = 4.5;
const fixtureFile = "example.ts";
const searchQuery = "greeting";

function themeChoice(settings: Locator, theme: (typeof APP_THEMES)[number]) {
	return settings
		.getByRole("group", { name: "Theme", exact: true })
		.getByRole("radio", { name: theme.label, exact: true });
}

async function openAppearance(page: Page, narrow = false) {
	if (narrow && !(await desktopSettingsButton(page).isVisible())) {
		await page.getByRole("button", { name: "More toolbar actions", exact: true }).click();
	}
	const settings = await openDesktopSettings(page);
	if (narrow) {
		await settings
			.getByRole("combobox", { name: "Settings category", exact: true })
			.selectOption({ label: "Appearance" });
	} else {
		await settings.getByRole("button", { name: "Appearance", exact: true }).click();
	}
	const group = settings.getByRole("group", { name: "Theme", exact: true });
	await group.waitFor({ state: "visible" });
	assert.equal(await group.getByRole("radio").count(), APP_THEMES.length, "Appearance must match the theme catalog.");
	return settings;
}

async function closeAppearance(settings: Locator) {
	await settings.getByRole("button", { name: "Close dialog", exact: true }).click();
	await settings.waitFor({ state: "hidden" });
}

function waitForTheme(page: Page, theme: AppThemeId) {
	return page.locator(`html[data-theme="${theme}"]`).waitFor({ state: "attached", timeout: 10_000 });
}

async function readThemeColor(element: Locator, property: "background-color" | "outline-color", token: string) {
	const { actual, expected } = await element.evaluate(
		(node, { property, token }) => {
			const doc = node.ownerDocument;
			const view = doc.defaultView;
			const canvas = doc.createElement("canvas").getContext("2d");
			if (!view || !canvas) throw new Error("Cannot normalize computed colors in this document.");
			canvas.fillStyle = "transparent";
			canvas.fillStyle = view.getComputedStyle(doc.documentElement).getPropertyValue(token).trim();
			const expected = canvas.fillStyle;
			canvas.fillStyle = "transparent";
			canvas.fillStyle = view.getComputedStyle(node).getPropertyValue(property);
			return { expected, actual: canvas.fillStyle };
		},
		{ property, token },
	);
	assert.notEqual(expected, "rgba(0, 0, 0, 0)", `${token} must resolve to an opaque theme color.`);
	assert.equal(actual, expected, `${property} must paint from ${token}.`);
	return actual;
}

async function readMainSurface(page: Page, theme: AppThemeId) {
	await waitForTheme(page, theme);
	return readThemeColor(page.locator("body"), "background-color", "--color-surface-0");
}

async function readCompareSurface(viewer: Page, theme: AppThemeId) {
	await waitForTheme(viewer, theme);
	return readThemeColor(
		viewer.getByRole("main", { name: "Standalone Compare", exact: true }),
		"background-color",
		"--color-surface-0",
	);
}

async function readAppearance(page: Page, settings: Locator, theme: AppThemeId) {
	const selected = APP_THEMES.find(({ id }) => id === theme);
	assert(selected, `Missing ${theme} in the theme catalog.`);
	for (const entry of APP_THEMES) {
		assert.equal(await themeChoice(settings, entry).isChecked(), entry.id === theme, `${entry.label} checked state`);
	}
	const choice = themeChoice(settings, selected);
	// Programmatic focus alone need not display a keyboard focus indicator.
	await choice.focus();
	await page.keyboard.press("Tab");
	await page.keyboard.press("Shift+Tab");
	const focus = await choice.evaluate((node) => {
		const style = node.ownerDocument.defaultView?.getComputedStyle(node);
		return { visible: node.matches(":focus-visible"), width: style?.outlineWidth, style: style?.outlineStyle };
	});
	assert(
		focus.visible && focus.style === "solid" && Number.parseFloat(focus.width ?? "0") >= 2,
		`Expected a visible keyboard outline on the ${selected.label} choice.`,
	);
	return {
		main: await readMainSurface(page, theme),
		settings: await readThemeColor(settings, "background-color", "--color-surface-1"),
		focus: await readThemeColor(choice, "outline-color", "--color-border-focus"),
	};
}

async function readTextContrast(element: Locator) {
	const { foreground, background } = await element.evaluate(
		(node) => {
			const view = node.ownerDocument.defaultView;
			const canvas = node.ownerDocument.createElement("canvas");
			canvas.width = 1;
			canvas.height = 1;
			const pixel = canvas.getContext("2d", { willReadFrequently: true });
			if (!view || !pixel) throw new Error("Cannot composite computed theme colors.");
			const layers: string[] = [];
			for (let ancestor: typeof node | null = node; ancestor; ancestor = ancestor.parentElement) {
				layers.push(view.getComputedStyle(ancestor).backgroundColor);
			}
			// Composite alpha colors (notably diff row tints) onto the actual ancestor backgrounds.
			for (const layer of layers.reverse()) {
				pixel.fillStyle = layer;
				pixel.fillRect(0, 0, 1, 1);
			}
			const [r, g, b, a] = pixel.getImageData(0, 0, 1, 1).data;
			if (a !== 255) throw new Error("Contrast sample must have an opaque backdrop.");
			pixel.fillStyle = view.getComputedStyle(node).color;
			pixel.fillRect(0, 0, 1, 1);
			const [red, green, blue] = pixel.getImageData(0, 0, 1, 1).data;
			return { foreground: [red, green, blue], background: [r, g, b] };
		},
		undefined,
		{ timeout: 10_000 },
	);
	const luminance = (rgb: number[]) => {
		const weights = [0.2126, 0.7152, 0.0722];
		return rgb.reduce((sum, channel, index) => {
			const sRgb = channel / 255;
			return sum + weights[index] * (sRgb <= 0.04045 ? sRgb / 12.92 : ((sRgb + 0.055) / 1.055) ** 2.4);
		}, 0);
	};
	const ink = luminance(foreground);
	const fill = luminance(background);
	return { foreground, background, ratio: (Math.max(ink, fill) + 0.05) / (Math.min(ink, fill) + 0.05) };
}

async function readSettingsButtonContrast(settings: Locator) {
	const branches = settings.getByRole("button", { name: "Git branches", exact: true });
	await branches.click();
	// Enable the real primary button with a reversible form edit. Never save it.
	const toggle = settings.getByRole("switch", { name: "Group branches by folder", exact: true });
	await toggle.click();
	try {
		const save = settings.getByRole("button", { name: "Save changes", exact: true });
		assert(await save.isEnabled(), "Expected an enabled Settings Save changes button for the contrast check.");
		const rest = await readTextContrast(save);
		await save.hover();
		return { primaryButton: rest, primaryButtonHover: await readTextContrast(save) };
	} finally {
		await toggle.click();
	}
}

async function readSearchContrast(page: Page, driver: DesktopLabDriver) {
	// Native menus, not renderer hotkeys, own this command in packaged Electron.
	await withDesktopDeadline(
		driver.app.evaluate(({ Menu }: DesktopMenuEvaluationModule) => {
			const item = Menu.getApplicationMenu()?.getMenuItemById("desktop.textSearch");
			if (!item?.enabled) throw new Error("Search Text menu command is not available in the main window.");
			item.click(item, undefined, { triggeredByAccelerator: false });
		}),
		"Open Search Text",
		5_000,
	);
	const input = page.getByPlaceholder("Search text in files...", { exact: true });
	await input.fill(searchQuery);
	await input.press("Enter");
	const match = page.locator("mark").filter({ hasText: searchQuery });
	await match.waitFor({ state: "visible" });
	await input.press("ArrowDown");
	const selected = page.locator(".kb-search-result-selected").filter({ has: match });
	const samples = {
		selectedSearchResult: await readTextContrast(selected.locator(".text-search-text-detail")),
		searchMatch: await readTextContrast(selected.locator("mark")),
	};
	await input.press("Escape");
	await input.waitFor({ state: "hidden" });
	return samples;
}

async function readCompareContrast(viewer: Page, marker: string) {
	const diff = viewer.getByRole("region", { name: "File diff", exact: true });
	const added = diff.locator(".kb-diff-row-added").filter({ hasText: marker });
	const removed = diff.locator(".kb-diff-row-removed").filter({ hasText: "Hello, " });
	return {
		selectedCompareFile: await readTextContrast(viewer.locator("#review-file-tree .kb-file-tree-row-selected")),
		addedDiffText: await readTextContrast(added.getByText(marker, { exact: false })),
		removedDiffText: await readTextContrast(removed.getByText("Hello,", { exact: false })),
		addedDiffLineNumber: await readTextContrast(added.locator(".kb-diff-line-number-text")),
	};
}

function cssViewport(page: Page) {
	return page.evaluate(() => ({
		width: Reflect.get(globalThis, "innerWidth") as number,
		height: Reflect.get(globalThis, "innerHeight") as number,
	}));
}

async function captureAppearance(page: Page, artifactDir: string, file: string) {
	const viewport = await cssViewport(page);
	const png = await page.screenshot({
		path: join(artifactDir, file),
		animations: "disabled",
		scale: "css",
		timeout: 10_000,
	});
	// Playwright returns a PNG; its IHDR dimensions prove the capture wasn't a scaled native frame.
	assert.deepEqual({ width: png.readUInt32BE(16), height: png.readUInt32BE(20) }, viewport, file);
	return { file, viewport };
}

/** A CSS viewport below Electron's native minimum size, without showing or resizing the window. */
async function captureNarrowAppearance(
	page: Page,
	artifactDir: string,
	expected: Awaited<ReturnType<typeof readAppearance>>,
) {
	const desktopViewport = await cssViewport(page);
	const client = await page.context().newCDPSession(page);
	const viewport = { width: 390, height: 844 };
	let screenshot: Awaited<ReturnType<typeof captureAppearance>>;
	try {
		await withDesktopDeadline(
			client.send("Emulation.setDeviceMetricsOverride", { ...viewport, deviceScaleFactor: 1, mobile: false }),
			"Set narrow appearance viewport",
			5_000,
		);
		await page.waitForFunction(
			({ width, height }) =>
				Reflect.get(globalThis, "innerWidth") === width && Reflect.get(globalThis, "innerHeight") === height,
			viewport,
			{ timeout: 5_000, polling: 100 },
		);
		const settings = await openAppearance(page, true);
		assert.deepEqual(
			await readAppearance(page, settings, persistenceTheme),
			expected,
			"Narrow layout changed the palette.",
		);
		for (const item of [settings, ...APP_THEMES.map((theme) => themeChoice(settings, theme).locator(".."))]) {
			const box = await item.boundingBox();
			assert(
				box &&
					box.x >= 0 &&
					box.y >= 0 &&
					box.x + box.width <= viewport.width &&
					box.y + box.height <= viewport.height,
				"The narrow Appearance dialog or a theme choice is clipped by the viewport.",
			);
		}
		screenshot = await captureAppearance(page, artifactDir, `appearance-${persistenceTheme}-narrow.png`);
		assert.deepEqual(screenshot.viewport, viewport);
		await closeAppearance(settings);
	} finally {
		try {
			await withDesktopDeadline(
				client.send("Emulation.clearDeviceMetricsOverride"),
				"Restore appearance viewport",
				5_000,
			);
		} finally {
			await client.detach();
		}
	}
	assert.deepEqual(await cssViewport(page), desktopViewport, "Appearance did not restore the desktop CSS viewport.");
	return screenshot;
}

async function stageAppearanceDiff(driver: DesktopLabDriver): Promise<string> {
	const marker = await stageDesktopCompareChange(driver);
	// The shared Compare proof appends a line. Replace the fixture greeting as well to render a removal.
	const path = join(driver.fixture.config.projectPath, fixtureFile);
	const content = await readFile(path, "utf8");
	const replacement = content.replace('"Hello, "', '"Hi, "');
	assert.notEqual(replacement, content, "Appearance requires the seeded greeting line.");
	await writeFile(path, replacement, "utf8");
	return marker;
}

/** Hidden packaged renderer proof; no provider, native window activation, or recovery. */
export async function exerciseDesktopAppearance(
	page: Page,
	driver: DesktopLabDriver,
	reloadMainWindow: () => Promise<void>,
): Promise<void> {
	const { artifactDir } = driver.fixture.manifest;
	const initialMain = await readMainSurface(page, initialTheme);
	const marker = await stageAppearanceDiff(driver);
	const openCompare = async () => {
		await openDesktopCompareReview(page, "compare", marker);
		return popOutDesktopCompare(page, driver, "compare");
	};
	const waitForDiff = (viewer: Page) =>
		viewer.getByText(marker, { exact: false }).first().waitFor({ state: "visible", timeout: 20_000 });
	let viewer = await openCompare();
	try {
		await waitForDiff(viewer);
		const originalCompareUrl = viewer.url();
		const originalCompareDocument = await viewer.evaluate(() => performance.timeOrigin);
		await viewer
			.locator("#review-file-tree")
			.getByRole("button", { name: /^example\.ts\b/ })
			.click({ timeout: 10_000 });
		const defaultChoice = APP_THEMES.find(({ id }) => id === initialTheme);
		const reloadChoice = APP_THEMES.find(({ id }) => id === persistenceTheme);
		assert(defaultChoice && reloadChoice, "Missing the default or reload theme.");
		let settings = await openAppearance(page);
		const original = await readAppearance(page, settings, initialTheme);
		assert.equal(original.main, initialMain);
		assert.equal(await readCompareSurface(viewer, initialTheme), initialMain);
		const desktopScreenshot = await captureAppearance(page, artifactDir, `appearance-${initialTheme}-desktop.png`);
		assert(desktopScreenshot.viewport.width >= 760, "Expected the regular desktop viewport.");
		const screenshots = [desktopScreenshot];
		const palettes = new Map<AppThemeId, typeof original>([[initialTheme, original]]);
		const contrast = new Map<AppThemeId, Record<string, Awaited<ReturnType<typeof readTextContrast>>>>();
		const alternateThemes = APP_THEMES.filter(({ id }) => id !== initialTheme && id !== persistenceTheme);
		for (const theme of [...alternateThemes, reloadChoice]) {
			await themeChoice(settings, theme).check();
			const colors = await readAppearance(page, settings, theme.id);
			for (const [id, previous] of palettes) {
				assert.notEqual(colors.main, previous.main, `${theme.label} must paint differently from ${id}.`);
			}
			for (const token of ["settings", "focus"] as const) {
				assert.notEqual(colors[token], original[token], `${theme.label} must change ${token}.`);
			}
			assert.equal(await readCompareSurface(viewer, theme.id), colors.main);
			assert.equal(viewer.url(), originalCompareUrl);
			assert.equal(
				await viewer.evaluate(() => performance.timeOrigin),
				originalCompareDocument,
				"Compare must update in place.",
			);
			palettes.set(theme.id, colors);
			screenshots.push(await captureAppearance(page, artifactDir, `appearance-${theme.id}-desktop.png`));
			screenshots.push(await captureAppearance(viewer, artifactDir, `appearance-${theme.id}-compare.png`));
			const button = contrastThemes.has(theme.id) ? await readSettingsButtonContrast(settings) : null;
			await closeAppearance(settings);
			assert.equal(await readMainSurface(page, theme.id), colors.main, "Closing Settings reverted the palette.");
			if (button) {
				contrast.set(theme.id, {
					...button,
					...(await readCompareContrast(viewer, marker)),
					...(await readSearchContrast(page, driver)),
				});
				await writeJsonAtomic(join(artifactDir, "appearance-contrast.json"), {
					minimumTextContrast,
					palettes: Object.fromEntries(contrast),
				});
			}
			if (theme.id !== persistenceTheme) settings = await openAppearance(page);
		}
		for (const theme of contrastThemes) {
			const samples = contrast.get(theme);
			assert(samples, `Missing contrast samples for ${theme}.`);
			for (const [pair, { ratio }] of Object.entries(samples)) {
				assert(
					ratio >= minimumTextContrast,
					`${theme} ${pair}: ${ratio.toFixed(2)}:1, need ${minimumTextContrast}:1.`,
				);
			}
		}

		const persisted = palettes.get(persistenceTheme);
		assert(persisted);
		await Promise.all([page.waitForEvent("domcontentloaded", { timeout: 25_000 }), reloadMainWindow()]);
		await openDesktopPrimaryProject(page);
		assert.equal(
			await readMainSurface(page, persistenceTheme),
			persisted.main,
			"The reloaded main document lost the palette.",
		);
		if (!viewer.isClosed()) await withDesktopDeadline(viewer.close(), "Close Compare before reopening", 5_000);
		viewer = await openCompare();
		await waitForDiff(viewer);
		assert.equal(
			await readCompareSurface(viewer, persistenceTheme),
			persisted.main,
			"Reopening Compare lost the palette.",
		);

		screenshots.push(await captureNarrowAppearance(page, artifactDir, persisted));
		const finalSettings = await openAppearance(page);
		await themeChoice(finalSettings, defaultChoice).check();
		assert.deepEqual(await readAppearance(page, finalSettings, initialTheme), original);
		assert.equal(await readCompareSurface(viewer, initialTheme), original.main);
		await closeAppearance(finalSettings);
		assert.equal(await readMainSurface(page, initialTheme), original.main);

		await writeJsonAtomic(join(artifactDir, "appearance-proof.json"), {
			palettes: Object.fromEntries(palettes),
			contrastFile: "appearance-contrast.json",
			compareUpdatedInPlace: true,
			keptOnSettingsClose: true,
			keptOnMainReload: true,
			keptOnCompareReopen: true,
			revertedInBothWindows: true,
			screenshots,
		});
	} finally {
		if (!viewer.isClosed()) {
			// Preserve the scenario failure, if any; the outer runner owns final Quit and process cleanup.
			await withDesktopDeadline(viewer.close(), "Close Appearance Compare viewer", 5_000).catch(() => undefined);
		}
	}
}
