import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { openRelay, sealRelay } from "../../../src/companion/relay-crypto";

const key = randomBytes(32).toString("base64url");
const room = randomBytes(16).toString("hex");
describe("companion relay envelope", () => {
	it("authenticates the payload, direction, room and key", async () => {
		const message = { note: "synthetic task" };
		const wire = await sealRelay(key, room, "request", message);
		expect(await openRelay(key, room, "request", wire)).toEqual(message);
		expect(await sealRelay(key, room, "request", message)).not.toEqual(wire);
		await expect(openRelay(key, room, "response", wire)).rejects.toThrow();
		await expect(openRelay(key, randomBytes(16).toString("hex"), "request", wire)).rejects.toThrow();
		await expect(openRelay(randomBytes(32).toString("base64url"), room, "request", wire)).rejects.toThrow();
		wire[wire.length - 5] ^= 1;
		await expect(openRelay(key, room, "request", wire)).rejects.toThrow();
	});
	it("rejects over-budget payloads before accepting or delivering them", async () => {
		await expect(sealRelay(key, room, "response", "x".repeat(262144))).rejects.toThrow(RangeError);
		await expect(openRelay(key, room, "request", new Uint8Array(262145))).rejects.toThrow(RangeError);
	});
});
