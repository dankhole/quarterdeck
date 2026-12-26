import { describe, expect, it, vi } from "vitest";
import { findDiffReadingRow } from "./diff-viewer-geometry";

function box(top: number, height: number): HTMLElement {
	const element = document.createElement("div");
	element.getBoundingClientRect = vi.fn(() => new DOMRect(0, top, 600, height));
	return element;
}

function line(side: "current" | "removed", top: number, height: number): HTMLElement {
	const element = box(top, height);
	element.dataset.diffSide = side;
	element.dataset.diffLine = "1";
	return element;
}

describe("reading-row geometry", () => {
	it("searches split grid boxes rather than assuming side-cell bottoms are ordered", () => {
		const section = box(0, 160);
		const wrapped = box(0, 100);
		const next = box(100, 20);
		wrapped.className = next.className = "kb-diff-split-grid-row";
		const oldSide = line("removed", 0, 100);
		const current = line("current", 0, 20);
		wrapped.append(oldSide, current);
		next.append(line("current", 100, 20));
		section.append(wrapped, next);

		expect(findDiffReadingRow(section, "split", 10)?.element).toBe(current);
		expect(findDiffReadingRow(section, "split", 50)?.element).toBe(oldSide);
	});

	it("prefers a current row at the same Y as zero-height removed markers without measuring each one", () => {
		const section = box(0, 80);
		const markers = Array.from({ length: 200 }, () => line("removed", 40, 0));
		const current = line("current", 40, 20);
		section.append(line("current", 0, 20), ...markers, current, line("current", 60, 20));

		expect(findDiffReadingRow(section, "resulting", 30)?.element).toBe(current);
		const reads = markers.reduce(
			(total, marker) => total + vi.mocked(marker.getBoundingClientRect).mock.calls.length,
			0,
		);
		expect(reads).toBeLessThan(20);
		current.remove();
		expect(findDiffReadingRow(section, "resulting", 30)?.element).toBe(markers[0]);
	});
});
