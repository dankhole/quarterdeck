import { Draggable, type DraggableProvided, type DraggableStateSnapshot } from "@hello-pangea/dnd";
import { resolveTaskCardColor, sessionSummaryMatchesTask } from "@runtime-contract";
import { AlertCircle, GitBranch, GitCommitHorizontal, GripVertical } from "lucide-react";
import { type CSSProperties, type MouseEvent, memo, type ReactNode, useId } from "react";
import { createPortal } from "react-dom";
import {
	type BoardCardActionCallbacks,
	BoardCardActions,
	RestartSessionAction,
	StartTaskAction,
	stopCardActionEvent,
} from "@/components/board/board-card-actions";
import { BoardCardConversation } from "@/components/board/board-card-conversation";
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
import type { BoardCard as BoardCardModel, BoardColumnId } from "@/types";
import { taskChangeCounts } from "@/utils/board-card-display";
import { presentTaskStatus } from "@/utils/task-status-presentation";

interface BoardCardProps extends BoardCardActionCallbacks {
	card: BoardCardModel;
	index: number;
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
	draggable?: boolean;
	readOnly?: boolean;
	rich?: boolean;
	dragHandle?: ReactNode;
	replyScope?: BoardReplyScope;
}

function canNavigateFrom(event: MouseEvent<HTMLElement>): boolean {
	return (
		!event.metaKey && !event.ctrlKey && event.target instanceof Node && event.currentTarget.contains(event.target)
	);
}

