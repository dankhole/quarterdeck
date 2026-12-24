import type { RuntimeAppRouter } from "@runtime-trpc";
import { isTRPCClientError } from "@trpc/client";
import { observeCreateAndStartActivity, type StartingActivityObservation } from "@/hooks/inbox/starting-activity-store";
import { applyProjectBoardCommands, fetchProjectState, ProjectStateConflictError } from "@/runtime/project-state-query";
import { getRuntimeTrpcClient } from "@/runtime/trpc-client";
import type {
	RuntimeAgentId,
	RuntimeProjectBoardCommand,
	RuntimeProjectBoardCommandBatchEnvelope,
	RuntimeProjectStateResponse,
	RuntimeTaskLifecycleCommand,
	RuntimeTaskLifecycleResult,
} from "@/runtime/types";
import { findCardSelection } from "@/state/board-state";
import type { BoardCard, TaskImage } from "@/types";
import { createRandomId } from "@/utils/random-id";
import { createTaskOnBoard, createTasksOnBoard, taskCommandInput } from "./task-editor-drafts";
import { createTaskLifecycleOperationId } from "./task-lifecycle-operations";

type CreateAndStartCommand = Extract<RuntimeTaskLifecycleCommand, { kind: "create_and_start" }>;
type CreateTaskCommand = Extract<RuntimeProjectBoardCommand, { kind: "create_task" }>;
type TaskIdentity = Pick<CreateAndStartCommand["task"], "taskId" | "createdAt">;
type CreateTaskBatch = Omit<RuntimeProjectBoardCommandBatchEnvelope, "commands"> & { commands: CreateTaskCommand[] };

interface BackgroundTaskCreationInput {
	projectId: string;
	state: RuntimeProjectStateResponse;
	prompts: readonly string[];
	images: readonly TaskImage[];
	agentId: RuntimeAgentId;
	codexOptions?: BoardCard["codexOptions"];
	piOptions?: BoardCard["piOptions"];
	claudeOptions?: BoardCard["claudeOptions"];
	branchRef: string;
	defaultBranchRef: string;
	useWorktree: boolean;
	branchName: string;
	createFeatureBranch: boolean;
	start: boolean;
}

export type PreparedBackgroundTaskCreation = { readonly projectId: string } & (
	| { readonly kind: "save"; readonly envelope: CreateTaskBatch }
	| { readonly kind: "start"; readonly command: CreateAndStartCommand }
);

interface BackgroundTaskCreationResult {
	taskIds: string[];
	warning?: string;
}

interface BackgroundTaskCreationOptions {
	/** Notified only when this submission verifies an accepted but still pending Start. */
	onAccepted?: () => void;
}

/** Keep the prepared request on this error; a new draft would use a new identity. */
export class BackgroundTaskCreationUnconfirmedError extends Error {
	constructor(message: string, options?: ErrorOptions) {
		super(message, options);
		this.name = "BackgroundTaskCreationUnconfirmedError";
	}
}

/** Capture the destination revision, task identities, and command once, after flushing that project's queue. */
export function prepareBackgroundTaskCreation({
	projectId,
	state,
	prompts,
	images,
	start,
	...draft
}: BackgroundTaskCreationInput): PreparedBackgroundTaskCreation {
	if (!projectId || projectId !== projectId.trim() || state.availability?.status === "unavailable") {
		throw new Error("The destination project is not available. Choose an available project and try again.");
	}
	if (!Number.isSafeInteger(state.revision) || state.revision < 0) {
		throw new Error("The destination project is still loading. Try again when its board is ready.");
	}
	if (start && prompts.length !== 1) throw new Error("Create and Start requires a single task.");

	const options = { ...draft, board: state.board, images: [...images] };
	const tasks =
		prompts.length === 1
			? [createTaskOnBoard({ ...options, prompt: prompts[0] ?? "" }).createdTask].filter((task) => task !== null)
			: createTasksOnBoard({ ...options, prompts: [...prompts] }).createdTasks;
	const [first] = tasks;
	if (!first) throw new Error("Enter a task prompt and choose a base branch if using a worktree.");

	if (start) {
		return {
			kind: "start",
			projectId,
			command: {
				kind: "create_and_start",
				operationId: createTaskLifecycleOperationId("create_and_start"),
				expectedRevision: state.revision,
				startedAt: first.createdAt,
				task: taskCommandInput(first),
			},
		};
	}
	return {
		kind: "save",
		projectId,
		envelope: {
			commandId: createRandomId("browser"),
			expectedRevision: state.revision,
			commands: tasks.map((task) => ({ ...taskCommandInput(task), kind: "create_task", columnId: "review" })),
		},
	};
}

