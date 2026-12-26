import type { TerminalSlot } from "@/terminal/terminal-slot";

export type SlotRole = "FREE" | "ACTIVE";

/** The release callback belongs to this activation, not to the reusable slot. */
export interface TaskTerminalAttachment {
	readonly terminal: TerminalSlot;
	readonly release: () => void;
}
