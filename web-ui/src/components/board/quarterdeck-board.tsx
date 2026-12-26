import type { ReactNode } from "react";
import { BoardColumn } from "@/components/board/board-column";
import type { RuntimeTaskSessionSummary } from "@/runtime/types";
import { useTaskCardScope } from "@/state/card-actions-context";
import type { BoardCard, BoardData } from "@/types";

export function QuarterdeckBoard({
	data,
	readOnly: forceReadOnly = false,
	taskSessions,
	onCardSelect,
	onClearTrash,
	editingTaskId,
	inlineTaskEditor,
	onEditTask,
}: {
	data: BoardData;
	readOnly?: boolean;
	taskSessions: Record<string, RuntimeTaskSessionSummary>;
	onCardSelect: (taskId: string) => void;
	onClearTrash?: () => void;
	editingTaskId?: string | null;
	inlineTaskEditor?: ReactNode;
	onEditTask?: (card: BoardCard) => void;
}): React.ReactElement {
	const scope = useTaskCardScope();
	const readOnly = forceReadOnly || scope?.canUseCurrentBoard === false;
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
