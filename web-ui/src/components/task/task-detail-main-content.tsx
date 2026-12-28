import { Activity, type ReactNode, useCallback, useId, useMemo, useState } from "react";
import { ConflictBanner } from "@/components/git/conflict-banner";
import { TaskDetailRepositorySurface } from "@/components/task/task-detail-repository-surface";
import type {
	TaskDetailLayoutProps,
	TaskDetailRepositoryProps,
	TaskDetailTerminalProps,
} from "@/components/task/task-detail-screen";
import { TaskDetailTerminalSurface } from "@/components/task/task-detail-terminal-surface";
import type {
	CardDetailViewLayoutState,
	CardDetailViewRepositoryState,
	CardDetailViewTerminalState,
} from "@/hooks/board/use-card-detail-view";
import type { RuntimeTaskSessionSummary } from "@/runtime/types";
import type { BoardCard, CardSelection } from "@/types";

interface TaskDetailMainContentProps {
	selection: CardSelection;
	currentProjectId: string | null;
	sessionSummary: RuntimeTaskSessionSummary | null;
	layoutState: CardDetailViewLayoutState;
	repositoryState: CardDetailViewRepositoryState;
	terminalState: CardDetailViewTerminalState;
	layoutProps: TaskDetailLayoutProps;
	repositoryProps: TaskDetailRepositoryProps;
	terminalProps: TaskDetailTerminalProps;
	onStartTask?: (taskId: string) => void;
	onEditTask?: (card: BoardCard) => void;
	inlineTaskEditor?: ReactNode;
}

export function TaskDetailMainContent({
	selection,
	currentProjectId,
	sessionSummary,
	layoutState,
	repositoryState,
	terminalState,
	layoutProps,
	repositoryProps,
	terminalProps,
	onStartTask,
	onEditTask,
	inlineTaskEditor,
}: TaskDetailMainContentProps): React.ReactElement {
	const isGit = layoutProps.mainView === "git";
	const isFiles = layoutProps.mainView === "files";
	const taskScope = JSON.stringify([currentProjectId, selection.card.id, selection.card.createdAt]);
	const terminalPaneId = useId();
	const [review, setReview] = useState<{ taskScope: string; terminalPinned: boolean } | null>(null);
	if (review?.taskScope !== taskScope && (isGit || review !== null)) {
		setReview(isGit ? { taskScope, terminalPinned: false } : null);
	}
	const canPinTerminal = currentProjectId !== null && selection.column.id !== "trash";
	const terminalPinned = canPinTerminal && review?.taskScope === taskScope && review.terminalPinned;
	const terminalBesideGit = isGit && terminalPinned;
	const showTerminal = terminalBesideGit || (!isGit && !isFiles);
	const toggleTerminalPin = useCallback(
		() =>
			setReview((current) => ({
				taskScope,
				terminalPinned: !(current?.taskScope === taskScope && current.terminalPinned),
			})),
		[taskScope],
	);
	// Stable identity: the Git surface publishes this object to an external store,
	// so a fresh object per render would re-notify subscribers on every render.
	const terminalPin = useMemo(
		() =>
			canPinTerminal ? { pinned: terminalPinned, paneId: terminalPaneId, onToggle: toggleTerminalPin } : undefined,
		[canPinTerminal, terminalPinned, terminalPaneId, toggleTerminalPin],
	);
	const repositorySurfaceProps = {
		detailLayout: layoutState,
		repositoryState,
		repositoryProps,
		selection,
		currentProjectId,
		sessionSummary,
	};

	return (
		<div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
			{layoutProps.topBar}
			{!isGit && (
				<ConflictBanner taskId={selection.card.id} onNavigateToResolver={repositoryState.navigateToGitView} />
			)}
			<div className="@container/task-workspace flex min-h-0 flex-1 flex-col overflow-hidden">
				<div className="flex min-h-0 flex-1 flex-col overflow-hidden @min-[68rem]/task-workspace:flex-row">
					{review?.taskScope === taskScope && (
						// Preserve the review for this task, but disconnect its effects (including
						// change-list polling) whenever Git is not the active main view.
						<Activity mode={isGit ? "visible" : "hidden"} key={taskScope}>
							<TaskDetailRepositorySurface
								{...repositorySurfaceProps}
								mainView="git"
								commitPanelOpen={layoutProps.sidebar === "commit" && layoutState.isTaskSidePanelOpen}
								terminalPin={terminalPin}
							/>
						</Activity>
					)}
					{isFiles && <TaskDetailRepositorySurface {...repositorySurfaceProps} mainView="files" />}
					{showTerminal && (
						<section
							id={terminalPaneId}
							aria-label="Task terminal"
							className={
								terminalBesideGit
									? "flex h-2/5 min-h-0 min-w-0 shrink-0 flex-col overflow-hidden border-t border-border-bright @min-[68rem]/task-workspace:h-auto @min-[68rem]/task-workspace:w-[34%] @min-[68rem]/task-workspace:border-t-0 @min-[68rem]/task-workspace:border-l @min-[68rem]/task-workspace:border-border"
									: "flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
							}
						>
							{/* The same terminal surface owns the viewer in either placement. */}
							<TaskDetailTerminalSurface
								selection={selection}
								currentProjectId={currentProjectId}
								layoutState={layoutState}
								terminalState={terminalState}
								sessionSummary={sessionSummary}
								terminalProps={terminalProps}
								onStartTask={onStartTask}
								onEditTask={onEditTask}
								inlineTaskEditor={inlineTaskEditor}
								placement={terminalBesideGit ? "git" : "main"}
							/>
						</section>
					)}
				</div>
			</div>
		</div>
	);
}
