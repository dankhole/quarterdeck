// @vitest-environment node
import { describe, expect, it } from "vitest";
import { splitFileNameForTruncation } from "./file-name-display";

describe("splitFileNameForTruncation", () => {
	it("keeps the last eight characters of a long filename", () => {
		expect(splitFileNameForTruncation("replay-pagination.ts")).toEqual({ head: "replay-pagin", tail: "ation.ts" });
	});

	it("does not split short names, or lose a long extension", () => {
		expect(splitFileNameForTruncation("index.ts")).toEqual({ head: "index.ts", tail: "" });
		expect(splitFileNameForTruncation("very-long-name.documentation")).toEqual({
			head: "very-long-name",
			tail: ".documentation",
		});
	});

	it("does not split a surrogate pair at the boundary", () => {
		expect(splitFileNameForTruncation("deployment-🧩plan.ts")).toEqual({ head: "deployment-", tail: "🧩plan.ts" });
	});
});
