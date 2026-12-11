import { createContext, type ReactElement, type ReactNode, useContext, useMemo } from "react";
import { type InboxProjection, projectInbox } from "@/hooks/inbox/inbox-projection";
import type { InboxEntry } from "@/hooks/inbox/inbox-types";
import { useInboxSeenReviews } from "@/hooks/inbox/use-inbox-seen-reviews";
import { useBoardContext } from "@/providers/board-provider";
import {
	useProjectNavigationContext,
	useProjectNotificationContext,
	useProjectSyncContext,
} from "@/providers/project-provider";

export interface InboxContextValue extends InboxProjection {
	/** Marks a Ready for review entry Seen without approving, completing or moving the task. */
	markSeen: (entry: InboxEntry) => void;
}

const InboxContext = createContext<InboxContextValue | null>(null);

/** Mount inside ProjectProvider (navigation, project sync and notifications) and BoardProvider. */
export function InboxProvider({ children }: { children: ReactNode }): ReactElement {
	const { currentProjectId, projects } = useProjectNavigationContext();
	const { authoritativeBoardProjectId } = useProjectSyncContext();
	const { board } = useBoardContext();
	const { notificationProjects } = useProjectNotificationContext();
	const { seenReviews, markSeen } = useInboxSeenReviews();
	const value = useMemo<InboxContextValue>(() => {
		const currentBoard =
			currentProjectId && authoritativeBoardProjectId === currentProjectId
				? { projectId: currentProjectId, board }
				: null;
		return { ...projectInbox({ notificationProjects, projects, currentBoard, seenReviews }), markSeen };
	}, [authoritativeBoardProjectId, board, currentProjectId, markSeen, notificationProjects, projects, seenReviews]);
	return <InboxContext.Provider value={value}>{children}</InboxContext.Provider>;
}

export function useInboxContext(): InboxContextValue {
	const value = useContext(InboxContext);
	if (!value) throw new Error("useInboxContext must be used within InboxProvider.");
	return value;
}
