import { resolveTaskCardColor, sessionSummaryMatchesTask } from "@runtime-contract";
import { AlertCircle, Folder, GitBranch, GitCommitHorizontal } from "lucide-react";
import { type CSSProperties, type MouseEvent, memo, useId } from "react";
import {
	type BoardCardActionCallbacks,
	BoardCardActions,
	RestartSessionAction,
	StartTaskAction,
	stopCardActionEvent,
} from "@/components/board/board-card-actions";
import { BoardCardConversation } from "@/components/board/board-card-conversation";
import { ClassicTaskCardChips } from "@/components/board/classic-task-card-chips";
import { CompactTaskCard } from "@/components/board/compact-task-card";
import { TaskCardIndicators } from "@/components/board/task-card-status";
import { UncommittedChangesIndicator } from "@/components/board/uncommitted-changes-indicator";
import { TaskIntegrationSummary } from "@/components/integrations/task-integration-summary";
import { InlineTitleEditor } from "@/components/task/inline-title-editor";
import { cn } from "@/components/ui/cn";
import { Tooltip, TruncateTooltip } from "@/components/ui/tooltip";
import { WorkTaskMetadata } from "@/components/work/work-task-indicator";
import { useBoardCard } from "@/hooks/board/use-board-card";
import type { RuntimeTaskSessionSummary } from "@/runtime/types";
import type { BoardReplyScope } from "@/state/board-reply-drafts";
import { useCardListDisplay } from "@/theme/card-list-display";
import { useClassicStyle } from "@/theme/classic-style";
import type { BoardCard as BoardCardModel, BoardColumnId } from "@/types";
import { taskChangeCounts } from "@/utils/board-card-display";
import { presentTaskStatus } from "@/utils/task-status-presentation";

interface BoardCardProps extends BoardCardActionCallbacks {
	card: BoardCardModel;
	layout?: "board" | "sidebar";
	columnId: BoardColumnId;
	sessionSummary?: RuntimeTaskSessionSummary;
	unreadReview?: boolean;
	selected?: boolean;
	onClick?: (taskId: string) => void;
	onDoubleClick?: () => void;
	onRegenerateTitle?: (taskId: string) => void;
	onUpdateTitle?: (taskId: string, title: string) => void;
	isMoveToTrashLoading?: boolean;
	onTerminalWarmup?: (taskId: string) => void;
	onTerminalCancelWarmup?: (taskId: string) => void;
	readOnly?: boolean;
	replyScope?: BoardReplyScope;
}

function canNavigateFrom(event: MouseEvent<HTMLElement>): boolean {
	return (
		!event.metaKey && !event.ctrlKey && event.target instanceof Node && event.currentTarget.contains(event.target)
	);
}

