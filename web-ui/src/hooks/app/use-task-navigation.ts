import { useCallback, useEffect, useLayoutEffect, useRef } from "react";
import { showAppToast } from "@/components/app-toaster";
import {
	type ResolvedTaskDestination,
	resolveTaskNavigationTarget,
	type TaskNavigationAction,
	type TaskNavigationContext,
} from "./task-navigation";
import type { TaskNavigationStore } from "./task-navigation-store";

interface UseTaskNavigationInput extends TaskNavigationContext {
	isCreateDraftOpen?: boolean;
	loadTaskProject: (request: TaskNavigationAction, projectId: string) => void;
	commitTaskDestination: (destination: ResolvedTaskDestination, request: TaskNavigationAction) => void;
	focusTaskDestination: (destination: ResolvedTaskDestination) => void;
	openBoard: () => void;
}

export function useTaskNavigation(
	store: TaskNavigationStore,
	pending: TaskNavigationAction | null,
	input: UseTaskNavigationInput,
): (request: TaskNavigationAction) => boolean {
	const latest = useRef(input);
	latest.current = input;
	const opened = useRef<{ request: TaskNavigationAction; destination: ResolvedTaskDestination } | null>(null);
	useEffect(() => store.cancel, [store]);
	const requestTaskNavigation = useCallback(
		(request: TaskNavigationAction) => {
			// Start and open enqueues immediately after closing its own dialog.
			// A store update may render before React commits the draft closure.
			if (request.source === "created-task") {
				store.setPending(request, latest.current.currentProjectId);
				return true;
			}
			const decision = resolveTaskNavigationTarget(request.target, latest.current, request.source);
			if (decision.kind === "refuse") {
				store.cancel();
				showRefusal(decision.message);
				return false;
			}
			store.setPending(request, latest.current.currentProjectId);
			return true;
		},
		[store],
	);

	useLayoutEffect(() => {
		const committed = opened.current;
		opened.current = null;
		if (committed && !pending && store.isLatest(committed.request)) {
			committed.request.onOpened?.();
			// New viewers focus on attach. Reselecting the mounted viewer also
			// needs focus, unless explicit navigation intervenes before the frame.
			requestAnimationFrame(() => {
				if (store.isLatest(committed.request)) latest.current.focusTaskDestination(committed.destination);
			});
		}
		if (!pending || store.getPending() !== pending) return;
		const { target, source, sidebar } = pending;
		if (input.enabled && source === "created-task" && input.isCreateDraftOpen) return;
		const decision = resolveTaskNavigationTarget(target, input, source);
		switch (decision.kind) {
			case "wait":
				return;
			case "project":
				input.loadTaskProject(pending, decision.projectId);
				return;
			case "task": {
				// Layout, selection and retirement of the loading route are one
				// synchronous React update from this commit, not a Board visit.
				const destination = {
					projectId: decision.projectId,
					taskId: decision.card.id,
					taskCreatedAt: decision.card.createdAt,
					sidebar,
				};
				opened.current = { request: pending, destination };
				input.commitTaskDestination(destination, pending);
				store.complete(pending);
				return;
			}
			case "board":
				input.openBoard();
				store.complete(pending);
				return;
			case "refuse":
				store.cancel();
				showRefusal(decision.message);
		}
	}, [pending, store, input]);

	return requestTaskNavigation;
}

function showRefusal(message: string | undefined): void {
	if (message) showAppToast({ intent: "warning", message, timeout: 6_000 });
}
