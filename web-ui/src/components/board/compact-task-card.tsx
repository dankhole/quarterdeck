import { resolveTaskCardColor } from "@runtime-contract";
import { Folder } from "lucide-react";
import { type CSSProperties, type MouseEventHandler, type ReactNode, useId } from "react";
import { ClassicTaskCardChips } from "@/components/board/classic-task-card-chips";
import { TaskCardIndicators, useTaskCardIndicatorLayout } from "@/components/board/task-card-status";
import { cn } from "@/components/ui/cn";
import { useCardListDisplay } from "@/theme/card-list-display";
import { useClassicStyle } from "@/theme/classic-style";
import { type TaskStatusVisual, taskStatusLabel } from "@/utils/task-status-presentation";

export interface CompactTaskCardProps {
	title: string;
	status: TaskStatusVisual | "starting";
	statusLabel?: string;
	agentLabel: string;
	agentTooltip?: string;
	sharedLabel?: string | null;
	projectLabel?: string;
	tintIdentity?: { id: string; colorIndex?: number };
	selected?: boolean;
	pinned?: boolean;
	inTrash?: boolean;
	onUnpin?: () => void;
	meta?: ReactNode;
	links?: ReactNode;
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

/** The compact task button shared by the Tasks and Activity side panels. */
export function CompactTaskCard({
	title,
	status,
	statusLabel = status === "starting" ? "Starting…" : taskStatusLabel(status),
	agentLabel,
	agentTooltip,
	sharedLabel,
	projectLabel,
	tintIdentity,
	selected,
	pinned,
	inTrash,
	onUnpin,
	meta,
	links,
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
	const { showAgent, showStatusIcons, taskCardStyle, tintCardsByTask, tintSidebarCards, twoLineTitles } =
		useCardListDisplay();
	const classic = useClassicStyle();
	const metadataId = useId();
	// Embedded cards are painted by the BoardCard shell, including the link row.
	const tint =
		!embedded && tintCardsByTask && tintSidebarCards && tintIdentity
			? resolveTaskCardColor(tintIdentity.id, tintIdentity.colorIndex)
			: undefined;
	const tintStyle: (CSSProperties & { "--task-card-tint": string }) | undefined = tint
		? { "--task-card-tint": tint }
		: undefined;
	const visibleAgent = showAgent && agentLabel;
	const { visibleStatus, stacked } = useTaskCardIndicatorLayout({
		visual: status,
		showIcon: showStatusIcons,
		inTrash,
		unreadReview,
		dirtyIndicator,
	});
	const visibleFooterIndicators = Boolean(pinned || restart || (!stacked && (visibleStatus || dirtyIndicator)));
	const hasActions = Boolean(actions);
	const hasMetadata = Boolean(projectLabel || sharedLabel || meta || visibleAgent || status === "starting");
	// Keep interactive controls outside the task button, and the stack outside the clipped metadata.
	const separateCluster = stacked || hasActions || Boolean(onClick && (restart || (pinned && onUnpin)));
	const surfaceStyle = embedded || classic ? undefined : taskCardStyle;
	const indicators = status !== "starting" && (
		<TaskCardIndicators
			visual={status}
			unreadReview={unreadReview}
			label={statusLabel}
			showIcon={showStatusIcons}
			tooltip={!onClick}
			pinned={pinned}
			inTrash={inTrash}
			onUnpin={onUnpin}
			restart={restart}
			dirtyIndicator={dirtyIndicator}
			placement={classic ? "header" : "footer"}
		/>
	);
	const project = projectLabel && (
		<span
			className="kb-card-meta flex min-w-0 flex-1 items-center gap-[5px] text-xs font-medium"
			title={projectLabel}
		>
			<Folder size={12} aria-hidden="true" className="shrink-0 text-card-icon" />
			<span className="truncate">{projectLabel}</span>
		</span>
	);
	const attention = !inTrash && (status === "needs_input" || status === "failed") ? status : undefined;
	const startingStatus = status === "starting" && (
		<span role="status" className="shrink-0">
			{statusLabel}
		</span>
	);
	if (classic) {
		const caption = (
			<span className="min-w-0 flex-1 truncate" title={title}>
				{title}
			</span>
		);
		return (
			<div
				className={cn(
					"kb-classic-sidebar-card relative min-w-0",
					embedded
						? "rounded-[inherit]"
						: "kb-compact-task-card task-card-attention rounded-lg border border-border",
					tint && "kb-board-card-tinted",
					className,
				)}
				data-attention={attention}
				data-selected={selected || undefined}
				style={tintStyle}
			>
				<div className="kb-classic-card-header" data-board-card-header>
					{indicators}
					{onClick ? (
						<button
							type="button"
							className="kb-compact-task-trigger flex min-h-6 min-w-0 flex-1 items-center rounded-sm text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-border-focus"
							aria-current={selected || undefined}
							aria-describedby={project || meta ? metadataId : undefined}
							title={statusLabel}
							onClick={onClick}
							onDoubleClick={onDoubleClick}
						>
							{caption}
						</button>
					) : (
						caption
					)}
					{titleAccessory}
					{actions && (
						<div className="kb-classic-card-actions" data-board-card-footer>
							<div className="kb-board-card-action-reveal">{actions}</div>
						</div>
					)}
				</div>
				<ClassicTaskCardChips
					status={inTrash || status === "starting" ? null : status}
					statusLabel={statusLabel}
					showStatus={showStatusIcons}
					agent={visibleAgent ? { label: visibleAgent, tooltip: agentTooltip } : null}
					sharedLabel={sharedLabel}
				/>
				{(project || meta || startingStatus) && (
					<div id={metadataId} className="kb-classic-sidebar-meta flex min-w-0 items-center gap-2">
						{project}
						{startingStatus}
						{meta}
					</div>
				)}
				{links}
			</div>
		);
	}
	const content = (
		<>
			<span
				className="kb-compact-task-title-row col-span-2 flex min-w-0 items-center gap-1.5"
				data-board-card-header
			>
				<span
					className={cn(
						"kb-task-card-title min-w-0 flex-1 text-[13px] leading-4 font-medium text-text-primary",
						twoLineTitles ? "line-clamp-2 wrap-anywhere" : "truncate",
					)}
					title={title}
				>
					{title}
				</span>
				{titleAccessory}
			</span>
			<span
				className={cn(
					"kb-meta-text @container/task-meta mt-1 flex min-h-5 min-w-0 items-center gap-2 overflow-hidden text-xs",
					!hasMetadata && (!visibleStatus || separateCluster) && "sr-only",
				)}
			>
				{project}
				{sharedLabel && (
					<span
						className={cn(
							"kb-card-shared hidden shrink-0 items-center rounded-sm border border-current/20 px-1 leading-4",
							projectLabel ? "@[112px]/task-meta:inline-flex" : "@[76px]/task-meta:inline-flex",
						)}
						title={sharedLabel}
					>
						Shared
					</span>
				)}
				{meta}
				{startingStatus}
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
		"kb-compact-task-body relative block w-full min-w-0 px-3 text-left",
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
	const surfaceAttributes = {
		"data-task-card-style": surfaceStyle,
		"data-task-card-meta": hasMetadata ? "true" : undefined,
		"data-task-card-title-accessory": titleAccessory ? "true" : undefined,
		"data-task-card-links-follow": followedByLinks ? "true" : undefined,
	};
	const focusStatus = (
		<span className="kb-card-status-on-focus kb-meta-text col-span-2 mt-0.5 text-xs" aria-hidden="true">
			{statusLabel}
		</span>
	);
	const footerControls = (
		<>
			{hasActions && <div className="kb-board-card-action-reveal">{actions}</div>}
			{indicators}
		</>
	);
	if (twoLineTitles && !hasMetadata && !titleAccessory) {
		// Keep the controls outside the open button. Only line two flows around their actual width.
		return (
			<div
				{...surfaceAttributes}
				className={rootClassName}
				data-attention={attention}
				data-selected={selected || undefined}
				style={tintStyle}
			>
				{onClick && (
					<button
						type="button"
						className="kb-compact-task-trigger absolute inset-0 w-full cursor-pointer rounded-[inherit] focus-visible:outline-2 focus-visible:outline-border-focus"
						aria-current={selected || undefined}
						aria-label={title}
						aria-description={statusLabel}
						title={title}
						onClick={onClick}
						onDoubleClick={onDoubleClick}
					>
						{focusStatus}
					</button>
				)}
				<div
					className="kb-compact-task-title-row kb-task-card-title line-clamp-2 min-h-10 text-[13px] leading-5 font-medium wrap-anywhere text-text-primary"
					data-board-card-header
				>
					<div className="kb-compact-task-footer kb-compact-task-inline-controls" data-board-card-footer>
						{footerControls}
					</div>
					<span aria-hidden={onClick ? true : undefined} title={title}>
						{title}
					</span>
				</div>
			</div>
		);
	}
	if (separateCluster) {
		const taskGrid = "col-span-2 col-start-1 row-span-3 row-start-1 grid grid-cols-subgrid grid-rows-subgrid";
		return (
			<div
				{...surfaceAttributes}
				className={cn(
					rootClassName,
					"grid grid-cols-[minmax(0,1fr)_minmax(0,max-content)] grid-rows-[auto_auto_auto]",
					visibleFooterIndicators && "gap-x-1",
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
					{footerControls}
				</div>
			</div>
		);
	}
	if (!onClick)
		return (
			<div {...surfaceAttributes} className={rootClassName} data-attention={attention} style={tintStyle}>
				{content}
			</div>
		);
	return (
		<button
			{...surfaceAttributes}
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
