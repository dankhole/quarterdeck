import type { TaskNavigationSource, TaskNavigationTarget } from "./task-navigation";

export interface PendingTaskNavigation {
	target: TaskNavigationTarget;
	source: TaskNavigationSource;
	reviewDeadline?: number;
}

export interface TaskNavigationStore {
	getPending: () => PendingTaskNavigation | null;
	setPending: (request: PendingTaskNavigation) => void;
	cancel: () => void;
	subscribe: (listener: () => void) => () => void;
}

/** One transient intent per app window; both surface entry points and async navigation share it. */
export function createTaskNavigationStore(): TaskNavigationStore {
	let pending: PendingTaskNavigation | null = null;
	const listeners = new Set<() => void>();
	function update(next: PendingTaskNavigation | null): void {
		if (next === pending) return;
		pending = next;
		for (const listener of listeners) listener();
	}
	return {
		getPending: () => pending,
		setPending: update,
		cancel: () => update(null),
		subscribe: (listener) => {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		},
	};
}
