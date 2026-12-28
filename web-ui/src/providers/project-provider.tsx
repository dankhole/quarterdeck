import type { Dispatch, MutableRefObject, ReactNode, SetStateAction } from "react";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef } from "react";
import { updateBrowserSnapshotContext } from "@/diagnostics";
import { useDocumentVisibility } from "@/hooks/notifications";
import { buildProjectNotificationProjection } from "@/hooks/notifications/project-notifications";
import { type UseProjectNavigationResult, useProjectNavigation, useProjectSync } from "@/hooks/project";
import { useProjectManagement } from "@/hooks/project/use-project-management";
import type { SubmitTaskPromptEdit } from "@/hooks/project/use-project-sync";
import { ProjectManagementContext } from "@/providers/project-management-context";
import { ProjectRuntimeProvider } from "@/providers/project-runtime-provider";
import type { RuntimeProjectNotificationStateMap } from "@/runtime/runtime-notification-projects";
import type { RuntimeGitRepositoryInfo, RuntimeProjectStateResponse, RuntimeTaskSessionSummary } from "@/runtime/types";
import type { BoardData } from "@/types";

// ---------------------------------------------------------------------------
// Context values - project-level ownership seams.
//
// ProjectProvider remains the composition point for project-level hooks, but it
// exposes narrow contracts so consumers do not regather project navigation,
// runtime stream ingress, persistence gates, and notification projection behind
// one broad context bag.
// ---------------------------------------------------------------------------

export interface ProjectNavigationContextValue {
	organization: UseProjectNavigationResult["organization"];
	applyOrganization: UseProjectNavigationResult["applyOrganization"];
	isRuntimeDisconnected: boolean;
	currentProjectId: UseProjectNavigationResult["currentProjectId"];
	navigationProjectName?: string;
	currentProjectAvailability?: UseProjectNavigationResult["projects"][number]["availability"];
	projects: UseProjectNavigationResult["projects"];
	navigationCurrentProjectId: UseProjectNavigationResult["navigationCurrentProjectId"];
	removingProjectId: UseProjectNavigationResult["removingProjectId"];
	hasNoProjects: UseProjectNavigationResult["hasNoProjects"];
	isProjectSwitching: UseProjectNavigationResult["isProjectSwitching"];
	isReturningToTaskSource: boolean;
	projectSwitch: UseProjectNavigationResult["projectSwitch"];
	cancelPendingProjectOpen: UseProjectNavigationResult["cancelPendingProjectOpen"];
	handleSelectProject: UseProjectNavigationResult["handleSelectProject"];
	loadTaskDestinationProject: UseProjectNavigationResult["loadTaskDestinationProject"];
	returnFromTaskDestinationProject: UseProjectNavigationResult["returnFromTaskDestinationProject"];
	handlePreloadProject: UseProjectNavigationResult["handlePreloadProject"];
	handleAddProject: UseProjectNavigationResult["handleAddProject"];
	handleOpenProjectByPath: UseProjectNavigationResult["handleOpenProjectByPath"];
	handleConfirmManualProjectPath: UseProjectNavigationResult["handleConfirmManualProjectPath"];
	handleCancelManualProjectPath: UseProjectNavigationResult["handleCancelManualProjectPath"];
	handleConfirmInitializeGitProject: UseProjectNavigationResult["handleConfirmInitializeGitProject"];
	handleCancelInitializeGitProject: UseProjectNavigationResult["handleCancelInitializeGitProject"];
	handleRemoveProject: UseProjectNavigationResult["handleRemoveProject"];
	pendingGitInitializationPath: UseProjectNavigationResult["pendingGitInitializationPath"];
	isInitializingGitProject: UseProjectNavigationResult["isInitializingGitProject"];
	isManualProjectPathDialogOpen: UseProjectNavigationResult["isManualProjectPathDialogOpen"];
	isAddingManualProject: UseProjectNavigationResult["isAddingManualProject"];
	resetProjectNavigationState: UseProjectNavigationResult["resetProjectNavigationState"];
}

export interface ProjectRuntimeStreamContextValue {
	streamedProjectState: UseProjectNavigationResult["projectState"];
	projectMetadata: UseProjectNavigationResult["projectMetadata"];
	latestTaskReadyForReview: UseProjectNavigationResult["latestTaskReadyForReview"];
	latestTaskTitleUpdate: UseProjectNavigationResult["latestTaskTitleUpdate"];
	latestTaskBaseRefUpdate: UseProjectNavigationResult["latestTaskBaseRefUpdate"];
	streamError: UseProjectNavigationResult["streamError"];
	isRuntimeDisconnected: UseProjectNavigationResult["isRuntimeDisconnected"];
	hasReceivedSnapshot: UseProjectNavigationResult["hasReceivedSnapshot"];
	isRuntimeReady: UseProjectNavigationResult["isRuntimeReady"];
}

