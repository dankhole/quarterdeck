import { hasTaskSessionEvidence, sessionSummaryMatchesTask } from "@runtime-contract";
import type { Dispatch, SetStateAction } from "react";
import { useCallback, useEffect } from "react";

import { showAppToast } from "@/components/app-toaster";
import type { UseTaskLifecycleOperationsResult } from "@/hooks/board/use-task-lifecycle-operations";
import { type HardDeleteDialogState, type TrashWarningState, useTrashWorkflow } from "@/hooks/board/use-trash-workflow";
import type { RuntimeTaskSessionSummary } from "@/runtime/types";
import { findCardSelection } from "@/state/board-state";
import type { BoardData } from "@/types";

export function shouldWarnForNonIsolatedResume(
	agentId: string | null | undefined,
	resumeSessionId: string | null | undefined,
): boolean {
	return !agentId || !resumeSessionId;
}

function showNonIsolatedResumeWarning(): void {
	showAppToast({
		intent: "warning",
		icon: "info-sign",
		message:
			"Non-isolated tasks resume the most recent agent session in this repo. If other agents have run here, this may not be the original conversation.",
		timeout: 9000,
	});
}

interface UseBoardInteractionsInput {
	board: BoardData;
	presentLifecycleBoard: Dispatch<SetStateAction<BoardData>>;
	sessions: Record<string, RuntimeTaskSessionSummary>;
	currentProjectId: string | null;
	setSelectedTaskId: Dispatch<SetStateAction<string | null>>;
	setIsClearTrashDialogOpen: Dispatch<SetStateAction<boolean>>;
	closeGitHistory: () => void;
	clearTrash: UseTaskLifecycleOperationsResult["clearTrash"];
	executeTaskLifecycle: UseTaskLifecycleOperationsResult["executeTaskLifecycle"];
}

export interface UseBoardInteractionsResult {
	handleStartTask: (taskId: string) => void;
	handleCardSelect: (taskId: string) => void;
	handleMoveReviewCardToTrash: (taskId: string) => void;
	handleRestoreTaskFromTrash: (taskId: string) => void;
	handleHardDeleteTrashTask: (taskId: string) => void;
	hardDeleteDialogState: HardDeleteDialogState;
	handleCancelHardDelete: () => void;
	handleConfirmHardDelete: () => void;
	handleRestartTaskSession: (taskId: string) => void;
	handleOpenClearTrash: () => void;
	handleConfirmClearTrash: () => void;
	moveToTrashLoadingById: Record<string, boolean>;
	trashTaskCount: number;
	trashWarningState: TrashWarningState;
	handleCancelTrashWarning: () => void;
	handleConfirmTrashWarning: () => void;
}

export function useBoardInteractions({
	board,
	presentLifecycleBoard,
	sessions,
	currentProjectId,
	setSelectedTaskId,
	setIsClearTrashDialogOpen,
	closeGitHistory,
	clearTrash,
	executeTaskLifecycle,
}: UseBoardInteractionsInput): UseBoardInteractionsResult {
	// ── Trash workflow (dialogs, loading, clear, hard delete) ────────────
	const {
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
	} = useTrashWorkflow({
		board,
		presentLifecycleBoard,
		setSelectedTaskId,
		setIsClearTrashDialogOpen,
		clearTrash,
		executeTaskLifecycle,
	});

	// ── Remaining small handlers ─────────────────────────────────────────

	const handleCardSelect = useCallback(
		(taskId: string) => {
			const selection = findCardSelection(board, taskId);
			if (!selection || selection.column.id === "trash") {
				return;
			}
			setSelectedTaskId(taskId);
			closeGitHistory();
		},
		[board, closeGitHistory, setSelectedTaskId],
	);

	const handleStartTask = useCallback(
		(taskId: string) => {
			const selection = findCardSelection(board, taskId);
			if (selection?.column.id !== "review") return;
			void executeTaskLifecycle({ kind: "start", taskId, taskCreatedAt: selection.card.createdAt });
		},
		[board, executeTaskLifecycle],
	);

	const handleRestartTaskSession = useCallback(
		(taskId: string) => {
			const selection = findCardSelection(board, taskId);
			const summary = sessions[taskId];
			if (
				!selection ||
				selection.column.id === "trash" ||
				!summary ||
				!sessionSummaryMatchesTask(selection.card, summary) ||
				!hasTaskSessionEvidence(summary)
			) {
				return;
			}
			void (async () => {
				const result = await executeTaskLifecycle({
					kind: "restart",
					taskId,
					taskCreatedAt: selection.card.createdAt,
					sessionInstanceId: summary.sessionInstanceId ?? null,
				});
				if (
					result?.ok &&
					selection.card.useWorktree === false &&
					shouldWarnForNonIsolatedResume(result.summary?.agentId, result.summary?.resumeSessionId)
				) {
					showNonIsolatedResumeWarning();
				}
			})();
		},
		[board, executeTaskLifecycle, sessions],
	);

	// ── Reset on project change ──────────────────────────────────────────
	useEffect(() => {
		resetTrashWorkflowState();
	}, [currentProjectId, resetTrashWorkflowState]);

	return {
		handleStartTask,
		handleCardSelect,
		handleMoveReviewCardToTrash,
		handleRestoreTaskFromTrash,
		handleHardDeleteTrashTask,
		hardDeleteDialogState,
		handleCancelHardDelete,
		handleConfirmHardDelete,
		handleRestartTaskSession,
		handleOpenClearTrash,
		handleConfirmClearTrash,
		moveToTrashLoadingById,
		trashTaskCount,
		trashWarningState,
		handleCancelTrashWarning,
		handleConfirmTrashWarning,
	};
}
