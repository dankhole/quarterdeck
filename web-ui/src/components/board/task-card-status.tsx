import { Pin, PinOff } from "lucide-react";
import type { ReactNode } from "react";
import { stopCardActionEvent } from "@/components/board/board-card-actions";
import { TaskStatusIcon } from "@/components/shared/task-status-icon";
import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";
import { Tooltip } from "@/components/ui/tooltip";
import { useCardListDisplay } from "@/theme/card-list-display";
import { useClassicStyle } from "@/theme/classic-style";
import type { TaskStatusVisual } from "@/utils/task-status-presentation";

function TaskCardPin({ inTrash, onUnpin }: { inTrash?: boolean; onUnpin?: () => void }): React.ReactElement {
	if (onUnpin) {
		return (
			<Tooltip content="Unpin">
				<Button
					variant="ghost"
					size="sm"
					aria-label="Unpin task"
					className="group/pin relative size-4! text-card-icon! after:absolute after:inset-x-0 after:-inset-y-1 hover:text-text-primary! focus-visible:outline-offset-2 focus-visible:text-text-primary!"
					icon={
						<>
							<Pin
								size={14}
								fill="currentColor"
								aria-hidden="true"
								className="group-hover/pin:hidden group-focus-visible/pin:hidden"
							/>
							<PinOff
								size={14}
								aria-hidden="true"
								className="hidden group-hover/pin:block group-focus-visible/pin:block"
							/>
						</>
					}
					onMouseDown={stopCardActionEvent}
					onDoubleClick={stopCardActionEvent}
					onClick={(event) => {
						stopCardActionEvent(event);
						onUnpin();
					}}
				/>
			</Tooltip>
		);
	}
	return (
		<span
			role="img"
			aria-label={inTrash ? "Pinned in Trash" : "Pinned to top"}
			title={inTrash ? "Pinned in Trash" : "Pinned"}
			className="inline-flex shrink-0 text-card-icon"
		>
			<Pin size={14} fill="currentColor" aria-hidden="true" />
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
	seen = false,
}: {
	visual: TaskStatusVisual;
	label: string;
	showIcon: boolean;
	id?: string;
	tooltip?: boolean;
	seen?: boolean;
}): React.ReactElement {
	if (!showIcon) {
		return <span id={id} role="img" aria-label={label} title={label} data-task-status={visual} />;
	}
	const viewed = visual === "review" && seen;
	const description = visual === "review" ? (viewed ? "Result viewed" : "New result to review") : undefined;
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
							: viewed || visual === "not_started" || visual === "idle"
								? "text-card-icon"
								: undefined
				}
			/>
		</span>
	);
}

const INDICATOR_SLOT = "inline-grid size-4 shrink-0 place-items-center";

export function useTaskCardIndicatorLayout({
	visual,
	showIcon,
	inTrash,
	unreadReview,
	dirtyIndicator,
}: {
	visual: TaskStatusVisual | "starting";
	showIcon: boolean;
	inTrash?: boolean;
	unreadReview?: boolean;
	dirtyIndicator?: ReactNode;
}) {
	const { keepSeenTaskReviewIcon, showNewResultNotifications, taskCardStyle } = useCardListDisplay();
	const classic = useClassicStyle();
	const seenReview = visual === "review" && !unreadReview && keepSeenTaskReviewIcon;
	const active = !inTrash && visual !== "starting";
	const visibleStatus =
		active && showIcon && (visual !== "review" || (showNewResultNotifications && (unreadReview || seenReview)));
	// Standard only needs the column when there is a FileDiff to stack. The other styles
	// anchor visible status at the title. A hidden status alone must not take up any width.
	const stacked = !classic && active && Boolean(dirtyIndicator || (visibleStatus && taskCardStyle !== "standard"));
	return { visibleStatus, seenReview, stacked };
}

/** Right-align visible indicators and keep hidden status available to assistive technology. */
export function TaskCardIndicators({
	visual,
	label,
	showIcon,
	statusId,
	tooltip,
	pinned,
	inTrash,
	onUnpin,
	restart,
	dirtyIndicator,
	unreadReview,
	placement = "footer",
	sidebar = false,
}: {
	visual: TaskStatusVisual;
	label: string;
	showIcon: boolean;
	statusId?: string;
	tooltip?: boolean;
	pinned?: boolean;
	inTrash?: boolean;
	onUnpin?: () => void;
	restart?: ReactNode;
	dirtyIndicator?: ReactNode;
	unreadReview?: boolean;
	placement?: "header" | "footer";
	sidebar?: boolean;
}): React.ReactElement | null {
	const { visibleStatus, seenReview, stacked } = useTaskCardIndicatorLayout({
		visual,
		showIcon,
		inTrash,
		unreadReview,
		dirtyIndicator,
	});
	// Trash retains the session for restore, but is not an active status surface.
	if (inTrash && !pinned && !restart && !dirtyIndicator) return null;
	const dirtySlot = dirtyIndicator && (
		<span className={cn(INDICATOR_SLOT, "empty:hidden")} data-task-card-indicator="uncommitted">
			{dirtyIndicator}
		</span>
	);
	const statusSlot = !inTrash && (
		<span className={visibleStatus ? INDICATOR_SLOT : "sr-only"} data-task-card-indicator="status">
			<TaskCardStatus
				visual={visual}
				label={label}
				showIcon={visibleStatus}
				id={statusId}
				tooltip={tooltip}
				seen={seenReview}
			/>
		</span>
	);
	return (
		<span
			className={cn(
				"inline-flex shrink-0 items-center gap-1.5",
				placement === "header" ? "kb-classic-card-indicators" : "ml-auto",
				!restart && !dirtyIndicator && !pinned && !visibleStatus && "sr-only",
			)}
			data-task-card-indicators
		>
			{restart && (
				<span className={cn(INDICATOR_SLOT, "relative")} data-task-card-indicator="restart">
					{restart}
				</span>
			)}
			{sidebar ? (
				<span className="kb-task-card-status-stack" data-task-card-status-stack>
					{pinned && (
						<span className={INDICATOR_SLOT} data-task-card-indicator="pin">
							<TaskCardPin inTrash={inTrash} />
						</span>
					)}
					{statusSlot}
					{dirtySlot}
				</span>
			) : (
				<>
					{!stacked && dirtySlot}
					{pinned && (
						<span className={INDICATOR_SLOT} data-task-card-indicator="pin">
							<TaskCardPin inTrash={inTrash} onUnpin={onUnpin} />
						</span>
					)}
					{stacked ? (
						<span className="kb-task-card-status-stack" data-task-card-status-stack>
							{statusSlot}
							{dirtySlot}
						</span>
					) : (
						statusSlot
					)}
				</>
			)}
		</span>
	);
}