export interface ProjectNotificationContextValue {
	/** Project-scoped notification sessions and their board card metadata. */
	notificationProjects: RuntimeProjectNotificationStateMap;
	needsInputByProject: Record<string, number>;
	errorByProject: Record<string, number>;
	currentProjectHasNeedsInput: boolean;
	otherProjectsHaveNeedsInput: boolean;
}

export interface ProjectSyncContextValue {
	boardProjectId: string | null;
	/** A live state for this project has been applied, not only displayed from a preload or cache. */
	authoritativeBoardProjectId: string | null;
	projectPath: string | null;
	projectGit: RuntimeGitRepositoryInfo | null;
	refreshProjectState: (options?: {
		restoreLifecyclePresentation?: boolean;
		suppressErrorToast?: boolean;
	}) => Promise<void>;
	isProjectMetadataPending: boolean;
	resetProjectSyncState: (targetProjectId?: string | null) => void;
	isDocumentVisible: boolean;
	isServedFromBoardCache: boolean;
	setBoard: Dispatch<SetStateAction<BoardData>>;
	submitTaskPromptEdit: SubmitTaskPromptEdit;
	presentLifecycleBoard: Dispatch<SetStateAction<BoardData>>;
	flushBoardCommands: (projectId?: string) => Promise<{ ok: boolean; message?: string }>;
	getAuthoritativeRevision: () => number | null;
	applyLifecycleProjectState: (state: RuntimeProjectStateResponse) => void;
}

export const ProjectNavigationContext = createContext<ProjectNavigationContextValue | null>(null);
export const ProjectRuntimeStreamContext = createContext<ProjectRuntimeStreamContextValue | null>(null);
export const ProjectNotificationContext = createContext<ProjectNotificationContextValue | null>(null);
export const ProjectSyncContext = createContext<ProjectSyncContextValue | null>(null);

export function useProjectNavigationContext(): ProjectNavigationContextValue {
	const ctx = useContext(ProjectNavigationContext);
	if (!ctx) {
		throw new Error("useProjectNavigationContext must be used within a ProjectNavigationContext.Provider");
	}
	return ctx;
}

export function useProjectRuntimeStreamContext(): ProjectRuntimeStreamContextValue {
	const ctx = useContext(ProjectRuntimeStreamContext);
	if (!ctx) {
		throw new Error("useProjectRuntimeStreamContext must be used within a ProjectRuntimeStreamContext.Provider");
	}
	return ctx;
}

export function useProjectNotificationContext(): ProjectNotificationContextValue {
	const ctx = useContext(ProjectNotificationContext);
	if (!ctx) {
		throw new Error("useProjectNotificationContext must be used within a ProjectNotificationContext.Provider");
	}
	return ctx;
}

export function useProjectSyncContext(): ProjectSyncContextValue {
	const ctx = useContext(ProjectSyncContext);
	if (!ctx) {
		throw new Error("useProjectSyncContext must be used within a ProjectSyncContext.Provider");
	}
	return ctx;
}

// ---------------------------------------------------------------------------
// Provider component - calls all project-level hooks and exposes them through
// explicit project seams. This is the foundation layer: it reads from nothing
// (no parent contexts), and other providers depend on the slice they need.
//
// Props bridge values that are owned above the provider tree:
// - onProjectSwitchStart: cleanup callback defined in App
// - projectBoardSessionsRef/setProjectBoardSessions: app-shell-owned optimistic
//   state seam used by the runtime-authoritative command synchronizer
// ---------------------------------------------------------------------------

export interface ProjectProviderProps {
	onProjectSwitchStart: () => void;
	cancelTaskNavigation?: () => void;
	projectBoardSessionsRef: MutableRefObject<{
		board: BoardData;
		sessions: Record<string, RuntimeTaskSessionSummary>;
	}>;
	setProjectBoardSessions: Dispatch<
		SetStateAction<{
			board: BoardData;
			sessions: Record<string, RuntimeTaskSessionSummary>;
		}>
	>;
	children: ReactNode;
}

