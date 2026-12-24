import { type RuntimeProjectSummary, toRuntimeClaudeOptions, type WorkTaskDraft } from "@runtime-contract";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { TaskCreateDialog } from "@/components/task/task-create-dialog";
import { Button } from "@/components/ui/button";
import { Dialog, DialogBody, DialogFooter, DialogHeader } from "@/components/ui/dialog";
import { DIALOG_INPUT_CLASS } from "@/components/ui/dialog-form-styles";
import { useTaskBranchOptions } from "@/hooks/git/use-task-branch-options";
import { useWorkTaskHandoff } from "@/hooks/work/use-work-task-handoff";
import { getWorkTaskAttempt, startWorkTaskAttempt } from "@/hooks/work/work-task-attempts";
import {
	type PreparedWorkTaskHandoff,
	prepareWorkTaskHandoff,
	type WorkTaskHandoffResult,
	type WorkTaskTarget,
} from "@/hooks/work/work-task-handoff";
import { fetchProjectState } from "@/runtime/project-state-query";
import { fetchRuntimeConfig } from "@/runtime/runtime-config-query";
import { getRuntimeTrpcClient } from "@/runtime/trpc-client";
import type { RuntimeAgentId, RuntimeClaudeOptions, RuntimeCodexOptions, RuntimePiOptions } from "@/runtime/types";
import { useTrpcQuery } from "@/runtime/use-trpc-query";
import type { TaskImage } from "@/types";
import { resolveTaskAgentFallbackId } from "@/utils/task-agent-display";

type Projects = readonly RuntimeProjectSummary[];
type TargetDraft = WorkTaskDraft & { projectId: string };
type TaskProject = Awaited<ReturnType<typeof loadTaskProject>>;

function availableProjects(projects: Projects) {
	return projects.filter((project) => project.availability?.status !== "unavailable");
}

function ProjectSelect({
	projects,
	projectId,
	onChange,
}: {
	projects: Projects;
	projectId: string;
	onChange: (value: string) => void;
}) {
	return (
		<label className="block space-y-1 text-sm">
			Project
			<select className={DIALOG_INPUT_CLASS} value={projectId} onChange={(event) => onChange(event.target.value)}>
				<option value="">Choose a project</option>
				{availableProjects(projects).map((project) => (
					<option key={project.id} value={project.id}>
						{project.displayName ?? project.name}
					</option>
				))}
			</select>
		</label>
	);
}

async function loadTaskProject(projectId: string) {
	const [state, config] = await Promise.all([fetchProjectState(projectId), fetchRuntimeConfig(projectId)]);
	if (state.availability?.status === "unavailable") throw new Error("That project folder is unavailable.");
	const refs = state.git.folderOnly ? null : await getRuntimeTrpcClient(projectId).project.getGitRefs.query(null);
	const git = refs?.ok
		? {
				...state.git,
				currentBranch: refs.refs.find((ref) => ref.type === "branch" && ref.isHead)?.name ?? null,
				branches: refs.refs.filter((ref) => ref.type === "branch" || ref.type === "remote").map(({ name }) => name),
			}
		: state.git;
	return { state, config, git };
}

