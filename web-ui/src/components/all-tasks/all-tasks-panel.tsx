import * as Collapsible from "@radix-ui/react-collapsible";
import { ChevronRight } from "lucide-react";
import { type ReactElement, useMemo } from "react";
import { RestartSessionAction } from "@/components/board/board-card-actions";
import { CompactTaskCard } from "@/components/board/compact-task-card";
import { UncommittedChangesIndicator } from "@/components/board/uncommitted-changes-indicator";
import { CreateTaskButton } from "@/components/task/create-task-button";
import { ColumnIndicator } from "@/components/ui/column-indicator";
import type { AllTasksColumnId, AllTasksEntry } from "@/hooks/inbox/all-tasks-projection";
import { useAllTasksContext } from "@/providers/all-tasks-provider";
import { useBoardContext } from "@/providers/board-provider";
import { useProjectNavigationContext, useProjectSyncContext } from "@/providers/project-provider";
import { getProjectMetadataProjectId, useTaskWorktreeSnapshotValue } from "@/stores/project-metadata-store";
import type { BoardCard } from "@/types";
import { getTaskAgentShortLabel } from "@/utils/task-agent-display";

const COLUMNS = [
	{ id: "in_progress", label: "In progress" },
	{ id: "review", label: "Review" },
] as const satisfies readonly { id: AllTasksColumnId; label: string }[];

interface AllTasksPanelProps {
	onOpenEntry: (entry: AllTasksEntry) => void;
	onRestartEntry?: (entry: AllTasksEntry) => void;
	onCreateTask?: () => void;
}

function AllTasksCard({
	entry,
	card,
	selected,
	onOpenEntry,
	onRestartEntry,
}: {
	entry: AllTasksEntry;
	card?: BoardCard;
	selected: boolean;
	onOpenEntry: AllTasksPanelProps["onOpenEntry"];
	onRestartEntry?: AllTasksPanelProps["onRestartEntry"];
}): ReactElement {
	const activeCard = card?.createdAt === entry.taskCreatedAt ? card : undefined;
	const snapshot = useTaskWorktreeSnapshotValue(activeCard?.id, activeCard?.baseRef);
	const changedFiles =
		!entry.projectUnavailable && getProjectMetadataProjectId() === entry.projectId
			? snapshot?.changedFiles
			: undefined;
	return (
		<fieldset disabled={entry.projectUnavailable} className="min-w-0 disabled:opacity-60">
			<CompactTaskCard
				title={entry.title}
				status={entry.visual}
				statusLabel={entry.statusLabel}
				projectLabel={entry.projectName}
				tintIdentity={{ id: entry.taskId, colorIndex: activeCard?.colorIndex }}
				agentLabel={entry.agentId ? getTaskAgentShortLabel(entry.agentId) : ""}
				selected={selected}
				restart={
					entry.visual === "failed" &&
					onRestartEntry && (
						<RestartSessionAction cardId={entry.taskId} onRestartSession={() => onRestartEntry(entry)} failed />
					)
				}
				unreadReview={entry.unread}
				dirtyIndicator={changedFiles ? <UncommittedChangesIndicator changedFiles={changedFiles} /> : null}
				meta={
					entry.projectUnavailable && (
						<span className="min-w-0 truncate text-readable-status-orange" title="Folder unavailable">
							Folder unavailable
						</span>
					)
				}
				onClick={() => onOpenEntry(entry)}
			/>
		</fieldset>
	);
}

export function AllTasksPanel({ onOpenEntry, onRestartEntry, onCreateTask }: AllTasksPanelProps): ReactElement {
	const { columns } = useAllTasksContext();
	const { board, isInitialRuntimeLoad, selectedCard } = useBoardContext();
	const { currentProjectId } = useProjectNavigationContext();
	const { authoritativeBoardProjectId } = useProjectSyncContext();
	// All tasks can reuse live worktree metadata only for the currently loaded project.
	const activeCards = useMemo(() => {
		const cards = new Map<string, BoardCard>();
		if (currentProjectId && currentProjectId === authoritativeBoardProjectId) {
			for (const column of board.columns) {
				if (column.id !== "trash") for (const card of column.cards) cards.set(card.id, card);
			}
		}
		return cards;
	}, [authoritativeBoardProjectId, board, currentProjectId]);
	const empty = columns.in_progress.length === 0 && columns.review.length === 0;

	return (
		<section
			aria-label="All tasks"
			className="@container/all-tasks flex min-h-0 min-w-0 flex-1 flex-col bg-all-tasks-panel"
		>
			<div className="bg-panel @max-[10rem]/all-tasks:[&_kbd]:hidden">
				<CreateTaskButton onClick={onCreateTask ?? (() => {})} disabled={!onCreateTask} />
			</div>
			<div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-1.5 pt-1.5 pb-2">
				{COLUMNS.map(({ id, label }) => (
					<Collapsible.Root key={id} defaultOpen={id === "review"}>
						<Collapsible.Trigger className="group flex h-8 w-full cursor-pointer items-center gap-2 rounded-md px-1.5 text-left text-[13px] font-semibold text-text-primary hover:bg-surface-3 focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-border-focus">
							<ChevronRight
								size={16}
								aria-hidden="true"
								className="shrink-0 text-text-tertiary transition-transform duration-100 group-data-[state=open]:rotate-90 motion-reduce:transition-none"
							/>
							<ColumnIndicator columnId={id} />
							{label}
							<span className="kb-meta-text font-mono text-[11.5px] font-normal tabular-nums">
								{columns[id].length}
							</span>
						</Collapsible.Trigger>
						<Collapsible.Content>
							{columns[id].length > 0 && (
								<ul aria-label={`${label} tasks`} className="space-y-1.5 pt-0.5 pb-2.5">
									{columns[id].map((entry) => {
										const activeCard =
											entry.projectId === currentProjectId ? activeCards.get(entry.taskId) : undefined;
										const selected =
											entry.projectId === currentProjectId &&
											entry.taskId === selectedCard?.card.id &&
											entry.taskCreatedAt === selectedCard.card.createdAt;
										return (
											<li
												key={JSON.stringify([entry.key, entry.taskCreatedAt])}
												data-all-tasks-key={entry.key}
											>
												<AllTasksCard
													entry={entry}
													card={activeCard}
													selected={selected}
													onOpenEntry={onOpenEntry}
													onRestartEntry={onRestartEntry}
												/>
											</li>
										);
									})}
								</ul>
							)}
						</Collapsible.Content>
					</Collapsible.Root>
				))}
				{empty && (
					<p role="status" className="kb-meta-text pt-1.5 pr-2.5 pb-2.5 pl-7 text-[12.5px]">
						{isInitialRuntimeLoad ? "Loading tasks…" : "Tasks appear here after an agent starts."}
					</p>
				)}
			</div>
		</section>
	);
}
