import { useCallback, useEffect, useRef, useState } from "react";
import { notifyError, showAppToast } from "@/components/app-toaster";
import type { TaskNavigationAction } from "@/hooks/app/task-navigation";
import { isNavigationScopeSettled } from "@/hooks/app/use-navigation-preload";
import {
	guardFileEditorScopes,
	reconcileFileEditorProjects,
	reconcileFileEditorWorktrees,
	retireFileEditorScopes,
} from "@/hooks/git/file-editor-cache";
import { resolveProjectDirectoryPickerDecision } from "@/hooks/project/project-navigation";
import { preloadProjectState } from "@/runtime/project-preload-cache";
import type { RuntimeProjectNotificationStateMap } from "@/runtime/runtime-notification-projects";
import { getRuntimeTrpcClient } from "@/runtime/trpc-client";
import type {
	ProjectOrganization,
	RuntimeProjectMetadata,
	RuntimeProjectStateResponse,
	RuntimeProjectSummary,
	RuntimeStateStreamTaskReadyForReviewMessage,
} from "@/runtime/types";
import type {
	TaskBaseRefUpdate,
	TaskTitleUpdate,
	UseRuntimeStateStreamResult,
} from "@/runtime/use-runtime-state-stream";
import { useRuntimeStateStream } from "@/runtime/use-runtime-state-stream";
import { parseProjectIdFromPathname } from "@/utils/app-utils";
import { useLoadingGuard, useWindowEvent } from "@/utils/react-use";
import { toErrorMessage } from "@/utils/to-error-message";

export { parseRemovedProjectPathFromStreamError } from "@/hooks/project/project-navigation";

interface UseProjectNavigationInput {
	onProjectSwitchStart: (projectId: string | null) => void;
	cancelTaskNavigation?: () => void;
}

type ManualProjectPathPhase = "closed" | "editing";

export interface ProjectSwitch {
	readonly projectId: string | null;
	readonly kind: "workspace" | "task-destination" | "task-return";
}

export interface UseProjectNavigationResult {
	requestedProjectId: string | null;
	navigationCurrentProjectId: string | null;
	removingProjectId: string | null;
	pendingGitInitializationPath: string | null;
	isInitializingGitProject: boolean;
	isManualProjectPathDialogOpen: boolean;
	isAddingManualProject: boolean;
	currentProjectId: string | null;
	projects: RuntimeProjectSummary[];
	organization: ProjectOrganization | null;
	applyOrganization: (organization: ProjectOrganization) => void;
	applyProjectManagementResult: (project: RuntimeProjectSummary, state?: RuntimeProjectStateResponse) => void;
	projectState: RuntimeProjectStateResponse | null;
	projectMetadata: RuntimeProjectMetadata | null;
	latestTaskReadyForReview: RuntimeStateStreamTaskReadyForReviewMessage | null;
	latestTaskTitleUpdate: TaskTitleUpdate | null;
	latestTaskBaseRefUpdate: TaskBaseRefUpdate | null;
	notificationProjects: RuntimeProjectNotificationStateMap;
	streamError: string | null;
	isRuntimeDisconnected: boolean;
	hasReceivedSnapshot: boolean;
	isRuntimeReady: boolean;
	hasLiveProjectState: boolean;
	destinationRefresh: UseRuntimeStateStreamResult["destinationRefresh"];
	hasNoProjects: boolean;
	isProjectSwitching: boolean;
	/** Only actual project navigation, not the initial URL's resolution. */
	projectSwitch: ProjectSwitch | null;
	handleSelectProject: (projectId: string) => void;
	loadTaskDestinationProject: (request: TaskNavigationAction, projectId: string) => void;
	returnFromTaskDestinationProject: (request: TaskNavigationAction, sourceProjectId: string | null) => void;
	handlePreloadProject: ((projectId: string) => void) | undefined;
	handleAddProject: (groupId?: string) => Promise<void>;
	handleOpenProjectByPath: (path: string, canNavigate: () => boolean) => Promise<void>;
	handleConfirmManualProjectPath: (path: string) => Promise<void>;
	handleCancelManualProjectPath: () => void;
	handleConfirmInitializeGitProject: (folderOnly?: boolean) => Promise<void>;
	handleCancelInitializeGitProject: () => void;
	handleRemoveProject: (projectId: string) => Promise<boolean>;
	resetProjectNavigationState: () => void;
}