export const BoardCard = memo(function BoardCard({
	card,
	index,
	columnId,
	sessionSummary,
	unreadReview,
	selected = false,
	onClick,
	onDoubleClick,
	onRestartSession,
	onRegenerateTitle,
	onUpdateTitle,
	isMoveToTrashLoading = false,
	onTerminalWarmup,
	onTerminalCancelWarmup,
	draggable = true,
	readOnly = false,
	rich = false,
	dragHandle,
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
	const { showAgent, showLineCounts, showStatusIcons, showNewResultNotifications, tintCardsByTask, tintSidebarCards } =
		useCardListDisplay();
	const cardDescriptionId = useId();
	const metaDescriptionId = useId();
	const opensCard = !readOnly && isCardInteractive && Boolean(onClick);
	const currentSummary = sessionSummary && sessionSummaryMatchesTask(card, sessionSummary) ? sessionSummary : null;
	const status = presentTaskStatus(currentSummary);
	const attention = status.visual === "needs_input" || status.visual === "failed" ? status.visual : undefined;
	const agent = showAgent ? agentBadge : null;
	const sharedLabel = isSharedCheckout ? "Running in shared checkout (not isolated)" : null;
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
		sharedLabel,
		branchLabel &&
			(showDetachedWorktreeHint ? `Detached worktree ${branchLabel}` : (reviewBranchTooltip ?? branchLabel)),
		agent?.tooltip,
	]
		.filter(Boolean)
		.join(" · ");
	const metaItemClass = "inline-flex h-5 flex-none items-center gap-1 whitespace-nowrap";
	// Items are atomic and in priority order. The footer clips subsequent flex lines.
	const richMeta = metaTitle && (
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
			{sharedLabel && (
				<span className={metaItemClass}>
					<span
						className="kb-card-shared rounded px-1 py-px font-sans text-xs leading-tight font-medium"
						title={sharedLabel}
					>
						Shared
					</span>
				</span>
			)}
			{branchLabel && (
				<span className={metaItemClass}>
					{branchIcon}
					{branchLabel}
				</span>
			)}
			{agent && <span className={metaItemClass}>{agent.label}</span>}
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

	const renderShell = (provided?: DraggableProvided, snapshot?: DraggableStateSnapshot) => {
		const isDragging = snapshot?.isDragging ?? false;
		// The Tasks sidebar uses list drag; the board's Trash uses a short grid row.
		const boardTrashRow = isTrashCard && !rich && !provided;
		const cardTint =
			tintCardsByTask && (rich || boardTrashRow || tintSidebarCards)
				? resolveTaskCardColor(card.id, card.colorIndex)
				: undefined;
		const compactActions = !rich && !boardTrashRow;
		const openCard = (event: MouseEvent<HTMLElement>) => {
			if (!isDragging && opensCard && canNavigateFrom(event)) onClick?.(card.id);
		};
		const openCardFromDoubleClick = (event: MouseEvent<HTMLElement>) => {
			if (!isDragging && opensCard && canNavigateFrom(event)) onDoubleClick?.();
		};
		const sidebarDrag = provided?.dragHandleProps && (
			<span
				{...provided.dragHandleProps}
				role="button"
				aria-label={`Move ${displayTitle}`}
				title="Drag to move · Space and arrow keys to move with keyboard"
				className="inline-grid size-6 shrink-0 cursor-grab touch-none place-items-center rounded-md text-card-icon hover:bg-surface-3 hover:text-text-primary focus-visible:outline-2 focus-visible:outline-border-focus"
				onClick={stopCardActionEvent}
				onDoubleClick={stopCardActionEvent}
			>
				<GripVertical size={14} aria-hidden="true" />
			</span>
		);
		const failed = status.visual === "failed";
		const startAction = !readOnly && !failed && canStart && actions.onStart && (
			<StartTaskAction cardId={card.id} onStart={actions.onStart} />
		);
		const canRestart = isSessionRestartable || !isSessionDead;
		// Retry a failed first launch through Start; never ask Restart to resume a chat that did not exist.
		const retry = canStart ? actions.onStart : onRestartSession;
		const failedRestart = !readOnly && !isTrashCard && failed && retry && (
			<RestartSessionAction cardId={card.id} onRestartSession={retry} failed disabled={!canStart && !canRestart} />
		);
		const restartAction = !readOnly && !isTrashCard && !failed && !canStart && onRestartSession && canRestart && (
			<RestartSessionAction
				cardId={card.id}
				onRestartSession={onRestartSession}
				force={columnId === "in_progress" && !isSessionDead}
			/>
		);
		const cardActions = !readOnly && (
			<BoardCardActions
				{...actions}
				card={card}
				columnId={columnId}
				compact={compactActions}
				isSessionDead={isSessionDead}
				isMoveToTrashLoading={isMoveToTrashLoading}
				isEditingTitle={isEditingTitle}
				dragHandle={dragHandle ?? sidebarDrag}
				onEditTitle={onUpdateTitle && openTitleEditor}
				onEditPrompt={canStart ? actions.onEdit : undefined}
				restartAction={restartAction}
			/>
		);
		const integrationSummary = (card.pullRequestLink || card.jiraLink) && (
			<TaskIntegrationSummary card={card} linkOnly={isTrashCard} compact={!rich} />
		);
		const isRichLink = rich && opensCard;
		const tintStyle: CSSProperties & { "--task-card-tint"?: string } = cardTint
			? { "--task-card-tint": cardTint }
			: {};
		const content = (
			<div
				ref={provided?.innerRef}
				{...provided?.draggableProps}
				className={cn(
					"kb-board-card-shell min-w-0 border border-border",
					rich
						? "kb-board-card-shell-rich task-card-attention flex h-full min-h-40 flex-col rounded-[9px] px-3.5 pt-3 pb-1"
						: boardTrashRow
							? "h-full rounded-[7px] py-[7px] pr-2 pl-2.5"
							: "kb-board-card-shell-compact task-card-attention rounded-[7px]",
					isRichLink &&
						"cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-border-focus",
					isDragging && "shadow-lg",
					cardTint && "kb-board-card-tinted",
				)}
				style={cardTint ? { ...provided?.draggableProps.style, ...tintStyle } : provided?.draggableProps.style}
				data-task-id={card.id}
				data-column-id={columnId}
				data-selected={selected}
				data-attention={attention}
				{...(isRichLink
					? {
							role: "link",
							tabIndex: 0,
							"aria-label": `Open ${displayTitle}`,
							"aria-describedby": metaTitle ? `${cardDescriptionId} ${metaDescriptionId}` : cardDescriptionId,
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
						<div className="flex min-w-0 items-start gap-2" data-board-card-header>
							{titleEditor || (
								<p
									className="m-0 line-clamp-2 min-w-0 flex-1 wrap-anywhere text-sm leading-[1.35] font-bold text-text-primary"
									title={displayTitle}
								>
									{displayTitle}
								</p>
							)}
							{launchWarning}
						</div>
						{isRichLink && (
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
							primaryAction={startAction}
							onOpenTask={opensCard ? openCard : undefined}
							integrationSummary={
								<WorkTaskMetadata taskId={card.id} taskCreatedAt={card.createdAt}>
									{integrationSummary}
								</WorkTaskMetadata>
							}
							cardMeta={richMeta}
							cardMetaTitle={metaTitle || undefined}
							cardActions={cardActions}
							cardStatus={
								<TaskCardIndicators
									statusId={cardDescriptionId}
									unreadReview={showNewResultNotifications && unreadReview}
									visual={status.visual}
									label={status.label}
									showIcon={showStatusIcons}
									tooltip={!isRichLink}
									pinned={card.pinned}
									restart={failedRestart}
									dirtyIndicator={uncommitted}
								/>
							}
						/>
					</>
				) : boardTrashRow ? (
					<>
						<div className="flex min-w-0 items-center gap-2" data-board-card-header>
							<span
								className="kb-meta-text min-w-0 flex-1 truncate text-[13px] line-through"
								title={displayTitle}
							>
								{displayTitle}
							</span>
							{agent && (
								<span className="kb-card-meta shrink-0 font-mono text-xs" title={agent.tooltip}>
									{agent.label}
								</span>
							)}
							{cardActions}
							<TaskCardIndicators
								visual={status.visual}
								label={status.label}
								showIcon={showStatusIcons}
								pinned={card.pinned}
								inTrash
							/>
						</div>
						{integrationSummary && <div className="mt-0.5">{integrationSummary}</div>}
					</>
				) : (
					// The shell paints the tint, selection ring, and attention bar behind the compact contents.
					<div className="rounded-[inherit]">
						{titleEditor ? (
							<div className="flex px-3 pt-2" data-board-card-header>
								{titleEditor}
							</div>
						) : (
							<CompactTaskCard
								status={status.visual}
								unreadReview={!isTrashCard && unreadReview}
								statusLabel={status.label}
								title={displayTitle}
								agentLabel={agentBadge?.label ?? ""}
								selected={selected}
								pinned={card.pinned}
								restart={failedRestart}
								dirtyIndicator={uncommitted}
								actions={cardActions}
								titleAccessory={launchWarning}
								meta={
									(changeCounts || branchLabel) && (
										<span
											className="kb-card-meta flex min-w-0 flex-1 items-center gap-2 font-mono"
											title={sharedLabel ?? undefined}
										>
											{changeCounts ? (
												<span
													className="min-w-0 flex-1 truncate tabular-nums"
													title={changesLabel ?? undefined}
												>
													{changes}
												</span>
											) : (
												branchLabel && (
													<span className="flex min-w-0 flex-1 items-center gap-1">
														{branchIcon}
														<TruncateTooltip content={reviewBranchTooltip ?? branchLabel}>
															<span className="truncate">{branchLabel}</span>
														</TruncateTooltip>
													</span>
												)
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
						{integrationSummary && <div className="mt-[3px] px-3 pb-2">{integrationSummary}</div>}
					</div>
				)}
			</div>
		);

		return isDragging && typeof document !== "undefined" ? createPortal(content, document.body) : content;
	};

	if (readOnly || !draggable) return renderShell();
	return (
		<Draggable draggableId={card.id} index={index}>
			{(provided, snapshot) => renderShell(provided, snapshot)}
		</Draggable>
	);
});
