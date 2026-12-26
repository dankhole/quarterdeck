import * as Collapsible from "@radix-ui/react-collapsible";
import { ChevronRight, PanelLeft } from "lucide-react";
import { type CSSProperties, type ReactElement, useMemo, useState } from "react";
import {
	EditTaskTitleAction,
	MoveToTrashAction,
	PinTaskAction,
	RestartSessionAction,
	stopCardActionEvent,
	TaskAction,
} from "@/components/board/board-card-actions";
import { CompactTaskCard } from "@/components/board/compact-task-card";
import { UncommittedChangesIndicator } from "@/components/board/uncommitted-changes-indicator";
import { TaskIntegrationSummary } from "@/components/integrations/task-integration-summary";
import { CreateTaskButton } from "@/components/task/create-task-button";
import { InlineTitleEditor } from "@/components/task/inline-title-editor";
import { TaskTrashWarningDialog } from "@/components/task/task-trash-warning-dialog";
import { ColumnIndicator } from "@/components/ui/column-indicator";
import { useTaskInteraction } from "@/hooks/board/use-task-interaction";
import { useTitleActions } from "@/hooks/board/use-title-actions";
import type { AllTasksColumnId, AllTasksEntry, AllTasksSessionEntry } from "@/hooks/inbox/all-tasks-projection";
import { useActivityTaskActions } from "@/hooks/inbox/use-activity-task-actions";
import { useAllTasksContext } from "@/providers/all-tasks-provider";
import { useBoardContext } from "@/providers/board-provider";
import { useProjectNavigationContext, useProjectSyncContext } from "@/providers/project-provider";
import type { RuntimeTaskSessionSummary } from "@/runtime/types";
import { LocalStorageKey } from "@/storage/local-storage-store";
import {
	getProjectMetadataProjectId,
	getProjectPath,
	useTaskWorktreeSnapshotValue,
} from "@/stores/project-metadata-store";
import { useClassicStyle } from "@/theme/classic-style";
import type { BoardCard } from "@/types";
import { useBooleanLocalStorageValue } from "@/utils/react-use";
import { getTaskAgentShortLabel } from "@/utils/task-agent-display";
import { resolveTaskIdentity } from "@/utils/task-identity";

const COLUMNS = [
	{ id: "in_progress", label: "In progress" },
	{ id: "review", label: "Review" },
] as const satisfies readonly { id: AllTasksColumnId; label: string }[];

type ActivityTaskCallbacks = {
	onOpenEntry: (entry: AllTasksEntry, destination?: "tasks") => void;
	onRestartEntry?: (entry: AllTasksEntry) => void;
};

type AllTasksPanelProps = ActivityTaskCallbacks &
	({ presentation?: "panel"; onCreateTask?: () => void } | { presentation: "board"; onCreateTask?: never });

