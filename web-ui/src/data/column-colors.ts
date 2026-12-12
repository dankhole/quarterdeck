import type { BoardColumnId } from "@/types";

export const columnIndicatorColors = {
	in_progress: "bg-status-blue",
	review: "bg-status-green",
	trash: "bg-text-secondary",
} as const satisfies Record<BoardColumnId, string>;
