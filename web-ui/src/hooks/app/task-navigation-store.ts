import type { TaskNavigationAction } from "./task-navigation";

export interface TaskNavigationStore {
	getPending: () => TaskNavigationAction | null;
	setPending: (request: TaskNavigationAction, sourceProjectId?: string | null) => void;
	getPendingSourceProjectId: () => string | null;
	complete: (request: TaskNavigationAction) => void;
	isLatest: (request: TaskNavigationAction) => boolean;
	cancel: () => void;
	subscribe: (listener: () => void) => () => void;
}

/** One transient intent per window; its identity also fences focus after the commit. */
export function createTaskNavigationStore(): TaskNavigationStore {
	let pending: TaskNavigationAction | null = null;
	let latest: TaskNavigationAction | null = null;
	let sourceProjectId: string | null = null;
	const listeners = new Set<() => void>();
	function update(next: TaskNavigationAction | null): void {
		if (next === pending) return;
		pending = next;
		for (const listener of listeners) listener();
	}
	return {
		getPending: () => pending,
		setPending: (request, currentProjectId = null) => {
			// Superseding requests keep the workspace that owned the visible
			// surface before any uncommitted project load began.
			if (!pending) sourceProjectId = currentProjectId;
			latest = request;
			update(request);
		},
		getPendingSourceProjectId: () => sourceProjectId,
		complete: (request) => {
			if (pending !== request) return;
			sourceProjectId = null;
			update(null);
		},
		isLatest: (request) => latest === request,
		cancel: () => {
			latest = null;
			sourceProjectId = null;
			update(null);
		},
		subscribe: (listener) => {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		},
	};
}
