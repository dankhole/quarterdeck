import { resolveTaskCardColor } from "@runtime-contract";
import { type CSSProperties, type MouseEvent, type ReactNode, useId } from "react";
import { BoardCardConversation } from "@/components/board/board-card-conversation";
import { ClassicTaskCardChips } from "@/components/board/classic-task-card-chips";
import { TaskCardIndicators } from "@/components/board/task-card-status";
import { ProjectIdentity, type ProjectIdentityValue } from "@/components/shared/project-identity";
import { cn } from "@/components/ui/cn";
import type { NavigationPreloadHandlers } from "@/hooks/app/use-navigation-preload";
import type { RuntimeTaskSessionSummary } from "@/runtime/types";
import { useCardListDisplay } from "@/theme/card-list-display";
import { useClassicStyle } from "@/theme/classic-style";
import type { BoardCard, BoardColumnId } from "@/types";
import type { TaskStatusVisual } from "@/utils/task-status-presentation";

interface RichBoardCardProps extends CardMetadata {
	card: Pick<BoardCard, "id" | "createdAt" | "prompt" | "pinned" | "colorIndex">;
	columnId: BoardColumnId;
	sessionSummary?: RuntimeTaskSessionSummary;
	project?: ProjectIdentityValue;
	unavailable?: boolean;
	displayTitle: string;
	status: { visual: TaskStatusVisual | "starting"; label: string };
	unreadReview?: boolean;
	selected?: boolean;
	readOnly?: boolean;
	interaction?: NavigationPreloadHandlers;
	onOpen?: () => void;
	onDoubleClick?: () => void;
	onUnpin?: () => void;
	failedRestart?: ReactNode;
	titleEditor?: ReactNode;
	launchWarning?: ReactNode;
	cardActions?: ReactNode;
	hasTray?: boolean;
	integrationSummary?: ReactNode;
}

interface CardMetadata {
	dirtyIndicator?: ReactNode;
	agent?: { label: string; tooltip?: string } | null;
	branchLabel?: string | null;
	branchIcon?: ReactNode;
	branchTooltip?: string | null;
	sharedLabel?: string | null;
	changes?: ReactNode;
	changesLabel?: string | null;
}

export function canNavigateFrom(event: MouseEvent<HTMLElement>): boolean {
	return (
		!event.metaKey && !event.ctrlKey && event.target instanceof Node && event.currentTarget.contains(event.target)
	);
}

/** Classic sidebar cards share the rich board's atomic metadata row. */
export function renderBoardCardMetadata({
	classic,
	metaDescriptionId,
	projectIdentity,
	changesLabel,
	dirtyIndicator,
	branchLabel,
	branchTooltip,
	sharedLabel,
	agent: badge,
	changes,
	branchIcon,
}: CardMetadata & { classic: boolean; metaDescriptionId?: string; projectIdentity?: ReactNode }) {
	const metaTitle = [
		changesLabel,
		dirtyIndicator && "Uncommitted changes",
		branchLabel && (branchTooltip ?? branchLabel),
		sharedLabel,
		badge?.tooltip ?? badge?.label,
	]
		.filter(Boolean)
		.join(" · ");
	const metaItemClass = "inline-flex h-5 flex-none items-center gap-1 whitespace-nowrap";
	const cardMeta = (classic ? Boolean(changes || branchLabel) : Boolean(projectIdentity || metaTitle)) && (
		<span
			id={metaDescriptionId}
			className={cn(
				"kb-board-card-meta kb-card-meta min-w-0 flex-1 text-[length:var(--qd-card-detail-size)] font-ui tabular-nums",
				classic && "font-mono",
			)}
			title={metaTitle || undefined}
		>
			{projectIdentity}
			{changes && (
				<span className={metaItemClass}>
					<span>{changes}</span>
				</span>
			)}
			{dirtyIndicator && <span className="sr-only">Uncommitted changes</span>}
			{branchLabel && (
				<span
					className={cn(
						"kb-card-branch inline-flex h-5 min-w-0 items-center gap-1",
						!classic && "whitespace-nowrap",
					)}
				>
					{classic && changes && <span aria-hidden="true">·</span>}
					{branchIcon}
					<span className="truncate" title={classic ? undefined : (branchTooltip ?? branchLabel)}>
						{branchLabel}
					</span>
				</span>
			)}
			{!classic && sharedLabel && (
				<span className={metaItemClass}>
					<span className="kb-card-shared inline-flex font-sans" title={sharedLabel}>
						Shared
					</span>
				</span>
			)}
			{!classic && badge && <span className={metaItemClass}>{badge.label}</span>}
		</span>
	);
	return { cardMeta, metaTitle };
}