export const BoardCard = memo(function BoardCard({
	card,
	layout = "sidebar",
	columnId,
	sessionSummary,
	unreadReview,
	selected = false,
	onClick,
	onDoubleClick,
	onRestartSession,
	onTogglePin,
	onRegenerateTitle,
	onUpdateTitle,
	isMoveToTrashLoading = false,
	onTerminalWarmup,
	onTerminalCancelWarmup,
	readOnly = false,
	replyScope,
	...actions
}: BoardCardProps): React.ReactElement {
	const {
		reviewWorktreeSnapshot,
		isEditingTitle,
		openTitleEditor,
		closeTitleEditor,
		isTrashCard,
		isCardInteractive,
		isSharedCheckout,
		isSessionPathDiverged,
		displayTitle,
		canStart,
		canAttachTerminal,
		isSessionDead,
		isSessionRestartable,
		showProjectStatus,
		reviewBranchLabel,
		reviewBranchTooltip,
		showDetachedWorktreeHint,
		showUncommittedChangesIndicator,
		agentBadge,
	} = useBoardCard({
		card,
		columnId,
		sessionSummary,
		onRestartSession: readOnly ? undefined : onRestartSession,
	});
	const {
		showAgent,
		showLineCounts,
		showStatusIcons,
		showNewResultNotifications,
		taskCardStyle,
		sidebarCardStyle,
		tintCardsByTask,
		tintSidebarCards,
	} = useCardListDisplay();
	const classic = useClassicStyle();
	const cardDescriptionId = useId();
	const metaDescriptionId = useId();
	const opensCard = !readOnly && isCardInteractive && Boolean(onClick);
	const currentSummary = sessionSummary && sessionSummaryMatchesTask(card, sessionSummary) ? sessionSummary : null;
	const status = presentTaskStatus(currentSummary);
	const attention =
		!isTrashCard && (status.visual === "needs_input" || status.visual === "failed") ? status.visual : undefined;
	const agent = showAgent ? agentBadge : null;
	const sharedLabel = isSharedCheckout
		? canStart
			? "Will use project folder (not isolated)"
			: "Shared project folder (not isolated)"
		: null;
	const branchLabel = (showProjectStatus && reviewBranchLabel) || (card.baseRef ? `from ${card.baseRef}` : null);
	const branchIcon = showDetachedWorktreeHint ? (
		<span
			role="img"
			aria-label="Detached worktree"
			title={reviewBranchTooltip ?? undefined}
			className="inline-block shrink-0 text-card-icon align-middle"
		>
			<GitCommitHorizontal size={12} aria-hidden="true" />
		</span>
	) : (
		<GitBranch size={12} className="inline-block shrink-0 text-card-icon align-middle" aria-hidden="true" />
	);
	const changeCounts = showLineCounts && !isTrashCard ? taskChangeCounts(reviewWorktreeSnapshot) : null;
	const changesLabel = changeCounts ? Object.values(changeCounts).filter(Boolean).join(" ") : null;
	const changes = changeCounts && (
		<>
			<span>{changeCounts.files}</span>
			{changeCounts.additions && (
				<>
					{" "}
					<span className="kb-card-additions">{changeCounts.additions}</span>
				</>
			)}
			{changeCounts.deletions && (
				<>
					{" "}
					<span className="text-readable-status-red">{changeCounts.deletions}</span>
				</>
			)}
		</>
	);
	const uncommitted = showUncommittedChangesIndicator && (
		<UncommittedChangesIndicator changedFiles={reviewWorktreeSnapshot?.changedFiles} />
	);
	const metaTitle = [
		changesLabel,
		uncommitted && "Uncommitted changes",
		branchLabel &&
			(showDetachedWorktreeHint ? `Detached worktree ${branchLabel}` : (reviewBranchTooltip ?? branchLabel)),
		sharedLabel,
		agent?.tooltip,
	]
		.filter(Boolean)
		.join(" · ");
	const metaItemClass = "inline-flex h-5 flex-none items-center gap-1 whitespace-nowrap";
	// Items are atomic and in priority order. The footer clips subsequent flex lines.
	const cardMeta = (classic ? Boolean(changeCounts || branchLabel) : metaTitle) && (
		<span
			id={metaDescriptionId}
			className="kb-board-card-meta kb-card-meta min-w-0 flex-1 font-mono text-xs tabular-nums"
			title={metaTitle}
		>
			{changes && (
				<span className={metaItemClass}>
					<span>{changes}</span>
				</span>
			)}
			{uncommitted && <span className="sr-only">Uncommitted changes</span>}
			{branchLabel && (
				<span
					className={
						classic
							? "inline-flex h-5 min-w-0 items-center gap-1"
							: "inline-flex h-5 min-w-0 flex-[0_1_auto] items-center gap-1 whitespace-nowrap"
					}
				>
					{classic && changes && <span aria-hidden="true">·</span>}
					{branchIcon}
					{classic ? (
						<span className="truncate">{branchLabel}</span>
					) : (
						<span className="truncate" title={reviewBranchTooltip ?? branchLabel}>
							{branchLabel}
						</span>
					)}
				</span>
			)}
			{!classic && sharedLabel && (
				<span className={metaItemClass}>
					<span
						className="kb-card-shared inline-flex items-center gap-1 font-sans text-xs leading-tight"
						title={sharedLabel}
					>
						<Folder size={12} aria-hidden="true" />
						Shared
					</span>
				</span>
			)}
			{!classic && agent && <span className={metaItemClass}>{agent.label}</span>}
		</span>
	);
	const launchWarning = isSessionPathDiverged ? (
		<Tooltip content="Agent session was launched from a different directory than this task's assigned identity. Restart the task to realign it.">
			<AlertCircle
				size={12}
				role="img"
				aria-label="Agent session directory differs from task"
				className="shrink-0 text-status-orange"
			/>
		</Tooltip>
	) : null;
	const titleEditor = !readOnly && isEditingTitle && onUpdateTitle && (
		<InlineTitleEditor
			cardId={card.id}
			currentTitle={card.title}
			onSave={onUpdateTitle}
			onClose={closeTitleEditor}
			onRegenerate={onRegenerateTitle}
			stopEvent={stopCardActionEvent}
		/>
	);

	const rich = layout === "board" && !isTrashCard;
	const boardTrashRow = layout === "board" && isTrashCard;
	const cardTint =
		tintCardsByTask && (layout === "board" || tintSidebarCards)
			? resolveTaskCardColor(card.id, card.colorIndex)
			: undefined;
	const compactActions = layout === "sidebar";
	const openCard = (event: MouseEvent<HTMLElement>) => {
		if (opensCard && canNavigateFrom(event)) onClick?.(card.id);
	};
	const openCardFromDoubleClick = (event: MouseEvent<HTMLElement>) => {
		if (opensCard && canNavigateFrom(event)) onDoubleClick?.();
	};
	const failed = status.visual === "failed";
	const startAction = !readOnly && !failed && canStart && actions.onStart && (
		<StartTaskAction cardId={card.id} onStart={actions.onStart} iconOnly={classic || compactActions} />
	);
	const canRestart = isSessionRestartable || !isSessionDead;
	// Retry a failed first launch through Start; never ask Restart to resume a chat that did not exist.
	const retry = canStart ? actions.onStart : onRestartSession;
	const failedRestart = !readOnly && !isTrashCard && failed && retry && (
		<RestartSessionAction
			cardId={card.id}
			onRestartSession={retry}
			failed
			tray={rich && !classic}
			disabled={!canStart && !canRestart}
		/>
	);
	const restartAction = !readOnly && !isTrashCard && !failed && !canStart && onRestartSession && canRestart && (
		<RestartSessionAction
			cardId={card.id}
			onRestartSession={onRestartSession}
			force={columnId === "in_progress" && !isSessionDead}
		/>
	);
	const unpin = !readOnly && !isEditingTitle && onTogglePin ? () => onTogglePin(card.id) : undefined;
	const hasCompactActions = Boolean(
		(!isEditingTitle && (onUpdateTitle || (canStart && actions.onEdit) || (!card.pinned && onTogglePin))) ||
			startAction ||
			(columnId === "trash" && actions.onRestoreFromTrash) ||
			failedRestart ||
			restartAction ||
			actions.onMoveToTrash ||
			isMoveToTrashLoading,
	);
	const cardActions = !readOnly && (
		<BoardCardActions
			{...actions}
			onTogglePin={onTogglePin}
			card={card}
			columnId={columnId}
			compact={compactActions}
			richTray={rich && !classic}
			classicSidebar={compactActions && classic}
			isSessionDead={isSessionDead}
			isMoveToTrashLoading={isMoveToTrashLoading}
			isEditingTitle={isEditingTitle}
			onEditTitle={onUpdateTitle && openTitleEditor}
			onEditPrompt={canStart ? actions.onEdit : undefined}
			restartAction={
				rich && !classic && failedRestart ? (
					<span className="relative mx-1 flex size-6 shrink-0">{failedRestart}</span>
				) : (
					restartAction
				)
			}
			startAction={(classic || compactActions) && startAction}
		/>
	);
	const integrationSummary = (card.pullRequestLink || card.jiraLink) && (
		<TaskIntegrationSummary card={card} linkOnly={isTrashCard} compact={(!classic || isTrashCard) && !rich} />
	);
	const isRichLink = rich && opensCard;
	const richIndicators = rich && (
		<TaskCardIndicators
			statusId={cardDescriptionId}
			unreadReview={showNewResultNotifications && unreadReview}
			visual={status.visual}
			label={status.label}
			showIcon={showStatusIcons}
			tooltip={!isRichLink}
			pinned={card.pinned}
			onUnpin={classic ? unpin : undefined}
			restart={classic ? failedRestart : undefined}
			dirtyIndicator={uncommitted}
			placement={classic ? "header" : "footer"}
		/>
	);
	const hasRichTray =
		rich &&
		!classic &&
		!readOnly &&
		!isEditingTitle &&
		Boolean(
			startAction ||
				failedRestart ||
				restartAction ||
				(opensCard && status.visual === "needs_input") ||
				(replyScope && currentSummary) ||
				onTogglePin ||
				onUpdateTitle ||
				actions.onEdit ||
				actions.onMoveToTrash ||
				isMoveToTrashLoading,
		);
	const tintStyle: CSSProperties & { "--task-card-tint"?: string } = cardTint ? { "--task-card-tint": cardTint } : {};
	return (
		<div
			className={cn(
				"kb-board-card-shell min-w-0 border border-border",
				rich
					? "kb-board-card-shell-rich task-card-attention flex h-full min-h-40 flex-col rounded-[9px] px-3.5 pt-3 pb-1"
					: boardTrashRow
						? "kb-board-card-shell-trash flex h-full flex-col gap-1.5 rounded-[7px] px-3 py-2.5"
						: "kb-board-card-shell-compact task-card-attention rounded-[7px]",
				isRichLink &&
					"cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-border-focus",
				cardTint && "kb-board-card-tinted",
			)}
			style={cardTint ? tintStyle : undefined}
			data-task-card-style={classic || layout === "sidebar" ? undefined : taskCardStyle}
			data-board-card-tray={hasRichTray ? "true" : undefined}
			data-sidebar-card-style={!classic && layout === "sidebar" ? sidebarCardStyle : undefined}
			data-sidebar-card-actions={
				!classic && layout === "sidebar" && !readOnly && !isEditingTitle && (hasCompactActions || unpin)
					? "true"
					: undefined
			}
			data-task-id={card.id}
			data-column-id={columnId}
			data-selected={selected}
			data-attention={attention}
			{...(isRichLink
				? {
						role: "link",
						tabIndex: 0,
						"aria-label": `Open ${displayTitle}`,
						"aria-describedby": cardMeta ? `${cardDescriptionId} ${metaDescriptionId}` : cardDescriptionId,
						onClick: openCard,
						onDoubleClick: openCardFromDoubleClick,
						onKeyDown: (event: React.KeyboardEvent<HTMLElement>) => {
							if (event.target === event.currentTarget && event.key === "Enter") {
								event.preventDefault();
								onClick?.(card.id);
							}
						},
					}
				: {})}
			onMouseEnter={() => {
				if (!readOnly && canAttachTerminal) onTerminalWarmup?.(card.id);
			}}
			onMouseLeave={() => onTerminalCancelWarmup?.(card.id)}
		>
			{rich ? (
				<>
					<div
						className={classic ? "kb-classic-card-header" : "flex min-w-0 items-start gap-2"}
						data-board-card-header
					>
						{classic && richIndicators}
						{titleEditor || (
							<p
								className={cn(
									"kb-task-card-title m-0 min-w-0 flex-1 text-sm text-text-primary",
									classic ? "truncate font-semibold" : "line-clamp-2 wrap-anywhere leading-[1.35] font-medium",
								)}
								title={displayTitle}
							>
								{displayTitle}
							</p>
						)}
						{launchWarning}
						{classic && !readOnly && <div className="kb-classic-card-actions">{cardActions}</div>}
					</div>
					{!classic && isRichLink && (
						<p className="kb-card-status-on-focus kb-meta-text mt-1 text-xs" aria-hidden="true">
							{status.label}
						</p>
					)}
					<BoardCardConversation
						card={card}
						columnId={columnId}
						hasVisibleNeedsInputCue={attention === "needs_input"}
						summary={sessionSummary}
						replyScope={replyScope}
						readOnly={readOnly}
						primaryAction={!classic && startAction}
						onOpenTask={opensCard ? openCard : undefined}
						integrationSummary={
							<WorkTaskMetadata taskId={card.id} taskCreatedAt={card.createdAt}>
								{integrationSummary}
							</WorkTaskMetadata>
						}
						cardMeta={cardMeta}
						hasVisibleMetadata={Boolean(changeCounts || sharedLabel || branchLabel || agent)}
						cardMetaTitle={metaTitle || undefined}
						cardActions={!classic && cardActions}
						cardStatus={!classic && richIndicators}
						classic={classic}
						classicChips={
							classic && (
								<ClassicTaskCardChips
									status={status.visual}
									statusLabel={status.label}
									showStatus={showStatusIcons}
									agent={agent}
									sharedLabel={sharedLabel}
								/>
							)
						}
					/>
				</>
			) : boardTrashRow ? (
				<>
					<div
						className="kb-task-card-title text-sm font-medium wrap-anywhere text-text-primary"
						data-board-card-header
					>
						{displayTitle}
					</div>
					{integrationSummary && <div className="mt-0.5">{integrationSummary}</div>}
					<div
						className="mt-auto flex min-w-0 flex-wrap items-center gap-2"
						data-board-card-footer
						data-task-card-meta={agent ? "true" : undefined}
					>
						{agent && (
							<span className="kb-card-meta shrink-0 font-mono text-xs" title={agent.tooltip}>
								{agent.label}
							</span>
						)}
						<div className="ml-auto flex shrink-0 items-center gap-1">
							{cardActions}
							<TaskCardIndicators
								visual={status.visual}
								label={status.label}
								showIcon={showStatusIcons}
								pinned={card.pinned}
								inTrash
								onUnpin={unpin}
							/>
						</div>
					</div>
				</>
			) : (
				// The shell paints the tint, selection ring, and attention bar behind the compact contents.
				<div className="rounded-[inherit]">
					{titleEditor ? (
						<div className="flex min-h-15 items-center px-3 py-2" data-board-card-header>
							{titleEditor}
						</div>
					) : (
						<CompactTaskCard
							status={status.visual}
							unreadReview={!isTrashCard && unreadReview}
							statusLabel={isTrashCard ? "In Trash" : status.label}
							title={displayTitle}
							agentLabel={agentBadge?.label ?? ""}
							agentTooltip={agentBadge?.tooltip}
							sharedLabel={sharedLabel}
							links={classic && integrationSummary}
							selected={selected}
							pinned={card.pinned}
							inTrash={isTrashCard}
							onUnpin={unpin}
							restart={failedRestart}
							dirtyIndicator={uncommitted}
							actions={classic || hasCompactActions ? cardActions : undefined}
							titleAccessory={launchWarning}
							meta={
								classic
									? cardMeta
									: (changeCounts || branchLabel) && (
											<span className="kb-card-meta flex min-w-0 flex-1 items-center gap-2 font-mono">
												{branchLabel && (
													<span
														className="flex min-w-0 flex-1 items-center gap-1"
														title={reviewBranchTooltip ?? branchLabel}
													>
														{branchIcon}
														<TruncateTooltip content={reviewBranchTooltip ?? branchLabel}>
															<span className="truncate">{branchLabel}</span>
														</TruncateTooltip>
													</span>
												)}
												{changeCounts && (
													<span
														className="min-w-0 truncate tabular-nums"
														title={changesLabel ?? undefined}
													>
														{changes}
													</span>
												)}
											</span>
										)
							}
							embedded
							followedByLinks={Boolean(integrationSummary)}
							className={isTrashCard ? "line-through" : undefined}
							onClick={opensCard ? openCard : undefined}
							onDoubleClick={opensCard && onDoubleClick ? openCardFromDoubleClick : undefined}
						/>
					)}
					{(!classic || titleEditor) && integrationSummary && (
						<div className="kb-compact-task-links mt-[3px] px-3 pb-2">{integrationSummary}</div>
					)}
				</div>
			)}
		</div>
	);
});
