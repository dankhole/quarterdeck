import { useCallback, useMemo, useState } from "react";
import { useTitleActions } from "@/hooks/board";
import type { BoardContextValue } from "@/providers/board-provider";
import type { InteractionsContextValue } from "@/providers/interactions-provider";
import type { ProjectNavigationContextValue, ProjectNotificationContextValue } from "@/providers/project-provider";
import type { ProjectRuntimeContextValue } from "@/providers/project-runtime-provider";
import type { SurfaceNavigationContextValue } from "@/providers/surface-navigation-provider";
import type { MainViewId } from "@/resize/use-card-detail-layout";
import { toggleTaskPinned } from "@/state/board-state";
import type { ReactiveCardState, StableCardActions } from "@/state/card-actions-context";
import { getTerminalController } from "@/terminal/terminal-controller-registry";
import { getTerminalPrewarmPolicy } from "@/terminal/terminal-prewarm-policy";
import { createIdleTaskSession } from "@/utils/app-utils";
import type { TaskNavigationSource } from "./task-navigation";
import type { TaskNavigationStore } from "./task-navigation-store";

interface UseAppActionModelsInput {
	taskNavigation: TaskNavigationStore;
	projectNavigation: ProjectNavigationContextValue;
	projectNotifications: ProjectNotificationContextValue;
	projectRuntime: ProjectRuntimeContextValue;
	board: BoardContextValue;
	navigation: SurfaceNavigationContextValue;
	interactions: InteractionsContextValue;
}

export interface UseAppActionModelsResult {
	stableCardActions: StableCardActions;
	reactiveCardState: ReactiveCardState;
	handleMainViewChange: (view: MainViewId) => void;
	handleCardSelectWithFocus: (taskId: string, source?: "task-navigation") => void;
	handleCardDoubleClick: (taskId: string) => void;
	handleOpenTaskTerminal: (taskId: string, source?: TaskNavigationSource) => void;
	autoFocusAgent: boolean;
	handleBack: () => void;
	projectsBadgeColor: "orange" | undefined;
	tasksBadgeColor: "orange" | undefined;
	detailSession: ReturnType<typeof createIdleTaskSession> | null;
}

