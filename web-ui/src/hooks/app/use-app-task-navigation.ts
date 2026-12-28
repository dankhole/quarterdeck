import { hasTaskSessionEvidence, sessionSummaryMatchesTask, type WorkNotificationTarget } from "@runtime-contract";
import { useCallback, useRef } from "react";
import { showAppToast } from "@/components/app-toaster";
import type { AllTasksEntry } from "@/hooks/inbox/all-tasks-projection";
import { toggleTaskTerminal } from "@/hooks/terminal/task-terminal-control";
import { useAllTasksContext } from "@/providers/all-tasks-provider";
import { useBoardContext } from "@/providers/board-provider";
import { useDialogContext } from "@/providers/dialog-provider";
import { useInteractionsContext } from "@/providers/interactions-provider";
import {
	useProjectNavigationContext,
	useProjectNotificationContext,
	useProjectRuntimeStreamContext,
	useProjectSyncContext,
} from "@/providers/project-provider";
import { useProjectRuntimeContext } from "@/providers/project-runtime-provider";
import { useSurfaceNavigationContext } from "@/providers/surface-navigation-provider";
import { useTaskEditorContext } from "@/providers/task-editor-provider";
import { useTerminalContext } from "@/providers/terminal-provider";
import { findCardSelection } from "@/state/board-state";
import { getTerminalController } from "@/terminal/terminal-controller-registry";
import { presentTaskStatus } from "@/utils/task-status-presentation";
import type { DesktopAppHandlers } from "./desktop-app";
import { pickNextWaitingAgent, type TaskNavigationTarget } from "./task-navigation";
import type { TaskNavigationStore } from "./task-navigation-store";
import { useAppHotkeys } from "./use-app-hotkeys";
import { useDesktopApp } from "./use-desktop-app";
import { useEscapeHandler } from "./use-escape-handler";
import { useMarkViewedReview } from "./use-mark-viewed-review";
import { useTaskNavigation } from "./use-task-navigation";

interface UseAppTaskNavigationInput {
	taskNavigation: TaskNavigationStore;
	handleMainViewChange: DesktopAppHandlers["navigate"];
	handleToggleFileFinder: () => void;
	handleToggleTextSearch: () => void;
	onOpenWorkItem: (target: WorkNotificationTarget) => void;
}

