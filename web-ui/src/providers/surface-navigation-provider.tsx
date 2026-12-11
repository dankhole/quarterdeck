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
	openTaskGitReview: (compare?: GitViewCompareNavigation) => void;
	pendingUncommittedNavigation: boolean;
	clearPendingUncommittedNavigation: () => void;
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

	const [pendingUncommitted, setPendingUncommitted] = useState(false);
	const clearPendingUncommitted = useCallback(() => setPendingUncommitted(false), []);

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
	} = useCardDetailLayout({ selectedTaskId, projectSwitchCount });

	const setMainView = useCallback<SetMainView>(
		(view, options) => {
			taskNavigation.cancel();
			clearPendingUncommitted();
			setLayoutMainView(folderOnly && view === "git" ? "board" : view, { setSelectedTaskId, ...options });
		},
		[taskNavigation, clearPendingUncommitted, folderOnly, setLayoutMainView, setSelectedTaskId],
	);
	const toggleSidebar = useCallback(
		(id: SidebarId) => {
			taskNavigation.cancel();
			toggleLayoutSidebar(id);
		},
		[taskNavigation, toggleLayoutSidebar],
	);

	const {
		pendingCompareNavigation,
		pendingFileNavigation,
		openGitCompare,
		clearPendingCompareNavigation,
		navigateToFile,
		clearPendingFileNavigation,
		navigateToGitView,
	} = useGitNavigation({ isGitHistoryOpen, setMainView, setSelectedTaskId });

	const openTaskGitReview = useCallback(
		(compare?: GitViewCompareNavigation) => {
			setIsGitHistoryOpen(false);
			clearPendingFileNavigation();
			if (compare) {
				openGitCompare(compare);
			} else {
				clearPendingCompareNavigation();
				setMainView("git");
				setPendingUncommitted(true);
			}
		},
		[clearPendingFileNavigation, clearPendingCompareNavigation, openGitCompare, setMainView],
	);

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
		if (mainView !== "inbox" && mainView !== "board") {
			setLayoutMainView("board", { setSelectedTaskId });
			return;
		}
		if (selectedTaskId !== null) setSelectedTaskId(null);
		if (becameUnavailable && sidebar !== "projects") toggleLayoutSidebar("projects");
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
		clearPendingUncommitted();
	}, [projectSwitchCount, clearPendingUncommitted]);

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
			openTaskGitReview,
			pendingUncommittedNavigation: pendingUncommitted,
			clearPendingUncommittedNavigation: clearPendingUncommitted,
			mainView: folderOnly && mainView === "git" ? "board" : mainView,
			sidebar: folderOnly && sidebar === "commit" ? null : sidebar,
			setMainView,
			toggleSidebar,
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
			visualMainView,
			visualSidebar,
			sidePanelRatio,
			setSidePanelRatio,
			resetSurfaceNavigationToDefaults,
			openTaskGitReview,
			pendingUncommitted,
			clearPendingUncommitted,
		],
	);

	return <SurfaceNavigationContext.Provider value={value}>{children}</SurfaceNavigationContext.Provider>;
}
