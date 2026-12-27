import { resolveTaskCardColor, sessionSummaryMatchesTask } from "@runtime-contract";
import { AlertCircle, GitBranch, GitCommitHorizontal } from "lucide-react";
import { type CSSProperties, type MouseEvent, memo } from "react";
import {
	type BoardCardActionCallbacks,
	BoardCardActions,
	RestartSessionAction,
	StartTaskAction,
	stopCardActionEvent,
} from "@/components/board/board-card-actions";
import { CompactTaskCard } from "@/components/board/compact-task-card";
import { canNavigateFrom, RichBoardCard, renderBoardCardMetadata } from "@/components/board/rich-board-card";
import { TaskCardIndicators } from "@/components/board/task-card-status";
import { UncommittedChangesIndicator } from "@/components/board/uncommitted-changes-indicator";
import { TaskIntegrationSummary } from "@/components/integrations/task-integration-summary";
import { InlineTitleEditor } from "@/components/task/inline-title-editor";
import { cn } from "@/components/ui/cn";
import { Tooltip, TruncateTooltip } from "@/components/ui/tooltip";
import { WorkTaskMetadata } from "@/components/work/work-task-indicator";
import { useBoardCard } from "@/hooks/board/use-board-card";
import { useTaskInteraction } from "@/hooks/board/use-task-interaction";
import type { RuntimeTaskSessionSummary } from "@/runtime/types";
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
	readOnly?: boolean;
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
	readOnly = false,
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
		taskCardStyle,
		sidebarCardStyle,
		tintCardsByTask,
		tintSidebarCards,
	} = useCardListDisplay();
	const classic = useClassicStyle();
	const opensCard = !readOnly && isCardInteractive && Boolean(onClick);
	const interaction = useTaskInteraction({
		card,
		sessionSummary,
		disabled: !opensCard || isEditingTitle,
	});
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
	const metadata = {
		agent,
		dirtyIndicator: uncommitted,
		branchLabel,
		branchIcon,
		branchTooltip: showDetachedWorktreeHint ? `Detached worktree ${branchLabel}` : reviewBranchTooltip,
		sharedLabel,
		changes,
		changesLabel,
	};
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
	const startAction = (classic || compactActions) && !readOnly && !failed && canStart && actions.onStart && (
		<StartTaskAction cardId={card.id} onStart={actions.onStart} />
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
			startAction={startAction}
		/>
	);
	const integrationSummary = (card.pullRequestLink || card.jiraLink) && (
		<TaskIntegrationSummary card={card} linkOnly={isTrashCard} compact={(!classic || isTrashCard) && !rich} />
	);
	const hasRichTray =
		rich &&
		!classic &&
		!readOnly &&
		!isEditingTitle &&
		Boolean(
			failedRestart ||
				restartAction ||
				onTogglePin ||
				onUpdateTitle ||
				(canStart && actions.onEdit) ||
				actions.onMoveToTrash ||
				isMoveToTrashLoading,
		);
	if (rich)
		return (
			<RichBoardCard
				card={card}
				columnId={columnId}
				sessionSummary={sessionSummary}
				displayTitle={displayTitle}
				status={status}
				unreadReview={unreadReview}
				selected={selected}
				readOnly={readOnly}
				interaction={interaction}
				onOpen={opensCard ? () => onClick?.(card.id) : undefined}
				onDoubleClick={onDoubleClick}
				onUnpin={unpin}
				failedRestart={failedRestart}
				titleEditor={titleEditor}
				launchWarning={launchWarning}
				cardActions={cardActions}
				hasTray={hasRichTray}
				integrationSummary={
					<WorkTaskMetadata taskId={card.id} taskCreatedAt={card.createdAt}>
						{integrationSummary}
					</WorkTaskMetadata>
				}
				{...metadata}
			/>
		);
	const tintStyle: CSSProperties & { "--task-card-tint"?: string } = cardTint ? { "--task-card-tint": cardTint } : {};
	return (
		<div
			className={cn(
				"kb-board-card-shell min-w-0 border border-border",
				boardTrashRow
					? "kb-board-card-shell-trash flex h-full flex-col gap-1.5 rounded-[7px] px-3 py-2.5"
					: "kb-board-card-shell-compact task-card-attention",
				cardTint && "kb-board-card-tinted",
			)}
			style={cardTint ? tintStyle : undefined}
			data-task-card-style={classic || layout === "sidebar" ? undefined : taskCardStyle}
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
			{...interaction}
		>
			{boardTrashRow ? (
				<>
					<div
						className={cn(
							"kb-task-card-title wrap-anywhere text-text-primary",
							classic ? "text-sm font-ui" : "text-[length:var(--qd-card-title-size)] font-ui",
						)}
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
							<span
								className={cn("kb-card-meta shrink-0 text-xs font-ui", classic && "font-mono")}
								title={agent.tooltip}
							>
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
									? renderBoardCardMetadata({ ...metadata, classic }).cardMeta
									: (changeCounts || branchLabel) && (
											<span className="kb-card-meta flex min-w-0 flex-1 items-center gap-2">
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
