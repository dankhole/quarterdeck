import { useCallback } from "react";
import { showAppToast } from "@/components/app-toaster";
import type { InboxEntry } from "@/hooks/inbox/inbox-types";
import { useBoardContext } from "@/providers/board-provider";
import { useDialogContext } from "@/providers/dialog-provider";
import { useInboxContext } from "@/providers/inbox-provider";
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
import { getProjectMetadataProjectId } from "@/stores/project-metadata-store";
import type { ReviewTaskWorktreeSnapshot } from "@/types";
import type { DesktopAppHandlers } from "./desktop-app";
import { pickNextWaitingAgent } from "./task-navigation";
import type { TaskNavigationStore } from "./task-navigation-store";
import { useAppHotkeys } from "./use-app-hotkeys";
import { useDesktopApp } from "./use-desktop-app";
import { useEscapeHandler } from "./use-escape-handler";
import { useTaskNavigation } from "./use-task-navigation";

interface UseAppTaskNavigationInput {
	taskNavigation: TaskNavigationStore;
	worktreeSnapshot: ReviewTaskWorktreeSnapshot | null;
	handleMainViewChange: DesktopAppHandlers["navigate"];
	handleCardSelectWithFocus: (taskId: string, source?: "task-navigation") => void;
	handleOpenTaskTerminal: (taskId: string) => void;
	handleToggleFileFinder: () => void;
	handleToggleTextSearch: () => void;
}

export function useAppTaskNavigation({
	taskNavigation,
	worktreeSnapshot,
	handleMainViewChange,
	handleCardSelectWithFocus,
	handleOpenTaskTerminal,
	handleToggleFileFinder,
	handleToggleTextSearch,
}: UseAppTaskNavigationInput): {
	isDesktopTransitionFrozen: boolean;
	handleOpenInboxEntry: (entry: InboxEntry) => boolean;
} {
	const projectNavigation = useProjectNavigationContext();
	const projectStream = useProjectRuntimeStreamContext();
	const projectSync = useProjectSyncContext();
	const projectRuntime = useProjectRuntimeContext();
	const { notificationProjects } = useProjectNotificationContext();
	const { board, selectedCard, setSelectedTaskId } = useBoardContext();
	const { taskEditor } = useTaskEditorContext();
	const surface = useSurfaceNavigationContext();
	const terminal = useTerminalContext();
	const dialog = useDialogContext();
	const { groups } = useInboxContext();
	const waitingEntries = groups.find(({ id }) => id === "needs_input")?.entries;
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

	const isDesktopTransitionFrozen = useDesktopApp({
		openProjectByPath: projectNavigation.handleOpenProjectByPath,
		handlers: {
			settings: dialog.handleOpenSettings,
			diagnostics: dialog.diagnostics.openPanel,
			newTask: taskEditor.handleOpenCreateTask,
			openProject: () => {
				void projectNavigation.handleAddProject();
			},
			navigate: handleMainViewChange,
			nextWaitingAgent: () => handleNextWaitingAgent(),
			fileFinder: handleToggleFileFinder,
			textSearch: handleToggleTextSearch,
			toggleShell: selectedCard ? terminal.handleToggleDetailTerminal : terminal.handleToggleHomeTerminal,
		},
		projectActionsEnabled,
		selectedTask: selectedCard !== null,
		onboarding,
		currentProjectId,
		onNotificationTarget: (target) => {
			requestTaskNavigation(target, "notification");
		},
		onTransitionSealed: taskNavigation.cancel,
		runtimeConnected,
		notificationProjects,
		taskDraftCount,
	});

	const { requestTaskNavigation } = useTaskNavigation(taskNavigation, {
		enabled: runtimeConnected && !onboarding && !isDesktopTransitionFrozen,
		taskDraftCount,
		projects: projectNavigation.projects,
		currentProjectId,
		navigationProjectId: projectNavigation.navigationCurrentProjectId,
		boardProjectId: projectSync.authoritativeBoardProjectId,
		isProjectSwitching: projectNavigation.isProjectSwitching,
		board,
		selectedCard: selectedCard?.card ?? null,
		worktreeProjectId: getProjectMetadataProjectId(),
		worktreeSnapshot,
		selectProject: (projectId) => projectNavigation.handleSelectProject(projectId, "task-navigation"),
		selectTask: (taskId) => handleCardSelectWithFocus(taskId, "task-navigation"),
		openBoard: () => handleMainViewChange("board"),
		openTerminal: handleOpenTaskTerminal,
		openGitReview: surface.openTaskGitReview,
	});

	const handleOpenInboxEntry = useCallback(
		({ projectId, taskId, taskCreatedAt, destination }: InboxEntry) =>
			requestTaskNavigation({ projectId, taskId, taskCreatedAt, destination }),
		[requestTaskNavigation],
	);
	const handleNextWaitingAgent = useCallback(() => {
		const selected =
			currentProjectId && selectedCard
				? { projectId: currentProjectId, taskId: selectedCard.card.id, taskCreatedAt: selectedCard.card.createdAt }
				: null;
		const next = pickNextWaitingAgent(waitingEntries ?? [], selected);
		if (next) handleOpenInboxEntry(next);
		else {
			taskNavigation.cancel();
			showAppToast({
				intent: "primary",
				message: waitingEntries?.length
					? "No other available agents are waiting for input."
					: "No agents are waiting for input.",
			});
		}
	}, [currentProjectId, handleOpenInboxEntry, selectedCard, taskNavigation, waitingEntries]);

	useAppHotkeys({
		selectedCard,
		runtimeConnected,
		onboarding,
		frozen: isDesktopTransitionFrozen,
		canUseProjectActions: projectActionsEnabled,
		canUseCreateTaskShortcut: projectActionsEnabled,
		currentProjectId,
		handleOpenCreateTask: taskEditor.handleOpenCreateTask,
		handleToggleFileFinder,
		handleToggleTextSearch,
		handleNextWaitingAgent,
	});
	useEscapeHandler({
		isGitHistoryOpen: surface.isGitHistoryOpen,
		closeGitHistory: surface.closeGitHistory,
		selectedCard,
		setSelectedTaskId,
		onNavigate: taskNavigation.cancel,
	});

	return { isDesktopTransitionFrozen, handleOpenInboxEntry };
}
