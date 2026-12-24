import { useProjectMetadataReporting, useReviewReadyNotifications } from "@/hooks/notifications";
import type { BoardContextValue } from "@/providers/board-provider";
import type { DialogContextValue } from "@/providers/dialog-provider";
import type { GitContextValue } from "@/providers/git-provider";
import type {
	ProjectNavigationContextValue,
	ProjectRuntimeStreamContextValue,
	ProjectSyncContextValue,
} from "@/providers/project-provider";
import type { TaskEditorContextValue } from "@/providers/task-editor-provider";
import type { TerminalContextValue } from "@/providers/terminal-provider";
import { useAppProjectSyncEffects } from "./use-app-project-sync-effects";

// App shell orchestration only. If another effect family needs to land here,
// prefer extracting a focused hook over widening this input surface further.
interface UseAppSideEffectsInput {
	projectNavigation: ProjectNavigationContextValue;
	projectStream: ProjectRuntimeStreamContextValue;
	projectSync: ProjectSyncContextValue;
	board: BoardContextValue;
	taskEditor: TaskEditorContextValue;
	git: GitContextValue;
	terminal: TerminalContextValue;
	dialog: DialogContextValue;
}

export function useAppSideEffects({
	projectNavigation,
	projectStream,
	projectSync,
	board,
	taskEditor,
	git,
	terminal,
	dialog,
}: UseAppSideEffectsInput): void {
	useProjectMetadataReporting({
		currentProjectId: projectNavigation.currentProjectId,
		selectedTaskId: board.selectedTaskId,
		isDocumentVisible: projectSync.isDocumentVisible,
		enabled:
			projectStream.hasReceivedSnapshot && projectNavigation.currentProjectAvailability?.status !== "unavailable",
	});

	useReviewReadyNotifications({
		activeProjectId: projectNavigation.navigationCurrentProjectId,
		projectName: projectNavigation.navigationProjectName ?? null,
		latestTaskReadyForReview: projectStream.latestTaskReadyForReview,
	});

	useAppProjectSyncEffects({
		currentProjectId: projectNavigation.currentProjectId,
		projectPath: projectSync.projectPath,
		isProjectUnavailable: projectNavigation.currentProjectAvailability?.status === "unavailable",
		navigationCurrentProjectId: projectNavigation.navigationCurrentProjectId,
		hasNoProjects: projectNavigation.hasNoProjects,
		isProjectSwitching: projectNavigation.isProjectSwitching,
		requestedSwitchProjectId: projectNavigation.projectSwitch?.projectId,
		projectMetadata: projectStream.projectMetadata,
		selectedCard: board.selectedCard,
		isHomeTerminalOpen: terminal.isHomeTerminalOpen,
		closeHomeTerminal: terminal.closeHomeTerminal,
		resetTaskEditorWorkflow: taskEditor.resetTaskEditorWorkflow,
		setIsClearTrashDialogOpen: dialog.setIsClearTrashDialogOpen,
		resetGitActionState: git.resetGitActionState,
		resetProjectNavigationState: projectNavigation.resetProjectNavigationState,
		resetTerminalPanelsState: terminal.resetTerminalPanelsState,
		resetProjectSyncState: projectSync.resetProjectSyncState,
	});
}
