import { useEffect, useLayoutEffect, useRef } from "react";
import { setProjectMetadataScope } from "@/stores/project-metadata-store";
import {
	disposeAllDedicatedTerminalsForProject,
	reconnectTaskTerminalForProject,
	releaseAll,
} from "@/terminal/terminal-pool";

interface UseProjectSwitchCleanupInput {
	currentProjectId: string | null;
	projectPath: string | null;
	isProjectUnavailable?: boolean;
	navigationCurrentProjectId: string | null;
	isProjectSwitching: boolean;
	requestedSwitchProjectId?: string | null;
	resetTaskEditorWorkflow: () => void;
	setIsClearTrashDialogOpen: (open: boolean) => void;
	resetGitActionState: () => void;
	resetProjectNavigationState: () => void;
	resetTerminalPanelsState: () => void;
	resetProjectSyncState: (targetProjectId?: string | null) => void;
}

/**
 * Consolidates the scattered effects that reset various UI state when the
 * active project changes or a project switch is in progress.
 */
export function useProjectSwitchCleanup({
	currentProjectId,
	projectPath,
	isProjectUnavailable = false,
	navigationCurrentProjectId,
	isProjectSwitching,
	requestedSwitchProjectId,
	resetTaskEditorWorkflow,
	setIsClearTrashDialogOpen,
	resetGitActionState,
	resetProjectNavigationState,
	resetTerminalPanelsState,
	resetProjectSyncState,
}: UseProjectSwitchCleanupInput): void {
	// Sync can install a cached destination path before the runtime changes its
	// current project ID. Follow the navigation target, before any passive viewer
	// acquisition, and never interpret the destination's path as a source move.
	const previousProjectRef = useRef<{
		projectId: string | null;
		path: string | null;
		unavailable: boolean;
	} | null>(null);
	useLayoutEffect(() => {
		const previous = previousProjectRef.current;
		const settled = currentProjectId === navigationCurrentProjectId;
		const next = {
			projectId: navigationCurrentProjectId,
			path: settled ? projectPath : null,
			unavailable: settled && isProjectUnavailable,
		};
		previousProjectRef.current = next;
		if (!previous?.projectId) return;
		if (previous.projectId !== next.projectId || previous.unavailable !== next.unavailable) {
			// An unavailable project unmounts task detail. Returning mounts a new viewer.
			releaseAll();
		} else if (previous.path !== null && previous.path !== next.path) {
			// Relocation can preserve the card and the mounted React effect. Keep
			// that viewer's DOM and subscribers, replacing only its transport and buffer.
			reconnectTaskTerminalForProject(previous.projectId);
		} else return;
		disposeAllDedicatedTerminalsForProject(previous.projectId);
	}, [currentProjectId, navigationCurrentProjectId, projectPath, isProjectUnavailable]);

	// Scope the shared Git/task metadata read model to the navigation target
	// before paint. Late async results for the previous project are rejected by
	// the store instead of being attached to same-shaped task UI in the target.
	useLayoutEffect(() => {
		setProjectMetadataScope(navigationCurrentProjectId);
	}, [navigationCurrentProjectId]);

	// The project-selection action already retargeted sync. Handle only a
	// runtime redirect (for example, the requested project was removed).
	useEffect(() => {
		if (!isProjectSwitching || navigationCurrentProjectId === requestedSwitchProjectId) return;
		resetProjectSyncState(navigationCurrentProjectId);
	}, [isProjectSwitching, navigationCurrentProjectId, requestedSwitchProjectId, resetProjectSyncState]);

	// Reset task editor state when switching projects.
	const previousSwitchingRef = useRef({ active: false, target: navigationCurrentProjectId });
	useLayoutEffect(() => {
		const previous = previousSwitchingRef.current;
		previousSwitchingRef.current = { active: isProjectSwitching, target: navigationCurrentProjectId };
		if (isProjectSwitching && (!previous.active || previous.target !== navigationCurrentProjectId))
			resetTaskEditorWorkflow();
	}, [isProjectSwitching, navigationCurrentProjectId, resetTaskEditorWorkflow]);

	// Track transient ownership separately from terminal cleanup.
	// Resolving the initial path for the same project is hydration, not a switch.
	const previousTransientScopeRef = useRef<{
		projectId: string | null;
		path: string | null;
		unavailable: boolean;
	} | null>(null);
	useLayoutEffect(() => {
		const previous = previousTransientScopeRef.current;
		previousTransientScopeRef.current = {
			projectId: currentProjectId,
			path: projectPath,
			unavailable: isProjectUnavailable,
		};
		if (
			previous &&
			previous.projectId === currentProjectId &&
			(previous.path === null || previous.path === projectPath) &&
			previous.unavailable === isProjectUnavailable
		)
			return;
		resetTaskEditorWorkflow();
		setIsClearTrashDialogOpen(false);
		resetGitActionState();
		resetProjectNavigationState();
		resetTerminalPanelsState();
	}, [
		currentProjectId,
		projectPath,
		isProjectUnavailable,
		resetGitActionState,
		resetProjectNavigationState,
		resetTaskEditorWorkflow,
		resetTerminalPanelsState,
		setIsClearTrashDialogOpen,
	]);
}