function findExactTaskColumn(state: RuntimeProjectStateResponse, task: TaskIdentity) {
	const selection = findCardSelection(state.board, task.taskId);
	return selection?.card.createdAt === task.createdAt ? selection.column.id : null;
}

function isRequestRejected(error: unknown): boolean {
	const code = isTRPCClientError<RuntimeAppRouter>(error) ? error.data?.code : undefined;
	return (
		code === "BAD_REQUEST" ||
		code === "UNAUTHORIZED" ||
		code === "FORBIDDEN" ||
		code === "NOT_FOUND" ||
		code === "PRECONDITION_FAILED"
	);
}

async function saveTasks(
	{ projectId, envelope }: Extract<PreparedBackgroundTaskCreation, { kind: "save" }>,
	retrying: boolean,
): Promise<BackgroundTaskCreationResult> {
	const tasks = envelope.commands;
	const result = { taskIds: tasks.map((task) => task.taskId) };
	const allTasksExist = (state: RuntimeProjectStateResponse) =>
		tasks.every((task) => findExactTaskColumn(state, task) !== null);
	let cause: unknown;
	for (let attempt = 0; attempt < 2; attempt++) {
		try {
			const saved = await applyProjectBoardCommands(projectId, envelope);
			if (saved.acceptedChange || allTasksExist(saved.state)) return result;
			break;
		} catch (error) {
			cause = error;
			if (error instanceof ProjectStateConflictError || isRequestRejected(error)) {
				if (!retrying && attempt === 0) {
					if (error instanceof ProjectStateConflictError) {
						throw new Error("The destination board changed before saving. Try again using its latest state.", {
							cause: error,
						});
					}
					throw error;
				}
				break;
			}
		}
	}

	// There is no board receipt query. If both responses were lost, an exact match
	// in the destination board confirms the save without authorizing another command.
	const current = await fetchProjectState(projectId).catch(() => null);
	if (current && allTasksExist(current)) return result;
	throw new BackgroundTaskCreationUnconfirmedError(
		"Quarterdeck could not confirm the save. Retry this submission or check the destination project before creating the task again.",
		{ cause },
	);
}

function readStartResult(
	{ projectId, command }: Extract<PreparedBackgroundTaskCreation, { kind: "start" }>,
	result: RuntimeTaskLifecycleResult,
): BackgroundTaskCreationResult {
	const { operation } = result;
	const { taskId, createdAt } = command.task;
	if (
		operation.projectId !== projectId ||
		operation.operationId !== command.operationId ||
		operation.kind !== command.kind ||
		operation.taskId !== taskId ||
		operation.taskCreatedAt !== createdAt ||
		operation.status === "pending" ||
		operation.outcomeCode === "identity_conflict"
	) {
		throw new BackgroundTaskCreationUnconfirmedError(
			"Quarterdeck could not confirm the Start result. Retry this submission or check the destination project.",
		);
	}
	const taskIds = [taskId];
	if (result.ok) return result.warning ? { taskIds, warning: result.warning } : { taskIds };

	const column = findExactTaskColumn(result.state, command.task);
	const failure = result.error ?? "Quarterdeck could not start the agent.";
	if (column || operation.acceptedBoardRevision !== null) {
		const nextStep =
			column === "review"
				? "Open the saved task in Review in the destination project and use Start to try again."
				: "Check the task in the destination project before trying again.";
		return { taskIds, warning: `Task saved, but Start failed: ${failure} ${nextStep}` };
	}
	throw new Error(failure);
}

/** Query only while the mutation is unresolved and acceptance is unknown.
 * Each lookup loads project state, so back off and bound the advisory work. */
