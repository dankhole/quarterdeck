import { describe, expect, it, vi } from "vitest";
import { createMobileChangeSubscription } from "../../../src/server/mobile-change-subscription";
import { InMemorySessionSummaryStore, TerminalSessionManager } from "../../../src/terminal";

function makeManager() {
	const store = new InMemorySessionSummaryStore();
	return { store, manager: new TerminalSessionManager(store) };
}

function makeSources(initial: Array<{ projectId: string; terminalManager: TerminalSessionManager }> = []) {
	let boardListener: ((change: { projectId: string; revision: number }) => void | Promise<void>) | null = null;
	let managerListener: ((projectId: string, manager: TerminalSessionManager | null) => void) | null = null;
	const unsubscribeBoard = vi.fn(() => {
		boardListener = null;
	});
	const unsubscribeManagers = vi.fn(() => {
		managerListener = null;
	});
	const sources: Parameters<typeof createMobileChangeSubscription>[0] = {
		projectRegistry: {
			listManagedProjects: () =>
				initial.map(({ projectId, terminalManager }) => ({
					projectId,
					terminalManager,
					projectPath: null,
				})),
			subscribeToTerminalManagerChanges: (listener) => {
				managerListener = listener;
				return unsubscribeManagers;
			},
		},
		boardCommands: {
			subscribeToCommittedBoardChanges: (listener) => {
				boardListener = listener;
				return unsubscribeBoard;
			},
		},
	};
	return {
		sources,
		unsubscribeBoard,
		unsubscribeManagers,
		committedBoardChange: () => boardListener?.({ projectId: "project-1", revision: 2 }),
		managerChange: (projectId: string, manager: TerminalSessionManager | null) =>
			managerListener?.(projectId, manager),
	};
}

describe("mobile change subscription", () => {
	it("notifies on existing authoritative summary changes and board commits, but not reads", () => {
		const { store, manager } = makeManager();
		store.ensureEntry("task");
		const { sources, committedBoardChange, unsubscribeManagers } = makeSources([
			{ projectId: "project-1", terminalManager: manager },
		]);
		const changes = createMobileChangeSubscription(sources);
		const notify = vi.fn();
		const unsubscribe = changes.subscribe(notify);
		store.getSummary("task");
		store.listSummaries();
		expect(notify).not.toHaveBeenCalled();
		store.update("task", { backgroundSubagentCount: 2 });
		store.appendCompletedResponse("task", { text: "done", capturedAt: 100 });
		store.updatePresentation("task", { progressMessage: "Working" });
		committedBoardChange();
		expect(notify).toHaveBeenCalledTimes(4);
		unsubscribe();
		unsubscribe();
		store.update("task", { backgroundSubagentCount: 1 });
		committedBoardChange();
		expect(notify).toHaveBeenCalledTimes(4);
		expect(unsubscribeManagers).toHaveBeenCalledOnce();
	});

	it("tracks a manager created outside mobile, retires it on removal, and replaces it on rebind", () => {
		const old = makeManager();
		const replacement = makeManager();
		const other = makeManager();
		for (const instance of [old, replacement, other]) instance.store.ensureEntry("task");
		const { sources, managerChange, unsubscribeBoard, unsubscribeManagers } = makeSources();
		const changes = createMobileChangeSubscription(sources);
		const notify = vi.fn();
		const unsubscribe = changes.subscribe(notify);
		managerChange("project-1", old.manager);
		managerChange("project-1", old.manager);
		old.store.update("task", { backgroundSubagentCount: 2 });
		expect(notify).toHaveBeenCalledTimes(1);
		managerChange("project-1", null);
		old.store.update("task", { backgroundSubagentCount: 1 });
		managerChange("project-1", replacement.manager);
		managerChange("project-2", other.manager);
		replacement.store.update("task", { backgroundSubagentCount: 2 });
		other.store.update("task", { backgroundSubagentCount: 2 });
		expect(notify).toHaveBeenCalledTimes(3);
		unsubscribe();
		managerChange("project-3", makeManager().manager);
		replacement.store.update("task", { backgroundSubagentCount: 1 });
		other.store.update("task", { backgroundSubagentCount: 1 });
		expect(notify).toHaveBeenCalledTimes(3);
		expect(unsubscribeBoard).toHaveBeenCalledOnce();
		expect(unsubscribeManagers).toHaveBeenCalledOnce();
	});
});
