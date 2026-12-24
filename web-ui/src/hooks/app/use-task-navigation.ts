import { useCallback, useEffect, useRef, useSyncExternalStore } from "react";
import { showAppToast } from "@/components/app-toaster";
import {
	resolveTaskNavigationTarget,
	type TaskNavigationContext,
	type TaskNavigationSource,
	type TaskNavigationTarget,
} from "./task-navigation";
import type { TaskNavigationStore } from "./task-navigation-store";

interface UseTaskNavigationInput extends TaskNavigationContext {
	selectProject: (projectId: string) => void;
	selectTask: (taskId: string) => void;
	openBoard: () => void;
	openTerminal: (taskId: string, source: TaskNavigationSource) => void;
}

export function useTaskNavigation(
	store: TaskNavigationStore,
	input: UseTaskNavigationInput,
): {
	requestTaskNavigation: (
		target: TaskNavigationTarget,
		source: TaskNavigationSource,
		onOpened?: () => void,
	) => boolean;
} {
	const latest = useRef(input);
	latest.current = input;
	const pending = useSyncExternalStore(store.subscribe, store.getPending, store.getPending);
	useEffect(() => store.cancel, [store]);
	const requestTaskNavigation = useCallback(
		(target: TaskNavigationTarget, source: TaskNavigationSource, onOpened?: () => void) => {
			const decision = resolveTaskNavigationTarget(target, latest.current, source);
			if (decision.kind === "refuse") {
				store.cancel();
				showRefusal(decision.message);
				return false;
			}
			store.setPending({ target, source, onOpened });
			return true;
		},
		[store],
	);

	useEffect(() => {
		if (!pending) return;
		let active = true;
		// Select after the existing project-switch effects commit, not during their cleanup.
		queueMicrotask(() => {
			if (!active || store.getPending() !== pending) return;
			const current = latest.current;
			const { target, source, onOpened } = pending;
			const decision = resolveTaskNavigationTarget(target, current, source);
			switch (decision.kind) {
				case "wait":
					return;
				case "project":
					current.selectProject(decision.projectId);
					return;
				case "task":
					store.cancel();
					current.selectTask(decision.card.id);
					current.openTerminal(decision.card.id, source);
					onOpened?.();
					return;
				case "board":
					store.cancel();
					current.openBoard();
					return;
				case "refuse":
					store.cancel();
					showRefusal(decision.message);
			}
		});
		return () => {
			active = false;
		};
	}, [
		pending,
		store,
		input.enabled,
		input.taskDraftCount,
		input.projects,
		input.currentProjectId,
		input.navigationProjectId,
		input.boardProjectId,
		input.isProjectSwitching,
		input.board,
	]);

	return { requestTaskNavigation };
}

function showRefusal(message: string | undefined): void {
	if (message) showAppToast({ intent: "warning", message, timeout: 6_000 });
}
