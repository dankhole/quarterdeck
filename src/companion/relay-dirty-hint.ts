/**
 * Optional relay-phone invalidation, encrypted with the existing room's response-direction
 * traffic key. This is only a cue to reconcile through authenticated read requests: it
 * carries no project, task, status, transcript, revision, or command information.
 *
 * Opt in with `{ kind: "projects", push: true }` on `/mobile`. The desktop enables hints
 * only after that request succeeds on the current authenticated socket. Older desktops
 * may reject the extended read; the phone retries the plain projects read and polls.
 *
 * Frames are `{ type: "dirty", seq }`, distinct from correlated `{ id, status, body }`
 * replies. `seq` increases within one grant/room; gaps or socket reconnects require
 * ordinary read reconciliation, not replay or an assumption of lost task content.
 */
export interface RelayDirtyHint {
	type: "dirty";
	seq: number;
}

/** Reject extra keys so accidentally passing task data cannot become a hint. */
export function isRelayDirtyHint(value: unknown): value is RelayDirtyHint {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const entries = Object.entries(value);
	if (entries.length !== 2) return false;
	const candidate = value as Record<string, unknown>;
	return (
		candidate.type === "dirty" &&
		typeof candidate.seq === "number" &&
		Number.isSafeInteger(candidate.seq) &&
		candidate.seq > 0 &&
		Object.hasOwn(candidate, "type") &&
		Object.hasOwn(candidate, "seq")
	);
}
