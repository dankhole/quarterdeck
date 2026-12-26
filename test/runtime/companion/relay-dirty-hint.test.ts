import { describe, expect, it } from "vitest";
import { isRelayDirtyHint } from "../../../src/companion/relay-dirty-hint.js";

describe("relay dirty hint shape", () => {
	it("admits only a positive safe sequence and no identifying data", () => {
		expect(isRelayDirtyHint({ type: "dirty", seq: 1 })).toBe(true);
		expect(isRelayDirtyHint({ type: "dirty", seq: Number.MAX_SAFE_INTEGER })).toBe(true);
		for (const value of [
			{ type: "dirty", seq: 0 },
			{ type: "dirty", seq: -1 },
			{ type: "dirty", seq: 1.5 },
			{ type: "dirty", seq: Number.MAX_SAFE_INTEGER + 1 },
			{ type: "dirty", seq: "1" },
			{ type: "dirty", seq: 1, projectId: "sensitive" },
			{ id: "reply-id", status: 200, body: { type: "dirty", seq: 1 } },
			null,
			[],
		]) {
			expect(isRelayDirtyHint(value)).toBe(false);
		}
	});
});