export function useAppTaskNavigation({
	taskNavigation,
	handleMainViewChange,
	handleToggleFileFinder,
	handleToggleTextSearch,
	onOpenWorkItem,
}: UseAppTaskNavigationInput): {
	isDesktopTransitionFrozen: boolean;
	handleOpenCreatedTask: (target: TaskNavigationTarget) => void;
	handleOpenWorkTask: (target: TaskNavigationTarget) => void;
	handleOpenAllTasksEntry: (entry: AllTasksEntry, destination?: "tasks") => void;
	handleRestartAllTasksEntry: (entry: AllTasksEntry) => void;
} {
	const projectNavigation = useProjectNavigationContext();
	const projectStream = useProjectRuntimeStreamContext();
	const projectSync = useProjectSyncContext();
	const projectRuntime = useProjectRuntimeContext();
	const { notificationProjects } = useProjectNotificationContext();
	const { board, pendingTaskDestination, selectedCard, setSelectedTaskId, sessions } = useBoardContext();
	const { handleRestartTaskSession, handleStartTask } = useInteractionsContext();
	const { taskEditor } = useTaskEditorContext();
	const surface = useSurfaceNavigationContext();
	const terminal = useTerminalContext();
	const dialog = useDialogContext();
	const { columns, markSeen, nextWaitingEntry, waitingEntries } = useAllTasksContext();
	const currentProjectId = projectNavigation.currentProjectId;

	const runtimeConnected =
		projectStream.isRuntimeReady &&
		!projectStream.isRuntimeDisconnected &&
		!projectRuntime.isQuarterdeckAccessBlocked;
	const projectActionsEnabled =
		projectStream.hasReceivedSnapshot &&
		currentProjectId !== null &&
		projectNavigation.currentProjectAvailability?.status !== "unavailable";
	const onboarding = projectRuntime.isStartupOnboardingDialogOpen;
	const taskDraftCount =
		Number(taskEditor.editingTaskId !== null) +
		Number(
			taskEditor.isInlineTaskCreateOpen &&
				(taskEditor.newTaskPrompt.length > 0 || taskEditor.newTaskImages.length > 0),
		);

	const openTaskDraft = useCallback(() => {
		taskNavigation.cancel();
		taskEditor.handleOpenCreateTask();
	}, [taskEditor.handleOpenCreateTask, taskNavigation]);

	const isDesktopTransitionFrozen = useDesktopApp({
		openProjectByPath: projectNavigation.handleOpenProjectByPath,
		cancelPendingProjectOpen: projectNavigation.cancelPendingProjectOpen,
		handlers: {
			settings: dialog.handleOpenSettings,
			diagnostics: dialog.diagnostics.openPanel,
			newTask: () => {
				if (!taskEditor.isInlineTaskCreateOpen) openTaskDraft();
			},
			openProject: () => {
				if (taskEditor.isInlineTaskCreateOpen) {
					showAppToast({ intent: "warning", message: "Finish or cancel New task before opening a project." });
					return;
				}
				void projectNavigation.handleAddProject();
			},
			navigate: handleMainViewChange,
			openAllTasks: surface.openAllTasks,
			nextWaitingAgent: () => handleNextWaitingAgent(),
			fileFinder: handleToggleFileFinder,
			textSearch: handleToggleTextSearch,
			toggleShell: selectedCard
				? () =>
						toggleTaskTerminal({
							mainView: surface.mainView,
							projectId: currentProjectId,
							task: selectedCard.card,
							panelOpen: terminal.isDetailTerminalOpen,
							openTerminalView: () => surface.setMainView("terminal"),
							togglePanel: terminal.handleToggleDetailTerminal,
						})
				: terminal.handleToggleHomeTerminal,
		},
		projectActionsEnabled,
		selectedTask: selectedCard !== null,
		onboarding,
		currentProjectId,
		onNotificationTarget: (target) => {
			if ("work" in target) {
				if (taskDraftCount === 0) onOpenWorkItem(target.work);
			} else requestTaskNavigation({ target, source: "notification", sidebar: "task_column" });
		},
		onTransitionSealed: taskNavigation.cancel,
		runtimeConnected,
		notificationProjects,
		taskDraftCount,
	});

	const requestTaskNavigation = useTaskNavigation(taskNavigation, pendingTaskDestination, {
		enabled: runtimeConnected && !onboarding && !isDesktopTransitionFrozen,
		taskDraftCount,
		isCreateDraftOpen: taskEditor.isInlineTaskCreateOpen,
		projects: projectNavigation.projects,
		currentProjectId,
		navigationProjectId: projectNavigation.navigationCurrentProjectId,
		boardProjectId: projectSync.authoritativeBoardProjectId,
		isCurrentProjectUnavailable: projectNavigation.currentProjectAvailability?.status === "unavailable",
		isProjectSwitching: projectNavigation.isProjectSwitching,
		board,
		onAccepted: projectNavigation.cancelPendingProjectOpen,
		loadTaskProject: projectNavigation.loadTaskDestinationProject,
		openBoard: () => handleMainViewChange("board"),
		commitTaskDestination: (destination, request) => {
			const { taskId, taskCreatedAt } = destination;
			if (
				(request.source === "all-tasks" || request.source === "activity-show-tasks") &&
				selectedCard?.card.id === taskId &&
				selectedCard.card.createdAt === taskCreatedAt &&
				terminal.isDetailTerminalExpanded
			) {
				terminal.handleToggleExpandDetailTerminal();
			}
			surface.commitTaskDestination(destination);
		},
		focusTaskDestination: ({ projectId, taskId, taskCreatedAt }) => {
			if (
				projectId === currentProjectId &&
				surface.mainView === "terminal" &&
				selectedCard?.card.id === taskId &&
				selectedCard.card.createdAt === taskCreatedAt
			)
				getTerminalController(taskId, { projectId })?.focus?.();
		},
	});

	// Viewing a ready review's agent chat marks that turn seen, whichever route
	// opened it (Activity, Board, Tasks, a notification or Next Waiting Agent).
	const chatCovered = terminal.isDetailTerminalOpen && terminal.isDetailTerminalExpanded;
	const viewedTaskId =
		!pendingTaskDestination && surface.mainView === "terminal" && !chatCovered
			? (selectedCard?.card.id ?? null)
			: null;
	const viewedTaskCreatedAt = selectedCard?.card.createdAt ?? null;
	const viewedUnreadReview = viewedTaskId
		? columns.review.find(
				(entry) =>
					entry.unread &&
					entry.projectId === currentProjectId &&
					entry.taskId === viewedTaskId &&
					entry.taskCreatedAt === viewedTaskCreatedAt,
			)
		: undefined;
	useMarkViewedReview(viewedUnreadReview, markSeen);

	const handleOpenAllTasksEntry = useCallback(
		(entry: AllTasksEntry, destination?: "tasks") => {
			const { projectId, taskId, taskCreatedAt } = entry;
			requestTaskNavigation({
				target: { projectId, taskId, taskCreatedAt },
				source: destination === "tasks" ? "activity-show-tasks" : "all-tasks",
				sidebar: destination === "tasks" ? "task_column" : "all_tasks",
			});
		},
		[requestTaskNavigation],
	);
	// A cross-project retry waits for the same authoritative task generation as opening a card.
	const retryCurrentTask = useRef<(entry: AllTasksEntry) => void>(() => {});
	retryCurrentTask.current = ({ projectId, taskId, taskCreatedAt }) => {
		if (projectId !== currentProjectId || projectId !== projectSync.authoritativeBoardProjectId) return;
		const selection = findCardSelection(board, taskId);
		const summary = sessions[taskId];
		if (
			!selection ||
			selection.column.id === "trash" ||
			selection.card.createdAt !== taskCreatedAt ||
			!summary ||
			!sessionSummaryMatchesTask(selection.card, summary) ||
			presentTaskStatus(summary).visual !== "failed"
		)
			return;
		if (hasTaskSessionEvidence(summary)) handleRestartTaskSession(taskId);
		else if (selection.column.id === "review") handleStartTask(taskId);
	};
	const handleRestartAllTasksEntry = useCallback(
		(entry: AllTasksEntry) => {
			const { projectId, taskId, taskCreatedAt } = entry;
			requestTaskNavigation({
				target: { projectId, taskId, taskCreatedAt },
				source: "all-tasks",
				sidebar: "all_tasks",
				onOpened: () => retryCurrentTask.current(entry),
			});
		},
		[requestTaskNavigation],
	);

	const handleNextWaitingAgent = useCallback(() => {
		const selected =
			currentProjectId && selectedCard
				? { projectId: currentProjectId, taskId: selectedCard.card.id, taskCreatedAt: selectedCard.card.createdAt }
				: null;
		const next = selected ? pickNextWaitingAgent(waitingEntries, selected) : nextWaitingEntry;
		if (next) {
			const { projectId, taskId, taskCreatedAt } = next;
			requestTaskNavigation({
				target: { projectId, taskId, taskCreatedAt },
				source: "next-waiting-agent",
				sidebar: "task_column",
			});
		} else {
			taskNavigation.cancel();
			showAppToast({
				intent: "primary",
				message: waitingEntries.length
					? "No other available agents are waiting for input."
					: "No agents are waiting for input.",
			});
		}
	}, [currentProjectId, nextWaitingEntry, requestTaskNavigation, selectedCard, taskNavigation, waitingEntries]);

	const handleOpenCreatedTask = useCallback(
		(target: TaskNavigationTarget) => {
			requestTaskNavigation({ target, source: "created-task", sidebar: "task_column" });
		},
		[requestTaskNavigation],
	);
	const handleOpenWorkTask = useCallback(
		(target: TaskNavigationTarget) => {
			requestTaskNavigation({ target, source: "work", sidebar: "task_column" });
		},
		[requestTaskNavigation],
	);

	useAppHotkeys({
		selectedCard,
		runtimeConnected,
		onboarding,
		frozen: isDesktopTransitionFrozen,
		canUseProjectActions: projectActionsEnabled,
		canUseCreateTaskShortcut: projectActionsEnabled,
		currentProjectId,
		handleOpenCreateTask: openTaskDraft,
		handleToggleFileFinder,
		handleToggleTextSearch,
		handleNextWaitingAgent,
	});
	const cancelPendingTaskDestination = useCallback(() => {
		const pending = taskNavigation.getPending();
		if (!pending) return false;
		projectNavigation.returnFromTaskDestinationProject(pending, taskNavigation.getPendingSourceProjectId());
		taskNavigation.cancel();
		return true;
	}, [projectNavigation.returnFromTaskDestinationProject, taskNavigation]);
	useEscapeHandler({
		isGitHistoryOpen: surface.isGitHistoryOpen,
		closeGitHistory: surface.closeGitHistory,
		selectedCard,
		cancelTaskDestination: cancelPendingTaskDestination,
		setSelectedTaskId,
		onNavigate: taskNavigation.cancel,
	});

	return {
		isDesktopTransitionFrozen,
		handleOpenAllTasksEntry,
		handleRestartAllTasksEntry,
		handleOpenCreatedTask,
		handleOpenWorkTask,
	};
}
