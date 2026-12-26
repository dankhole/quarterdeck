import type { webcrypto } from "node:crypto";
import { base64url, CompactEncrypt, compactDecrypt } from "jose";

// A JWE is one WebSocket binary message. No application data in the public header.
const wireLimit = 256 * 1024;
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });
const type = "quarterdeck-relay-v1";
type Direction = "request" | "response";
type CryptoKey = webcrypto.CryptoKey;

export async function importRelayGrant(secret: string): Promise<CryptoKey> {
	if (!/^[A-Za-z0-9_-]{43}$/.test(secret)) throw new Error("Invalid relay credentials");
	const raw = base64url.decode(secret);
	if (raw.byteLength !== 32 || base64url.encode(raw) !== secret) throw new Error("Invalid relay credentials");
	return crypto.subtle.importKey("raw", new Uint8Array(raw), "HKDF", false, ["deriveBits"]);
}

/** A fresh traffic secret for each connection; a grant key is never used as a session key. */
export async function deriveRelayChallengeKey(grant: string | CryptoKey, room: string): Promise<string> {
	if (!/^[a-f0-9]{32}$/.test(room)) throw new Error("Invalid relay credentials");
	const material = typeof grant === "string" ? await importRelayGrant(grant) : grant;
	if (
		material.type !== "secret" ||
		material.algorithm.name !== "HKDF" ||
		material.extractable ||
		!material.usages.includes("deriveBits")
	)
		throw new Error("Invalid relay grant");
	const bits = await crypto.subtle.deriveBits(
		{ name: "HKDF", hash: "SHA-256", salt: encoder.encode(room), info: encoder.encode(`${type}/grant-challenge`) },
		material,
		256,
	);
	return base64url.encode(new Uint8Array(bits));
}

export async function deriveRelaySessionKey(
	grant: string | CryptoKey,
	room: string,
	phoneNonce: string,
	desktopNonce: string,
): Promise<string> {
	if (
		!/^[a-f0-9]{32}$/.test(room) ||
		!/^[A-Za-z0-9_-]{22}$/.test(phoneNonce) ||
		!/^[A-Za-z0-9_-]{22}$/.test(desktopNonce)
	)
		throw new Error("Invalid relay handshake");
	const material = typeof grant === "string" ? await importRelayGrant(grant) : grant;
	if (
		material.type !== "secret" ||
		material.algorithm.name !== "HKDF" ||
		material.extractable ||
		!material.usages.includes("deriveBits")
	)
		throw new Error("Invalid relay grant");
	const bits = await crypto.subtle.deriveBits(
		{
			name: "HKDF",
			hash: "SHA-256",
			salt: encoder.encode(room),
			info: encoder.encode(`${type}/session/${phoneNonce}/${desktopNonce}`),
		},
		material,
		256,
	);
	return base64url.encode(new Uint8Array(bits));
}

async function trafficKey(secret: string, room: string, direction: Direction) {
	if (!/^[a-f0-9]{32}$/.test(room)) throw new Error("Invalid relay credentials");
	const material = await importRelayGrant(secret);
	const bits = await crypto.subtle.deriveBits(
		{ name: "HKDF", hash: "SHA-256", salt: encoder.encode(room), info: encoder.encode(`${type}/${direction}`) },
		material,
		256,
	);
	return new Uint8Array(bits);
}

export async function sealRelay(key: string, room: string, direction: Direction, value: unknown) {
	const plaintext = encoder.encode(JSON.stringify(value));
	if (plaintext.byteLength > (wireLimit * 3) / 4) throw new RangeError("Companion message too large");
	const wire = await new CompactEncrypt(plaintext)
		.setProtectedHeader({ alg: "dir", enc: "A256GCM", typ: type })
		.encrypt(await trafficKey(key, room, direction));
	if (wire.length > wireLimit) throw new RangeError("Companion message too large");
	return encoder.encode(wire);
}

export async function openRelay(key: string, room: string, direction: Direction, bytes: Uint8Array): Promise<unknown> {
	if (bytes.byteLength > wireLimit) throw new RangeError("Companion message too large");
	const { plaintext, protectedHeader } = await compactDecrypt(
		decoder.decode(bytes),
		await trafficKey(key, room, direction),
		{ keyManagementAlgorithms: ["dir"], contentEncryptionAlgorithms: ["A256GCM"] },
	);
	if (protectedHeader.typ !== type) throw new Error("Invalid companion protocol");
	return JSON.parse(decoder.decode(plaintext));
}
