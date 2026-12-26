import { readFileSync } from "node:fs";
import { resolveTaskCardColor, TASK_CARD_COLORS } from "@runtime-contract";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mobileThemeStyles } from "../../../src/companion/mobile-theme-styles";
import { APP_THEMES } from "./theme-catalog";

type RGB = [number, number, number];

function rgb(hex: string): RGB {
	if (!/^#[\da-f]{6}$/i.test(hex)) throw new Error(`Expected an RGB token, got ${hex}`);
	const channel = (start: number) => Number.parseInt(hex.slice(start, start + 2), 16);
	return [channel(1), channel(3), channel(5)];
}

function mix(a: RGB, b: RGB, percent: number): RGB {
	const channel = (i: 0 | 1 | 2) => (a[i] * percent + b[i] * (100 - percent)) / 100;
	return [channel(0), channel(1), channel(2)];
}

function luminance([r, g, b]: RGB): number {
	function linear(value: number) {
		const s = value / 255;
		return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
	}
	return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
}

// jsdom cascades custom properties but doesn't compute sRGB color-mix().
function palette(style: CSSStyleDeclaration) {
	function resolve(name: string, fallback = ""): string {
		return (style.getPropertyValue(name).trim() || fallback).replace(
			/var\((--[\w-]+)(?:,\s*([\d.]+%))?\)/g,
			(_, token, defaultValue) => resolve(token, defaultValue),
		);
	}
	return (role: string) => {
		const value = resolve(`--color-${role}`);
		const match = /^color-mix\(in srgb,\s*(#\w+) (\d+)%,\s*(#\w+)\)$/.exec(value);
		return match?.[1] && match[3] ? mix(rgb(match[1]), rgb(match[3]), Number(match[2])) : rgb(value);
	};
}

describe("shared desktop and phone tokens", () => {
	const sheet = document.createElement("style");
	beforeEach(() => {
		sheet.textContent = mobileThemeStyles(readFileSync("src/styles/theme.css", "utf8"));
		document.head.append(sheet);
	});
	afterEach(() => {
		sheet.remove();
		delete document.documentElement.dataset.theme;
	});

	it("keeps the shared typography and geometry available without a preset", () => {
		const style = getComputedStyle(document.documentElement);
		expect(style.getPropertyValue("--font-sans")).toMatch(/^"Segoe UI",\s*"Inter Variable",/);
		const tokens = Array.from(style).filter((name) => name.startsWith("--qd-"));
		expect(Object.fromEntries(tokens.map((name) => [name.slice(5), style.getPropertyValue(name)]))).toMatchObject({
			"weight-ui": "350",
			"weight-dialog-display": "300",
			"weight-emphasis": "500",
			"card-height": "87px",
			"card-padding": "12px",
			"card-radius": "7px",
			"compact-cut": "10px",
			"compact-cap-cut": "calc(var(--qd-compact-cut) - 2px)",
			"card-gap": "6px",
			"card-title-size": "15px",
			"card-detail-size": "12px",
			"signal-size": "10.5px",
			"signal-gap": "3.5px",
			"signal-inset": "5px",
			"field-height": "46px",
			"field-radius": "12px",
			"field-size": "16px",
			"setting-label-size": "14px",
		});
	});

	it.each(APP_THEMES)("checks $label text on raised, hover and tinted card surfaces", ({ id }) => {
		document.documentElement.dataset.theme = id;
		const color = palette(getComputedStyle(document.documentElement));
		const primary = color("text-primary");
		expect(color("text-emphasis")).toEqual(mix(primary, rgb("#FFFFFF"), 52));
		const secondary = color("text-secondary");
		const hover = luminance(color("surface-3"));
		const contrast = (ink: RGB, background: number) => (luminance(ink) + 0.05) / (background + 0.05);
		const steps = Array.from({ length: 21 }, (_, i) => mix(secondary, primary, 100 - i * 5));
		expect(color("readable-gray")).toEqual(steps.find((ink) => contrast(ink, hover) >= 5));
		expect(color("muted-label")).toEqual(
			id === "quarterdeck" || id === "mobile" ? rgb("#A7B4C6") : steps.find((ink) => contrast(ink, hover) >= 4.5),
		);
		for (const surface of ["surface-0", "surface-1", "surface-2", "surface-3"]) {
			const background = luminance(color(surface));
			expect(contrast(color("readable-gray"), background)).toBeGreaterThanOrEqual(5);
			expect(contrast(color("muted-label"), background)).toBeGreaterThanOrEqual(4.5);
		}
		// The phone and compact cards start their gradient at 19% task tint.
		const base = color("sidebar-card");
		const brightest = Math.max(
			...TASK_CARD_COLORS.map((_, i) => luminance(mix(rgb(resolveTaskCardColor("task", i)), base, 19))),
		);
		expect(contrast(color("card-details"), brightest)).toBeGreaterThanOrEqual(5);
	});
});
