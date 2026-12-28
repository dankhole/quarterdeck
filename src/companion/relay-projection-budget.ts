import {
	MOBILE_MAX_CONVERSATION_BYTES,
	MOBILE_MAX_SNAPSHOT_BYTES,
	type MobileResponse,
	mobileResponseSchema,
} from "./mobile-protocol.js";

export class RelayProjectionTooLarge extends Error {}

/** Only a known aggregate limit can authorize the phone's smaller, read-only fallback. */
export function parseRelayProjection(value: unknown): MobileResponse {
	const parsed = mobileResponseSchema.safeParse(value);
	if (!parsed.success) {
		if (parsed.error.issues.every((issue) => issue.code === "custom" && issue.params?.projectionLimit === true))
			throw new RelayProjectionTooLarge();
		throw parsed.error;
	}
	if (parsed.data.kind === "error" && parsed.data.code === "too_large") throw new RelayProjectionTooLarge();
	return parsed.data;
}

/** Reject, rather than trim, a relay projection. A partial board can turn a stale UI into an unsafe action surface. */
export function assertRelayProjectionBytes(projection: unknown, maximumBytes = MOBILE_MAX_SNAPSHOT_BYTES): void {
	if (Buffer.byteLength(JSON.stringify(projection), "utf8") > maximumBytes) throw new RelayProjectionTooLarge();
}

/** Conversation messages have their own bounded plaintext budget before JWE expansion. */
export function assertRelayConversationBytes(projection: unknown): void {
	assertRelayProjectionBytes(projection, MOBILE_MAX_CONVERSATION_BYTES);
}