function watchBackgroundStartProgress(
	lookup: (signal: AbortSignal) => Promise<RuntimeTaskLifecycleResult | null>,
	activity: StartingActivityObservation,
	onAccepted?: () => void,
): () => void {
	const controller = new AbortController();
	if (activity.signal.aborted) return () => {};
	let delay = 1000;
	let timer: ReturnType<typeof setTimeout>;
	const deadline = setTimeout(stop, 60_000);
	function stop() {
		clearTimeout(timer);
		clearTimeout(deadline);
		controller.abort();
		activity.signal.removeEventListener("abort", stop);
	}
	function schedule() {
		timer = setTimeout(async () => {
			const result = await lookup(controller.signal).catch(() => null);
			if (controller.signal.aborted) return;
			if (activity.observe(result)) {
				// The first positive observation can also mean terminal or retired.
				// Only a still-live pending observation proves early acceptance here.
				const accepted = result?.operation.status === "pending" && !activity.signal.aborted;
				stop();
				if (accepted) onAccepted?.();
				return;
			}
			delay = Math.min(delay * 2, 8000);
			schedule();
		}, delay);
	}
	activity.signal.addEventListener("abort", stop, { once: true });
	schedule();
	return stop;
}

async function startTask(
	prepared: Extract<PreparedBackgroundTaskCreation, { kind: "start" }>,
	retrying: boolean,
	options?: BackgroundTaskCreationOptions,
): Promise<BackgroundTaskCreationResult> {
	const { projectId, command } = prepared;
	const { executeTaskLifecycle, getTaskLifecycleOperation } = getRuntimeTrpcClient(projectId).runtime;
	const lookup = () => getTaskLifecycleOperation.query({ operationId: command.operationId });
	const unconfirmed = (cause: unknown) =>
		new BackgroundTaskCreationUnconfirmedError(
			"Quarterdeck could not confirm whether the task was created or started. Retry this submission or check the destination project.",
			{ cause },
		);

	if (retrying) {
		// On a later click, the bounded operation receipt might already be gone. Do
		// not let a missing receipt plus an advanced board authorize a new launch.
		const existing = await lookup().catch((error: unknown) => {
			throw unconfirmed(error);
		});
		if (existing) return readStartResult(prepared, existing);
		const current = await fetchProjectState(projectId).catch((error: unknown) => {
			throw unconfirmed(error);
		});
		if (findExactTaskColumn(current, command.task)) {
			return {
				taskIds: [command.task.taskId],
				warning:
					"Task saved, but Quarterdeck could not confirm Start. Open the task in the destination project and check its status before starting it again.",
			};
		}
		if (current.revision !== command.expectedRevision) throw unconfirmed(undefined);
	}

	const activity = observeCreateAndStartActivity(projectId, command);
	const stopWatching = watchBackgroundStartProgress(
		(signal) => getTaskLifecycleOperation.query({ operationId: command.operationId }, { signal }),
		activity,
		options?.onAccepted,
	);
	let confirmedResult: RuntimeTaskLifecycleResult | undefined;
	try {
		let result: RuntimeTaskLifecycleResult | null;
		try {
			result = await executeTaskLifecycle.mutate(command);
		} catch (error) {
			if (!retrying && isRequestRejected(error)) throw error;
			try {
				result = await executeTaskLifecycle.mutate(command);
			} catch (retryError) {
				stopWatching();
				result = await lookup().catch(() => null);
				if (!result) throw unconfirmed(retryError);
			}
		}
		const outcome = readStartResult(prepared, result);
		confirmedResult = result;
		return outcome;
	} finally {
		stopWatching();
		activity.finish(confirmedResult);
	}
}

// Share concurrent submissions and keep their terminal result with the prepared
// intent, not with the active board or dialog. A transport failure permits retry.
const submissionByIntent = new WeakMap<PreparedBackgroundTaskCreation, Promise<BackgroundTaskCreationResult> | null>();

export function submitBackgroundTaskCreation(
	prepared: PreparedBackgroundTaskCreation,
	options?: BackgroundTaskCreationOptions,
): Promise<BackgroundTaskCreationResult> {
	const existing = submissionByIntent.get(prepared);
	if (existing) return existing;
	const retrying = existing === null;
	const pending = (
		prepared.kind === "save" ? saveTasks(prepared, retrying) : startTask(prepared, retrying, options)
	).catch((error: unknown) => {
		if (error instanceof BackgroundTaskCreationUnconfirmedError) submissionByIntent.set(prepared, null);
		throw error;
	});
	submissionByIntent.set(prepared, pending);
	return pending;
}
