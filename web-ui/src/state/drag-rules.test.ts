// @vitest-environment node

import { describe, expect, it } from "vitest";
import { isAllowedCrossColumnCardMove, isCardDropDisabled } from "@/state/drag-rules";

describe("card drop rules", () => {
	it.each([
		["review", "in_progress", false],
		["in_progress", "review", false],
		["review", "trash", true],
		["in_progress", "trash", true],
		["trash", "review", true],
		["trash", "in_progress", false],
	] as const)("from %s to %s is allowed: %s", (from, to, allowed) => {
		expect(isAllowedCrossColumnCardMove(from, to)).toBe(allowed);
		expect(isCardDropDisabled(to, from)).toBe(!allowed);
	});

	it("allows ordinary reordering except in Trash, which is chronological", () => {
		expect(isCardDropDisabled("review", "review")).toBe(false);
		expect(isCardDropDisabled("in_progress", "in_progress")).toBe(false);
		expect(isCardDropDisabled("trash", "trash")).toBe(true);
		expect(isCardDropDisabled("trash", null)).toBe(false);
	});
});
