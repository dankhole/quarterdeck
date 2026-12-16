import { ChevronRight, Trash2 } from "lucide-react";
import { type CSSProperties, type ReactNode, useCallback, useState } from "react";
import { BoardCard } from "@/components/board/board-card";
import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";
import { ColumnIndicator } from "@/components/ui/column-indicator";
import { Kbd } from "@/components/ui/kbd";
import { useCurrentProjectUnreadReviews } from "@/providers/all-tasks-provider";
import type { RuntimeTaskSessionSummary } from "@/runtime/types";
import type { BoardReplyScope } from "@/state/board-reply-drafts";
import { useReactiveCardState, useStableCardActions } from "@/state/card-actions-context";
import { sortColumnCards } from "@/state/sort-column-cards";
import type { BoardCard as BoardCardModel, BoardColumn as BoardColumnModel } from "@/types";

export function BoardColumn({
	column,
	readOnly = false,
	showCreateHint = false,
	taskSessions,
	replyScope,
	onClearTrash,
	editingTaskId,
	inlineTaskEditor,
	onEditTask,
	onCardSelect,
}: {
	column: BoardColumnModel;
	readOnly?: boolean;
	showCreateHint?: boolean;
	taskSessions: Record<string, RuntimeTaskSessionSummary>;
	replyScope?: BoardReplyScope;
	onClearTrash?: () => void;
	editingTaskId?: string | null;
	inlineTaskEditor?: ReactNode;
	onEditTask?: (card: BoardCardModel) => void;
	onCardSelect?: (taskId: string) => void;
}): React.ReactElement {
	const {
		onStartTask,
		onRestartSessionTask,
		onMoveToTrashTask,
		onRestoreFromTrashTask,
		onHardDeleteTrashTask,
		onRegenerateTitleTask,
		onUpdateTaskTitle,
		onTogglePinTask,
	} = useStableCardActions();
	const unreadReviews = useCurrentProjectUnreadReviews();
	const { moveToTrashLoadingById } = useReactiveCardState();
	const canClearTrash = !readOnly && column.id === "trash" && onClearTrash;
	const [trashOpen, setTrashOpen] = useState(false);
	const isTrash = column.id === "trash";
	const title = column.id === "in_progress" ? "In progress" : column.title;
	const open = !isTrash || trashOpen;
	const cards = sortColumnCards(column.cards, column.id);
	const gridStyle: CSSProperties & { "--board-card-count": number } = { "--board-card-count": cards.length };

	const handleEditTask = useCallback(
		(taskId: string) => {
			const card = column.cards.find((candidate) => candidate.id === taskId);
			if (card) onEditTask?.(card);
		},
		[column.cards, onEditTask],
	);

	return (
		<section
			data-column-id={column.id}
			aria-label={column.title}
			className={cn("min-w-0", isTrash && "border-t border-border pt-1")}
		>
			<div className={cn("flex items-center gap-2", isTrash ? "min-h-[42px]" : "kb-board-section-heading mb-2.5")}>
				{isTrash ? (
					<button
						type="button"
						aria-expanded={open}
						aria-controls="board-trash-cards"
						onClick={() => setTrashOpen((value) => !value)}
						className="flex min-w-0 flex-1 items-center gap-2.5 rounded-md px-0.5 py-2 text-left text-[13.5px] text-text-secondary hover:text-text-primary focus-visible:outline-2 focus-visible:outline-border-focus"
					>
						<ChevronRight
							size={16}
							aria-hidden="true"
							className={cn("shrink-0 motion-safe:transition-transform", open && "rotate-90")}
						/>
						<ColumnIndicator columnId={column.id} />
						<span>Trash</span>
						<span className="font-mono text-xs tabular-nums">{cards.length}</span>
					</button>
				) : (
					<div className="flex items-center gap-[9px]">
						<ColumnIndicator columnId={column.id} />
						<h2 className="text-[15px] font-semibold">{title}</h2>
						<span className="kb-meta-text font-mono text-xs tabular-nums">{cards.length}</span>
					</div>
				)}
				{canClearTrash ? (
					<Button
						icon={<Trash2 size={14} aria-hidden="true" />}
						variant="ghost"
						size="sm"
						className="h-[26px] shrink-0 text-[12.5px]"
						onClick={onClearTrash}
						disabled={!cards.some((card) => !card.pinned)}
						aria-label="Clear trash"
					>
						Clear trash
					</Button>
				) : null}
			</div>
			{open ? (
				<>
					<div
						id={isTrash ? "board-trash-cards" : undefined}
						style={gridStyle}
						className={cn("kb-board-grid", isTrash && "kb-board-trash-grid mt-1")}
					>
						{cards.map((card) => (
							<div key={card.id} className="min-w-0">
								{!readOnly && column.id === "review" && editingTaskId === card.id ? (
									<div data-task-id={card.id} data-column-id={column.id}>
										{inlineTaskEditor}
									</div>
								) : (
									<BoardCard
										layout="board"
										readOnly={readOnly}
										replyScope={replyScope}
										card={card}
										columnId={column.id}
										sessionSummary={taskSessions[card.id]}
										unreadReview={unreadReviews?.get(card.id) === card.createdAt}
										onStart={onStartTask}
										onEdit={onEditTask ? handleEditTask : undefined}
										onRestartSession={onRestartSessionTask}
										onMoveToTrash={onMoveToTrashTask}
										onRestoreFromTrash={onRestoreFromTrashTask}
										onHardDelete={onHardDeleteTrashTask}
										onRegenerateTitle={onRegenerateTitleTask}
										onUpdateTitle={onUpdateTaskTitle}
										onTogglePin={onTogglePinTask}
										isMoveToTrashLoading={moveToTrashLoadingById[card.id] ?? false}
										onClick={onCardSelect}
									/>
								)}
							</div>
						))}
					</div>
					{cards.length === 0 ? (
						<p className="text-[13.5px] text-text-secondary">
							{isTrash
								? "Trash is empty."
								: column.id === "in_progress"
									? "No tasks in progress."
									: "No tasks ready for review."}
							{showCreateHint && column.id === "in_progress" && (
								<>
									{" "}
									Use <strong>Create task</strong> or press <Kbd className="h-[17px]">Alt C</Kbd>.
								</>
							)}
						</p>
					) : null}
				</>
			) : null}
		</section>
	);
}
