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

// Project the text's top-left corner onto the 112° gradient. Tint and rise
// both decrease to the right and down, so this is the brightest point under it.
function washAt(
	fill: RGB,
	rise: RGB,
	tint: RGB,
	start: number,
	end: number,
	x: number,
	y: number,
	width: number,
	height: number,
): RGB {
	const slope = Math.tan((22 * Math.PI) / 180);
	const position = (x + y * slope) / (width + height * slope);
	const middle = mix(tint, fill, end);
	return position < 0.67
		? mix(middle, mix(tint, rise, start), (100 * position) / 0.67)
		: mix(fill, middle, (100 * (position - 0.67)) / 0.33);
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
		expect(style.getPropertyValue("--font-sans")).toMatch(/^system-ui,.*"Inter Variable",\s*sans-serif$/);
		const tokens = Array.from(style).filter((name) => name.startsWith("--qd-"));
		expect(Object.fromEntries(tokens.map((name) => [name.slice(5), style.getPropertyValue(name)]))).toMatchObject({
			"weight-ui": "400",
			"weight-card-title": "350",
			"weight-dialog-display": "400",
			"weight-emphasis": "500",
			"weight-strong": "600",
			"card-height": "78px",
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
			"field-height": "40px",
			"field-radius": "10px",
			"field-size": "14px",
			"setting-label-size": "14px",
		});
	});

	it("keeps the sidebar's short fade separate from the Board and phone wash", () => {
		for (const [attribute, value] of [
			["data-task-card-style", "wash"],
			["data-sidebar-card-style", "corner-cap"],
			["class", "phone-task-card"],
		] as const) {
			const card = document.createElement("div");
			card.setAttribute(attribute, value);
			document.body.append(card);
			const face = getComputedStyle(card);
			card.remove();
			expect(face.getPropertyValue("--task-card-wash-start")).toBe("19%");
			if (attribute === "data-sidebar-card-style") {
				expect(face.getPropertyValue("--task-card-face").replace(/,\s*/g, ", ")).toBe(
					"linear-gradient(116deg, color-mix(in srgb, var(--task-card-wash) var(--task-card-wash-start), var(--task-card-fill)), var(--task-card-fill) 75%)",
				);
				continue;
			}
			expect(face.getPropertyValue("--task-card-wash-end")).toBe("7%");
			expect(face.getPropertyValue("--task-card-rise")).toBe("var(--task-card-fill)");
			expect(face.getPropertyValue("--task-card-face").replace(/,\s*/g, ", ")).toBe(
				"linear-gradient(112deg, color-mix(in srgb, var(--task-card-wash) var(--task-card-wash-start), var(--task-card-rise)), " +
					"color-mix(in srgb, var(--task-card-wash) var(--task-card-wash-end), var(--task-card-fill)) 67%, var(--task-card-fill))",
			);
		}
	});

	it("paints the modeled edge behind text on brighter Board finishes", () => {
		const finishes = readFileSync("src/styles/task-card-finishes.css", "utf8");
		expect(finishes).toContain("paint-order: stroke fill;");
		expect(finishes).toContain("-webkit-text-stroke: var(--task-card-text-edge, 2px rgb(0 0 0 / 12%))");
		expect(finishes).toContain("--task-card-text-edge: 2px rgb(0 0 0 / 27%)");
		expect(finishes).toContain("-webkit-text-stroke: 1px rgb(0 0 0 / var(--task-card-preview-edge, 40%))");
		expect(finishes).toContain("--task-card-preview-edge: 50%");
	});

	it.each(APP_THEMES)("keeps $label ordinary text and active rows readable", ({ id }) => {
		document.documentElement.dataset.theme = id;
		const color = palette(getComputedStyle(document.documentElement));
		const accent = color("accent");
		const selection = mix(accent, color("surface-0"), 32);
		expect((luminance(color("text-primary")) + 0.05) / (luminance(selection) + 0.05)).toBeGreaterThanOrEqual(4.5);
		for (const surface of ["surface-1", "search-panel"]) {
			const active = mix(accent, color(surface), 10);
			expect((luminance(color("readable-gray")) + 0.05) / (luminance(active) + 0.05)).toBeGreaterThanOrEqual(4.5);
		}
	});

	it.each(APP_THEMES)("models $label text on raised, hover and tinted card surfaces", ({ id }) => {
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
		const context = color("text-context");
		if (id === "mobile") expect(context).toEqual(rgb("#C7D3DF"));
		expect(luminance(context)).toBeGreaterThan(luminance(color("muted-label")));
		expect(luminance(context)).toBeLessThan(luminance(primary));
		for (const surface of ["surface-0", "surface-1", "surface-2", "surface-3"]) {
			const background = luminance(color(surface));
			expect(contrast(color("readable-gray"), background)).toBeGreaterThanOrEqual(5);
			expect(contrast(color("muted-label"), background)).toBeGreaterThanOrEqual(4.5);
		}
		const tints = TASK_CARD_COLORS.map((_, i) => rgb(resolveTaskCardColor("task", i)));
		const details = color("card-details");
		const prompt = color("card-prompt");
		expect(prompt).toEqual(id === "quarterdeck" || id === "slate" ? mix(secondary, primary, 85) : secondary);
		expect(luminance(prompt)).toBeLessThan(luminance(details));
		expect(luminance(details)).toBeLessThan(luminance(primary));
		const board = color("card");
		const compact = color("sidebar-card");
		// The sidebar uses an OKLab underlay, not this sRGB wash model.
		const reply = color("readable-gray");
		expect(luminance(reply)).toBeLessThan(luminance(primary));
		const inks = { primary, prompt, reply, details };
		const phone = [[12, 30, 768, 78, "details"]] as const;
		const rich = [
			[14, 12, 448, 336, "primary"], // title
			[14, 42, 448, 336, "prompt"],
			[14, 42, 448, 336, "reply"],
			[14, 308, 448, 336, "details"], // project, branch and Shared
		] as const;
		function checkWash(
			label: string,
			samples: typeof phone | typeof rich,
			fill: RGB,
			first: number,
			last: number,
			edgeOpacity = 0,
			rise = fill,
			previewEdge = 40,
		) {
			for (const [x, y, width, height, role] of samples) {
				// Model the edge color only. Fractional coverage and the unassisted face have lower contrast.
				const edge = role === "prompt" || role === "reply" ? previewEdge : edgeOpacity;
				const brightest = Math.max(
					...tints.map((tint) => {
						const face = washAt(fill, rise, tint, first, last, x, y, width, height);
						return luminance(mix([0, 0, 0], face, edge));
					}),
				);
				expect(contrast(inks[role], brightest), `${id} ${label} ${role} at ${x},${y}`).toBeGreaterThanOrEqual(4.5);
			}
		}
		checkWash("phone", phone, compact, 19, 7);
		checkWash("phone hover", phone, mix(compact, color("surface-3"), 87), 21, 8);
		checkWash("Board", rich, board, 19, 7);
		checkWash("Wash hover", rich, mix(board, color("surface-3"), 87), 21, 8);
		const hovered = mix(board, color("surface-3"), 72);
		checkWash("Dock/selected Wash hover edge", rich, hovered, 24, 10, 12);
		checkWash("Cast edge", rich, board, 19, 7, 27, mix(board, primary, 87), 50);
		checkWash("Cast hover edge", rich, hovered, 24, 10, 27, mix(hovered, primary, 87), 50);
	});
});