export function WorkStartTaskDialog({
	draft,
	projects,
	currentProjectId,
	isPullRequest,
	paused,
	onOpenProfileSettings,
	onSelectProject,
	onClose,
	onCreated,
}: {
	draft: WorkTaskDraft;
	projects: Projects;
	isPullRequest: boolean;
	paused: boolean;
	onOpenProfileSettings: () => void;
	currentProjectId: string | null;
	onSelectProject: (projectId: string) => void;
	onClose: () => void;
	onCreated: (result: WorkTaskHandoffResult) => void;
}) {
	const priorAttempt = getWorkTaskAttempt(draft.itemId);
	const requireFallback = (isPullRequest || !!draft.fetchRequired) && !draft.baseRef;
	const eligibleProjects = requireFallback ? projects.filter(({ folderOnly }) => !folderOnly) : projects;
	const routedId =
		priorAttempt?.pending.projectId ??
		availableProjects(eligibleProjects).find(({ id }) => id === draft.projectId)?.id;
	const [choice, setChoice] = useState("");
	const [confirmedId, setConfirmedId] = useState(routedId ?? "");
	const switched = useRef<string | null>(null);
	useEffect(() => {
		if (confirmedId && confirmedId !== currentProjectId && switched.current !== confirmedId) {
			switched.current = confirmedId;
			onSelectProject(confirmedId);
		}
	}, [confirmedId, currentProjectId, onSelectProject]);
	const queryFn = useCallback(
		async () => ({ id: confirmedId, ...(await loadTaskProject(confirmedId)) }),
		[confirmedId],
	);
	const project = useTrpcQuery({ enabled: !!confirmedId, queryFn });
	if (!confirmedId)
		return (
			<Dialog
				open
				onOpenChange={(open) => {
					if (!open) onClose();
				}}
			>
				<DialogHeader title="Choose a project" />
				<DialogBody className="space-y-3">
					<p className="text-sm text-text-secondary">{draft.projectNote ?? "Choose where to create the task."}</p>
					{availableProjects(eligibleProjects).length > 0 ? (
						<ProjectSelect projects={eligibleProjects} projectId={choice} onChange={setChoice} />
					) : (
						<p className="text-sm text-text-secondary">
							{requireFallback
								? `Add or locate a Git project to choose a base branch for this ${isPullRequest ? "pull request" : "work item"}.`
								: "Add or locate a Quarterdeck project before starting a task."}
						</p>
					)}
				</DialogBody>
				<DialogFooter>
					<Button size="dialog" onClick={onClose}>
						Cancel
					</Button>
					<Button size="dialog" variant="primary" disabled={!choice} onClick={() => setConfirmedId(choice)}>
						Review task
					</Button>
				</DialogFooter>
			</Dialog>
		);
	if (!project.data || project.data.id !== confirmedId || currentProjectId !== confirmedId)
		return (
			<Dialog
				open
				onOpenChange={(open) => {
					if (!open) onClose();
				}}
			>
				<DialogHeader title="Prepare task" />
				<DialogBody>
					<p className="text-sm text-text-secondary">
						{project.isError
							? "Could not prepare that project. Try another project or retry."
							: currentProjectId !== confirmedId
								? "Switching to the task's project…"
								: "Loading the selected project's branches and agent settings."}
					</p>
				</DialogBody>
				<DialogFooter>
					<Button size="dialog" onClick={onClose}>
						Cancel
					</Button>
					{project.isError && (
						<>
							<Button size="dialog" onClick={() => setConfirmedId("")}>
								Choose another project
							</Button>
							<Button
								size="dialog"
								onClick={() => {
									void project.refetch();
								}}
							>
								Retry
							</Button>
						</>
					)}
				</DialogFooter>
			</Dialog>
		);
	return (
		<WorkTaskEditor
			key={confirmedId}
			isPullRequest={isPullRequest}
			requireFallback={requireFallback}
			draft={{
				...draft,
				projectId: confirmedId,
				// The runtime owns preparing remote refs. Keep its exact base ref in the prefill.
				openEditor:
					draft.openEditor ||
					!routedId ||
					requireFallback ||
					(draft.containsUntrustedContent !== false && draft.startAgent),
			}}
			project={project.data}
			paused={paused}
			onOpenProfileSettings={onOpenProfileSettings}
			onClose={onClose}
			onCreated={onCreated}
		/>
	);
}

