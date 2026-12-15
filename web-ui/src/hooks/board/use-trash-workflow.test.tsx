import { act, useEffect, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { UseTaskLifecycleOperationsResult } from "@/hooks/board/use-task-lifecycle-operations";
import { findCardSelection } from "@/state/board-state";
import type { BoardCard, BoardData } from "@/types";

import { type UseTrashWorkflowResult, useTrashWorkflow } from "./use-trash-workflow";

const getTaskWorktreeSnapshot = vi.hoisted(() => vi.fn<() => { changedFiles: number | null } | null>());
vi.mock("@/stores/project-metadata-store", () => ({
	clearTaskWorktreeInfo: vi.fn(),
	getTaskWorktreeInfo: () => null,
	getTaskWorktreeSnapshot,
}));

interface HookSnapshot {
	actions: UseTrashWorkflowResult;
	board: BoardData;
	selectedTaskId: string | null;
}

function requireSnapshot(snapshot: HookSnapshot | null): HookSnapshot {
	if (!snapshot) throw new Error("Expected a hook snapshot.");
	return snapshot;
}

const task: BoardCard = {
	id: "task-1",
	title: "Selected task",
	prompt: "Review the implementation",
	baseRef: "main",
	createdAt: 1,
	updatedAt: 1,
};
const nextTask: BoardCard = { ...task, id: "task-2", title: "Next task", createdAt: 2, updatedAt: 2 };

function createBoard(taskColumnId: "in_progress" | "review", card = task): BoardData {
	return {
		columns: [
			{ id: "in_progress", title: "In Progress", cards: taskColumnId === "in_progress" ? [card] : [] },
			{ id: "review", title: "Review", cards: taskColumnId === "review" ? [card, nextTask] : [nextTask] },
			{ id: "trash", title: "Trash", cards: [] },
		],
	};
}

function HookHarness({
	authoritativeBoard,
	executeTaskLifecycle,
	onSnapshot,
}: {
	authoritativeBoard: BoardData;
	executeTaskLifecycle: UseTaskLifecycleOperationsResult["executeTaskLifecycle"];
	onSnapshot: (snapshot: HookSnapshot) => void;
}): null {
	const [board, setBoard] = useState(authoritativeBoard);
	const [selectedTaskId, setSelectedTaskId] = useState<string | null>(task.id);
	const [, setIsClearTrashDialogOpen] = useState(false);
	useEffect(() => setBoard(authoritativeBoard), [authoritativeBoard]);

	const actions = useTrashWorkflow({
		clearTrash: async () => null,
		board,
		presentLifecycleBoard: setBoard,
		setSelectedTaskId,
		setIsClearTrashDialogOpen,
		executeTaskLifecycle,
	});

	useEffect(() => onSnapshot({ actions, board, selectedTaskId }), [actions, board, onSnapshot, selectedTaskId]);
	return null;
}

describe("useTrashWorkflow", () => {
	let container: HTMLDivElement;
	let root: Root;
	let previousActEnvironment: boolean | undefined;

	beforeEach(() => {
		getTaskWorktreeSnapshot.mockReset().mockReturnValue(null);
		previousActEnvironment = (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean })
			.IS_REACT_ACT_ENVIRONMENT;
		(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => root.unmount());
		container.remove();
		if (previousActEnvironment === undefined) {
			delete (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
		} else {
			(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
				previousActEnvironment;
		}
	});

	it.each(["review", "in_progress"] as const)(
		"confirms Trash from %s without moving the task before acceptance",
		async (sourceColumnId) => {
			let snapshot: HookSnapshot | null = null;
			let completeLifecycle = () => {};
			const lifecycle = new Promise<null>((resolve) => {
				completeLifecycle = () => resolve(null);
			});
			const executeTaskLifecycle = vi.fn(() => lifecycle);
			await act(async () => {
				root.render(
					<HookHarness
						authoritativeBoard={createBoard(sourceColumnId)}
						executeTaskLifecycle={executeTaskLifecycle}
						onSnapshot={(next) => {
							snapshot = next;
						}}
					/>,
				);
			});

			await act(async () => requireSnapshot(snapshot).actions.handleMoveReviewCardToTrash(task.id));
			const warning = requireSnapshot(snapshot);
			expect(warning.actions.trashWarningState).toMatchObject({ open: true, warning: { fileCount: 0 } });
			expect(findCardSelection(warning.board, task.id)?.column.id).toBe(sourceColumnId);
			expect(warning.selectedTaskId).toBe(task.id);
			expect(executeTaskLifecycle).not.toHaveBeenCalled();

			await act(async () => warning.actions.handleCancelTrashWarning());
			const cancelled = requireSnapshot(snapshot);
			expect(cancelled.actions.trashWarningState.open).toBe(false);
			expect(cancelled.board).toBe(warning.board);
			expect(executeTaskLifecycle).not.toHaveBeenCalled();

			getTaskWorktreeSnapshot.mockReturnValue({ changedFiles: 3 });
			await act(async () => cancelled.actions.handleMoveReviewCardToTrash(task.id));
			const confirmed = requireSnapshot(snapshot);
			expect(confirmed.actions.trashWarningState.warning?.fileCount).toBe(3);
			await act(async () => {
				confirmed.actions.handleConfirmTrashWarning();
				confirmed.actions.handleConfirmTrashWarning();
				// The dialog also fires onOpenChange(false) after confirmation.
				confirmed.actions.handleCancelTrashWarning();
			});

			expect(executeTaskLifecycle).toHaveBeenCalledExactlyOnceWith({
				kind: "trash",
				taskId: task.id,
				taskCreatedAt: task.createdAt,
				sourceColumnId,
			});
			const pending = requireSnapshot(snapshot);
			expect(pending.actions.trashWarningState.open).toBe(false);
			expect(pending.actions.moveToTrashLoadingById[task.id]).toBe(true);
			expect(findCardSelection(pending.board, task.id)?.column.id).toBe("trash");
			expect(pending.selectedTaskId).toBe(nextTask.id);

			await act(async () => completeLifecycle());
			expect(requireSnapshot(snapshot).actions.moveToTrashLoadingById[task.id]).toBeUndefined();
		},
	);

	it("does not trash a replacement card with the same ID after confirmation opens", async () => {
		let snapshot: HookSnapshot | null = null;
		const executeTaskLifecycle = vi.fn(async () => null);
		const render = (board: BoardData) =>
			root.render(
				<HookHarness
					authoritativeBoard={board}
					executeTaskLifecycle={executeTaskLifecycle}
					onSnapshot={(next) => {
						snapshot = next;
					}}
				/>,
			);
		await act(async () => render(createBoard("review")));
		await act(async () => requireSnapshot(snapshot).actions.handleMoveReviewCardToTrash(task.id));
		const replacement = { ...task, createdAt: 3, updatedAt: 3 };
		await act(async () => render(createBoard("review", replacement)));
		await act(async () => requireSnapshot(snapshot).actions.handleConfirmTrashWarning());

		expect(executeTaskLifecycle).not.toHaveBeenCalled();
		expect(findCardSelection(requireSnapshot(snapshot).board, task.id)?.card).toBe(replacement);
	});
});
