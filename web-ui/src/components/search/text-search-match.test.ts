// @vitest-environment node
import { describe, expect, it } from "vitest";
import { textMatchRanges, textMatchSnippet } from "./text-search-match";

function snippet(content: string, columns: number) {
	return textMatchSnippet(content, textMatchRanges({ line: 1, content }, "needle", false, true), columns);
}

describe("text search snippets", () => {
	it("keeps leading context when the first match fits in the row", () => {
		expect(snippet("const needle and then another identifier", 24)).toEqual({
			content: "const needle and then",
			ranges: [{ start: 6, end: 12 }],
			omittedStart: false,
			omittedEnd: true,
		});
	});

	it("uses the full row for preceding words when a match is near the end", () => {
		expect(snippet("long prefix alpha beta needle!", 19)).toEqual({
			content: "alpha beta needle!",
			ranges: [{ start: 11, end: 17 }],
			omittedStart: true,
			omittedEnd: false,
		});
		expect(snippet("long prefix alpha beta needle!", 18).content).toBe("beta needle!");
	});

	it("omits complete words rather than cutting context in the middle of an identifier", () => {
		const result = snippet("somethingLong before return { needle deliveryEvent[] suffix }", 30);
		expect(result.content).toBe("return { needle");
		expect(result.ranges).toEqual([{ start: 9, end: 15 }]);
		expect(result.omittedStart).toBe(true);
		expect(result.omittedEnd).toBe(true);
	});
});
