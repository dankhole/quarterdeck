import { findCardInBoard } from "../../src/core";
import type { TaskMetadataObservation } from "../../src/core/runtime-board-projection";
import { loadProjectBoardById, type ProjectBoardCommandScope, type ProjectBoardCommandService } from "../../src/state";

/** Exercise the same generation-bound projection as a fresh monitor sample, without running Git. */
export async function observeBaseRef(
	service: ProjectBoardCommandService,
	scope: ProjectBoardCommandScope,
	taskId: string,
	inferredBaseRef: string,
) {
	const card = findCardInBoard(await loadProjectBoardById(scope.projectId), taskId);
	if (!card) throw new Error(`Missing fixture task ${taskId}`);
	const observation: TaskMetadataObservation = {
		expected: {
			taskId,
			taskCreatedAt: card.createdAt,
			baseRef: card.baseRef,
			baseRefPinned: card.baseRefPinned,
			branch: card.branch,
			workingDirectory: card.workingDirectory ?? null,
			useWorktree: card.useWorktree,
		},
		metadata: {
			taskId,
			path: card.workingDirectory ?? scope.projectPath,
			exists: true,
			baseRef: card.baseRef,
			branch: card.branch ?? null,
			isDetached: false,
			headCommit: null,
			changedFiles: null,
			additions: null,
			deletions: null,
			hasUnmergedChanges: null,
			behindBaseCount: null,
			behindRemoteBaseCount: null,
			conflictState: null,
			stateVersion: 1,
		},
		inferredBaseRef,
		isCurrent: () => true,
	};
	return service.reconcileRuntimeMetadata(scope, [observation]);
}
