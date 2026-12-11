import { useCallback, useEffect, useRef, useSyncExternalStore } from "react";
import { showAppToast } from "@/components/app-toaster";
import type { GitViewCompareNavigation } from "@/hooks/git/use-git-view-compare";
import type { BoardCard, ReviewTaskWorktreeSnapshot } from "@/types";
import {
	resolveTaskNavigationTarget,
	resolveTaskReviewNavigation,
	TASK_REVIEW_WAIT_MS,
	type TaskNavigationContext,
	type TaskNavigationSource,
	type TaskNavigationTarget,
} from "./task-navigation";
import type { TaskNavigationStore } from "./task-navigation-store";

interface UseTaskNavigationInput extends TaskNavigationContext {
	selectedCard: BoardCard | null;
	worktreeSnapshot: ReviewTaskWorktreeSnapshot | null;
	worktreeProjectId: string | null;
	selectProject: (projectId: string) => void;
	selectTask: (taskId: string) => void;
	openBoard: () => void;
	openTerminal: (taskId: string) => void;
	openGitReview: (compare?: GitViewCompareNavigation) => void;
}

export function useTaskNavigation(
	store: TaskNavigationStore,
	input: UseTaskNavigationInput,
): {
	requestTaskNavigation: (target: TaskNavigationTarget, source?: TaskNavigationSource) => boolean;
} {
	const latest = useRef(input);
	latest.current = input;
	const pending = useSyncExternalStore(store.subscribe, store.getPending, store.getPending);
	useEffect(() => store.cancel, [store]);
	const requestTaskNavigation = useCallback(
		(target: TaskNavigationTarget, source: TaskNavigationSource = "inbox") => {
			const decision = resolveTaskNavigationTarget(target, latest.current, source);
			if (decision.kind === "refuse") {
				store.cancel();
				showRefusal(decision.message);
				return false;
			}
			store.setPending({ target, source });
			return true;
		},
		[store],
	);

	useEffect(() => {
		if (!pending) return;
		const advance = () => {
			if (store.getPending() !== pending) return;
			const current = latest.current;
			const { target, source, reviewDeadline } = pending;
			const decision = resolveTaskNavigationTarget(target, current, source);
			switch (decision.kind) {
				case "wait":
					return;
				case "project":
					if (reviewDeadline !== undefined) store.cancel();
					else current.selectProject(decision.projectId);
					return;
				case "task": {
					const { card, folderOnly } = decision;
					if (reviewDeadline === undefined) {
						if (target.destination === "terminal" || folderOnly) {
							store.cancel();
							current.selectTask(card.id);
							current.openTerminal(card.id);
						} else {
							current.selectTask(card.id);
							store.setPending({
								...pending,
								target: { ...target, taskCreatedAt: card.createdAt },
								reviewDeadline: Date.now() + TASK_REVIEW_WAIT_MS,
							});
						}
						return;
					}
					if (current.selectedCard?.id !== card.id || current.selectedCard.createdAt !== card.createdAt) {
						store.cancel();
						return;
					}
					const destination = resolveTaskReviewNavigation({
						projectId: target.projectId,
						card,
						folderOnly,
						worktreeProjectId: current.worktreeProjectId,
						worktreeSnapshot: current.worktreeSnapshot,
						timedOut: Date.now() >= reviewDeadline,
					});
					if (destination.kind === "wait") return;
					store.cancel();
					if (destination.kind === "terminal") current.openTerminal(card.id);
					else if (destination.kind === "compare") {
						current.openGitReview({ sourceRef: destination.sourceRef, targetRef: destination.targetRef });
					} else current.openGitReview();
					return;
				}
				case "board":
					store.cancel();
					current.openBoard();
					return;
				case "refuse":
					store.cancel();
					showRefusal(decision.message);
					return;
			}
		};
		// Select after the existing project-switch effects commit, not during their cleanup.
		let active = true;
		queueMicrotask(() => {
			if (active) advance();
		});
		const deadline = pending.reviewDeadline;
		const timer = deadline === undefined ? undefined : setTimeout(advance, Math.max(0, deadline - Date.now()));
		return () => {
			active = false;
			clearTimeout(timer);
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
		input.selectedCard,
		input.worktreeProjectId,
		input.worktreeSnapshot,
	]);

	return { requestTaskNavigation };
}

function showRefusal(message: string | undefined): void {
	if (message) showAppToast({ intent: "warning", message, timeout: 6_000 });
}
