import { useCallback, useLayoutEffect, useRef, useState } from "react";
import type { TaskDestinationSidebar } from "@/hooks/app/task-navigation";
import type { ProjectSwitch } from "@/hooks/project/use-project-navigation";
import { usePreferenceStorageEffect } from "@/hooks/settings/use-preference-storage-effect";
import { useNarrowWorkViewport } from "@/hooks/work/use-narrow-work-layout";

import { clampBetween } from "@/resize/resize-persistence";
import {
	getResizePreferenceDefaultValue,
	loadResizePreference,
	persistResizePreference,
	type ResizeNumberPreference,
} from "@/resize/resize-preferences";
import { LocalStorageKey, writeLocalStorageItem } from "@/storage/local-storage-store";

// --- New dual-selection types ---

export type MainViewId = "board" | "terminal" | "files" | "git" | "work";
export type SidebarId = "all_tasks" | "projects" | "task_column" | "commit";

export type SetMainView = (
	view: MainViewId,
	options?: { setSelectedTaskId?: (id: string | null) => void; showTasks?: boolean; showProjects?: boolean },
) => void;

const SIDE_PANEL_RATIO_PREFERENCE: ResizeNumberPreference = {
	key: LocalStorageKey.DetailSidePanelRatio,
	defaultValue: 0.15,
	normalize: (value) => clampBetween(value, 0.14, 0.8),
};

// --- Navigation preference writes ---

function persistMainView(view: MainViewId): MainViewId {
	writeLocalStorageItem(LocalStorageKey.DetailMainView, view);
	return view;
}

function persistSidebar(sidebar: SidebarId | null): SidebarId | null {
	writeLocalStorageItem(LocalStorageKey.DetailSidebar, sidebar ?? "");
	return sidebar;
}

function persistTasksSidebarForCompatibility(): void {
	writeLocalStorageItem(LocalStorageKey.DetailLastSidebarTab, "task_column");
}

