import { MOBILE_MAX_CONVERSATION_BYTES, MOBILE_MAX_SNAPSHOT_BYTES } from "./mobile-protocol.js";

// Leave room for the response envelope and JWE expansion below the 256 KiB wire limit.
const maxViewBytes = MOBILE_MAX_SNAPSHOT_BYTES;
const maxTasks = 512;

export class RelayProjectionTooLarge extends Error {}

/** Reject, rather than trim, a relay projection. A partial board can turn a stale UI into an unsafe action surface. */
export function assertRelayProjectionBytes(projection: unknown, maximumBytes = MOBILE_MAX_SNAPSHOT_BYTES): void {
	if (Buffer.byteLength(JSON.stringify(projection), "utf8") > maximumBytes) throw new RelayProjectionTooLarge();
}

/** Conversation messages have their own bounded plaintext budget before JWE expansion. */
export function assertRelayConversationBytes(projection: unknown): void {
	assertRelayProjectionBytes(projection, MOBILE_MAX_CONVERSATION_BYTES);
}

export class RelayProjectionBudget {
	private bytes = 0;
	private tasks = 0;
	constructor(projectName: string) {
		if (projectName.length > 1024) throw new RelayProjectionTooLarge();
		this.bytes = Buffer.byteLength(JSON.stringify({ projectName, tasks: [] }));
	}
	admitColumn(count: number) {
		this.tasks += count;
		if (this.tasks > maxTasks) throw new RelayProjectionTooLarge();
	}
	admitView(view: unknown) {
		this.bytes += Buffer.byteLength(JSON.stringify(view)) + 1;
		if (this.bytes > maxViewBytes) throw new RelayProjectionTooLarge();
	}
}
