import { useEffect, useState } from "react";
import { notifyError } from "@/components/app-toaster";
import { buildTrashWarningViewModel } from "@/hooks/board/task-trash-actions";
import type { AllTasksEntry } from "@/hooks/inbox/all-tasks-projection";
import { useAllTasksContext } from "@/providers/all-tasks-provider";
import { useBoardContext } from "@/providers/board-provider";
import { useProjectNavigationContext, useProjectSyncContext } from "@/providers/project-provider";
import { applyProjectBoardCommands, fetchProjectState } from "@/runtime/project-state-query";
import { getRuntimeTrpcClient } from "@/runtime/trpc-client";
import { findCardSelection } from "@/state/board-state";
import { useStableCardActions } from "@/state/card-actions-context";
import { createRandomId } from "@/utils/random-id";

// Activity's displayed group comes from the session, not necessarily the durable board column.
async function readBackgroundTask({ projectId, taskId, taskCreatedAt }: AllTasksEntry) {
	const state = await fetchProjectState(projectId);
	const selection = findCardSelection(state.board, taskId);
	if (
		state.availability?.status === "unavailable" ||
		selection?.card.createdAt !== taskCreatedAt ||
		selection.column.id === "trash"
	) {
		throw new Error("The task or project is no longer available.");
	}
	return { card: selection.card, sourceColumnId: selection.column.id, revision: state.revision };
}

async function prepareBackgroundTrash(entry: AllTasksEntry) {
	const { card, sourceColumnId, revision } = await readBackgroundTask(entry);
	// Never borrow Git metadata for a same-ID task from the displayed project.
	const changes =
		card.useWorktree !== false && card.workingDirectory
			? await getRuntimeTrpcClient(entry.projectId)
					.project.getChanges.query({ taskId: card.id, baseRef: card.baseRef, mode: "working_copy" })
					.catch(() => null)
			: null;
	return {
		warning: {
			...buildTrashWarningViewModel(card, changes?.files.length ?? 0, null),
			project: { id: entry.projectId, name: entry.projectName },
		},
		command: { kind: "trash" as const, taskId: card.id, taskCreatedAt: card.createdAt, sourceColumnId },
		backgroundTrash: { projectId: entry.projectId, revision },
	};
}

export function useActivityTaskActions() {
	const { columns } = useAllTasksContext();
	const { currentProjectId } = useProjectNavigationContext();
	const { flushBoardCommands } = useProjectSyncContext();
	const { taskLifecycle } = useBoardContext();
	const { onTogglePinTask, onMoveToTrashTask } = useStableCardActions();
	const [target, setTarget] = useState<AllTasksEntry | null>(null);
	const [prepared, setPrepared] = useState<Awaited<ReturnType<typeof prepareBackgroundTrash>> | null>(null);

	const available =
		target &&
		target.projectId !== currentProjectId &&
		Object.values(columns).some((entries) =>
			entries.some(
				(entry) =>
					entry.key === target.key && entry.taskCreatedAt === target.taskCreatedAt && !entry.projectUnavailable,
			),
		);

	useEffect(() => {
		if (!target) return;
		if (!available) {
			setTarget(null);
			setPrepared(null);
			return;
		}
		let cancelled = false;
		void prepareBackgroundTrash(target).then(
			(result) => {
				if (!cancelled) setPrepared(result);
			},
			() => {
				if (cancelled) return;
				setTarget(null);
				notifyError(`Could not check this task in ${target.projectName}. Check the project and try again.`);
			},
		);
		return () => {
			cancelled = true;
		};
	}, [target, available]);

	async function togglePin(entry: AllTasksEntry) {
		if (entry.projectId === currentProjectId) return onTogglePinTask?.(entry.taskId);
		const { projectId, taskId } = entry;
		try {
			const flushed = await flushBoardCommands(projectId);
			if (!flushed.ok) return notifyError(flushed.message ?? "Could not save pending board changes.");
			const { card, revision } = await readBackgroundTask(entry);
			const pinned = !entry.pinned;
			if (Boolean(card.pinned) === pinned) return;
			// Patch only the pin, at the exact revision whose task identity we checked.
			await applyProjectBoardCommands(projectId, {
				commandId: createRandomId("activity-pin"),
				expectedRevision: revision,
				commands: [{ kind: "patch_task", taskId, pinned, updatedAt: card.updatedAt }],
			});
		} catch {
			notifyError(
				`Could not ${entry.pinned ? "unpin" : "pin"} this task in ${entry.projectName}. Check the task and try again.`,
			);
		}
	}

	function cancel() {
		setTarget(null);
		setPrepared(null);
	}

	return {
		togglePin,
		moveToTrash(entry: AllTasksEntry) {
			if (entry.projectId === currentProjectId) {
				cancel();
				return onMoveToTrashTask?.(entry.taskId);
			}
			setTarget(entry);
		},
		loadingKey: target?.key,
		warning: available ? (prepared?.warning ?? null) : null,
		cancel,
		confirm() {
			if (!available || !prepared) return;
			cancel();
			void taskLifecycle.executeTaskLifecycle(prepared.command, { backgroundTrash: prepared.backgroundTrash });
		},
	};
}
