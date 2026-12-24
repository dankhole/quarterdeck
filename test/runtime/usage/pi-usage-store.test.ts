import { describe, expect, it } from "vitest";

import type { PiUsageObservation } from "../../../src/core/api/task-usage";
import { PI_USAGE_TTL_MS, PiUsageStore } from "../../../src/usage/pi-usage-store";

const identity = { projectId: "p", taskId: "t", sessionInstanceId: "launch" };
const observation: PiUsageObservation = {
	sequence: 1,
	context: { tokens: 170, window: 200 },
	tokens: { input: 160, output: 10 },
};
const unavailable = { agent: "pi", context: null, tokens: null, observedAt: null };

describe("Pi usage snapshots", () => {
	it("isolates all three launch identity fields and copies numeric snapshots", () => {
		const store = new PiUsageStore(() => 100);
		store.observe(identity, { ...observation, tokens: { input: 160, output: 10 } });
		const usage = store.read(identity);
		expect(usage).toEqual({ agent: "pi", context: observation.context, tokens: observation.tokens, observedAt: 100 });
		if (!usage.tokens) throw new Error("Expected available Pi usage");
		usage.tokens.input = 999;
		expect(store.read(identity).tokens?.input).toBe(160);
		for (const different of [
			{ ...identity, projectId: "another" },
			{ ...identity, taskId: "another" },
			{ ...identity, sessionInstanceId: "another" },
		]) {
			expect(store.read(different)).toEqual(unavailable);
		}
	});

	it("replaces snapshots, including explicit nulls, and fences duplicates and delayed samples past the TTL", () => {
		let now = 100;
		const store = new PiUsageStore(() => now);
		store.observe(identity, observation);
		now += 1;
		store.observe(identity, { sequence: 2, context: null, tokens: observation.tokens });
		store.observe(identity, { ...observation, sequence: 2 });
		store.observe(identity, observation);
		expect(store.read(identity)).toEqual({ agent: "pi", context: null, tokens: observation.tokens, observedAt: 101 });
		now += PI_USAGE_TTL_MS;
		store.observe(identity, observation);
		expect(store.read(identity)).toEqual(unavailable);
		store.observe(identity, { ...observation, sequence: 3 });
		expect(store.read(identity)).toEqual({
			agent: "pi",
			context: observation.context,
			tokens: observation.tokens,
			observedAt: now,
		});
	});

	it("bounds memory by evicting the least recently observed launch", () => {
		const store = new PiUsageStore(() => 100);
		store.observe(identity, observation);
		for (let index = 0; index < 1_024; index += 1) {
			store.observe({ ...identity, sessionInstanceId: `launch-${index}` }, observation);
		}
		expect(store.read(identity)).toEqual(unavailable);
		expect(store.read({ ...identity, sessionInstanceId: "launch-0" }).context).toEqual(observation.context);
	});
});