function WorkTaskEditor({
	draft,
	project,
	isPullRequest,
	requireFallback,
	paused,
	onOpenProfileSettings,
	onClose,
	onCreated,
}: {
	draft: TargetDraft;
	project: TaskProject;
	isPullRequest: boolean;
	requireFallback: boolean;
	paused: boolean;
	onOpenProfileSettings: () => void;
	onClose: () => void;
	onCreated: (result: WorkTaskHandoffResult) => void;
}) {
	const { state, config, git } = project;
	const handoff = useWorkTaskHandoff();
	const { createTaskBranchOptions, defaultTaskBranchRef } = useTaskBranchOptions({
		projectGit: git,
		configDefaultBaseRef: config.defaultBaseRef,
	});
	const folderOnly = git.folderOnly ?? false;
	const requireExplicitBaseRef = requireFallback && !folderOnly;
	const [prompt, setPrompt] = useState(draft.prompt);
	const [images, setImages] = useState<TaskImage[]>([]);
	const [agentId, setAgentId] = useState<RuntimeAgentId>(draft.agent?.agentId ?? resolveTaskAgentFallbackId(config));
	const [claudeOptions, setClaudeOptions] = useState<RuntimeClaudeOptions | undefined>(() =>
		toRuntimeClaudeOptions(draft.agent?.claudeOptions),
	);
	const [codexOptions, setCodexOptions] = useState<RuntimeCodexOptions | undefined>(draft.agent?.codexOptions);
	const [piOptions, setPiOptions] = useState<RuntimePiOptions | undefined>(draft.agent?.piOptions);
	const [branchRef, setBranchRef] = useState(draft.baseRef ?? (requireExplicitBaseRef ? "" : defaultTaskBranchRef));
	const [useWorktree, setUseWorktree] = useState(draft.useWorktree && !folderOnly);
	const [createBranch, setCreateBranch] = useState(!!draft.branch && useWorktree);
	const [branchName, setBranchName] = useState(draft.branch ?? "");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(() =>
		getWorkTaskAttempt(draft.itemId)
			? "A previous task save has not been confirmed. Retry the same save to finish it without creating another task."
			: null,
	);
	const [forceEditor, setForceEditor] = useState(false);
	const inFlight = useRef(false);
	const attempted = useRef(false);
	const pausedRef = useRef(paused);
	useLayoutEffect(() => {
		pausedRef.current = paused;
	}, [paused]);
	const draftBaseRef = draft.baseRef;
	const branchOptions =
		draftBaseRef && (isPullRequest || !createTaskBranchOptions.some(({ value }) => value === draftBaseRef))
			? [
					{
						value: draftBaseRef,
						label:
							isPullRequest && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(draftBaseRef)
								? `PR head ${draftBaseRef.slice(0, 7)}`
								: draftBaseRef,
					},
					...createTaskBranchOptions.filter(({ value }) => value !== draftBaseRef),
				]
			: createTaskBranchOptions;
	const sendPrepared = (pending: PreparedWorkTaskHandoff, keepOpen: boolean) => {
		if (pausedRef.current || inFlight.current) return;
		inFlight.current = true;
		setBusy(true);
		setError(null);
		void startWorkTaskAttempt(pending, keepOpen, handoff)
			.then((result) => {
				onCreated(result);
				if (!keepOpen || result.warnings.length > 0) onClose();
				else {
					setPrompt("");
					setImages([]);
				}
			})
			.catch((cause: unknown) => {
				setError(cause instanceof Error ? cause.message : "Could not confirm the task save.");
			})
			.finally(() => {
				inFlight.current = false;
				setBusy(false);
			});
	};
	const submit = (start: boolean, prompts: string[], keepOpen = false, sourceContentReviewed = false) => {
		if (pausedRef.current || inFlight.current || getWorkTaskAttempt(draft.itemId)) return;
		if (requireExplicitBaseRef && !branchRef) return;
		try {
			const pending = prepareWorkTaskHandoff(
				{
					draft: {
						...draft,
						prompt,
						baseRef: branchRef || null,
						branch: createBranch ? branchName : null,
						useWorktree,
						startAgent: start,
						agent:
							agentId === "claude" || agentId === "codex" || agentId === "pi"
								? { agentId, claudeOptions, codexOptions, piOptions }
								: null,
					},
					agentId,
					defaultBranchRef: requireExplicitBaseRef ? "" : defaultTaskBranchRef,
					images,
					prompts,
					sourceContentReviewed,
				},
				state,
			);
			sendPrepared(pending, keepOpen);
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : "Could not prepare the task.");
		}
	};
	useEffect(() => {
		if (draft.openEditor || attempted.current || forceEditor || error) return;
		attempted.current = true;
		// A pause that interrupts a template's automatic save turns it into a draft.
		// Resuming must not submit or launch it without a fresh user action.
		if (paused) setForceEditor(true);
		else submit(draft.startAgent, [prompt]);
	});
	// Keep the task editor mounted behind errors so draft text and local inputs survive.
	return (
		<>
			<TaskCreateDialog
				open={(draft.openEditor || forceEditor) && !busy && !error}
				onOpenChange={(open) => {
					if (!open && !inFlight.current) onClose();
				}}
				prompt={prompt}
				onPromptChange={setPrompt}
				images={images}
				onImagesChange={setImages}
				agentId={agentId}
				onAgentIdChange={setAgentId}
				agentOptions={config.agents}
				claudeOptions={claudeOptions}
				onClaudeOptionsChange={setClaudeOptions}
				codexOptions={codexOptions}
				onCodexOptionsChange={setCodexOptions}
				piOptions={piOptions}
				onPiOptionsChange={setPiOptions}
				onCreate={(options) => {
					submit(false, [prompt], options?.keepDialogOpen);
					return null;
				}}
				onCreateAndStart={(options) => {
					submit(true, [prompt], options?.keepDialogOpen, true);
					return null;
				}}
				onCreateMultiple={(prompts, options) => {
					submit(false, prompts, options?.keepDialogOpen);
					return [];
				}}
				folderOnly={folderOnly}
				useWorktree={useWorktree}
				onUseWorktreeChange={setUseWorktree}
				createFeatureBranch={useWorktree && createBranch}
				onCreateFeatureBranchChange={setCreateBranch}
				branchName={branchName}
				onBranchNameEdit={setBranchName}
				onGenerateBranchName={() => {}}
				isGeneratingBranchName={false}
				isLlmGenerationDisabled
				projectId={draft.projectId}
				currentBranch={git.currentBranch}
				branchRef={branchRef}
				branchOptions={branchOptions}
				onBranchRefChange={setBranchRef}
				defaultBaseRef={requireExplicitBaseRef ? undefined : defaultTaskBranchRef}
				baseRefWarning={
					requireFallback
						? (draft.baseRefNote ??
							"Quarterdeck could not prepare the pull request’s exact commit. Verify that the branch you select contains the changes you want.")
						: undefined
				}
				requireExplicitBaseRef={requireExplicitBaseRef}
			/>
			{(busy || error) && !paused && (
				<Dialog open onOpenChange={() => {}}>
					<DialogHeader title={error ? "Task could not be confirmed" : "Creating task"} />
					<DialogBody>
						<p className="text-sm text-text-secondary">
							{error ?? "Saving the task and linking it to the work item."}
						</p>
					</DialogBody>
					{error && (
						<DialogFooter>
							<Button size="dialog" onClick={onClose}>
								Close
							</Button>
							<Button
								size="dialog"
								onClick={() => {
									const attempt = getWorkTaskAttempt(draft.itemId);
									if (attempt) sendPrepared(attempt.pending, attempt.keepOpen);
									else {
										setError(null);
										setForceEditor(true);
									}
								}}
							>
								{getWorkTaskAttempt(draft.itemId) ? "Retry same task save" : "Return to draft"}
							</Button>
						</DialogFooter>
					)}
				</Dialog>
			)}
			{paused && (
				// Leave the editor mounted and open behind this modal. Closing it would
				// reset its split-task drafts; the submit guard also fences editor hotkeys.
				<Dialog open onOpenChange={() => {}}>
					<DialogHeader title="Work profile paused" />
					<DialogBody>
						<p className="text-sm text-text-secondary">
							Resume this profile in Work settings before submitting. Your task draft is still here.
						</p>
					</DialogBody>
					<DialogFooter>
						<Button size="dialog" disabled={busy} onClick={onClose}>
							Close draft
						</Button>
						<Button size="dialog" variant="primary" onClick={onOpenProfileSettings}>
							Open profile settings
						</Button>
					</DialogFooter>
				</Dialog>
			)}
		</>
	);
}