export function ProjectProvider({
	onProjectSwitchStart,
	cancelTaskNavigation,
	projectBoardSessionsRef,
	setProjectBoardSessions,
	children,
}: ProjectProviderProps): ReactNode {
	// Retarget the sync fence at request time, before a later effect can
	// mistake an earlier visit to this project for the new switch's state.
	const resetSyncAtSwitch = useRef<(target: string) => void>(() => {});
	const startProjectSwitch = useCallback(
		(target: string | null) => {
			onProjectSwitchStart();
			if (target !== null) resetSyncAtSwitch.current(target);
		},
		[onProjectSwitchStart],
	);
	const {
		currentProjectId,
		projects,
		projectState: streamedProjectState,
		recoverProjectState,
		projectMetadata,
		notificationProjects,
		latestTaskReadyForReview,
		latestTaskTitleUpdate,
		latestTaskBaseRefUpdate,
		streamError,
		isRuntimeDisconnected,
		hasReceivedSnapshot,
		isRuntimeReady,
		hasLiveProjectState,
		destinationRefresh,
		navigationCurrentProjectId,
		removingProjectId,
		hasNoProjects,
		isProjectSwitching,
		projectSwitch,
		cancelPendingProjectOpen,
		handleSelectProject,
		loadTaskDestinationProject,
		returnFromTaskDestinationProject,
		handlePreloadProject,
		handleAddProject,
		handleOpenProjectByPath,
		handleConfirmManualProjectPath,
		handleCancelManualProjectPath,
		handleConfirmInitializeGitProject,
		handleCancelInitializeGitProject,
		handleRemoveProject,
		organization,
		applyOrganization,
		applyProjectManagementResult,
		pendingGitInitializationPath,
		isInitializingGitProject,
		isManualProjectPathDialogOpen,
		isAddingManualProject,
		resetProjectNavigationState,
	} = useProjectNavigation({
		onProjectSwitchStart: startProjectSwitch,
		cancelTaskNavigation,
	});

	const notificationProjection = useMemo(
		() => buildProjectNotificationProjection(notificationProjects, currentProjectId),
		[currentProjectId, notificationProjects],
	);

	const isDocumentVisible = useDocumentVisibility();

	const {
		boardProjectId,
		appliedLiveProjectState,
		authoritativeBoardProjectId,
		projectPath,
		projectGit,
		isProjectMetadataPending,
		isServedFromBoardCache,
		refreshProjectState,
		resetProjectSyncState,
		setBoard,
		submitTaskPromptEdit,
		presentLifecycleBoard,
		flushBoardCommands,
		getAuthoritativeRevision,
		applyLifecycleProjectState,
	} = useProjectSync({
		currentProjectId,
		recoverProjectState,
		streamedProjectState,
		hasLiveProjectState,
		destinationRefresh,
		isRuntimeReady,
		hasNoProjects,
		hasReceivedSnapshot,
		isDocumentVisible,
		projectBoardSessionsRef,
		setProjectBoardSessions,
	});
	resetSyncAtSwitch.current = resetProjectSyncState;
	const isReturningToTaskSource =
		!isRuntimeDisconnected &&
		projectSwitch?.kind === "task-return" &&
		projectSwitch.projectId === navigationCurrentProjectId &&
		(projectSwitch.projectId !== currentProjectId || boardProjectId !== currentProjectId);
	const projectRevision = getAuthoritativeRevision();
	const currentProject = projects.find((project) => project.id === currentProjectId);
	const navigationProjectName = projects.find((project) => project.id === navigationCurrentProjectId)?.name;
	// When a snapshot has no live board, hydration recovery may be the only
	// current observation of availability. It must gate the task in this render.
	const observedState = hasLiveProjectState ? streamedProjectState : appliedLiveProjectState;
	const observedRevision = observedState?.metadataRevision ?? 0;
	const listRevision = currentProject?.metadataRevision ?? 0;
	const currentProjectAvailability =
		observedRevision > listRevision ||
		(observedRevision === listRevision && observedState?.availability?.status === "unavailable")
			? observedState?.availability
			: (currentProject?.availability ?? observedState?.availability);
	const management = useProjectManagement({
		currentProjectId,
		projects,
		isRuntimeDisconnected,
		flushBoardCommands,
		applyResult: applyProjectManagementResult,
	});

	useEffect(() => {
		updateBrowserSnapshotContext({
			activeProjectId: currentProjectId,
			boardRevision: projectRevision,
		});
	}, [currentProjectId, projectRevision]);

	const navigationValue = useMemo<ProjectNavigationContextValue>(
		() => ({
			cancelPendingProjectOpen,
			loadTaskDestinationProject,
			returnFromTaskDestinationProject,
			isReturningToTaskSource,
			currentProjectId,
			navigationProjectName,
			currentProjectAvailability,
			projects,
			navigationCurrentProjectId,
			removingProjectId,
			hasNoProjects,
			isProjectSwitching,
			handleSelectProject,
			handlePreloadProject,
			handleAddProject,
			handleOpenProjectByPath,
			handleConfirmManualProjectPath,
			handleCancelManualProjectPath,
			handleConfirmInitializeGitProject,
			handleCancelInitializeGitProject,
			handleRemoveProject,
			organization,
			applyOrganization,
			isRuntimeDisconnected,
			pendingGitInitializationPath,
			isInitializingGitProject,
			isManualProjectPathDialogOpen,
			isAddingManualProject,
			resetProjectNavigationState,
			projectSwitch,
		}),
		[
			projectSwitch,
			cancelPendingProjectOpen,
			loadTaskDestinationProject,
			returnFromTaskDestinationProject,
			isReturningToTaskSource,
			currentProjectId,
			navigationProjectName,
			currentProjectAvailability,
			projects,
			navigationCurrentProjectId,
			removingProjectId,
			hasNoProjects,
			isProjectSwitching,
			handleSelectProject,
			handlePreloadProject,
			handleAddProject,
			handleOpenProjectByPath,
			handleConfirmManualProjectPath,
			handleCancelManualProjectPath,
			handleConfirmInitializeGitProject,
			handleCancelInitializeGitProject,
			handleRemoveProject,
			organization,
			applyOrganization,
			isRuntimeDisconnected,
			pendingGitInitializationPath,
			isInitializingGitProject,
			isManualProjectPathDialogOpen,
			isAddingManualProject,
			resetProjectNavigationState,
		],
	);

	const streamValue = useMemo<ProjectRuntimeStreamContextValue>(
		() => ({
			streamedProjectState,
			projectMetadata,
			latestTaskReadyForReview,
			latestTaskTitleUpdate,
			latestTaskBaseRefUpdate,
			streamError,
			isRuntimeDisconnected,
			hasReceivedSnapshot,
			isRuntimeReady,
		}),
		[
			isRuntimeReady,
			streamedProjectState,
			projectMetadata,
			latestTaskReadyForReview,
			latestTaskTitleUpdate,
			latestTaskBaseRefUpdate,
			streamError,
			isRuntimeDisconnected,
			hasReceivedSnapshot,
		],
	);

	const notificationValue = useMemo<ProjectNotificationContextValue>(
		() => ({
			notificationProjects,
			needsInputByProject: notificationProjection.needsInputByProject,
			errorByProject: notificationProjection.errorByProject,
			currentProjectHasNeedsInput: notificationProjection.currentProjectHasNeedsInput,
			otherProjectsHaveNeedsInput: notificationProjection.otherProjectsHaveNeedsInput,
		}),
		[notificationProjects, notificationProjection],
	);

	const syncValue = useMemo<ProjectSyncContextValue>(
		() => ({
			boardProjectId,
			projectPath,
			projectGit,
			refreshProjectState,
			isProjectMetadataPending,
			resetProjectSyncState,
			isDocumentVisible,
			isServedFromBoardCache,
			setBoard,
			submitTaskPromptEdit,
			presentLifecycleBoard,
			flushBoardCommands,
			getAuthoritativeRevision,
			applyLifecycleProjectState,
			authoritativeBoardProjectId,
		}),
		[
			authoritativeBoardProjectId,
			boardProjectId,
			projectPath,
			projectGit,
			refreshProjectState,
			isProjectMetadataPending,
			resetProjectSyncState,
			isDocumentVisible,
			isServedFromBoardCache,
			setBoard,
			submitTaskPromptEdit,
			presentLifecycleBoard,
			flushBoardCommands,
			getAuthoritativeRevision,
			applyLifecycleProjectState,
		],
	);

	return (
		<ProjectNavigationContext.Provider value={navigationValue}>
			<ProjectRuntimeStreamContext.Provider value={streamValue}>
				<ProjectNotificationContext.Provider value={notificationValue}>
					<ProjectSyncContext.Provider value={syncValue}>
						<ProjectManagementContext.Provider value={management}>
							<ProjectRuntimeProvider
								currentProjectId={currentProjectId}
								navigationCurrentProjectId={navigationCurrentProjectId}
							>
								{children}
							</ProjectRuntimeProvider>
						</ProjectManagementContext.Provider>
					</ProjectSyncContext.Provider>
				</ProjectNotificationContext.Provider>
			</ProjectRuntimeStreamContext.Provider>
		</ProjectNavigationContext.Provider>
	);
}
