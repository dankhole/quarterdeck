import type { RuntimeWorkdirFileStatus } from "@/runtime/types";

export const FILE_CHANGE_MARKERS: Record<RuntimeWorkdirFileStatus, { letter: string; className: string }> = {
	modified: { letter: "M", className: "text-readable-status-orange" },
	added: { letter: "A", className: "text-readable-status-green" },
	deleted: { letter: "D", className: "text-readable-status-red" },
	renamed: { letter: "R", className: "text-readable-status-orange" },
	copied: { letter: "C", className: "text-readable-status-blue" },
	untracked: { letter: "U", className: "kb-meta-text" },
	conflicted: { letter: "!", className: "text-readable-status-orange" },
	unknown: { letter: "?", className: "kb-meta-text" },
};
