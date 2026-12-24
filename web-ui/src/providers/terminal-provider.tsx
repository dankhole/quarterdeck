import { CONFIG_DEFAULTS } from "@runtime-config-defaults";
import type { ReactNode } from "react";
import { createContext, useCallback, useContext, useMemo } from "react";

import { type UseTerminalPanelsResult, useTerminalPanels } from "@/hooks/terminal";
import { LEGACY_SHELL_TAB } from "@/hooks/terminal/task-workspace-tabs";
import { type UseTaskWorkspaceTabsResult, useTaskWorkspaceTabs } from "@/hooks/terminal/use-task-workspace-tabs";
import { useBoardContext } from "@/providers/board-provider";
import { useProjectNavigationContext, useProjectSyncContext } from "@/providers/project-provider";
import { useProjectRuntimeContext } from "@/providers/project-runtime-provider";
import type { RuntimeTaskSessionSummary } from "@/runtime/types";
import { useTaskWorktreeInfoValue, useTaskWorktreeSnapshotValue } from "@/stores/project-metadata-store";

// ---------------------------------------------------------------------------
// Context value — terminal panel state and
// home/detail terminal metadata.
// ---------------------------------------------------------------------------

export interface TerminalContextValue {
	// --- useTerminalPanels ---
	homeTerminalTaskId: UseTerminalPanelsResult["homeTerminalTaskId"];
	isHomeTerminalOpen: UseTerminalPanelsResult["isHomeTerminalOpen"];
	isHomeTerminalStarting: UseTerminalPanelsResult["isHomeTerminalStarting"];
	homeTerminalShellBinary: UseTerminalPanelsResult["homeTerminalShellBinary"];
	homeTerminalPaneHeight: UseTerminalPanelsResult["homeTerminalPaneHeight"];
	isDetailTerminalOpen: UseTerminalPanelsResult["isDetailTerminalOpen"];
	detailTerminalTaskId: UseTerminalPanelsResult["detailTerminalTaskId"];
	isDetailTerminalStarting: UseTerminalPanelsResult["isDetailTerminalStarting"];
	detailTerminalPaneHeight: UseTerminalPanelsResult["detailTerminalPaneHeight"];
	isHomeTerminalExpanded: UseTerminalPanelsResult["isHomeTerminalExpanded"];
	isDetailTerminalExpanded: UseTerminalPanelsResult["isDetailTerminalExpanded"];
	setHomeTerminalPaneHeight: UseTerminalPanelsResult["setHomeTerminalPaneHeight"];
	setDetailTerminalPaneHeight: UseTerminalPanelsResult["setDetailTerminalPaneHeight"];
	handleToggleExpandHomeTerminal: UseTerminalPanelsResult["handleToggleExpandHomeTerminal"];
	handleToggleExpandDetailTerminal: UseTerminalPanelsResult["handleToggleExpandDetailTerminal"];
	handleToggleHomeTerminal: UseTerminalPanelsResult["handleToggleHomeTerminal"];
	handleToggleDetailTerminal: UseTerminalPanelsResult["handleToggleDetailTerminal"];
	handleSendAgentCommandToHomeTerminal: UseTerminalPanelsResult["handleSendAgentCommandToHomeTerminal"];
	handleSendAgentCommandToDetailTerminal: UseTerminalPanelsResult["handleSendAgentCommandToDetailTerminal"];
	handleRestartHomeTerminal: UseTerminalPanelsResult["handleRestartHomeTerminal"];
	handleRestartDetailTerminal: UseTerminalPanelsResult["handleRestartDetailTerminal"];
	prepareTerminalForShortcut: UseTerminalPanelsResult["prepareTerminalForShortcut"];
	resetBottomTerminalLayoutCustomizations: UseTerminalPanelsResult["resetBottomTerminalLayoutCustomizations"];
	collapseHomeTerminal: UseTerminalPanelsResult["collapseHomeTerminal"];
	collapseDetailTerminal: UseTerminalPanelsResult["collapseDetailTerminal"];
	closeHomeTerminal: UseTerminalPanelsResult["closeHomeTerminal"];
	closeDetailTerminal: UseTerminalPanelsResult["closeDetailTerminal"];
	terminateHomeTerminal: UseTerminalPanelsResult["terminateHomeTerminal"];
	terminateDetailTerminal: UseTerminalPanelsResult["terminateDetailTerminal"];
	resetTerminalPanelsState: UseTerminalPanelsResult["resetTerminalPanelsState"];
	handleShellExit: UseTerminalPanelsResult["handleShellExit"];
	cancelPendingRestart: UseTerminalPanelsResult["cancelPendingRestart"];
	taskWorkspace: UseTaskWorkspaceTabsResult;

