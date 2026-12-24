import type { RuntimeProjectBoardCommandBatchEnvelope, RuntimeProjectStateResponse } from "@runtime-contract";
import { useRef } from "react";
import { getTaskLifecycleFailureMessage, waitForAuthoritativeRevision } from "@/hooks/board/task-lifecycle-operations";
import { useBoardContext } from "@/providers/board-provider";
import { useProjectNavigationContext, useProjectSyncContext } from "@/providers/project-provider";
import { applyProjectBoardCommands, fetchProjectState, ProjectStateConflictError } from "@/runtime/project-state-query";
import { findCardSelection } from "@/state/board-state";
import { getWorkApi } from "./work-state";
import { matchPreparedWorkTask, type PreparedWorkTaskHandoff, type WorkTaskHandoffDeps } from "./work-task-handoff";

interface Submission {
	batch: RuntimeProjectBoardCommandBatchEnvelope;
	mayHaveCommitted: boolean;
}
const submissions = new WeakMap<PreparedWorkTaskHandoff, Submission>();

export async function savePreparedWorkTasks(
	prepared: PreparedWorkTaskHandoff,
	deps: {
		write: typeof applyProjectBoardCommands;
		read: typeof fetchProjectState;
		apply: (state: RuntimeProjectStateResponse) => void;
	},
): Promise<RuntimeProjectStateResponse> {
	const { projectId, created } = prepared;
	const submission = submissions.get(prepared) ?? { batch: prepared.batch, mayHaveCommitted: false };
	submissions.set(prepared, submission);
	const send = async () => {
		try {
			return (await deps.write(projectId, submission.batch)).state;
		} catch (error) {
			if (!(error instanceof ProjectStateConflictError)) submission.mayHaveCommitted = true;
			throw error;
		}
	};
	let accepted: RuntimeProjectStateResponse;
	try {
		// Check the durable receipt by replaying the same envelope before considering a rebase.
		accepted = await send();
	} catch (error) {
		if (!(error instanceof ProjectStateConflictError)) throw error;
		const current = await deps.read(projectId);
		if (created.every((task) => matchPreparedWorkTask(current, task))) {
			accepted = current;
		} else if (submission.mayHaveCommitted || created.some((task) => findCardSelection(current.board, task.id))) {
			throw new Error(
				"The original save may have completed, but its tasks could not all be verified. Check the project board before creating replacements.",
			);
		} else {
			// Only a definitive revision rejection allows a new revision precondition.
			// Task IDs, links, timestamps, contents, and command ID stay fixed.
			submission.batch = { ...submission.batch, expectedRevision: current.revision };
			accepted = await send();
		}
	}
	deps.apply(accepted);
	return accepted;
}

export function useWorkTaskHandoff(): WorkTaskHandoffDeps {
	const { currentProjectId, isProjectSwitching } = useProjectNavigationContext();
	const { authoritativeBoardProjectId, flushBoardCommands, getAuthoritativeRevision, applyLifecycleProjectState } =
		useProjectSyncContext();
	const {
		taskLifecycle: { executeTaskLifecycle },
	} = useBoardContext();
	const scope = useRef({ currentProjectId, isProjectSwitching, authoritativeBoardProjectId });
	scope.current = { currentProjectId, isProjectSwitching, authoritativeBoardProjectId };
	const isActive = (id: string) => scope.current.currentProjectId === id && !scope.current.isProjectSwitching;
	return {
		async save(prepared) {
			if (!isActive(prepared.projectId)) throw new Error("Switch back to the task’s project before saving.");
			const ready = await waitForAuthoritativeRevision(() =>
				scope.current.authoritativeBoardProjectId === prepared.projectId ? getAuthoritativeRevision() : null,
			);
			if (ready === null || !isActive(prepared.projectId))
				throw new Error("The task’s project is still syncing. Try again in a moment.");
			const flushed = await flushBoardCommands();
			if (!flushed.ok) throw new Error(flushed.message ?? "Could not save pending board changes.");
			if (!isActive(prepared.projectId) || getAuthoritativeRevision() === null)
				throw new Error("The task’s project is still syncing. Try again in a moment.");
			return savePreparedWorkTasks(prepared, {
				write: applyProjectBoardCommands,
				read: fetchProjectState,
				apply: (state) => {
					if (isActive(prepared.projectId)) applyLifecycleProjectState(state);
				},
			});
		},
		link: (target) => getWorkApi().linkTask.mutate(target),
		async start(target, revision) {
			const warning = "The task is saved and linked. Check the task before starting it again.";
			if (!isActive(target.projectId)) return { revision, warning };
			const result = await executeTaskLifecycle(
				{
					kind: "start",
					taskId: target.taskId,
					taskCreatedAt: target.taskCreatedAt,
					requireExactRevision: true,
				},
				{ startAtRevision: { projectId: target.projectId, revision } },
			);
			if (!result) return { revision, warning };
			return {
				revision: result.state.revision,
				warning: result.ok
					? result.warning
					: getTaskLifecycleFailureMessage(result.operation.outcomeCode, result.error),
			};
		},
	};
}
