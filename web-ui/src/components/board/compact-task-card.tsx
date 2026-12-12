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
	unreadReview,
	className,
	embedded = false,
	followedByLinks = false,
	onClick,
	onDoubleClick,
}: CompactTaskCardProps): React.ReactElement {
	const { showAgent, showStatusIcons, showNewResultNotifications, tintCardsByTask, wrapLongTitles } =
		useCardListDisplay();
	const tint =
		!embedded && tintCardsByTask && tintIdentity
			? resolveTaskCardColor(tintIdentity.id, tintIdentity.colorIndex)
			: undefined;
	const tintStyle: (CSSProperties & { "--task-card-tint": string }) | undefined = tint
		? { "--task-card-tint": tint }
		: undefined;
	const visibleAgent = showAgent && agentLabel;
	const visibleStatus = showStatusIcons && (status !== "review" || (showNewResultNotifications && unreadReview));
	// Retry and the focusable change hint must not be nested inside the card button.
	const separateCluster = Boolean(onClick && (restart || dirtyIndicator));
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
			<span className="kb-compact-task-title-row col-span-2 flex min-w-0 items-center gap-1.5">
				<span
					className={cn(
						"min-w-0 flex-1 text-[13px] font-medium text-text-primary",
						wrapLongTitles ? "line-clamp-2 wrap-anywhere" : "truncate",
					)}
					title={title}
				>
					{title}
				</span>
				{titleAccessory}
			</span>
			<span
				className={cn(
					"kb-meta-text flex min-w-0 items-center gap-2 text-xs",
					Boolean(projectLabel || meta || visibleAgent || visibleStatus || pinned || restart || dirtyIndicator) &&
						"mt-0.5",
				)}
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
		"relative block w-full min-w-0 pt-2 pr-2.5 pl-[11px] text-left",
		followedByLinks ? "pb-0" : "pb-1.5",
		embedded
			? "rounded-[6px] focus-visible:outline-offset-[-1px]"
			: "kb-compact-task-card task-card-attention rounded-[7px] border border-border focus-visible:outline-offset-2",
		tint && "kb-board-card-tinted",
		onClick && "kb-compact-task-trigger focus-visible:outline-2 focus-visible:outline-border-focus",
		className,
	);
	const attention = status === "needs_input" || status === "failed" ? status : undefined;
	const focusStatus = (
		<span className="kb-card-status-on-focus kb-meta-text col-span-2 mt-0.5 text-xs" aria-hidden="true">
			{statusLabel}
		</span>
	);
	if (onClick && separateCluster) {
		return (
			<div
				className={cn(rootClassName, "grid grid-cols-[minmax(0,1fr)_auto] grid-rows-[auto_auto_auto] gap-x-1")}
				data-attention={attention}
				data-selected={selected || undefined}
				style={tintStyle}
			>
				<button
					type="button"
					title={statusLabel}
					aria-current={selected || undefined}
					className="kb-compact-task-trigger col-span-2 col-start-1 row-span-3 row-start-1 grid grid-cols-subgrid grid-rows-subgrid rounded-[inherit] text-left focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-border-focus"
					onClick={onClick}
					onDoubleClick={onDoubleClick}
				>
					{content}
					{focusStatus}
				</button>
				<span
					className="relative z-1 col-start-2 row-start-2 mt-0.5 flex items-center"
					data-board-card-footer={embedded ? "" : undefined}
				>
					{indicators}
				</span>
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
