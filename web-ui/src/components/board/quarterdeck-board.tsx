import type { ReactNode } from "react";
import { BoardColumn } from "@/components/board/board-column";
import type { RuntimeTaskSessionSummary } from "@/runtime/types";
import type { BoardReplyScope } from "@/state/board-reply-drafts";
import type { BoardCard, BoardData } from "@/types";

export function QuarterdeckBoard({
	data,
	readOnly = false,
	replyScope,
	taskSessions,
	onCardSelect,
	onClearTrash,
	editingTaskId,
	inlineTaskEditor,
	onEditTask,
}: {
	data: BoardData;
	readOnly?: boolean;
	replyScope?: BoardReplyScope;
	taskSessions: Record<string, RuntimeTaskSessionSummary>;
	onCardSelect: (taskId: string) => void;
	onClearTrash?: () => void;
	editingTaskId?: string | null;
	inlineTaskEditor?: ReactNode;
	onEditTask?: (card: BoardCard) => void;
}): React.ReactElement {
	const showCreateHint = !readOnly && !data.columns.some(({ id, cards }) => id !== "trash" && cards.length > 0);
	return (
		<div className="flex min-h-0 min-w-0 flex-1 flex-col">
			<div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
				<section className="kb-board" aria-label="Task board">
					{data.columns.map((column) => (
						<BoardColumn
							key={column.id}
							column={column}
							readOnly={readOnly}
							showCreateHint={showCreateHint}
							taskSessions={taskSessions}
							replyScope={replyScope}
							onClearTrash={column.id === "trash" ? onClearTrash : undefined}
							editingTaskId={editingTaskId}
							inlineTaskEditor={inlineTaskEditor}
							onEditTask={onEditTask}
							onCardSelect={readOnly ? undefined : onCardSelect}
						/>
					))}
				</section>
			</div>
		</div>
	);
}
