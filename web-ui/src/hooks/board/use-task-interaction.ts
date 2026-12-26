import { sessionSummaryMatchesTask } from "@runtime-contract";
import { useCallback } from "react";
import {
	type NavigationPreload,
	type NavigationPreloadHandlers,
	useNavigationPreload,
} from "@/hooks/app/use-navigation-preload";
import type { RuntimeTaskSessionSummary } from "@/runtime/types";
import { useTaskCardScope } from "@/state/card-actions-context";
import { getTerminalPrewarmPolicy } from "@/terminal/terminal-prewarm-policy";
import type { BoardCard } from "@/types";

interface TaskInteraction {
	/** Activity can identify an inactive task without reading its project state. */
	destination?: { projectId: string; taskId: string; taskCreatedAt: number };
	/** Never use notification metadata as a substitute for the displayed board and session. */
	card?: BoardCard;
	sessionSummary?: RuntimeTaskSessionSummary;
	disabled: boolean;
}

export function useTaskInteraction({
	destination,
	card,
	sessionSummary,
	disabled,
}: TaskInteraction): NavigationPreloadHandlers {
	const scope = useTaskCardScope();
	const target = destination?.projectId ?? scope?.currentProjectId;
	const prepareRenderer = useCallback(
		(taskId: string) => {
			// This policy initializes local renderers only. Never acquire a viewer on a hover or focus.
			if (target) getTerminalPrewarmPolicy().requestTaskHoverPrewarm(taskId, target);
		},
		[target],
	);
	let preload: NavigationPreload | undefined;
	if (!disabled && scope?.canPrepareRenderer && target && scope.removingProjectId !== target) {
		if (destination && target !== scope.currentProjectId) {
			preload = { id: destination.taskId, request: prepareRenderer, generation: String(destination.taskCreatedAt) };
		} else if (
			scope.canUseCurrentBoard &&
			card &&
			sessionSummary?.pid != null &&
			sessionSummaryMatchesTask(card, sessionSummary)
		) {
			preload = {
				id: card.id,
				request: prepareRenderer,
				generation: `${card.createdAt}:${sessionSummary.pid}:${sessionSummary.startedAt}:${sessionSummary.sessionInstanceId}`,
			};
		}
	}
	return useNavigationPreload(preload);
}
