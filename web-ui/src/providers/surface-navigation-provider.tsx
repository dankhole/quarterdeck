import type { ReactNode } from "react";
import { createContext, useCallback, useContext, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { TaskNavigationStore } from "@/hooks/app/task-navigation-store";
import { type FileNavigation, useGitNavigation } from "@/hooks/git/use-git-navigation";
import type { GitViewCompareNavigation } from "@/hooks/git/use-git-view-compare";
import { DEFAULT_WORKDIR_SEARCH_SCOPE, type WorkdirSearchScope } from "@/hooks/search/search-scope";
import { useBoardContext } from "@/providers/board-provider";
import { useProjectNavigationContext } from "@/providers/project-provider";
import {
	type MainViewId,
	type SetMainView,
	type SidebarId,
	useCardDetailLayout,
} from "@/resize/use-card-detail-layout";

export interface SurfaceNavigationContextValue {
	isGitHistoryOpen: boolean;
	handleToggleGitHistory: () => void;
	openGitHistory: () => void;
	closeGitHistory: () => void;
	pendingCompareNavigation: GitViewCompareNavigation | null;
	pendingFileNavigation: FileNavigation | null;
	openGitCompare: (navigation: GitViewCompareNavigation) => void;
	clearPendingCompareNavigation: () => void;
	navigateToFile: (nav: FileNavigation) => void;
	clearPendingFileNavigation: () => void;
	navigateToGitView: () => void;
	activeFileSearchScope: WorkdirSearchScope;
	setActiveFileSearchScope: (scope: WorkdirSearchScope) => void;
	mainView: MainViewId;
	sidebar: SidebarId | null;
	setMainView: SetMainView;
	toggleSidebar: (id: SidebarId) => void;
	openAllTasks: () => void;
	visualMainView: MainViewId;
	visualSidebar: SidebarId | null;
	sidePanelRatio: number;
	setSidePanelRatio: (ratio: number) => void;
	resetSurfaceNavigationToDefaults: () => void;
}

export const SurfaceNavigationContext = createContext<SurfaceNavigationContextValue | null>(null);

export function useSurfaceNavigationContext(): SurfaceNavigationContextValue {
	const ctx = useContext(SurfaceNavigationContext);
	if (!ctx) {
		throw new Error("useSurfaceNavigationContext must be used within a SurfaceNavigationContext.Provider");
	}
	return ctx;
}

interface SurfaceNavigationProviderProps {
	children: ReactNode;
	taskNavigation: TaskNavigationStore;
}

export function SurfaceNavigationProvider({ children, taskNavigation }: SurfaceNavigationProviderProps): ReactNode {
	const { hasNoProjects, projectSwitchCount, projects, currentProjectId, currentProjectAvailability } =
		useProjectNavigationContext();
	const unavailable = currentProjectAvailability?.status === "unavailable";
	const folderOnly = Boolean(projects?.find((project) => project.id === currentProjectId)?.folderOnly);
	const { selectedTaskId, setSelectedTaskId } = useBoardContext();
	const [isGitHistoryOpen, setIsGitHistoryOpen] = useState(false);
	const [activeFileSearchScope, setActiveFileSearchScope] = useState<WorkdirSearchScope>(DEFAULT_WORKDIR_SEARCH_SCOPE);

	const isAllTasksSwitchPending = useCallback(() => {
		const source = taskNavigation.getPending()?.source;
		return source === "all-tasks" || source === "activity-show-tasks";
	}, [taskNavigation]);

	const {
		mainView,
		sidebar,
		setMainView: setLayoutMainView,
		toggleSidebar: toggleLayoutSidebar,
		visualMainView,
		visualSidebar,
		sidePanelRatio,
		setSidePanelRatio,
		resetToDefaults: resetSurfaceNavigationToDefaults,
	} = useCardDetailLayout({ selectedTaskId, projectSwitchCount, isAllTasksSwitchPending });

	const setMainView = useCallback<SetMainView>(
		(view, options) => {
			taskNavigation.cancel();
			setLayoutMainView(folderOnly && view === "git" ? "board" : view, { setSelectedTaskId, ...options });
		},
		[taskNavigation, folderOnly, setLayoutMainView, setSelectedTaskId],
	);
	const toggleSidebar = useCallback(
		(id: SidebarId) => {
			taskNavigation.cancel();
			toggleLayoutSidebar(id);
		},
		[taskNavigation, toggleLayoutSidebar],
	);

	const openAllTasks = useCallback(() => {
		if (sidebar !== "all_tasks") toggleSidebar("all_tasks");
	}, [sidebar, toggleSidebar]);

	const {
		pendingCompareNavigation,
		pendingFileNavigation,
		openGitCompare,
		clearPendingCompareNavigation,
		navigateToFile,
		clearPendingFileNavigation,
		navigateToGitView,
	} = useGitNavigation({ isGitHistoryOpen, setMainView, setSelectedTaskId });

	const handleToggleGitHistory = useCallback(() => {
		if (hasNoProjects || folderOnly || unavailable) return;
		taskNavigation.cancel();
		setIsGitHistoryOpen((current) => !current);
	}, [hasNoProjects, folderOnly, taskNavigation, unavailable]);

	const openGitHistory = useCallback(() => {
		if (hasNoProjects || folderOnly || unavailable) return;
		taskNavigation.cancel();
		setIsGitHistoryOpen(true);
	}, [hasNoProjects, folderOnly, taskNavigation, unavailable]);

	const closeGitHistory = useCallback(() => {
		setIsGitHistoryOpen(false);
	}, []);

	useLayoutEffect(() => {
		if (folderOnly && mainView === "git") setLayoutMainView("board", { setSelectedTaskId });
	}, [folderOnly, mainView, setLayoutMainView, setSelectedTaskId]);

	const previousUnavailableProject = useRef<string | null>(null);
	useLayoutEffect(() => {
		const becameUnavailable = unavailable && previousUnavailableProject.current !== currentProjectId;
		previousUnavailableProject.current = unavailable ? currentProjectId : null;
		if (!unavailable) return;
		setIsGitHistoryOpen(false);
		// Work is not project-scoped; it stays usable while the current project is unavailable.
		if (mainView === "work") return;
		if (mainView !== "board") {
			setLayoutMainView("board", { setSelectedTaskId });
			return;
		}
		if (selectedTaskId !== null) setSelectedTaskId(null);
		if (becameUnavailable && sidebar !== "projects" && sidebar !== "all_tasks") toggleLayoutSidebar("projects");
	}, [
		unavailable,
		currentProjectId,
		mainView,
		sidebar,
		selectedTaskId,
		setSelectedTaskId,
		setLayoutMainView,
		toggleLayoutSidebar,
	]);

	useLayoutEffect(() => {
		if (projectSwitchCount === 0) return;
		setIsGitHistoryOpen(false);
	}, [projectSwitchCount]);

	const value = useMemo<SurfaceNavigationContextValue>(
		() => ({
			isGitHistoryOpen: !folderOnly && isGitHistoryOpen,
			handleToggleGitHistory,
			openGitHistory,
			closeGitHistory,
			pendingCompareNavigation,
			pendingFileNavigation,
			openGitCompare,
			clearPendingCompareNavigation,
			navigateToFile,
			clearPendingFileNavigation,
			navigateToGitView,
			activeFileSearchScope,
			setActiveFileSearchScope,
			mainView: folderOnly && mainView === "git" ? "board" : mainView,
			sidebar: folderOnly && sidebar === "commit" ? null : sidebar,
			setMainView,
			toggleSidebar,
			openAllTasks,
			visualMainView: folderOnly && visualMainView === "git" ? "board" : visualMainView,
			visualSidebar: folderOnly && visualSidebar === "commit" ? null : visualSidebar,
			sidePanelRatio,
			setSidePanelRatio,
			resetSurfaceNavigationToDefaults,
		}),
		[
			folderOnly,
			isGitHistoryOpen,
			handleToggleGitHistory,
			openGitHistory,
			closeGitHistory,
			pendingCompareNavigation,
			pendingFileNavigation,
			openGitCompare,
			clearPendingCompareNavigation,
			navigateToFile,
			clearPendingFileNavigation,
			navigateToGitView,
			activeFileSearchScope,
			setActiveFileSearchScope,
			mainView,
			sidebar,
			setMainView,
			toggleSidebar,
			openAllTasks,
			visualMainView,
			visualSidebar,
			sidePanelRatio,
			setSidePanelRatio,
			resetSurfaceNavigationToDefaults,
		],
	);

	return <SurfaceNavigationContext.Provider value={value}>{children}</SurfaceNavigationContext.Provider>;
}
