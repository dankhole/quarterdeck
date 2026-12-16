import { describe, expect, it } from "vitest";
import { searchWorkspaceLabel } from "./search-scope";

const task = { id: "t1", title: "Update webhooks", useWorktree: true };

describe("searchWorkspaceLabel", () => {
	it("uses the active file scope instead of assuming the selected task owns the search", () => {
		expect(searchWorkspaceLabel({ taskId: null }, "Relay", task)).toBe("Relay / Project files");
		expect(searchWorkspaceLabel({ taskId: "t1", baseRef: "main" }, "Relay", task)).toBe(
			"Relay / Task: Update webhooks",
		);
		expect(searchWorkspaceLabel({ taskId: "t1" }, "Relay", { ...task, useWorktree: false })).toBe(
			"Relay / Shared checkout",
		);
		expect(searchWorkspaceLabel({ taskId: "other" }, "Relay", task)).toBe("Relay / Task workspace");
	});

	it("shows a browsed revision rather than the task's base ref", () => {
		expect(searchWorkspaceLabel({ taskId: "t1", baseRef: "main", ref: "release/v2" }, "Relay", task)).toBe(
			"Relay / Revision: release/v2",
		);
	});
});
