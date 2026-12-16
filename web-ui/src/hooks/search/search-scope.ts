import type { RuntimeWorkdirSearchScope } from "@/runtime/types";
import type { BoardCard } from "@/types";

export type WorkdirSearchScope = Required<Pick<RuntimeWorkdirSearchScope, "taskId">> &
	Omit<RuntimeWorkdirSearchScope, "taskId">;

export const DEFAULT_WORKDIR_SEARCH_SCOPE: WorkdirSearchScope = { taskId: null };

/** Describe the files being searched, not the currently selected task or its base branch. */
export function searchWorkspaceLabel(
	scope: WorkdirSearchScope,
	projectName?: string,
	card?: Pick<BoardCard, "id" | "title" | "useWorktree">,
): string {
	const project = projectName || "Current project";
	if (scope.ref) return `${project} / Revision: ${scope.ref}`;
	if (!scope.taskId) return `${project} / Project files`;
	if (card?.id !== scope.taskId) return `${project} / Task workspace`;
	if (card.useWorktree === false) return `${project} / Shared checkout`;
	return card.title?.trim() ? `${project} / Task: ${card.title.trim()}` : `${project} / Task workspace`;
}

export function createWorkdirSearchScope(input: RuntimeWorkdirSearchScope): WorkdirSearchScope {
	return {
		taskId: input.taskId ?? null,
		...(input.baseRef ? { baseRef: input.baseRef } : {}),
		...(input.ref ? { ref: input.ref } : {}),
	};
}
