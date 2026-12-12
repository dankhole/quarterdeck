import { Pin } from "lucide-react";
import type { ReactNode } from "react";
import { TaskStatusIcon } from "@/components/shared/task-status-icon";
import { cn } from "@/components/ui/cn";
import type { TaskStatusVisual } from "@/utils/task-status-presentation";

function TaskCardPin({ inTrash = false }: { inTrash?: boolean }): React.ReactElement {
	return (
		<span
			role="img"
			aria-label={inTrash ? "Pinned in Trash" : "Pinned to top"}
			title={inTrash ? "Pinned in Trash" : "Pinned"}
			className="inline-flex shrink-0 text-card-icon"
		>
			<Pin size={14} aria-hidden="true" />
		</span>
	);
}

/** Status is still described and selectable by the lab when no glyph is drawn. */
function TaskCardStatus({
	visual,
	label,
	showIcon,
	id,
	tooltip = true,
}: {
	visual: TaskStatusVisual;
	label: string;
	showIcon: boolean;
	id?: string;
	tooltip?: boolean;
}): React.ReactElement {
	if (!showIcon) {
		return <span id={id} role="img" aria-label={label} title={label} data-task-status={visual} className="sr-only" />;
	}
	const description = visual === "review" ? "New result to review" : undefined;
	return (
		<span id={id} className="inline-flex shrink-0 items-center" title={tooltip ? undefined : (description ?? label)}>
			<TaskStatusIcon
				visual={visual}
				label={label}
				description={description}
				tooltip={tooltip}
				size={14}
				toneClassName={
					visual === "running"
						? "text-readable-status-blue"
						: visual === "failed"
							? "text-card-error-icon"
							: visual === "not_started" || visual === "idle"
								? "text-card-icon"
								: undefined
				}
			/>
		</span>
	);
}

const INDICATOR_SLOT = "inline-grid size-4 shrink-0 place-items-center";

/** Keep status at the trailing edge; other indicators can appear without moving it. */
export function TaskCardIndicators({
	visual,
	label,
	showIcon,
	statusId,
	tooltip,
	pinned,
	inTrash,
	restart,
	dirtyIndicator,
	unreadReview,
}: {
	visual: TaskStatusVisual;
	label: string;
	showIcon: boolean;
	statusId?: string;
	tooltip?: boolean;
	pinned?: boolean;
	inTrash?: boolean;
	restart?: ReactNode;
	dirtyIndicator?: ReactNode;
	unreadReview?: boolean;
}): React.ReactElement {
	const visibleStatus = showIcon && (visual !== "review" || unreadReview);
	return (
		<span
			className={cn(
				"ml-auto inline-flex shrink-0 items-center gap-1.5",
				!restart && !dirtyIndicator && !pinned && !visibleStatus && "sr-only",
			)}
			data-task-card-indicators
		>
			{restart && (
				<span className={cn(INDICATOR_SLOT, "relative")} data-task-card-indicator="restart">
					{restart}
				</span>
			)}
			{dirtyIndicator && (
				<span className={cn(INDICATOR_SLOT, "empty:hidden")} data-task-card-indicator="uncommitted">
					{dirtyIndicator}
				</span>
			)}
			{pinned && (
				<span className={INDICATOR_SLOT} data-task-card-indicator="pin">
					<TaskCardPin inTrash={inTrash} />
				</span>
			)}
			<span className={cn(INDICATOR_SLOT, !showIcon && "sr-only")} data-task-card-indicator="status">
				<TaskCardStatus
					visual={visual}
					label={label}
					showIcon={Boolean(visibleStatus)}
					id={statusId}
					tooltip={tooltip}
				/>
			</span>
		</span>
	);
}
