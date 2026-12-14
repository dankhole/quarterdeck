import { resolveTaskCardColor } from "@runtime-contract";
import { Folder } from "lucide-react";
import type { CSSProperties, MouseEventHandler, ReactNode } from "react";
import { TaskCardIndicators } from "@/components/board/task-card-status";
import { cn } from "@/components/ui/cn";
import { useCardListDisplay } from "@/theme/card-list-display";
import { type TaskStatusVisual, taskStatusLabel } from "@/utils/task-status-presentation";

export interface CompactTaskCardProps {
	title: string;
	status: TaskStatusVisual;
	statusLabel?: string;
	agentLabel: string;
	projectLabel?: string;
	tintIdentity?: { id: string; colorIndex?: number };
	selected?: boolean;
	pinned?: boolean;
	meta?: ReactNode;
	titleAccessory?: ReactNode;
	restart?: ReactNode;
	dirtyIndicator?: ReactNode;
	actions?: ReactNode;
	unreadReview?: boolean;
	className?: string;
	embedded?: boolean;
	followedByLinks?: boolean;
	onClick?: MouseEventHandler<HTMLButtonElement>;
	onDoubleClick?: MouseEventHandler<HTMLButtonElement>;
}

/** The compact task button shared by the Tasks and All tasks side panels. */
export function CompactTaskCard({
	title,
	status,
	statusLabel = taskStatusLabel(status),
	agentLabel,
	projectLabel,
	tintIdentity,
	selected,
	pinned,
	meta,
	titleAccessory,
	restart,
	dirtyIndicator,
	actions,
	unreadReview,
	className,
	embedded = false,
	followedByLinks = false,
	onClick,
	onDoubleClick,
}: CompactTaskCardProps): React.ReactElement {
	const {
		showAgent,
		showStatusIcons,
		showNewResultNotifications,
		keepSeenReviewIcon,
		tintCardsByTask,
		tintSidebarCards,
		twoLineTitles,
	} = useCardListDisplay();
	// Embedded cards are painted by the BoardCard shell, including the link row.
	const tint =
		!embedded && tintCardsByTask && tintSidebarCards && tintIdentity
			? resolveTaskCardColor(tintIdentity.id, tintIdentity.colorIndex)
			: undefined;
	const tintStyle: (CSSProperties & { "--task-card-tint": string }) | undefined = tint
		? { "--task-card-tint": tint }
		: undefined;
	const visibleAgent = showAgent && agentLabel;
	const visibleStatus =
		showStatusIcons && (status !== "review" || keepSeenReviewIcon || (showNewResultNotifications && unreadReview));
	const visibleIndicators = Boolean(visibleStatus || pinned || restart || dirtyIndicator);
	const hasActions = Boolean(actions);
	// Keep all interactive footer controls outside the task button.
	const separateCluster = hasActions || Boolean(onClick && (restart || dirtyIndicator));
	const indicators = (
		<TaskCardIndicators
			visual={status}
			unreadReview={showNewResultNotifications && unreadReview}
			label={statusLabel}
			showIcon={showStatusIcons}
			tooltip={!onClick}
			pinned={pinned}
			restart={restart}
			dirtyIndicator={dirtyIndicator}
		/>
	);
	const content = (
		<>
			<span
				className="kb-compact-task-title-row col-span-2 flex min-w-0 items-center gap-1.5"
				data-board-card-header
			>
				<span
					className={cn(
						"min-w-0 flex-1 text-[13px] leading-4 font-medium text-text-primary",
						// Two-line mode reserves both lines so every card keeps the same height.
						twoLineTitles ? "line-clamp-2 h-[2lh] wrap-anywhere" : "truncate",
					)}
					title={title}
				>
					{title}
				</span>
				{titleAccessory}
			</span>
			<span
				// Always reserve the metadata line so every compact card has the same height.
				className="kb-meta-text mt-1 flex min-h-5 min-w-0 items-center gap-2 text-xs"
			>
				{projectLabel ? (
					<span
						className="kb-card-meta flex min-w-0 flex-1 items-center gap-[5px] text-xs font-medium"
						title={projectLabel}
					>
						<Folder size={12} aria-hidden="true" className="shrink-0 text-card-icon" />
						<span className="truncate">{projectLabel}</span>
					</span>
				) : null}
				{meta}
				{visibleAgent && (
					<span className="kb-card-meta ml-auto min-w-0 max-w-[40%] truncate" title={agentLabel}>
						{agentLabel}
					</span>
				)}
				{!separateCluster && indicators}
			</span>
		</>
	);
	const rootClassName = cn(
		"relative block w-full min-w-0 px-3 pt-2.5 text-left",
		followedByLinks ? "pb-0" : "pb-2",
		embedded
			? "rounded-[6px] focus-visible:outline-offset-[-1px]"
			: "kb-compact-task-card task-card-attention rounded-[7px] border border-border focus-visible:outline-offset-2",
		tint && "kb-board-card-tinted",
		onClick &&
			!separateCluster &&
			"kb-compact-task-trigger focus-visible:outline-2 focus-visible:outline-border-focus",
		className,
	);
	const attention = status === "needs_input" || status === "failed" ? status : undefined;
	const focusStatus = (
		<span className="kb-card-status-on-focus kb-meta-text col-span-2 mt-0.5 text-xs" aria-hidden="true">
			{statusLabel}
		</span>
	);
	if (separateCluster) {
		const taskGrid = "col-span-2 col-start-1 row-span-3 row-start-1 grid grid-cols-subgrid grid-rows-subgrid";
		return (
			<div
				className={cn(
					rootClassName,
					"grid grid-cols-[minmax(0,1fr)_minmax(0,max-content)] grid-rows-[auto_auto_auto]",
					visibleIndicators && "gap-x-1",
				)}
				data-attention={attention}
				data-selected={selected || undefined}
				style={tintStyle}
			>
				{onClick ? (
					<button
						type="button"
						title={statusLabel}
						aria-current={selected || undefined}
						className={cn(
							taskGrid,
							"kb-compact-task-trigger rounded-[inherit] text-left focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-border-focus",
						)}
						onClick={onClick}
						onDoubleClick={onDoubleClick}
					>
						{content}
						{focusStatus}
					</button>
				) : (
					<div className={taskGrid}>{content}</div>
				)}
				<div
					className={cn(
						"kb-compact-task-footer relative z-1 col-start-2 row-start-2 mt-1 flex items-center",
						hasActions && "h-5",
					)}
					data-board-card-footer
				>
					{hasActions && <div className="kb-board-card-action-reveal">{actions}</div>}
					{indicators}
				</div>
			</div>
		);
	}
	if (!onClick)
		return (
			<div className={rootClassName} data-attention={attention} style={tintStyle}>
				{content}
			</div>
		);
	return (
		<button
			type="button"
			title={statusLabel}
			aria-current={selected || undefined}
			data-attention={attention}
			className={rootClassName}
			style={tintStyle}
			onClick={onClick}
			onDoubleClick={onDoubleClick}
		>
			{content}
			{focusStatus}
		</button>
	);
}
