import type { Dispatch, SetStateAction } from "react";
import { useCallback, useMemo, useRef, useState } from "react";
import { buildTrashWarningViewModel } from "@/hooks/board/task-trash-actions";
import {
	findDeletableTrashTaskIds,
	type HardDeleteDialogState,
	INITIAL_HARD_DELETE_DIALOG_STATE,
	INITIAL_TRASH_WARNING_STATE,
	type TrashWarningState,
} from "@/hooks/board/trash-workflow";
import type { UseTaskLifecycleOperationsResult } from "@/hooks/board/use-task-lifecycle-operations";
import { findCardSelection, moveTaskToColumn } from "@/state/board-state";
import { clearTaskWorktreeInfo, getTaskWorktreeInfo, getTaskWorktreeSnapshot } from "@/stores/project-metadata-store";
import type { BoardData, CardSelection } from "@/types";
import { createClientLogger } from "@/utils/client-logger";
import { getNextDetailTaskIdAfterTrashMove } from "@/utils/detail-view-task-order";
import type { ClearTrash } from "./use-clear-trash-operation";

export type { HardDeleteDialogState, TrashWarningState } from "@/hooks/board/trash-workflow";
export { INITIAL_HARD_DELETE_DIALOG_STATE, INITIAL_TRASH_WARNING_STATE } from "@/hooks/board/trash-workflow";

const log = createClientLogger("trash-workflow");

interface UseTrashWorkflowInput {
	board: BoardData;
	presentLifecycleBoard: Dispatch<SetStateAction<BoardData>>;
	setSelectedTaskId: Dispatch<SetStateAction<string | null>>;
	setIsClearTrashDialogOpen: Dispatch<SetStateAction<boolean>>;
	clearTrash: ClearTrash;
	executeTaskLifecycle: UseTaskLifecycleOperationsResult["executeTaskLifecycle"];
}

export interface UseTrashWorkflowResult {
	moveToTrashLoadingById: Record<string, boolean>;
	trashTaskCount: number;
	trashWarningState: TrashWarningState;
	hardDeleteDialogState: HardDeleteDialogState;
	handleMoveReviewCardToTrash: (taskId: string) => void;
	handleRestoreTaskFromTrash: (taskId: string) => void;
	handleHardDeleteTrashTask: (taskId: string) => void;
	handleCancelHardDelete: () => void;
	handleConfirmHardDelete: () => void;
	handleOpenClearTrash: () => void;
	handleConfirmClearTrash: () => void;
	handleCancelTrashWarning: () => void;
	handleConfirmTrashWarning: () => void;
	resetTrashWorkflowState: () => void;
}

