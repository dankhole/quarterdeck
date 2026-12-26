// @vitest-environment node

import { describe, expect, it } from "vitest";
import { sortColumnCards } from "@/state/sort-column-cards";
import type { BoardCard } from "@/types";

function task(id: string, overrides: Partial<BoardCard> = {}): BoardCard {
	return { id, title: null, prompt: id, baseRef: "main", createdAt: 1, updatedAt: 1, ...overrides };
}

describe("sortColumnCards", () => {
	it("preserves manual Review order regardless of pins or timestamps", () => {
		const cards = [
			task("draft", { updatedAt: 100 }),
			task("completed"),
			task("draft-pinned", { pinned: true }),
			task("completed-pinned", { pinned: true, updatedAt: 400 }),
			task("later", { updatedAt: 200 }),
		];
		expect(sortColumnCards(cards, "review")).toEqual(cards);
	});

	it.each(["in_progress", "trash"] as const)("orders %s by recency regardless of pins", (column) => {
		const older = task("older", { pinned: true });
		const newer = task("newer", { updatedAt: 2 });
		expect(sortColumnCards([older, newer], column)).toEqual([newer, older]);
	});
});
