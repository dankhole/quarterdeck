import { describe, expect, it } from "vitest";
import {
	ALLOWED_TASK_CARD_COLOR_INDICES,
	allocateTaskColor,
	assignMissingTaskColors,
	NEW_TASK_CARD_COLOR_INDICES,
	resolveTaskCardColor,
	TASK_CARD_COLORS,
} from "../../src/core/task-card-colors";

const allowedIndices = new Set<number>(ALLOWED_TASK_CARD_COLOR_INDICES);
const allowedColors = new Set<string>(ALLOWED_TASK_CARD_COLOR_INDICES.map((index) => TASK_CARD_COLORS[index]));

// Convert linear sRGB to OKLab; atan2 of the two chromatic axes gives OKLCH hue.
function oklchHue(hex: string): number {
	const linear = (offset: number) => {
		const channel = Number.parseInt(hex.slice(offset, offset + 2), 16) / 255;
		return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
	};
	const r = linear(1);
	const g = linear(3);
	const b = linear(5);
	const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
	const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
	const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
	const a = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
	const blueYellow = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
	return ((Math.atan2(blueYellow, a) * 180) / Math.PI + 360) % 360;
}

describe("task card colors", () => {
	it("allows only teal, cyan, indigo, violet or neutral slate and does not allocate retired mauves", () => {
		for (const color of allowedColors) {
			// The appended slate is nearly neutral, so its hue angle carries no status meaning.
			if (color === "#ACB9C7") continue;
			const hue = oklchHue(color);
			expect((hue >= 170 && hue <= 225) || (hue >= 275 && hue <= 310), `${color}: ${hue}°`).toBe(true);
		}
		for (const index of NEW_TASK_CARD_COLOR_INDICES) expect(allowedIndices.has(index)).toBe(true);
		for (const index of [11, 12, 22, 23, 35]) expect(allowedIndices.has(index)).toBe(false);
	});
	it("remaps legacy tints deterministically without changing existing allowed colors", () => {
		expect(TASK_CARD_COLORS).toHaveLength(47);
		expect(TASK_CARD_COLORS[0]).toBe("#E8B4B8");
		expect(resolveTaskCardColor("legacy", 0)).toBe(TASK_CARD_COLORS[7]);
		expect(resolveTaskCardColor("legacy", 4)).toBe(TASK_CARD_COLORS[19]);
		expect(resolveTaskCardColor("retired", 11)).toBe(TASK_CARD_COLORS[10]);
		expect(resolveTaskCardColor("retired", 12)).toBe(TASK_CARD_COLORS[31]);
		expect(resolveTaskCardColor("retired", 22)).toBe(TASK_CARD_COLORS[31]);
		expect(resolveTaskCardColor("retired", 23)).toBe(TASK_CARD_COLORS[34]);
		expect(resolveTaskCardColor("retired", 35)).toBe(TASK_CARD_COLORS[34]);
		for (const [index, original] of TASK_CARD_COLORS.entries()) {
			const color = resolveTaskCardColor("task", index);
			expect(color).toBe(resolveTaskCardColor("another task", index));
			expect(allowedColors.has(color)).toBe(true);
			if (allowedIndices.has(index)) expect(color).toBe(original);
			else expect(color).not.toBe(original);
		}
		expect(allowedColors.has(resolveTaskCardColor("unassigned"))).toBe(true);
	});

	it("balances new allocations across saturated colours", () => {
		const first = NEW_TASK_CARD_COLOR_INDICES[0];
		const cards: { colorIndex: number }[] = [{ colorIndex: first }];
		const candidates = new Set<number>(NEW_TASK_CARD_COLOR_INDICES);
		const count = candidates.size;
		const firstPass = new Set([resolveTaskCardColor("seed", first)]);
		for (let index = 1; index < count * 2; index++) {
			const id = `task-${index}`;
			const colorIndex = allocateTaskColor(id, cards);
			expect(candidates.has(colorIndex)).toBe(true);
			cards.push({ colorIndex });
			if (index < count) firstPass.add(resolveTaskCardColor(id, colorIndex));
		}
		expect(firstPass.size).toBe(count);
		for (const color of firstPass) {
			expect(cards.filter(({ colorIndex }) => resolveTaskCardColor("task", colorIndex) === color)).toHaveLength(2);
		}
	});

	it("backfills missing indices independently of column order and preserves saved indices", () => {
		const cards: Array<{ id: string; createdAt: number; colorIndex?: number }> = [
			{ id: "a", createdAt: 1 },
			{ id: "b", createdAt: 2 },
			{ id: "saved", createdAt: 3, colorIndex: 4 },
		];
		const first = assignMissingTaskColors({ columns: [{ cards: structuredClone(cards) }] });
		const second = assignMissingTaskColors({ columns: [{ cards: structuredClone(cards).reverse() }] });
		expect(first.columns[0]?.cards).toEqual(second.columns[0]?.cards.reverse());
		expect(first.columns[0]?.cards[2]?.colorIndex).toBe(4);
		for (const card of first.columns[0]?.cards.slice(0, 2) ?? [])
			expect(allowedIndices.has(card.colorIndex ?? -1)).toBe(true);
		expect(assignMissingTaskColors(structuredClone(first))).toEqual(first);
	});
});
