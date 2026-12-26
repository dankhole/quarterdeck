import { resolveTaskCardColor } from "@runtime-contract";
import { GitBranch, PinOff } from "lucide-react";
import { type CSSProperties, type MouseEventHandler, type ReactNode, useId } from "react";
import { TaskAction } from "@/components/board/board-card-actions";
import { ClassicTaskCardChips } from "@/components/board/classic-task-card-chips";
import { TaskCardIndicators, useTaskCardIndicatorLayout } from "@/components/board/task-card-status";
import { ProjectIdentity, type ProjectIdentityValue } from "@/components/shared/project-identity";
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
	/** Activity-only branch metadata; Classic keeps its existing presentation. */
	branch?: string | null;
	/** Explicit base reference, not a current branch. */
	baseRef?: string | null;
	project?: ProjectIdentityValue;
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
	branch,
	baseRef,
	project,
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
	const { showAgent, showStatusIcons, sidebarCardStyle, tintCardsByTask, tintSidebarCards, twoLineTitles } =
		useCardListDisplay();
	const classic = useClassicStyle();
	const metadataId = useId();
	const statusId = useId();
	const dirtyId = useId();
	// Embedded cards are painted by the BoardCard shell, including the link row.
	const tint =
		!embedded && tintCardsByTask && tintSidebarCards && tintIdentity
			? resolveTaskCardColor(tintIdentity.id, tintIdentity.colorIndex)
			: undefined;
	const tintStyle: (CSSProperties & { "--task-card-tint": string }) | undefined = tint
		? { "--task-card-tint": tint }
		: undefined;
	const visibleAgent = showAgent && agentLabel;
	const { visibleStatus } = useTaskCardIndicatorLayout({
		visual: status,
		showIcon: showStatusIcons,
		inTrash,
		unreadReview,
		dirtyIndicator,
	});
	const signalCount =
		status === "starting" ? 0 : Number(Boolean(pinned)) + Number(visibleStatus) + Number(Boolean(dirtyIndicator));
	const projectMetadata = project && <ProjectIdentity project={project} />;
	const attention = !inTrash && (status === "needs_input" || status === "failed") ? status : undefined;
	const startingStatus = status === "starting" && (
		<span role="status" className="shrink-0">
			{statusLabel}
		</span>
	);
	const indicators = status !== "starting" && (
		<TaskCardIndicators
			visual={status}
			unreadReview={unreadReview}
			label={statusLabel}
			showIcon={showStatusIcons}
			tooltip={!onClick}
			pinned={pinned}
			inTrash={inTrash}
			onUnpin={classic ? onUnpin : undefined}
			restart={classic ? restart : undefined}
			dirtyIndicator={dirtyIndicator}
			placement={classic ? "header" : "footer"}
			sidebar={!classic}
		/>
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
							aria-describedby={projectMetadata || meta ? metadataId : undefined}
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
				{(projectMetadata || meta || startingStatus) && (
					<div id={metadataId} className="kb-classic-sidebar-meta flex min-w-0 items-center gap-2">
						{projectMetadata}
						{startingStatus}
						{meta}
					</div>
				)}
				{links}
			</div>
		);
	}

	const branchLabel = branch || (baseRef ? `from ${baseRef}` : null);
	const hasMetadata = Boolean(project || sharedLabel || branchLabel || meta || visibleAgent || startingStatus);
	const hasActions = Boolean(actions || restart || (pinned && onUnpin));
	const content = (
		<>
			<span className="kb-compact-task-title-row flex min-w-0 items-center gap-1.5" data-board-card-header>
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
			{hasMetadata && (
				<span
					id={metadataId}
					className="kb-meta-text @container/task-meta mt-1 flex min-h-5 min-w-0 items-center gap-2 overflow-hidden text-xs"
				>
					{projectMetadata}
					{meta}
					{startingStatus}
					{branchLabel && (
						<span
							className={cn(
								"kb-card-meta hidden min-w-0 items-center gap-1",
								sharedLabel
									? "max-w-[35%] @[190px]/task-meta:inline-flex"
									: "max-w-[55%] @[150px]/task-meta:inline-flex",
							)}
							title={branchLabel}
						>
							<GitBranch size={12} className="shrink-0 text-card-icon" aria-hidden="true" />
							<span className="truncate">{branchLabel}</span>
						</span>
					)}
					{sharedLabel && (
						<span
							className={cn(
								"kb-card-shared ml-auto hidden shrink-0 items-center rounded-sm border border-current/20 px-1 leading-4",
								project ? "@[112px]/task-meta:inline-flex" : "@[76px]/task-meta:inline-flex",
							)}
							title={sharedLabel}
						>
							Shared
						</span>
					)}
					{visibleAgent && (
						<span className="kb-card-meta ml-auto min-w-0 max-w-[40%] truncate" title={agentLabel}>
							{agentLabel}
						</span>
					)}
				</span>
			)}
		</>
	);
	return (
		<div
			className={cn(
				"kb-compact-task-body relative flex w-full min-w-0 flex-col justify-center px-3 text-left",
				embedded
					? "rounded-[inherit] focus-visible:outline-offset-[-1px]"
					: "kb-compact-task-card task-card-attention rounded-[7px] border border-border",
				tint && "kb-board-card-tinted",
				className,
			)}
			data-sidebar-card-style={embedded ? undefined : sidebarCardStyle}
			data-sidebar-card-actions={hasActions ? "true" : undefined}
			data-sidebar-signal-count={signalCount || undefined}
			data-task-card-meta={hasMetadata ? "true" : undefined}
			data-task-card-links-follow={followedByLinks ? "true" : undefined}
			data-attention={attention}
			data-selected={selected || undefined}
			style={tintStyle}
		>
			{onClick ? (
				<button
					type="button"
					className="kb-compact-task-trigger flex min-w-0 flex-col justify-center rounded-[inherit] text-left focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-border-focus"
					aria-current={selected || undefined}
					aria-describedby={[hasMetadata && metadataId, statusId, dirtyIndicator && dirtyId]
						.filter(Boolean)
						.join(" ")}
					title={statusLabel}
					onClick={onClick}
					onDoubleClick={onDoubleClick}
				>
					{content}
					<span id={statusId} className="sr-only">
						{statusLabel}
					</span>
					{dirtyIndicator && (
						<span id={dirtyId} className="sr-only">
							Uncommitted changes
						</span>
					)}
					<span className="kb-card-status-on-focus kb-meta-text text-xs" aria-hidden="true">
						{statusLabel}
					</span>
				</button>
			) : (
				<div className="kb-compact-task-trigger flex min-w-0 flex-col justify-center">{content}</div>
			)}
			<div className="kb-compact-task-signals">{indicators}</div>
			{hasActions && (
				<div className="kb-compact-task-tray kb-compact-task-footer" data-board-card-footer>
					<div className="kb-board-card-action-reveal">
						{actions}
						{restart && <span className="relative flex size-6 shrink-0">{restart}</span>}
						{pinned && onUnpin && (
							<TaskAction label="Unpin task" icon={<PinOff size={14} aria-hidden="true" />} onClick={onUnpin} />
						)}
					</div>
				</div>
			)}
		</div>
	);
}
