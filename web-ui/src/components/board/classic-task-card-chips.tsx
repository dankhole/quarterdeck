import { Tooltip } from "@/components/ui/tooltip";
import type { TaskStatusVisual } from "@/utils/task-status-presentation";

const STATUS_CHIPS: Partial<Record<TaskStatusVisual, { text: string; tone: string }>> = {
	running: { text: "Running", tone: "blue" },
	needs_input: { text: "Needs input", tone: "orange" },
	failed: { text: "Error", tone: "red" },
	review: { text: "Review", tone: "green" },
};

/** Text badges describe lifecycle state; the header icon separately indicates an unread result. */
export function ClassicTaskCardChips({
	status,
	statusLabel,
	showStatus,
	agent,
	sharedLabel,
}: {
	status: TaskStatusVisual;
	statusLabel: string;
	showStatus: boolean;
	agent?: { label: string; tooltip?: string } | null;
	sharedLabel?: string | null;
}): React.ReactElement | null {
	const chip = showStatus ? STATUS_CHIPS[status] : undefined;
	if (!chip && !agent && !sharedLabel) return null;
	return (
		<div data-board-card-status-row className="kb-classic-task-chips flex min-w-0 flex-wrap items-center gap-1">
			{sharedLabel && (
				<Tooltip content={sharedLabel}>
					<span className="kb-classic-task-chip" data-tone="red">
						Shared
					</span>
				</Tooltip>
			)}
			{chip && (
				<span className="kb-classic-task-chip" data-tone={chip.tone} title={statusLabel}>
					{chip.text}
				</span>
			)}
			{agent && (
				<span
					data-board-card-agent-badge
					className="kb-classic-task-chip max-w-full truncate"
					title={agent.tooltip ?? agent.label}
				>
					{agent.label}
				</span>
			)}
		</div>
	);
}
