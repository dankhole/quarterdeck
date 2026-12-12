import { createContext, type ReactElement, type ReactNode, useContext, useMemo } from "react";
import { type AllTasksEntry, type AllTasksProjection, projectAllTasks } from "@/hooks/inbox/all-tasks-projection";
import { useInboxSeenReviews } from "@/hooks/inbox/use-inbox-seen-reviews";
import { useBoardContext } from "@/providers/board-provider";
import {
	useProjectNavigationContext,
	useProjectNotificationContext,
	useProjectSyncContext,
} from "@/providers/project-provider";

export interface AllTasksContextValue extends AllTasksProjection {
	markSeen: (entry: AllTasksEntry) => void;
}

const AllTasksContext = createContext<AllTasksContextValue | null>(null);
const CurrentProjectUnreadReviewsContext = createContext<ReadonlyMap<string, number> | undefined>(undefined);

/** Mount inside ProjectProvider and BoardProvider. */
export function AllTasksProvider({ children }: { children: ReactNode }): ReactElement {
	const { currentProjectId, projects } = useProjectNavigationContext();
	const { authoritativeBoardProjectId } = useProjectSyncContext();
	const { board } = useBoardContext();
	const { notificationProjects } = useProjectNotificationContext();
	const { seenReviews, markSeen } = useInboxSeenReviews();
	const projection = useMemo(() => {
		const currentBoard =
			currentProjectId && authoritativeBoardProjectId === currentProjectId
				? { projectId: currentProjectId, board }
				: null;
		return projectAllTasks({ notificationProjects, projects, currentBoard, seenReviews });
	}, [authoritativeBoardProjectId, board, currentProjectId, notificationProjects, projects, seenReviews]);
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
