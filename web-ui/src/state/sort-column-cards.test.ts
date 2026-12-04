// @vitest-environment node

import { describe, expect, it } from "vitest";
import { sortColumnCards } from "@/state/sort-column-cards";
import type { BoardCard } from "@/types";

function task(id: string, overrides: Partial<BoardCard> = {}): BoardCard {
	return { id, title: null, prompt: id, baseRef: "main", createdAt: 1, updatedAt: 1, ...overrides };
}

describe("sortColumnCards", () => {
	it("keeps pinned Review cards ahead, preserving manual order within each group", () => {
		const cards = [
			task("draft", { updatedAt: 100 }),
			task("completed"),
			task("draft-pinned", { pinned: true }),
			task("completed-pinned", { pinned: true, updatedAt: 400 }),
			task("later", { updatedAt: 200 }),
		];
		expect(sortColumnCards(cards, "review").map((card) => card.id)).toEqual([
			"draft-pinned",
			"completed-pinned",
			"draft",
			"completed",
			"later",
		]);
		expect(cards[0]?.id).toBe("draft");
	});
});
