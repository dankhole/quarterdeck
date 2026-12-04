import { hasTaskSessionEvidence, sessionSummaryMatchesTask } from "@runtime-contract";
import type { ReactNode } from "react";
import { createContext, useCallback, useContext, useMemo } from "react";

import { type UseTaskEditorResult, useTaskEditor } from "@/hooks/board/use-task-editor";
import { useTaskBranchOptions } from "@/hooks/git/use-task-branch-options";
import { useBoardContext } from "@/providers/board-provider";
import { useProjectNavigationContext, useProjectSyncContext } from "@/providers/project-provider";
import { useProjectRuntimeContext } from "@/providers/project-runtime-provider";
import { findCardSelection } from "@/state/board-state";
import { resolveTaskAgentFallbackId } from "@/utils/task-agent-display";

// ---------------------------------------------------------------------------
// Context value - task editor workflow ownership: branch-option derivation,
// create/edit dialog state, and Start after the exact edit is accepted.
// ---------------------------------------------------------------------------

export interface TaskEditorContextValue {
	taskEditor: UseTaskEditorResult;
	createTaskBranchOptions: Array<{ value: string; label: string }>;
	canStartEditedTask: boolean;
	canChangeEditedTaskBaseRef: boolean;
	resetTaskEditorWorkflow: () => void;
}

export const TaskEditorContext = createContext<TaskEditorContextValue | null>(null);

export function useTaskEditorContext(): TaskEditorContextValue {
	const ctx = useContext(TaskEditorContext);
	if (!ctx) {
		throw new Error("useTaskEditorContext must be used within a TaskEditorContext.Provider");
	}
	return ctx;
}

interface TaskEditorProviderProps {
	children: ReactNode;
}

export function TaskEditorProvider({ children }: TaskEditorProviderProps): ReactNode {
	const { currentProjectId, currentProjectAvailability } = useProjectNavigationContext();
	const isProjectUnavailable = currentProjectAvailability?.status === "unavailable";
	const { projectGit, submitTaskPromptEdit } = useProjectSyncContext();
	const { configDefaultBaseRef, runtimeProjectConfig } = useProjectRuntimeContext();
	const { board, sessions, setBoard, setSelectedTaskId, taskLifecycle } = useBoardContext();
	const { executeTaskLifecycle } = taskLifecycle;

	const { createTaskBranchOptions, defaultTaskBranchRef } = useTaskBranchOptions({
		projectGit,
		configDefaultBaseRef,
	});
	const fallbackTaskAgentId = useMemo(() => resolveTaskAgentFallbackId(runtimeProjectConfig), [runtimeProjectConfig]);
	const availableTaskAgentIds = useMemo(
		() => runtimeProjectConfig?.agents.filter((agent) => agent.installed === true).map((agent) => agent.id) ?? null,
		[runtimeProjectConfig],
	);

	const startAcceptedTaskEdit = useCallback(
		(edit: { projectId: string; taskId: string; taskCreatedAt: number }, revision: number) =>
			executeTaskLifecycle(
				{ kind: "start", taskId: edit.taskId, taskCreatedAt: edit.taskCreatedAt, requireExactRevision: true },
				{ startAtRevision: { projectId: edit.projectId, revision } },
			),
		[executeTaskLifecycle],
	);

	const taskEditor = useTaskEditor({
		board,
		readOnly: isProjectUnavailable,
		setBoard,
		currentProjectId,
		createTaskBranchOptions,
		defaultTaskBranchRef,
		defaultUseWorktree: runtimeProjectConfig?.defaultUseWorktree ?? true,
		folderOnly: projectGit?.folderOnly,
		fallbackTaskAgentId,
		availableTaskAgentIds,
		setSelectedTaskId,
		submitTaskPromptEdit,
		startAcceptedTaskEdit,
	});

	const editTaskId = taskEditor.editingTaskId;
	const selection = editTaskId ? findCardSelection(board, editTaskId) : null;
	const summary = editTaskId ? sessions[editTaskId] : undefined;
	const hasEstablishedChat = !!(
		selection &&
		summary &&
		sessionSummaryMatchesTask(selection.card, summary) &&
		hasTaskSessionEvidence(summary)
	);
	const canStartEditedTask =
		!!editTaskId &&
		selection?.column.id === "review" &&
		!taskLifecycle.pendingTaskLifecycleById[editTaskId] &&
		!hasEstablishedChat;
	const canChangeEditedTaskBaseRef =
		canStartEditedTask && !projectGit?.folderOnly && !selection?.card.workingDirectory;
	const value = useMemo<TaskEditorContextValue>(
		() => ({
			taskEditor,
			createTaskBranchOptions,
			canStartEditedTask,
			canChangeEditedTaskBaseRef,
			resetTaskEditorWorkflow: taskEditor.resetTaskEditorState,
		}),
		[taskEditor, createTaskBranchOptions, canStartEditedTask, canChangeEditedTaskBaseRef],
	);

	return <TaskEditorContext.Provider value={value}>{children}</TaskEditorContext.Provider>;
}