export function useAppActionModels({
	taskNavigation,
	projectNavigation,
	projectNotifications,
	projectRuntime,
	board,
	navigation,
	interactions,
}: UseAppActionModelsInput): UseAppActionModelsResult {
	const isProjectUnavailable = projectNavigation.currentProjectAvailability?.status === "unavailable";
	const currentProjectId = projectNavigation.currentProjectId;
	const [keepSidebarFocusFor, setKeepSidebarFocusFor] = useState<{ projectId: string | null; taskId: string } | null>(
		null,
	);
	const terminalPrewarmPolicy = getTerminalPrewarmPolicy();
	const handleTerminalWarmup = useCallback(
		(taskId: string) => {
			if (!isProjectUnavailable && projectNavigation.currentProjectId) {
				terminalPrewarmPolicy.requestTaskHoverPrewarm(taskId, projectNavigation.currentProjectId);
			}
		},
		[isProjectUnavailable, projectNavigation.currentProjectId, terminalPrewarmPolicy],
	);

	const handleTerminalCancelWarmup = useCallback(
		(taskId: string) => {
			if (projectNavigation.currentProjectId) {
				terminalPrewarmPolicy.cancelTaskHoverPrewarm(taskId);
			}
		},
		[projectNavigation.currentProjectId, terminalPrewarmPolicy],
	);

	const { handleRegenerateTitleTask, handleUpdateTaskTitle } = useTitleActions({
		currentProjectId: projectNavigation.currentProjectId,
	});

	const handleToggleTaskPinned = useCallback(
		(taskId: string) => {
			board.setBoard((current) => toggleTaskPinned(current, taskId).board);
		},
		[board.setBoard],
	);

	const handleMainViewChange = useCallback(
		(view: MainViewId) => {
			if (isProjectUnavailable && view !== "board") return;
			setKeepSidebarFocusFor(null);
			navigation.setMainView(view, { setSelectedTaskId: board.setSelectedTaskId });
		},
		[board.setSelectedTaskId, isProjectUnavailable, navigation.setMainView],
	);

	const opensTasks = navigation.mainView === "board";
	const handleOpenTaskTerminal = useCallback(
		(taskId: string, source?: TaskNavigationSource) => {
			if (isProjectUnavailable) return;
			navigation.closeGitHistory();
			const fromAllTasks = source === "all-tasks";
			setKeepSidebarFocusFor(fromAllTasks ? { projectId: currentProjectId, taskId } : null);
			navigation.setMainView("terminal", { showTasks: !fromAllTasks && (opensTasks || source !== undefined) });
			if (!fromAllTasks) requestAnimationFrame(() => getTerminalController(taskId)?.focus?.());
		},
		[currentProjectId, isProjectUnavailable, navigation.closeGitHistory, navigation.setMainView, opensTasks],
	);

	const handleCardSelectWithFocus = useCallback(
		(taskId: string, source?: "task-navigation") => {
			if (source !== "task-navigation") {
				taskNavigation.cancel();
				setKeepSidebarFocusFor(null);
			}
			if (isProjectUnavailable) return;
			interactions.handleCardSelect(taskId);
			if (source === "task-navigation") return;
			// A new selection auto-couples in the layout hook; reselecting the same task does not.
			if (opensTasks && board.selectedTaskId === taskId) handleOpenTaskTerminal(taskId);
			else if (opensTasks || navigation.mainView === "terminal") {
				requestAnimationFrame(() => getTerminalController(taskId)?.focus?.());
			}
		},
		[
			isProjectUnavailable,
			navigation.mainView,
			interactions.handleCardSelect,
			handleOpenTaskTerminal,
			opensTasks,
			board.selectedTaskId,
			taskNavigation,
		],
	);

	const handleCardDoubleClick = useCallback(
		(taskId: string) => {
			taskNavigation.cancel();
			if (isProjectUnavailable) return;
			interactions.handleCardSelect(taskId);
			handleOpenTaskTerminal(taskId);
		},
		[isProjectUnavailable, interactions.handleCardSelect, handleOpenTaskTerminal, taskNavigation],
	);

	const stableCardActions = useMemo<StableCardActions>(
		() =>
			isProjectUnavailable
				? {}
				: {
						onStartTask: interactions.handleStartTask,
						onRestartSessionTask: interactions.handleRestartTaskSession,
						onMoveToTrashTask: interactions.handleMoveReviewCardToTrash,
						onRestoreFromTrashTask: interactions.handleRestoreTaskFromTrash,
						onHardDeleteTrashTask: interactions.handleHardDeleteTrashTask,
						onRegenerateTitleTask: handleRegenerateTitleTask,
						onUpdateTaskTitle: handleUpdateTaskTitle,
						onTogglePinTask: handleToggleTaskPinned,
						onTerminalWarmup: handleTerminalWarmup,
						onTerminalCancelWarmup: handleTerminalCancelWarmup,
					},
		[
			isProjectUnavailable,
			handleRegenerateTitleTask,
			handleTerminalCancelWarmup,
			handleTerminalWarmup,
			handleToggleTaskPinned,
			handleUpdateTaskTitle,
			interactions.handleHardDeleteTrashTask,
			interactions.handleMoveReviewCardToTrash,
			interactions.handleRestartTaskSession,
			interactions.handleRestoreTaskFromTrash,
			interactions.handleStartTask,
		],
	);

	const reactiveCardState = useMemo<ReactiveCardState>(
		() => ({
			moveToTrashLoadingById: interactions.moveToTrashLoadingById ?? {},
			isLlmGenerationDisabled: projectRuntime.isLlmGenerationDisabled,
		}),
		[interactions.moveToTrashLoadingById, projectRuntime.isLlmGenerationDisabled],
	);

	const projectsBadgeColor: "orange" | undefined = useMemo(
		() => (projectNotifications.otherProjectsHaveNeedsInput ? "orange" : undefined),
		[projectNotifications.otherProjectsHaveNeedsInput],
	);

	const tasksBadgeColor: "orange" | undefined = useMemo(
		() => (projectNotifications.currentProjectHasNeedsInput ? "orange" : undefined),
		[projectNotifications.currentProjectHasNeedsInput],
	);

	const handleBack = useCallback(() => {
		taskNavigation.cancel();
		setKeepSidebarFocusFor(null);
		board.setSelectedTaskId(null);
		navigation.closeGitHistory();
	}, [taskNavigation, board.setSelectedTaskId, navigation.closeGitHistory]);

	const detailSession = board.selectedCard
		? (board.sessions[board.selectedCard.card.id] ?? createIdleTaskSession(board.selectedCard.card.id))
		: null;

	return {
		stableCardActions,
		reactiveCardState,
		handleMainViewChange,
		handleCardSelectWithFocus,
		handleCardDoubleClick,
		handleOpenTaskTerminal,
		autoFocusAgent: !(
			navigation.sidebar === "all_tasks" &&
			keepSidebarFocusFor?.projectId === currentProjectId &&
			keepSidebarFocusFor.taskId === board.selectedTaskId
		),
		handleBack,
		projectsBadgeColor,
		tasksBadgeColor,
		detailSession,
	};
}
