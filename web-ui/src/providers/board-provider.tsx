import type { Dispatch, ReactNode, SetStateAction } from "react";
import { createContext, useContext, useMemo, useState, useSyncExternalStore } from "react";
import type { TaskNavigationAction } from "@/hooks/app/task-navigation";
import type { TaskNavigationStore } from "@/hooks/app/task-navigation-store";
import { useTaskLifecycleOperations, useTaskSessions } from "@/hooks/board";
import { TaskIntegrationStatusProvider } from "@/hooks/integrations/task-integration-status-provider";
import { useDetailTaskNavigation } from "@/hooks/project";
import {
	useProjectNavigationContext,
	useProjectRuntimeStreamContext,
	useProjectSyncContext,
} from "@/providers/project-provider";
import type { RuntimeTaskSessionSummary } from "@/runtime/types";
import { BoardReplyDrafts } from "@/state/board-reply-drafts";
import type { SendTerminalInputOptions } from "@/terminal/terminal-input";
import type { BoardData, CardSelection } from "@/types";

// ---------------------------------------------------------------------------
// Context value — board data, task sessions, task selection, and derived
// loading flags.
// ---------------------------------------------------------------------------

export interface BoardContextValue {
	replyDrafts: BoardReplyDrafts;
	// --- Board data ---
	board: BoardData;
	setBoard: Dispatch<SetStateAction<BoardData>>;
	presentLifecycleBoard: Dispatch<SetStateAction<BoardData>>;

	// --- Task sessions ---
	sessions: Record<string, RuntimeTaskSessionSummary>;
	upsertSession: (projectId: string, summary: RuntimeTaskSessionSummary) => void;

	// --- Task selection ---
	pendingTaskDestination: TaskNavigationAction | null;
	selectedTaskId: string | null;
	selectedCard: CardSelection | null;
	setSelectedTaskId: Dispatch<SetStateAction<string | null>>;

	// --- Task session actions ---
	setSessions: Dispatch<SetStateAction<Record<string, RuntimeTaskSessionSummary>>>;
	fetchTaskWorktreeInfo: ReturnType<typeof useTaskSessions>["fetchTaskWorktreeInfo"];
	sendTaskSessionInput: (
		taskId: string,
		text: string,
		options: SendTerminalInputOptions,
	) => Promise<{ ok: boolean; message?: string }>;
	taskLifecycle: ReturnType<typeof useTaskLifecycleOperations>;

	// --- Derived loading flags ---
	isInitialRuntimeLoad: boolean;
	isAwaitingProjectSnapshot: boolean;
}

export const BoardContext = createContext<BoardContextValue | null>(null);

export function useBoardContext(): BoardContextValue {
	const ctx = useContext(BoardContext);
	if (!ctx) {
		throw new Error("useBoardContext must be used within a BoardContext.Provider");
	}
	return ctx;
}

// ---------------------------------------------------------------------------
// BoardProvider — runs board-scoped hooks (task navigation, task sessions)
// and provides BoardContext.
// ---------------------------------------------------------------------------

interface BoardProviderProps {
	board: BoardData;
	sessions: Record<string, RuntimeTaskSessionSummary>;
	setSessions: Dispatch<SetStateAction<Record<string, RuntimeTaskSessionSummary>>>;
	taskNavigation: TaskNavigationStore;
	children: ReactNode;
}

export function BoardProvider({
	board,
	sessions,
	setSessions,
	taskNavigation,
	children,
}: BoardProviderProps): ReactNode {
	const [replyDrafts] = useState(() => new BoardReplyDrafts());
	const {
		currentProjectId,
		navigationCurrentProjectId,
		projects,
		currentProjectAvailability,
		isReturningToTaskSource,
	} = useProjectNavigationContext();
	const pendingTaskDestination = useSyncExternalStore(
		taskNavigation.subscribe,
		taskNavigation.getPending,
		taskNavigation.getPending,
	);
	const availableProjectId = currentProjectAvailability?.status === "unavailable" ? null : currentProjectId;
	const currentProject = projects.find((project) => project.id === currentProjectId) ?? null;
	const currentProjectName = currentProject?.displayName ?? currentProject?.name ?? null;
	const { streamedProjectState, hasReceivedSnapshot, streamError } = useProjectRuntimeStreamContext();
	const {
		boardProjectId,
		setBoard,
		presentLifecycleBoard,
		flushBoardCommands,
		getAuthoritativeRevision,
		applyLifecycleProjectState,
		refreshProjectState,
		isProjectMetadataPending,
	} = useProjectSyncContext();

	// --- useDetailTaskNavigation ---
	const { selectedTaskId, selectedCard, setSelectedTaskId } = useDetailTaskNavigation({
		board,
		currentProjectId,
		navigationProjectId: navigationCurrentProjectId,
		boardProjectId,
		hasReceivedSnapshot,
		isProjectMetadataPending,
		isTaskDestinationPending: pendingTaskDestination !== null || isReturningToTaskSource,
	});

	// --- Derived loading flags ---
	const isInitialRuntimeLoad =
		!hasReceivedSnapshot && currentProjectId === null && projects.length === 0 && !streamError;
	const isAwaitingProjectSnapshot = currentProjectId !== null && streamedProjectState === null;

	// --- useTaskSessions ---
	const { upsertSession, sendTaskSessionInput, fetchTaskWorktreeInfo } = useTaskSessions({
		currentProjectId: availableProjectId,
		setSessions,
	});
	const taskLifecycle = useTaskLifecycleOperations({
		currentProjectId: availableProjectId,
		projectName: currentProjectName,
		flushBoardCommands,
		getAuthoritativeRevision,
		applyLifecycleProjectState,
		refreshProjectState,
	});

	// --- Context value ---
	const value = useMemo<BoardContextValue>(
		() => ({
			pendingTaskDestination,
			replyDrafts,
			board,
			setBoard,
			presentLifecycleBoard,
			sessions,
			upsertSession,
			selectedTaskId,
			selectedCard,
			setSelectedTaskId,
			setSessions,
			fetchTaskWorktreeInfo,
			sendTaskSessionInput,
			taskLifecycle,
			isInitialRuntimeLoad,
			isAwaitingProjectSnapshot,
		}),
		[
			pendingTaskDestination,
			replyDrafts,
			board,
			setBoard,
			presentLifecycleBoard,
			sessions,
			upsertSession,
			selectedTaskId,
			selectedCard,
			setSelectedTaskId,
			setSessions,
			fetchTaskWorktreeInfo,
			sendTaskSessionInput,
			taskLifecycle,
			isInitialRuntimeLoad,
			isAwaitingProjectSnapshot,
		],
	);

	return (
		<BoardContext.Provider value={value}>
			<TaskIntegrationStatusProvider
				board={board}
				projectId={boardProjectId === availableProjectId ? availableProjectId : null}
			>
				{children}
			</TaskIntegrationStatusProvider>
		</BoardContext.Provider>
	);
}