export function useCardDetailLayout({
	selectedTaskId,
	projectSwitch,
	isTaskDestinationPending,
}: {
	selectedTaskId: string | null;
	projectSwitch: ProjectSwitch | null;
	isTaskDestinationPending: boolean;
}): {
	mainView: MainViewId;
	sidebar: SidebarId | null;
	setMainView: SetMainView;
	showTaskDestination: (sidebar: TaskDestinationSidebar) => void;
	toggleSidebar: (id: SidebarId) => void;
	visualMainView: MainViewId;
	visualSidebar: SidebarId | null;
	sidePanelRatio: number;
	setSidePanelRatio: (ratio: number) => void;
	resetToDefaults: () => void;
} {
	// Navigation is transient: start on Board + Activity.
	const [mainView, setMainViewState] = useState<MainViewId>("board");
	const [sidebar, setSidebarState] = useState<SidebarId | null>("all_tasks");
	const [narrowWorkSidebar, setNarrowWorkSidebar] = useState<SidebarId | null>(null);
	const narrowViewport = useNarrowWorkViewport();
	const narrowWorkOpen = mainView === "work" && narrowViewport;
	const visibleSidebar = narrowWorkOpen ? narrowWorkSidebar : sidebar;
	const sidebarRef = useRef(sidebar);
	sidebarRef.current = sidebar;
	const [sidePanelRatio, setSidePanelRatioState] = useState(() => loadResizePreference(SIDE_PANEL_RATIO_PREFERENCE));
	usePreferenceStorageEffect(SIDE_PANEL_RATIO_PREFERENCE.key, () =>
		setSidePanelRatioState(loadResizePreference(SIDE_PANEL_RATIO_PREFERENCE)),
	);

	const setMainViewPersist = useCallback((view: MainViewId) => {
		setMainViewState(persistMainView(view));
	}, []);

	const setSidebarPersist = useCallback((s: SidebarId | null) => {
		setSidebarState(persistSidebar(s));
	}, []);

	// Tracks sidebar that was auto-collapsed when switching to files/git,
	// so it can be restored when switching back to terminal.
	const sidebarBeforeAutoCollapseRef = useRef<SidebarId | null>(null);
	const showTasks = useCallback(() => {
		sidebarBeforeAutoCollapseRef.current = null;
		setSidebarPersist("task_column");
		persistTasksSidebarForCompatibility();
	}, [setSidebarPersist]);
	const showProjectSidebar = useCallback(() => {
		if (sidebarRef.current !== "all_tasks") setSidebarPersist("projects");
	}, [setSidebarPersist]);

	/**
	 * Set the main view. Auto-coupling rules:
	 * - "board" → deselects the task; explicit navigation opens Projects, automatic fallback may keep Activity.
	 * - "work" → same default on wide windows; starts with the side panel collapsed on narrow windows.
	 * - "files" / "git" → collapse non-Commit sidebars (integrated tree replaces them).
	 *   Remembers the collapsed sidebar for restoration.
	 * - "terminal" → restores sidebar if it was auto-collapsed by a previous view switch.
	 */
	const setMainView = useCallback<SetMainView>(
		(view, options) => {
			if (view === "work") {
				setMainViewState(view);
				setNarrowWorkSidebar(null);
				if (sidebarRef.current !== "all_tasks") setSidebarState("projects");
			} else setMainViewPersist(view);
			if (view === "board" || view === "work") {
				if (view === "board") {
					if (options?.showProjects) setSidebarPersist("projects");
					else showProjectSidebar();
				}
				sidebarBeforeAutoCollapseRef.current = null;
				options?.setSelectedTaskId?.(null);
			} else if ((view === "files" || view === "git") && sidebarRef.current !== "commit") {
				if (sidebarRef.current !== null) {
					sidebarBeforeAutoCollapseRef.current = sidebarRef.current;
				}
				setSidebarPersist(null);
			} else if (view === "terminal") {
				if (options?.showTasks) {
					showTasks();
					return;
				}
				const savedSidebar = sidebarBeforeAutoCollapseRef.current;
				if (savedSidebar && sidebarRef.current === null) {
					setSidebarPersist(savedSidebar);
				}
				sidebarBeforeAutoCollapseRef.current = null;
			}
		},
		[setMainViewPersist, setSidebarPersist, showProjectSidebar, showTasks],
	);

	const showTaskDestination = useCallback(
		(destinationSidebar: TaskDestinationSidebar) => {
			setMainViewPersist("terminal");
			if (destinationSidebar === "task_column") showTasks();
			else {
				sidebarBeforeAutoCollapseRef.current = null;
				if (sidebarRef.current !== "all_tasks") setSidebarPersist("all_tasks");
			}
		},
		[setMainViewPersist, setSidebarPersist, showTasks],
	);

	/**
	 * Toggle sidebar. Clicking the active sidebar tab collapses it (null).
	 * Clicking a different tab switches to it.
	 */
	const toggleSidebar = useCallback(
		(id: SidebarId) => {
			sidebarBeforeAutoCollapseRef.current = null;
			if (narrowWorkOpen) {
				setNarrowWorkSidebar((current) => (id === current ? null : id));
				return;
			}
			if (id === sidebar) {
				setSidebarPersist(null);
				return;
			}
			setSidebarPersist(id);
			if (id === "task_column") {
				persistTasksSidebarForCompatibility();
			}
		},
		[narrowWorkOpen, sidebar, setSidebarPersist],
	);

	// Derive visual highlight indicators for the toolbar.
	// Both always reflect the actual state — no hints or overrides.
	const visualMainView: MainViewId = mainView;
	const visualSidebar: SidebarId | null = visibleSidebar;

	// Couple a new Board task selection to Terminal. A task restored at mount (a
	// startup task link) opens Terminal too, since the task detail renders its chat,
	// but keeps the startup sidebar instead of switching to Tasks.
	const mainViewRef = useRef(mainView);
	mainViewRef.current = mainView;
	const isInitialMountRef = useRef(true);
	useLayoutEffect(() => {
		if (isTaskDestinationPending) return;
		if (isInitialMountRef.current) {
			isInitialMountRef.current = false;
			if (selectedTaskId && mainViewRef.current === "board") setMainViewPersist("terminal");
			return;
		}
		const currentMainView = mainViewRef.current;

		if (selectedTaskId) {
			// From Terminal, Files, or Git, keep the current layout.
			if (currentMainView === "board" || currentMainView === "work") {
				setMainViewPersist("terminal");
				showTasks();
			}
		} else {
			// Terminal needs a task — fall back to Board.
			if (currentMainView === "terminal") {
				setMainViewPersist("board");
				showProjectSidebar();
			} else if (sidebarRef.current === "task_column") {
				// Task deselected: task_column can't function without a task.
				setSidebarPersist("projects");
			}
		}
	}, [isTaskDestinationPending, selectedTaskId, setMainViewPersist, setSidebarPersist, showProjectSidebar, showTasks]);

	// Loading the project for a task destination is not workspace navigation.
	// That action sets the main view and sidebar only when the task resolves.
	useLayoutEffect(() => {
		if (projectSwitch?.kind !== "workspace") return;
		sidebarBeforeAutoCollapseRef.current = null;
		if (mainViewRef.current === "work") {
			// Work's project picker keeps Work visible, including on narrow windows.
			setSidebarState("projects");
			setNarrowWorkSidebar(null);
			return;
		}
		setMainViewPersist("board");
		setSidebarPersist("projects");
	}, [projectSwitch, setMainViewPersist, setSidebarPersist]);

	const setSidePanelRatio = useCallback((ratio: number) => {
		setSidePanelRatioState(persistResizePreference(SIDE_PANEL_RATIO_PREFERENCE, ratio));
	}, []);

	const resetToDefaults = useCallback(() => {
		setSidePanelRatioState(getResizePreferenceDefaultValue(SIDE_PANEL_RATIO_PREFERENCE));
	}, []);

	return {
		mainView,
		sidebar: visibleSidebar,
		setMainView,
		showTaskDestination,
		toggleSidebar,
		visualMainView,
		visualSidebar,
		sidePanelRatio,
		setSidePanelRatio,
		resetToDefaults,
	};
}
