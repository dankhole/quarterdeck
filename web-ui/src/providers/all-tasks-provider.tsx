import { createContext, type ReactElement, type ReactNode, useContext, useEffect, useMemo } from "react";
import { type AllTasksEntry, type AllTasksProjection, projectAllTasks } from "@/hooks/inbox/all-tasks-projection";
import { reconcileStartingActivityTasks, useStartingActivityTasks } from "@/hooks/inbox/starting-activity-store";
import { useInboxSeenReviews } from "@/hooks/inbox/use-inbox-seen-reviews";
import { useBoardContext } from "@/providers/board-provider";
import {
	useProjectNavigationContext,
	useProjectNotificationContext,
	useProjectRuntimeStreamContext,
	useProjectSyncContext,
} from "@/providers/project-provider";

export interface AllTasksContextValue extends AllTasksProjection {
	markSeen: (entry: AllTasksEntry) => void;
}

const AllTasksContext = createContext<AllTasksContextValue | null>(null);
const CurrentProjectUnreadReviewsContext = createContext<ReadonlyMap<string, number> | undefined>(undefined);

/** Mount inside ProjectProvider and BoardProvider. */
export function AllTasksProvider({ children }: { children: ReactNode }): ReactElement {
	const { currentProjectId, currentProjectAvailability, isRuntimeDisconnected, projects } =
		useProjectNavigationContext();
	const { authoritativeBoardProjectId, getAuthoritativeRevision } = useProjectSyncContext();
	const { streamedProjectState } = useProjectRuntimeStreamContext();
	const { board, sessions } = useBoardContext();
	const { notificationProjects } = useProjectNotificationContext();
	const { seenReviews, markSeen } = useInboxSeenReviews();
	const startingTasks = useStartingActivityTasks();
	const startingTaskSessions = startingTasks.length > 0 ? sessions : undefined;
	const currentRevision =
		authoritativeBoardProjectId && authoritativeBoardProjectId === currentProjectId
			? getAuthoritativeRevision()
			: null;
	const projection = useMemo(() => {
		const currentBoard =
			currentProjectId && authoritativeBoardProjectId === currentProjectId
				? { projectId: currentProjectId, board, revision: currentRevision, sessions: startingTaskSessions }
				: null;
		return projectAllTasks({
			notificationProjects,
			projects,
			currentBoard,
			seenReviews,
			startingTasks: isRuntimeDisconnected
				? undefined
				: currentProjectAvailability?.status === "unavailable"
					? startingTasks.filter((task) => task.projectId !== currentProjectId)
					: startingTasks,
		});
	}, [
		authoritativeBoardProjectId,
		board,
		currentProjectAvailability?.status,
		currentProjectId,
		currentRevision,
		isRuntimeDisconnected,
		notificationProjects,
		projects,
		seenReviews,
		startingTasks,
		startingTaskSessions,
	]);
	useEffect(() => {
		const { in_progress, review } = projection.columns;
		reconcileStartingActivityTasks({
			isRuntimeDisconnected,
			projects,
			notificationProjects,
			// A notification can arrive before the board that makes its session row usable.
			// Check the displayed projection only for exact sessions that can replace an observed start.
			hasVisibleSession: (projectId, taskId, taskCreatedAt) => {
				const matches = (entry: AllTasksEntry) =>
					entry.visual !== "starting" &&
					entry.projectId === projectId &&
					entry.taskId === taskId &&
					entry.taskCreatedAt === taskCreatedAt;
				return in_progress.some(matches) || review.some(matches);
			},
			authoritativeProject:
				currentProjectId && streamedProjectState && currentRevision === streamedProjectState.revision
					? { projectId: currentProjectId, state: streamedProjectState }
					: null,
		});
	}, [
		currentProjectId,
		currentRevision,
		isRuntimeDisconnected,
		notificationProjects,
		projects,
		projection.columns,
		streamedProjectState,
	]);
	const value = useMemo<AllTasksContextValue>(() => ({ ...projection, markSeen }), [projection, markSeen]);
	return (
		<AllTasksContext.Provider value={value}>
			<CurrentProjectUnreadReviewsContext.Provider
				value={
					currentProjectId && authoritativeBoardProjectId === currentProjectId
						? projection.unreadReviewsByProject.get(currentProjectId)
						: undefined
				}
			>
				{children}
			</CurrentProjectUnreadReviewsContext.Provider>
		</AllTasksContext.Provider>
	);
}

export function useCurrentProjectUnreadReviews(): ReadonlyMap<string, number> | undefined {
	return useContext(CurrentProjectUnreadReviewsContext);
}

export function useAllTasksContext(): AllTasksContextValue {
	const value = useContext(AllTasksContext);
	if (!value) throw new Error("useAllTasksContext must be used within AllTasksProvider.");
	return value;
}