/** Project and Activity boards own their data and commands. This renderer never looks up a task by ID. */
export function RichBoardCard({
	card,
	columnId,
	sessionSummary,
	project,
	unavailable,
	displayTitle,
	status,
	unreadReview,
	selected = false,
	readOnly = false,
	interaction,
	onOpen,
	onDoubleClick,
	onUnpin,
	failedRestart,
	titleEditor,
	launchWarning,
	cardActions,
	hasTray,
	integrationSummary,
	...metadata
}: RichBoardCardProps): React.ReactElement {
	const { showStatusIcons, showNewResultNotifications, taskCardStyle, tintCardsByTask, showAgent } =
		useCardListDisplay();
	const classic = useClassicStyle();
	const cardDescriptionId = useId();
	const metaDescriptionId = useId();
	const cardTint = tintCardsByTask ? resolveTaskCardColor(card.id, card.colorIndex) : undefined;
	const tintStyle: CSSProperties & { "--task-card-tint"?: string } = cardTint ? { "--task-card-tint": cardTint } : {};
	const attention = status.visual === "needs_input" || status.visual === "failed" ? status.visual : undefined;
	const { dirtyIndicator, changes, sharedLabel, branchLabel } = metadata;
	const badge = showAgent ? metadata.agent : null;
	// Interactive cards already name the project in their link label.
	const projectIdentity = project && (
		<span className="mr-auto flex min-w-0" aria-hidden={onOpen ? true : undefined}>
			<ProjectIdentity project={project} />
		</span>
	);
	const { cardMeta, metaTitle } = renderBoardCardMetadata({
		...metadata,
		agent: badge,
		classic,
		metaDescriptionId,
		projectIdentity: !classic && projectIdentity,
	});
	const starting = status.visual === "starting";
	const indicators = status.visual !== "starting" && (
		<TaskCardIndicators
			statusId={cardDescriptionId}
			unreadReview={showNewResultNotifications && unreadReview}
			visual={status.visual}
			label={status.label}
			showIcon={showStatusIcons}
			tooltip={!onOpen}
			pinned={card.pinned}
			onUnpin={classic ? onUnpin : undefined}
			restart={classic ? failedRestart : undefined}
			dirtyIndicator={dirtyIndicator}
			placement={classic ? "header" : "footer"}
		/>
	);
	return (
		<div
			className={cn(
				"kb-board-card-shell min-w-0 border border-border kb-board-card-shell-rich task-card-attention flex h-full min-h-40 flex-col rounded-[9px] px-3.5 pt-3 pb-1",
				onOpen &&
					"cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-border-focus",
				cardTint && "kb-board-card-tinted",
				unavailable && "opacity-60",
			)}
			style={cardTint ? tintStyle : undefined}
			data-task-card-style={classic ? undefined : taskCardStyle}
			data-board-card-tray={!classic && hasTray ? "true" : undefined}
			data-task-id={card.id}
			data-column-id={columnId}
			data-selected={selected}
			data-attention={attention}
			{...(onOpen
				? {
						role: "link",
						tabIndex: 0,
						"aria-label": `Open ${displayTitle}${project ? ` in ${project.name}` : ""}`,
						"aria-describedby":
							cardMeta && metaTitle ? `${cardDescriptionId} ${metaDescriptionId}` : cardDescriptionId,
						onClick: (event: MouseEvent<HTMLElement>) => {
							if (canNavigateFrom(event)) onOpen();
						},
						onDoubleClick: (event: MouseEvent<HTMLElement>) => {
							if (canNavigateFrom(event)) onDoubleClick?.();
						},
						onKeyDown: (event: React.KeyboardEvent<HTMLElement>) => {
							if (event.target === event.currentTarget && event.key === "Enter") {
								event.preventDefault();
								onOpen();
							}
						},
					}
				: {})}
			{...interaction}
		>
			<div className={classic ? "kb-classic-card-header" : "flex min-w-0 items-start gap-2"} data-board-card-header>
				{classic && indicators}
				{titleEditor || (
					<p
						className={cn(
							"kb-task-card-title m-0 min-w-0 flex-1 text-text-primary",
							classic
								? "truncate text-sm font-ui"
								: "line-clamp-2 wrap-anywhere text-[length:var(--qd-card-title-size)] leading-[1.35] font-[number:var(--qd-weight-card-title)]",
						)}
						title={displayTitle}
					>
						{displayTitle}
					</p>
				)}
				{launchWarning}
				{classic && cardActions && <div className="kb-classic-card-actions">{cardActions}</div>}
			</div>
			{unavailable && <p className="mt-1 text-xs text-readable-status-orange">Folder unavailable</p>}
			{!classic && onOpen && (
				<p className="kb-card-status-on-focus kb-meta-text mt-1 text-xs" aria-hidden="true">
					{status.label}
				</p>
			)}
			<BoardCardConversation
				card={card}
				starting={starting}
				columnId={columnId}
				summary={sessionSummary}
				readOnly={readOnly}
				integrationSummary={integrationSummary}
				cardMeta={cardMeta}
				hasVisibleMetadata={Boolean(project || changes || sharedLabel || branchLabel || badge)}
				cardMetaTitle={metaTitle || undefined}
				cardActions={!classic && cardActions}
				cardStatus={!classic && indicators}
				classic={classic}
				classicChips={
					classic && (
						<>
							{projectIdentity}
							<ClassicTaskCardChips
								status={status.visual === "starting" ? null : status.visual}
								statusLabel={status.label}
								showStatus={showStatusIcons}
								agent={badge}
								sharedLabel={sharedLabel}
							/>
						</>
					)
				}
			/>
		</div>
	);
}
