import { MOBILE_MAX_CONVERSATION_BYTES, MOBILE_MAX_SNAPSHOT_BYTES } from "./mobile-protocol.js";

export class RelayProjectionTooLarge extends Error {}

/** Reject, rather than trim, a relay projection. A partial board can turn a stale UI into an unsafe action surface. */
export function assertRelayProjectionBytes(projection: unknown, maximumBytes = MOBILE_MAX_SNAPSHOT_BYTES): void {
	if (Buffer.byteLength(JSON.stringify(projection), "utf8") > maximumBytes) throw new RelayProjectionTooLarge();
}

/** Conversation messages have their own bounded plaintext budget before JWE expansion. */
export function assertRelayConversationBytes(projection: unknown): void {
	assertRelayProjectionBytes(projection, MOBILE_MAX_CONVERSATION_BYTES);
}
