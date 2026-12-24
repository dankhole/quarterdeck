import { FileDiff } from "lucide-react";
import { Tooltip } from "@/components/ui/tooltip";

export function UncommittedChangesIndicator({ changedFiles }: { changedFiles?: number | null }): React.ReactElement {
	const detail =
		changedFiles != null && changedFiles > 0
			? `${changedFiles} uncommitted ${changedFiles === 1 ? "change" : "changes"}`
			: "Uncommitted changes";
	return (
		<Tooltip content={detail}>
			<span
				role="img"
				aria-label="Uncommitted changes"
				aria-description={detail === "Uncommitted changes" ? undefined : detail}
				tabIndex={0}
				className="inline-grid size-4 shrink-0 place-items-center rounded-sm text-readable-status-red focus-visible:outline-2 focus-visible:outline-border-focus"
			>
				<FileDiff size={14} aria-hidden="true" />
			</span>
		</Tooltip>
	);
}