export function useProjectNavigation({
	onProjectSwitchStart,
	cancelTaskNavigation,
}: UseProjectNavigationInput): UseProjectNavigationResult {
	const addToGroupRef = useRef<string | undefined>(undefined);
	const [requestedProjectId, setRequestedProjectId] = useState<string | null>(() => {
		if (typeof window === "undefined") {
			return null;
		}
		return parseProjectIdFromPathname(window.location.pathname);
	});
	const [projectSwitch, setProjectSwitch] = useState<ProjectSwitch | null>(null);
	const [pendingAddedProjectId, setPendingAddedProjectId] = useState<string | null>(null);
	const [removingProjectId, setRemovingProjectId] = useState<string | null>(null);
	const [pendingGitInitializationPath, setPendingGitInitializationPath] = useState<string | null>(null);
	const [isInitializingGitProject, setIsInitializingGitProject] = useState(false);
	const [manualProjectPathPhase, setManualProjectPathPhase] = useState<ManualProjectPathPhase>("closed");
	const { isLoading: isAddingManualProject, run: runManualProjectAdd } = useLoadingGuard();
	const isManualProjectPathDialogOpen = manualProjectPathPhase !== "closed";

	const {
		currentProjectId,
		projects,
		organization,
		applyOrganization,
		applyProjectManagementResult,
		projectState,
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
	} = useRuntimeStateStream(requestedProjectId, {
		taskDestination: projectSwitch?.kind === "task-destination" && projectSwitch.projectId === requestedProjectId,
	});

	useEffect(() => {
		if (hasReceivedSnapshot) reconcileFileEditorProjects(projects);
	}, [hasReceivedSnapshot, projects]);
	useEffect(() => {
		if (currentProjectId && projectMetadata) reconcileFileEditorWorktrees(currentProjectId, projectMetadata);
	}, [currentProjectId, projectMetadata]);

	const hasNoProjects = hasReceivedSnapshot && projects.length === 0 && currentProjectId === null;
	const isProjectSwitching = requestedProjectId !== null && requestedProjectId !== currentProjectId && !hasNoProjects;
	// When the runtime resolves an obsolete URL to an existing project, retarget the sync
	// owner to the resolved project rather than trying to hydrate the removed one.
	const requestedProjectRemoved =
		hasReceivedSnapshot &&
		requestedProjectId !== pendingAddedProjectId &&
		requestedProjectId !== currentProjectId &&
		!projects.some((project) => project.id === requestedProjectId);
	const navigationCurrentProjectId = requestedProjectRemoved
		? currentProjectId
		: (requestedProjectId ?? currentProjectId);

	const startProjectSwitch = useCallback(
		(projectId: string | null, kind: ProjectSwitch["kind"] = "workspace") => {
			onProjectSwitchStart(projectId);
			setProjectSwitch({ projectId, kind });
			setRequestedProjectId(projectId);
		},
		[onProjectSwitchStart],
	);

	const handleSelectProject = useCallback(
		(projectId: string) => {
			// Reselecting the requested project is still an explicit cancellation.
			cancelTaskNavigation?.();
			if (projectId && projectId !== navigationCurrentProjectId) startProjectSwitch(projectId);
			else if (
				isProjectSwitching &&
				projectSwitch &&
				projectSwitch.kind !== "workspace" &&
				projectSwitch.projectId === projectId
			) {
				// Reuse the load but relinquish its task ownership. A later Escape
				// must not undo an explicit selection of this workspace.
				setProjectSwitch({ projectId, kind: "workspace" });
			}
		},
		[cancelTaskNavigation, isProjectSwitching, navigationCurrentProjectId, projectSwitch, startProjectSwitch],
	);

	const loadTaskDestinationProject = useCallback(
		(request: TaskNavigationAction, projectId: string) => {
			if (request.target.projectId !== projectId || projectId === navigationCurrentProjectId) return;
			startProjectSwitch(projectId, "task-destination");
		},
		[navigationCurrentProjectId, startProjectSwitch],
	);

	const returnFromTaskDestinationProject = useCallback(
		(request: TaskNavigationAction, sourceProjectId: string | null) => {
			if (
				!sourceProjectId ||
				sourceProjectId === requestedProjectId ||
				projectSwitch?.kind !== "task-destination" ||
				projectSwitch.projectId !== requestedProjectId ||
				request.target.projectId !== requestedProjectId ||
				!projects.some(({ id }) => id === sourceProjectId)
			)
				return;
			// Restore the workspace without interpreting Escape as an explicit Board action.
			startProjectSwitch(sourceProjectId, "task-return");
		},
		[projectSwitch, projects, requestedProjectId, startProjectSwitch],
	);

	const preloadProject = useCallback(
		(projectId: string) => {
			if (!projectId || projectId === currentProjectId || projectId === removingProjectId) return;
			preloadProjectState(projectId);
		},
		[currentProjectId, removingProjectId],
	);
	// A missing callback also cancels a dwell already pending on a Projects row.
	const handlePreloadProject = isNavigationScopeSettled({ isRuntimeDisconnected, isProjectSwitching })
		? preloadProject
		: undefined;

	const addProjectByPath = useCallback(
		async (path: string, initializeGit = false, folderOnly?: boolean, canNavigate?: () => boolean) => {
			const trpcClient = getRuntimeTrpcClient(currentProjectId);
			const added = await trpcClient.projects.add.mutate({
				path,
				initializeGit,
				folderOnly,
				groupId: addToGroupRef.current,
			});
			if (!added.ok || !added.project) {
				if (added.requiresGitInitialization) {
					setPendingGitInitializationPath(path);
					return;
				}
				throw new Error(added.error ?? "Could not add project.");
			}
			setPendingGitInitializationPath(null);
			if (canNavigate && !canNavigate()) return;
			setPendingAddedProjectId(added.project.id);
			handleSelectProject(added.project.id);
		},
		[currentProjectId, handleSelectProject],
	);

	const handleOpenProjectByPath = useCallback(
		async (path: string, canNavigate: () => boolean) => {
			if (!canNavigate()) return;
			addToGroupRef.current = undefined;
			try {
				await addProjectByPath(path, false, undefined, canNavigate);
			} catch (error) {
				notifyError(toErrorMessage(error));
			}
		},
		[addProjectByPath],
	);

	const handleAddProject = useCallback(
		async (groupId?: string) => {
			addToGroupRef.current = groupId;
			try {
				const trpcClient = getRuntimeTrpcClient(currentProjectId);
				const picked = await trpcClient.projects.pickDirectory.mutate();
				const decision = resolveProjectDirectoryPickerDecision(picked);
				if (decision.kind === "cancelled") {
					return;
				}
				if (decision.kind === "failed") {
					throw new Error(decision.message);
				}

				if (decision.kind === "manual_path") {
					showAppToast({
						intent: "warning",
						icon: "warning-sign",
						message: "Directory picker unavailable on this runtime. Enter the project path manually.",
						timeout: 5000,
					});
					setManualProjectPathPhase("editing");
					return;
				}
				await addProjectByPath(decision.path);
			} catch (error) {
				const message = toErrorMessage(error);
				showAppToast({
					intent: "danger",
					icon: "warning-sign",
					message,
					timeout: 7000,
				});
			}
		},
		[addProjectByPath, currentProjectId],
	);

	const handleConfirmManualProjectPath = useCallback(
		async (path: string) => {
			const normalizedPath = path.trim();
			if (!normalizedPath || manualProjectPathPhase !== "editing") {
				return;
			}
			await runManualProjectAdd(async () => {
				try {
					await addProjectByPath(normalizedPath);
					setManualProjectPathPhase("closed");
				} catch (error) {
					showAppToast({
						intent: "danger",
						icon: "warning-sign",
						message: toErrorMessage(error),
						timeout: 7000,
					});
				}
			});
		},
		[addProjectByPath, manualProjectPathPhase, runManualProjectAdd],
	);

	const handleCancelManualProjectPath = useCallback(() => {
		if (isAddingManualProject) {
			return;
		}
		setManualProjectPathPhase("closed");
	}, [isAddingManualProject]);

	const handleConfirmInitializeGitProject = useCallback(
		async (folderOnly = false) => {
			if (!pendingGitInitializationPath || isInitializingGitProject) {
				return;
			}
			setIsInitializingGitProject(true);
			try {
				await addProjectByPath(pendingGitInitializationPath, !folderOnly, folderOnly);
			} catch (error) {
				const message = toErrorMessage(error);
				showAppToast({
					intent: "danger",
					icon: "warning-sign",
					message,
					timeout: 7000,
				});
			} finally {
				setIsInitializingGitProject(false);
			}
		},
		[addProjectByPath, isInitializingGitProject, pendingGitInitializationPath],
	);

	const handleCancelInitializeGitProject = useCallback(() => {
		if (isInitializingGitProject) {
			return;
		}
		setPendingGitInitializationPath(null);
	}, [isInitializingGitProject]);

	const handleRemoveProject = useCallback(
		async (projectId: string): Promise<boolean> => {
			if (removingProjectId) {
				return false;
			}
			if (!guardFileEditorScopes({ projectId })) return false;
			setRemovingProjectId(projectId);
			try {
				const trpcClient = getRuntimeTrpcClient(currentProjectId);
				const payload = await trpcClient.projects.remove.mutate({ projectId });
				if (!payload.ok) {
					throw new Error(payload.error ?? "Could not remove project.");
				}
				retireFileEditorScopes({ projectId });
				if (currentProjectId === projectId) {
					cancelTaskNavigation?.();
					startProjectSwitch(null);
				}
				return true;
			} catch (error) {
				const message = toErrorMessage(error);
				notifyError(message);
				return false;
			} finally {
				setRemovingProjectId((current) => (current === projectId ? null : current));
			}
		},
		[cancelTaskNavigation, currentProjectId, removingProjectId, startProjectSwitch],
	);

	const handlePopState = useCallback(() => {
		if (typeof window === "undefined") {
			return;
		}
		const nextProjectId = parseProjectIdFromPathname(window.location.pathname) ?? currentProjectId;
		if (nextProjectId) handleSelectProject(nextProjectId);
		else cancelTaskNavigation?.();
	}, [cancelTaskNavigation, currentProjectId, handleSelectProject]);
	useWindowEvent("popstate", handlePopState);

	useEffect(() => {
		if (hasNoProjects && requestedProjectId) setRequestedProjectId(null);
	}, [hasNoProjects, requestedProjectId]);

	useEffect(() => {
		if (!pendingAddedProjectId) {
			return;
		}
		const projectExists = projects.some((project) => project.id === pendingAddedProjectId);
		if (!projectExists && currentProjectId !== pendingAddedProjectId) {
			return;
		}
		setPendingAddedProjectId(null);
	}, [currentProjectId, pendingAddedProjectId, projects]);

	useEffect(() => {
		if (!requestedProjectId || !currentProjectId) {
			return;
		}
		if (pendingAddedProjectId && requestedProjectId === pendingAddedProjectId) {
			return;
		}
		const requestedStillExists = projects.some((project) => project.id === requestedProjectId);
		if (requestedStillExists) {
			return;
		}
		setRequestedProjectId(currentProjectId);
	}, [currentProjectId, pendingAddedProjectId, projects, requestedProjectId]);

	const resetProjectNavigationState = useCallback(() => {
		setRemovingProjectId(null);
		setPendingGitInitializationPath(null);
		setIsInitializingGitProject(false);
		setManualProjectPathPhase("closed");
	}, []);

	return {
		requestedProjectId,
		navigationCurrentProjectId,
		removingProjectId,
		pendingGitInitializationPath,
		isInitializingGitProject,
		isManualProjectPathDialogOpen,
		isAddingManualProject,
		currentProjectId,
		projects,
		organization,
		applyOrganization,
		applyProjectManagementResult,
		projectState,
		projectMetadata,
		latestTaskReadyForReview,
		latestTaskTitleUpdate,
		latestTaskBaseRefUpdate,
		notificationProjects,
		streamError,
		isRuntimeDisconnected,
		hasReceivedSnapshot,
		isRuntimeReady,
		hasLiveProjectState,
		destinationRefresh,
		hasNoProjects,
		isProjectSwitching,
		projectSwitch,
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
		resetProjectNavigationState,
	};
}
