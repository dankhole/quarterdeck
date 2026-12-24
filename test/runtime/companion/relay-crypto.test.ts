import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
	deriveRelayChallengeKey,
	deriveRelaySessionKey,
	importRelayGrant,
	openRelay,
	sealRelay,
} from "../../../src/companion/relay-crypto";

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
	it("derives matching fresh session keys from a nonextractable stored grant", async () => {
		const grant = await importRelayGrant(key);
		expect(grant.extractable).toBe(false);
		const phoneNonce = randomBytes(16).toString("base64url");
		const desktopNonce = randomBytes(16).toString("base64url");
		expect(await deriveRelayChallengeKey(grant, room)).toBe(await deriveRelayChallengeKey(key, room));
		const session = await deriveRelaySessionKey(grant, room, phoneNonce, desktopNonce);
		expect(session).toBe(await deriveRelaySessionKey(key, room, phoneNonce, desktopNonce));
		expect(session).not.toBe(key);
		expect(session).not.toBe(await deriveRelaySessionKey(key, room, desktopNonce, phoneNonce));
		await expect(
			openRelay(key, room, "request", await sealRelay(session, room, "request", { ok: true })),
		).rejects.toThrow();
	});
	it("rejects over-budget payloads before accepting or delivering them", async () => {
		await expect(sealRelay(key, room, "response", "x".repeat(262144))).rejects.toThrow(RangeError);
		await expect(openRelay(key, room, "request", new Uint8Array(262145))).rejects.toThrow(RangeError);
	});
});