function AllTasksCard({
	entry,
	card,
	sessionSummary,
	actions,
	canManage,
	selected,
	onOpenEntry,
	onRestartEntry,
}: {
	entry: AllTasksSessionEntry;
	card?: BoardCard;
	sessionSummary?: RuntimeTaskSessionSummary;
	actions: ReturnType<typeof useActivityTaskActions>;
	canManage: boolean;
	selected: boolean;
	onOpenEntry: AllTasksPanelProps["onOpenEntry"];
	onRestartEntry?: AllTasksPanelProps["onRestartEntry"];
}): ReactElement {
	const classic = useClassicStyle();
	const [editingTitle, setEditingTitle] = useState(false);
	// Activity may show identical task IDs from different projects. Edit the row's project, not the open one.
	const { handleUpdateTaskTitle } = useTitleActions({ currentProjectId: entry.projectId });
	const activeCard = card?.createdAt === entry.taskCreatedAt ? card : undefined;
	const interaction = useTaskInteraction({
		destination: entry,
		card: activeCard,
		sessionSummary,
		disabled: editingTitle || entry.projectUnavailable,
	});
	const snapshot = useTaskWorktreeSnapshotValue(activeCard?.id, activeCard?.baseRef);
	const hasProjectMetadata = !entry.projectUnavailable && getProjectMetadataProjectId() === entry.projectId;
	const changedFiles = hasProjectMetadata ? snapshot?.changedFiles : undefined;
	const branch =
		hasProjectMetadata && snapshot?.isDetached
			? null
			: ((hasProjectMetadata ? snapshot?.branch : null) ?? activeCard?.branch ?? entry.branch);
	const baseRef = (hasProjectMetadata ? snapshot?.baseRef : null) ?? activeCard?.baseRef ?? entry.baseRef;
	const shared =
		entry.useWorktree === false ||
		(activeCard &&
			resolveTaskIdentity({
				card: activeCard,
				projectRootPath: hasProjectMetadata ? getProjectPath() : null,
				worktreeSnapshot: hasProjectMetadata ? (snapshot ?? null) : null,
				sessionSummary: null,
			}).isAssignedShared);
	if (editingTitle && !entry.projectUnavailable) {
		return (
			<div className="flex min-h-15 items-center rounded-lg border border-border bg-panel px-3">
				<InlineTitleEditor
					cardId={entry.taskId}
					currentTitle={entry.title}
					onSave={handleUpdateTaskTitle}
					onClose={() => setEditingTitle(false)}
					stopEvent={stopCardActionEvent}
				/>
			</div>
		);
	}
	return (
		<fieldset {...interaction} disabled={entry.projectUnavailable} className="min-w-0 disabled:opacity-60">
			<CompactTaskCard
				title={entry.title}
				status={entry.visual}
				statusLabel={entry.statusLabel}
				project={{ id: entry.projectId, name: entry.projectName }}
				tintIdentity={{ id: entry.taskId, colorIndex: entry.colorIndex }}
				agentLabel={classic && entry.agentId ? getTaskAgentShortLabel(entry.agentId) : ""}
				branch={branch}
				baseRef={baseRef}
				sharedLabel={shared ? "Shared project folder (not isolated)" : undefined}
				selected={selected}
				actions={
					!entry.projectUnavailable && (
						<div className="kb-board-card-actions ml-auto flex items-center" data-board-card-action-rail>
							<TaskAction
								label="Show in Tasks"
								icon={<PanelLeft size={14} aria-hidden="true" />}
								onClick={() => onOpenEntry(entry, "tasks")}
							/>
							<EditTaskTitleAction onClick={() => setEditingTitle(true)} />
							{canManage && !entry.pinned && <PinTaskAction onClick={() => void actions.togglePin(entry)} />}
							{canManage && (
								<MoveToTrashAction
									force={entry.visual === "running"}
									loading={actions.loadingKey === entry.key}
									onClick={() => actions.moveToTrash(entry)}
								/>
							)}
						</div>
					)
				}
				pinned={entry.pinned}
				onUnpin={canManage ? () => void actions.togglePin(entry) : undefined}
				links={
					classic &&
					activeCard &&
					(activeCard.pullRequestLink || activeCard.jiraLink) && (
						<TaskIntegrationSummary card={activeCard} linkOnly />
					)
				}
				restart={
					!entry.projectUnavailable &&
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

export function AllTasksPanel({
	onOpenEntry,
	onRestartEntry,
	onCreateTask,
	presentation = "panel",
}: AllTasksPanelProps): ReactElement {
	const asBoard = presentation === "board";
	const { columns } = useAllTasksContext();
	const classic = useClassicStyle();
	const expanded = {
		in_progress: useBooleanLocalStorageValue(LocalStorageKey.ActivityInProgressExpanded, true),
		review: useBooleanLocalStorageValue(LocalStorageKey.ActivityReviewExpanded, true),
	};
	const actions = useActivityTaskActions();
	const { board, isInitialRuntimeLoad, selectedCard, sessions } = useBoardContext();
	const { currentProjectId } = useProjectNavigationContext();
	const { authoritativeBoardProjectId } = useProjectSyncContext();
	// Activity can reuse live worktree metadata only for the currently loaded project.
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
			aria-label={asBoard ? "Activity board" : "Activity"}
			className={
				asBoard
					? "flex min-h-0 min-w-0 flex-1 flex-col"
					: "@container/all-tasks flex min-h-0 min-w-0 flex-1 flex-col bg-all-tasks-panel"
			}
		>
			{!asBoard && (
				<div className="bg-panel @max-[10rem]/all-tasks:[&_kbd]:hidden">
					<CreateTaskButton onClick={onCreateTask ?? (() => {})} disabled={!onCreateTask} />
				</div>
			)}
			<div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
				<div className={asBoard ? "kb-board" : "px-1.5 pt-1.5 pb-2"}>
					{COLUMNS.map(({ id, label }) => (
						<Collapsible.Root
							key={id}
							className="kb-task-sidebar-section"
							open={expanded[id][0]}
							onOpenChange={expanded[id][1]}
						>
							<Collapsible.Trigger className="kb-task-sidebar-column-header group flex h-8 w-full cursor-pointer items-center gap-2 rounded-md px-1.5 text-left text-[13px] font-semibold text-text-primary hover:bg-surface-3 focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-border-focus">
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
									<ul
										aria-label={`${label} tasks`}
										className={
											asBoard
												? "kb-board-grid pt-1.5 pb-2.5"
												: "kb-task-sidebar-cards space-y-1.5 pt-0.5 pb-2.5"
										}
										style={
											asBoard ? ({ "--board-card-count": columns[id].length } as CSSProperties) : undefined
										}
									>
										{columns[id].map((entry) => {
											const rowKey = JSON.stringify([entry.key, entry.taskCreatedAt]);
											if (entry.visual === "starting") {
												return (
													<li key={rowKey} data-all-tasks-key={entry.key} data-task-status="starting">
														<CompactTaskCard
															title={entry.title}
															status={entry.visual}
															statusLabel={entry.statusLabel}
															project={{ id: entry.projectId, name: entry.projectName }}
															tintIdentity={{ id: entry.taskId, colorIndex: entry.colorIndex }}
															agentLabel={
																classic && entry.agentId ? getTaskAgentShortLabel(entry.agentId) : ""
															}
															branch={entry.branch}
															baseRef={entry.baseRef}
															sharedLabel={
																entry.useWorktree === false
																	? "Shared project folder (not isolated)"
																	: undefined
															}
														/>
													</li>
												);
											}
											const activeCard =
												entry.projectId === currentProjectId ? activeCards.get(entry.taskId) : undefined;
											const selected =
												entry.projectId === currentProjectId &&
												entry.taskId === selectedCard?.card.id &&
												entry.taskCreatedAt === selectedCard.card.createdAt;
											return (
												<li key={rowKey} data-all-tasks-key={entry.key}>
													<AllTasksCard
														entry={entry}
														card={activeCard}
														sessionSummary={activeCard ? sessions[activeCard.id] : undefined}
														actions={actions}
														canManage={
															!entry.projectUnavailable &&
															(entry.projectId !== currentProjectId ||
																activeCard?.createdAt === entry.taskCreatedAt)
														}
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
			</div>
			{actions.warning && (
				<TaskTrashWarningDialog
					open
					warning={actions.warning}
					onCancel={actions.cancel}
					onConfirm={actions.confirm}
				/>
			)}
		</section>
	);
}