	// --- Derived terminal metadata ---
	homeTerminalSummary: RuntimeTaskSessionSummary | null;
	homeTerminalSubtitle: string | null;
	showHomeBottomTerminal: boolean;
	detailTerminalSummary: RuntimeTaskSessionSummary | null;
	detailTerminalSubtitle: string | null;
}

export const TerminalContext = createContext<TerminalContextValue | null>(null);

export function useTerminalContext(): TerminalContextValue {
	const ctx = useContext(TerminalContext);
	if (!ctx) {
		throw new Error("useTerminalContext must be used within a TerminalContext.Provider");
	}
	return ctx;
}

// ---------------------------------------------------------------------------
// Provider component
// ---------------------------------------------------------------------------

interface TerminalProviderProps {
	children: ReactNode;
}

export function TerminalProvider({ children }: TerminalProviderProps): ReactNode {
	const { currentProjectId, hasNoProjects, projects, navigationCurrentProjectId, currentProjectAvailability } =
		useProjectNavigationContext();
	const isProjectUnavailable = currentProjectAvailability?.status === "unavailable";
	const { projectGit, projectPath } = useProjectSyncContext();
	const { configDefaultBaseRef, agentCommand, runtimeProjectConfig, shortcuts } = useProjectRuntimeContext();

	const { selectedCard, sessions, upsertSession, sendTaskSessionInput } = useBoardContext();

	// Store subscriptions for detail terminal metadata.
	const selectedTaskWorktreeInfo = useTaskWorktreeInfoValue(selectedCard?.card.id, selectedCard?.card.baseRef);
	const selectedTaskWorktreeSnapshot = useTaskWorktreeSnapshotValue(selectedCard?.card.id, selectedCard?.card.baseRef);

	// --- useTerminalPanels ---
	const {
		homeTerminalTaskId,
		isHomeTerminalOpen,
		isHomeTerminalStarting,
		homeTerminalShellBinary,
		homeTerminalPaneHeight,
		isDetailTerminalOpen,
		detailTerminalTaskId,
		isDetailTerminalStarting,
		detailTerminalPaneHeight,
		isHomeTerminalExpanded,
		isDetailTerminalExpanded,
		setHomeTerminalPaneHeight,
		setDetailTerminalPaneHeight,
		handleToggleExpandHomeTerminal,
		handleToggleExpandDetailTerminal,
		handleToggleHomeTerminal,
		handleToggleDetailTerminal: toggleLegacyDetailTerminal,
		showDetailTerminal,
		openDetailShell,
		handleSendAgentCommandToHomeTerminal,
		handleSendAgentCommandToDetailTerminal,
		handleRestartHomeTerminal,
		handleRestartDetailTerminal,
		prepareTerminalForShortcut,
		resetBottomTerminalLayoutCustomizations,
		collapseHomeTerminal,
		collapseDetailTerminal,
		closeHomeTerminal,
		closeDetailTerminal,
		terminateHomeTerminal,
		terminateDetailTerminal,
		resetTerminalPanelsState,
		handleShellExit,
		cancelPendingRestart,
	} = useTerminalPanels({
		currentProjectId: isProjectUnavailable ? null : currentProjectId,
		selectedCard: isProjectUnavailable || selectedCard?.column.id === "trash" ? null : selectedCard,
		projectGit,
		configDefaultBaseRef,
		agentCommand: isProjectUnavailable ? null : agentCommand,
		shellAutoRestartEnabled:
			!isProjectUnavailable &&
			(runtimeProjectConfig?.shellAutoRestartEnabled ?? CONFIG_DEFAULTS.shellAutoRestartEnabled),
		sessions,
		upsertSession,
		sendTaskSessionInput,
	});

	const taskWorkspace = useTaskWorkspaceTabs({
		projectId: isProjectUnavailable ? null : currentProjectId,
		selectedCard,
		shortcuts,
		sessions,
		onSummary: upsertSession,
		showWorkspace: showDetailTerminal,
		hideWorkspace: closeDetailTerminal,
		isWorkspaceOpen: isDetailTerminalOpen,
		openLegacyShell: openDetailShell,
	});
	const handleToggleDetailTerminal = useCallback(() => {
		if (!isDetailTerminalOpen && taskWorkspace.lastAuxiliaryTab !== LEGACY_SHELL_TAB) showDetailTerminal();
		else toggleLegacyDetailTerminal();
	}, [isDetailTerminalOpen, showDetailTerminal, taskWorkspace.lastAuxiliaryTab, toggleLegacyDetailTerminal]);

	// --- Derived terminal metadata ---
	const homeTerminalSummary = sessions[homeTerminalTaskId] ?? null;
	const showHomeBottomTerminal = !isProjectUnavailable && !selectedCard && !hasNoProjects && isHomeTerminalOpen;
	const navigationProjectPath = useMemo(
		() =>
			navigationCurrentProjectId ? (projects.find((p) => p.id === navigationCurrentProjectId)?.path ?? null) : null,
		[navigationCurrentProjectId, projects],
	);
	const homeTerminalSubtitle = useMemo(
		() => projectPath ?? navigationProjectPath ?? null,
		[navigationProjectPath, projectPath],
	);

	const detailTerminalSummary = detailTerminalTaskId ? (sessions[detailTerminalTaskId] ?? null) : null;
	const detailTerminalSubtitle = selectedTaskWorktreeInfo?.path ?? selectedTaskWorktreeSnapshot?.path ?? null;

	// --- Context value ---
	const value = useMemo<TerminalContextValue>(
		() => ({
			homeTerminalTaskId,
			isHomeTerminalOpen,
			isHomeTerminalStarting,
			homeTerminalShellBinary,
			homeTerminalPaneHeight,
			isDetailTerminalOpen,
			detailTerminalTaskId,
			isDetailTerminalStarting,
			detailTerminalPaneHeight,
			isHomeTerminalExpanded,
			isDetailTerminalExpanded,
			setHomeTerminalPaneHeight,
			setDetailTerminalPaneHeight,
			handleToggleExpandHomeTerminal,
			handleToggleExpandDetailTerminal,
			handleToggleHomeTerminal,
			handleToggleDetailTerminal,
			handleSendAgentCommandToHomeTerminal,
			handleSendAgentCommandToDetailTerminal,
			handleRestartHomeTerminal,
			handleRestartDetailTerminal,
			prepareTerminalForShortcut,
			resetBottomTerminalLayoutCustomizations,
			collapseHomeTerminal,
			collapseDetailTerminal,
			closeHomeTerminal,
			closeDetailTerminal,
			terminateHomeTerminal,
			terminateDetailTerminal,
			resetTerminalPanelsState,
			handleShellExit,
			cancelPendingRestart,
			taskWorkspace,
			homeTerminalSummary,
			homeTerminalSubtitle,
			showHomeBottomTerminal,
			detailTerminalSummary,
			detailTerminalSubtitle,
		}),
		[
			homeTerminalTaskId,
			isHomeTerminalOpen,
			isHomeTerminalStarting,
			homeTerminalShellBinary,
			homeTerminalPaneHeight,
			isDetailTerminalOpen,
			detailTerminalTaskId,
			isDetailTerminalStarting,
			detailTerminalPaneHeight,
			isHomeTerminalExpanded,
			isDetailTerminalExpanded,
			setHomeTerminalPaneHeight,
			setDetailTerminalPaneHeight,
			handleToggleExpandHomeTerminal,
			handleToggleExpandDetailTerminal,
			handleToggleHomeTerminal,
			handleToggleDetailTerminal,
			handleSendAgentCommandToHomeTerminal,
			handleSendAgentCommandToDetailTerminal,
			handleRestartHomeTerminal,
			handleRestartDetailTerminal,
			prepareTerminalForShortcut,
			resetBottomTerminalLayoutCustomizations,
			collapseHomeTerminal,
			collapseDetailTerminal,
			closeHomeTerminal,
			closeDetailTerminal,
			terminateHomeTerminal,
			terminateDetailTerminal,
			resetTerminalPanelsState,
			handleShellExit,
			cancelPendingRestart,
			taskWorkspace,
			homeTerminalSummary,
			homeTerminalSubtitle,
			showHomeBottomTerminal,
			detailTerminalSummary,
			detailTerminalSubtitle,
		],
	);

	return <TerminalContext.Provider value={value}>{children}</TerminalContext.Provider>;
}
