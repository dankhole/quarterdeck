import type { ProjectBoardCommandService } from "../state";
import type { TerminalSessionManager } from "../terminal";
import type { ProjectRegistry } from "./project-registry";

interface MobileChangeSources {
	projectRegistry: Pick<ProjectRegistry, "listManagedProjects" | "subscribeToTerminalManagerChanges">;
	boardCommands: Pick<ProjectBoardCommandService, "subscribeToCommittedBoardChanges">;
}

/**
 * Translates authoritative runtime mutations into content-free mobile invalidations.
 * Reads do not enter this path, and the subscriber owns every listener for its lifetime.
 */
export function createMobileChangeSubscription(sources: MobileChangeSources) {
	let notify: (() => void) | null = null;
	let unsubscribeBoard: (() => void) | null = null;
	let unsubscribeManagers: (() => void) | null = null;
	const managers = new Map<string, { manager: TerminalSessionManager; unsubscribe: () => void }>();

	const onManagerChange = (projectId: string, manager: TerminalSessionManager | null): void => {
		if (!notify) return;
		const current = managers.get(projectId);
		if (current?.manager === manager) return;
		current?.unsubscribe();
		managers.delete(projectId);
		if (manager) {
			managers.set(projectId, {
				manager,
				unsubscribe: manager.store.onChange(() => notify?.()),
			});
		}
	};

	const subscribe = (listener: () => void): (() => void) => {
		if (notify) throw new Error("Mobile change subscription already active.");
		notify = listener;
		unsubscribeManagers = sources.projectRegistry.subscribeToTerminalManagerChanges(onManagerChange);
		for (const { projectId, terminalManager } of sources.projectRegistry.listManagedProjects()) {
			onManagerChange(projectId, terminalManager);
		}
		unsubscribeBoard = sources.boardCommands.subscribeToCommittedBoardChanges(() => notify?.());
		return () => {
			if (notify !== listener) return;
			notify = null;
			unsubscribeBoard?.();
			unsubscribeBoard = null;
			unsubscribeManagers?.();
			unsubscribeManagers = null;
			for (const entry of managers.values()) entry.unsubscribe();
			managers.clear();
		};
	};

	return { subscribe };
}