export function WorkLinkTaskDialog({
	projects,
	currentProjectId,
	onLink,
	onClose,
}: {
	projects: Projects;
	currentProjectId: string | null;
	onLink: (target: WorkTaskTarget) => Promise<unknown>;
	onClose: () => void;
}) {
	const [projectId, setProjectId] = useState(currentProjectId ?? "");
	const [taskId, setTaskId] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const queryFn = useCallback(async () => ({ projectId, state: await fetchProjectState(projectId) }), [projectId]);
	const query = useTrpcQuery({ enabled: !!projectId, queryFn });
	const tasks =
		query.data?.projectId === projectId && query.data.state.availability?.status !== "unavailable"
			? query.data.state.board.columns.flatMap((column) => (column.id === "trash" ? [] : column.cards))
			: [];
	const selected = tasks.find(({ id }) => id === taskId);
	return (
		<Dialog
			open
			onOpenChange={(open) => {
				if (!open && !busy) onClose();
			}}
		>
			<DialogHeader title="Link to task" />
			<DialogBody className="space-y-3">
				<ProjectSelect
					projects={projects}
					projectId={projectId}
					onChange={(value) => {
						setTaskId("");
						setProjectId(value);
					}}
				/>
				{projectId && (
					<label className="block space-y-1 text-sm">
						Task
						<select
							className={DIALOG_INPUT_CLASS}
							value={taskId}
							onChange={(event) => setTaskId(event.target.value)}
						>
							<option value="">
								{query.isLoading ? "Loading tasks…" : tasks.length ? "Choose a task" : "No available tasks"}
							</option>
							{tasks.map((task) => (
								<option value={task.id} key={task.id}>
									{task.title || task.prompt.split("\n")[0] || "Untitled task"}
								</option>
							))}
						</select>
					</label>
				)}
				{(query.isError || error) && (
					<p role="alert" className="text-sm text-readable-status-orange">
						{error ?? "Could not load tasks for that project."}
					</p>
				)}
			</DialogBody>
			<DialogFooter>
				<Button size="dialog" disabled={busy} onClick={onClose}>
					Cancel
				</Button>
				<Button
					size="dialog"
					variant="primary"
					disabled={busy || !selected}
					onClick={() => {
						if (!selected) return;
						setBusy(true);
						void onLink({ projectId, taskId: selected.id, taskCreatedAt: selected.createdAt })
							.then(onClose)
							.catch((cause: unknown) =>
								setError(cause instanceof Error ? cause.message : "Could not link the task."),
							)
							.finally(() => setBusy(false));
					}}
				>
					Link task
				</Button>
			</DialogFooter>
		</Dialog>
	);
}