export function useTrashWorkflow({
	board,
	presentLifecycleBoard,
	setSelectedTaskId,
	setIsClearTrashDialogOpen,
	clearTrash,
	executeTaskLifecycle,
}: UseTrashWorkflowInput): UseTrashWorkflowResult {
	const pendingTrashTasksRef = useRef(new Set<string>());
	const [moveToTrashLoadingById, setMoveToTrashLoadingById] = useState<Record<string, boolean>>({});
	const [trashWarningState, setTrashWarningState] = useState<TrashWarningState>(INITIAL_TRASH_WARNING_STATE);
	const [hardDeleteDialogState, setHardDeleteDialogState] = useState<HardDeleteDialogState>(
		INITIAL_HARD_DELETE_DIALOG_STATE,
	);
	const hardDeleteConfirmedRef = useRef(false);

	const trashTaskIds = useMemo(() => findDeletableTrashTaskIds(board), [board.columns]);
	const trashTaskCount = trashTaskIds.length;

	const presentTaskMove = useCallback(
		({ card, column }: CardSelection, targetColumnId: "review" | "trash") => {
			presentLifecycleBoard((currentBoard) => {
				const current = findCardSelection(currentBoard, card.id);
				if (current?.card.createdAt !== card.createdAt || current.column.id !== column.id) {
					return currentBoard;
				}
				return moveTaskToColumn(currentBoard, card.id, targetColumnId, { insertAtTop: targetColumnId === "review" })
					.board;
			});
		},
		[presentLifecycleBoard],
	);

	const handleMoveReviewCardToTrash = useCallback(
		(taskId: string) => {
			if (pendingTrashTasksRef.current.has(taskId) || trashWarningState.open) return;
			const selection = findCardSelection(board, taskId);
			if (!selection || selection.column.id === "trash") return;

			const { card } = selection;
			const snapshot = getTaskWorktreeSnapshot(taskId);
			const warning = buildTrashWarningViewModel(card, snapshot?.changedFiles ?? 0, getTaskWorktreeInfo(taskId));
			setTrashWarningState({ open: true, warning, card });
		},
		[board, trashWarningState.open],
	);

	const handleRestoreTaskFromTrash = useCallback(
		(taskId: string) => {
			const selection = findCardSelection(board, taskId);
			if (selection?.column.id !== "trash") return;
			presentTaskMove(selection, "review");
			void executeTaskLifecycle({ kind: "restore", taskId, taskCreatedAt: selection.card.createdAt });
		},
		[board, executeTaskLifecycle, presentTaskMove],
	);

	const executeHardDelete = useCallback(
		(taskId: string) => {
			const selection = findCardSelection(board, taskId);
			if (selection?.column.id !== "trash" || selection.card.pinned) {
				return;
			}
			void (async () => {
				const result = await executeTaskLifecycle({
					kind: "delete",
					taskId,
					taskCreatedAt: selection.card.createdAt,
				});
				if (!result?.ok) {
					return;
				}
				setSelectedTaskId((current) => (current === taskId ? null : current));
				clearTaskWorktreeInfo(result.operation.projectId, taskId);
			})();
		},
		[board, executeTaskLifecycle, setSelectedTaskId],
	);

	const handleHardDeleteTrashTask = useCallback(
		(taskId: string) => {
			const card = board.columns.flatMap((col) => col.cards).find((c) => c.id === taskId);
			if (!card || card.pinned) return;
			setHardDeleteDialogState({
				open: true,
				taskId,
				taskTitle: card?.title ?? null,
			});
		},
		[board.columns],
	);

	const handleCancelHardDelete = useCallback(() => {
		// Radix AlertDialog fires onOpenChange(false) after confirm — the ref guard
		// prevents the cancel handler from resetting state after confirm already ran.
		if (hardDeleteConfirmedRef.current) {
			hardDeleteConfirmedRef.current = false;
			return;
		}
		setHardDeleteDialogState(INITIAL_HARD_DELETE_DIALOG_STATE);
	}, []);

	const handleConfirmHardDelete = useCallback(() => {
		if (!hardDeleteDialogState.open || !hardDeleteDialogState.taskId) {
			return;
		}
		hardDeleteConfirmedRef.current = true;
		const { taskId } = hardDeleteDialogState;
		setHardDeleteDialogState(INITIAL_HARD_DELETE_DIALOG_STATE);
		executeHardDelete(taskId);
	}, [executeHardDelete, hardDeleteDialogState]);

	const handleOpenClearTrash = useCallback(() => {
		if (trashTaskCount === 0) {
			return;
		}
		setIsClearTrashDialogOpen(true);
	}, [setIsClearTrashDialogOpen, trashTaskCount]);

	const handleConfirmClearTrash = useCallback(() => {
		const taskIds = [...trashTaskIds];
		setIsClearTrashDialogOpen(false);
		if (taskIds.length === 0) {
			return;
		}

		const tasks = taskIds.flatMap((taskId) => {
			const selection = findCardSelection(board, taskId);
			return selection?.column.id === "trash" ? [{ taskId, taskCreatedAt: selection.card.createdAt }] : [];
		});
		void clearTrash(tasks).then((result) => {
			if (!result) return;
			for (const task of result.results) {
				if (task.ok) clearTaskWorktreeInfo(result.projectId, task.taskId);
			}
		});
	}, [board, clearTrash, setIsClearTrashDialogOpen, trashTaskIds]);

	const handleCancelTrashWarning = useCallback(() => {
		setTrashWarningState(INITIAL_TRASH_WARNING_STATE);
	}, []);

	const handleConfirmTrashWarning = useCallback(() => {
		const { card } = trashWarningState;
		if (!trashWarningState.open || !card) return;
		setTrashWarningState(INITIAL_TRASH_WARNING_STATE);

		const selection = findCardSelection(board, card.id);
		if (!selection || selection.card.createdAt !== card.createdAt || selection.column.id === "trash") return;
		const pending = pendingTrashTasksRef.current;
		if (pending.has(card.id)) return;
		pending.add(card.id);
		setMoveToTrashLoadingById((current) => ({ ...current, [card.id]: true }));

		presentTaskMove(selection, "trash");
		setSelectedTaskId((current) =>
			current === card.id ? getNextDetailTaskIdAfterTrashMove(board, card.id) : current,
		);
		void executeTaskLifecycle({
			kind: "trash",
			taskId: card.id,
			taskCreatedAt: card.createdAt,
			sourceColumnId: selection.column.id,
		})
			.catch((err) => log.error("confirmed trash move failed", { cardId: card.id, err }))
			.finally(() => {
				if (pending !== pendingTrashTasksRef.current) return;
				pending.delete(card.id);
				setMoveToTrashLoadingById((current) => {
					const next = { ...current };
					delete next[card.id];
					return next;
				});
			});
	}, [board, executeTaskLifecycle, presentTaskMove, setSelectedTaskId, trashWarningState]);

	const resetTrashWorkflowState = useCallback(() => {
		pendingTrashTasksRef.current = new Set();
		setMoveToTrashLoadingById({});
		setIsClearTrashDialogOpen(false);
		setTrashWarningState(INITIAL_TRASH_WARNING_STATE);
		setHardDeleteDialogState(INITIAL_HARD_DELETE_DIALOG_STATE);
	}, [setIsClearTrashDialogOpen]);

	return {
		moveToTrashLoadingById,
		trashTaskCount,
		trashWarningState,
		hardDeleteDialogState,
		handleMoveReviewCardToTrash,
		handleRestoreTaskFromTrash,
		handleHardDeleteTrashTask,
		handleCancelHardDelete,
		handleConfirmHardDelete,
		handleOpenClearTrash,
		handleConfirmClearTrash,
		handleCancelTrashWarning,
		handleConfirmTrashWarning,
		resetTrashWorkflowState,
	};
}
