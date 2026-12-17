import type { ReactNode } from "react";
import type { OpenFileFinderFromTree } from "@/hooks/search/use-search-overlay";
import type { UseTaskWorkspaceTabsResult } from "@/hooks/terminal/use-task-workspace-tabs";
import type { MainViewId, SidebarId } from "@/resize/use-card-detail-layout";
import type { RuntimeConfigResponse, RuntimeTaskSessionSummary } from "@/runtime/types";
import type { BoardCard } from "@/types";

export interface TaskDetailLayoutProps {
	mainView: MainViewId;
	sidebar: SidebarId | null;
	topBar: ReactNode;
	sidePanelRatio: number;
	setSidePanelRatio: (ratio: number) => void;
}

export interface TaskDetailSidePanelProps {
	sidebarHeader?: ReactNode;
	navigateToFile: (nav: { targetView: "git" | "files"; filePath: string; lineNumber?: number }) => void;
	onCardSelect: (taskId: string) => void;
	onCardDoubleClick?: (taskId: string) => void;
	onCreateTask?: () => void;
	onClearTrash?: () => void;
	editingTaskId?: string | null;
	inlineTaskEditor?: ReactNode;
	onEditTask?: (card: BoardCard) => void;
}

export interface TaskDetailRepositoryProps {
	openFileFinderFromTree?: OpenFileFinderFromTree;
	gitHistoryPanel?: ReactNode;
	pinnedBranches?: string[];
	onTogglePinBranch?: (branchName: string) => void;
	fileEditorAutosaveMode: RuntimeConfigResponse["fileEditorAutosaveMode"];
	onDeselectTask: () => void;
}

export interface TaskDetailTerminalProps {
	/** Keep focus in the persistent Activity side panel when opening an agent. */
	autoFocusAgent?: boolean;
	workspace: Omit<UseTaskWorkspaceTabsResult, "lastAuxiliaryTab">;
	bottomTerminalOpen: boolean;
	bottomTerminalTaskId: string | null;
	bottomTerminalSummary: RuntimeTaskSessionSummary | null;
	bottomTerminalSubtitle?: string | null;
	projectRootPath?: string | null;
	onBottomTerminalClose: () => void;
	onBottomTerminalTerminate?: () => void;
	bottomTerminalAgentCommand?: string | null;
	onBottomTerminalSendAgentCommand?: () => void;
	onBottomTerminalRestart?: () => void;
}
