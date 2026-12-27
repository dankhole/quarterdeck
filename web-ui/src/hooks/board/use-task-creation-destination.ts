import { type ComponentProps, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { notifyError, showAppToast } from "@/components/app-toaster";
import { projectName } from "@/components/shared/project-select-options";
import type { TaskCreateDialog } from "@/components/task/task-create-dialog";
import { useTaskBranchOptions } from "@/hooks/git/use-task-branch-options";
import { useProjectNavigationContext, useProjectSyncContext } from "@/providers/project-provider";
import { useTaskEditorContext } from "@/providers/task-editor-provider";
import { fetchProjectState } from "@/runtime/project-state-query";
import { fetchRuntimeConfig, saveRuntimeConfig } from "@/runtime/runtime-config-query";
import { getRuntimeTrpcClient } from "@/runtime/trpc-client";
import { useTrpcQuery } from "@/runtime/use-trpc-query";
import { slugifyBranchName } from "@/utils/branch-utils";
import { resolveTaskAgentFallbackId, resolveTaskCreateAgentId } from "@/utils/task-agent-display";
import {
	BackgroundTaskCreationUnconfirmedError,
	type PreparedBackgroundTaskCreation,
	prepareBackgroundTaskCreation,
	submitBackgroundTaskCreation,
} from "./background-task-creation";

export type OpenCreatedTask = (target: { projectId: string; taskId: string; taskCreatedAt: number }) => void;
type DialogProps = ComponentProps<typeof TaskCreateDialog>;
type CreateMode = "start" | "open";
interface WorkspaceDraft extends Pick<DialogProps, "codexOptions" | "piOptions" | "claudeOptions"> {
	branchRef?: string;
	useWorktree?: boolean;
	createFeatureBranch?: boolean;
	branchName?: string;
}

/** The current board keeps its existing optimistic editor. Only a different destination
 * needs a separate workspace draft and a confirmed, project-scoped submission. */
export function useTaskCreationDestination(onOpenCreatedTask: OpenCreatedTask) {
	const { currentProjectId, projects } = useProjectNavigationContext();
	const { flushBoardCommands } = useProjectSyncContext();
	const { taskEditor: editor } = useTaskEditorContext();
	const open = editor.isInlineTaskCreateOpen;
	const [selection, setSelection] = useState<string | null>(null);
	const [draft, setDraft] = useState<WorkspaceDraft>({});
	const [error, setError] = useState<string>();
	const [generating, setGenerating] = useState(false);
	const [submitting, setSubmitting] = useState(false);
	const pending = useRef<object | null>(null);
	const uncertain = useRef<{ prepared: PreparedBackgroundTaskCreation; key: string; scope: number } | null>(null);
	// Retire late navigation and draft resets, but still report the outcome to the user.
	const generation = useRef(0);
	const projectId = open && selection !== currentProjectId ? selection : null;
	useLayoutEffect(() => {
		generation.current++;
		if (pending.current) {
			pending.current = null;
			setSubmitting(false);
		}
		return () => {
			generation.current++;
		};
	}, [open, projectId, currentProjectId]);
	const project = projects.find((p) => p.id === projectId);
	const available = !!project && project.availability?.status !== "unavailable";
	const queryFn = useCallback(async () => {
		if (!projectId) throw new Error("Select a project.");
		const [state, config] = await Promise.all([fetchProjectState(projectId), fetchRuntimeConfig(projectId)]);
		if (state.availability?.status === "unavailable") throw new Error("Project folder unavailable.");
		return { projectId, git: state.git, config };
	}, [projectId]);
	const query = useTrpcQuery({ enabled: available, queryFn });
	const destination = available && query.data?.projectId === projectId ? query.data : null;
	const config = destination?.config;
	const git = destination?.git;
	const { createTaskBranchOptions, defaultTaskBranchRef } = useTaskBranchOptions({
		projectGit: git ?? null,
		configDefaultBaseRef: config?.defaultBaseRef,
	});
	const folderOnly = !!git?.folderOnly;
	const branchRef = folderOnly ? "" : (draft.branchRef ?? defaultTaskBranchRef);
	const useWorktree = !folderOnly && (draft.useWorktree ?? config?.defaultUseWorktree ?? true);
	const agentId = config
		? resolveTaskCreateAgentId({
				rememberedAgentId: editor.newTaskAgentId,
				fallbackAgentId: resolveTaskAgentFallbackId(config),
				availableAgentIds: config.agents.filter((a) => a.installed).map((a) => a.id),
			})
		: editor.newTaskAgentId;

	useEffect(() => {
		if (open) return;
		setSelection(null);
		setDraft({});
		setError(undefined);
	}, [open]);

	const picker: NonNullable<DialogProps["projectPicker"]> = {
		projects,
		disabled:
			generating || editor.isGeneratingBranchName || submitting || uncertain.current?.scope === generation.current,
		onSelect(id) {
			if (id === (projectId ?? currentProjectId) && !query.isError) return;
			setDraft({});
			setError(undefined);
			if (id === projectId) void query.refetch();
			else setSelection(id === currentProjectId ? null : id);
		},
	};
	if (!projectId) return { projectPicker: picker, submitting };
	if (!available) picker.error = "This project is no longer available. Choose another project.";
	else if (query.isError) picker.error = "Could not load project settings. Select the project again to retry.";
	else if (!destination) picker.status = "Loading project settings…";
	else picker.error = error;

	async function submit(mode: CreateMode, keepOpen = false): Promise<string | null> {
		if (!destination || !project || pending.current) return null;
		const id = destination.projectId;
		const scope = generation.current;
		const input = {
			projectId: id,
			prompt: editor.newTaskPrompt,
			images: editor.newTaskImages,
			agentId,
			codexOptions: draft.codexOptions,
			piOptions: draft.piOptions,
			claudeOptions: draft.claudeOptions,
			branchRef,
			defaultBranchRef: folderOnly ? "" : defaultTaskBranchRef,
			useWorktree,
			branchName: draft.branchName ?? "",
			createFeatureBranch: useWorktree && !!draft.createFeatureBranch,
		};
		// An ambiguous delivery can only be retried with the original immutable intent.
		// Upload IDs are per attachment; don't retain or serialize a second copy of image bytes.
		const key = JSON.stringify({ ...input, images: input.images.map((image) => image.id) });
		if (uncertain.current?.scope === scope && uncertain.current.key !== key) {
			setError(
				"The previous Start is unconfirmed. Restore the original draft to retry, or close this dialog and check the destination board before creating a different task.",
			);
			return null;
		}
		const token = {};
		pending.current = token;
		setSubmitting(true);
		setError(undefined);
		const ownsDraft = () => pending.current === token && scope === generation.current;
		const unlockDraft = () => {
			if (!ownsDraft()) return;
			pending.current = null;
			setSubmitting(false);
		};
		const completeDraft = () => {
			if (keepOpen) {
				setDraft({
					codexOptions: draft.codexOptions,
					piOptions: draft.piOptions,
					claudeOptions: draft.claudeOptions,
				});
			} else editor.handleCancelCreateTask();
			unlockDraft();
		};

		// Start and open waits for a successful launch before navigating. Otherwise
		// verified acceptance is enough to move on to the next draft.
		const openAfterLaunch = mode === "open" && !keepOpen;
		let resolveAccepted!: (taskId: string) => void;
		const accepted = openAfterLaunch
			? null
			: new Promise<string>((resolve) => {
					resolveAccepted = resolve;
				});
		const destinationName = projectName(project);
		const launch = async () => {
			let intent: typeof uncertain.current = null;
			let confirmedAcceptance = false;
			const clearIntent = () => {
				if (uncertain.current === intent) uncertain.current = null;
			};
			try {
				let prepared = uncertain.current?.key === key ? uncertain.current.prepared : undefined;
				if (!prepared) {
					const flushed = await flushBoardCommands(id);
					if (!flushed.ok) throw new Error(flushed.message ?? "Could not save pending changes.");
					const state = await fetchProjectState(id);
					if (!ownsDraft()) return null;
					if (!!state.git.folderOnly !== folderOnly)
						throw new Error("The project type changed. Reopen New task to reload it.");
					prepared = prepareBackgroundTaskCreation({ ...input, state });
				}
				const { taskId: preparedTaskId, createdAt: taskCreatedAt } = prepared.command.task;
				intent = { key, prepared, scope };
				uncertain.current = intent;
				const { taskId, warning } = await (openAfterLaunch
					? submitBackgroundTaskCreation(prepared)
					: submitBackgroundTaskCreation(prepared, {
							onAccepted() {
								confirmedAcceptance = true;
								clearIntent();
								if (!ownsDraft()) return;
								completeDraft();
								resolveAccepted(preparedTaskId);
							},
						}));
				clearIntent();
				const finishesDraft = ownsDraft();
				if (finishesDraft) completeDraft();
				if (warning) showAppToast({ intent: "warning", message: `${destinationName}: ${warning}` });
				else if (finishesDraft && openAfterLaunch) onOpenCreatedTask({ projectId: id, taskId, taskCreatedAt });
				else showAppToast({ intent: "success", message: `Started task in ${destinationName}.` });
				return finishesDraft ? taskId : null;
			} catch (cause) {
				const unconfirmed = cause instanceof BackgroundTaskCreationUnconfirmedError;
				if (!unconfirmed) clearIntent();
				const message =
					confirmedAcceptance && unconfirmed
						? "Task was created, but Quarterdeck could not confirm Start. Check the destination project."
						: cause instanceof Error
							? cause.message
							: "Could not start the task. Try again.";
				if (ownsDraft()) setError(message);
				else notifyError(`${destinationName}: ${message}`);
				return null;
			} finally {
				unlockDraft();
			}
		};
		const completion = launch();
		return accepted ? Promise.race([accepted, completion]) : completion;
	}

	const start = (mode: CreateMode) => (options?: { keepDialogOpen?: boolean }) =>
		submit(mode, options?.keepDialogOpen);
	return {
		projectPicker: picker,
		projectId,
		submitting,
		submissionDisabled: !destination,
		agentId,
		agentOptions: config?.agents ?? [],
		codexOptions: draft.codexOptions,
		piOptions: draft.piOptions,
		claudeOptions: draft.claudeOptions,
		onCodexOptionsChange: (codexOptions) => setDraft((previous) => ({ ...previous, codexOptions })),
		onPiOptionsChange: (piOptions) => setDraft((previous) => ({ ...previous, piOptions })),
		onClaudeOptionsChange: (claudeOptions) => setDraft((previous) => ({ ...previous, claudeOptions })),
		onCreateAndStart: start("start"),
		onCreateStartAndOpen: start("open"),
		folderOnly,
		useWorktree,
		currentBranch: git?.currentBranch ?? null,
		onUseWorktreeChange: (value) =>
			setDraft((previous) => ({ ...previous, useWorktree: value, createFeatureBranch: false, branchName: "" })),
		createFeatureBranch: !!draft.createFeatureBranch,
		onCreateFeatureBranchChange: (value) => setDraft((previous) => ({ ...previous, createFeatureBranch: value })),
		branchName: draft.branchName ?? "",
		onBranchNameEdit: (value) => setDraft((previous) => ({ ...previous, branchName: value })),
		isGeneratingBranchName: generating,
		isLlmGenerationDisabled: !config?.textGenerationAvailable,
		async onGenerateBranchName() {
			if (!destination || generating) return;
			const scope = generation.current;
			setGenerating(true);
			try {
				const result = await getRuntimeTrpcClient(destination.projectId).project.generateBranchName.mutate({
					prompt: editor.newTaskPrompt.trim(),
				});
				if (scope !== generation.current) return;
				if (!result.ok || !result.branchName) throw new Error();
				const branchName = slugifyBranchName(result.branchName);
				setDraft((previous) => ({ ...previous, branchName }));
			} catch {
				notifyError("Could not generate branch name.");
			} finally {
				setGenerating(false);
			}
		},
		branchRef,
		branchOptions: createTaskBranchOptions,
		groupBranchesByFolder: config?.groupBranchesByFolder ?? false,
		onBranchRefChange: (value) => setDraft((previous) => ({ ...previous, branchRef: value })),
		defaultBaseRef: config?.defaultBaseRef,
		async onSetDefaultBaseRef(value) {
			if (!destination) return;
			try {
				const scope = generation.current;
				await saveRuntimeConfig(destination.projectId, { defaultBaseRef: value ?? "" });
				if (scope === generation.current) await query.refetch();
			} catch {
				notifyError("Could not update the default base ref.");
			}
		},
	} satisfies Partial<DialogProps>;
}
