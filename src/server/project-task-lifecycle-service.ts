import type {
	RuntimeBoardCard,
	RuntimeClearTrashRequest,
	RuntimeClearTrashResult,
	RuntimeProjectStateResponse,
	RuntimeTaskLifecycleCommand,
	RuntimeTaskLifecycleOperation,
	RuntimeTaskLifecycleOutcomeCode,
	RuntimeTaskLifecycleResult,
	RuntimeTaskSessionStartRequest,
	RuntimeTaskSessionStartResponse,
	RuntimeTaskSessionSummary,
	RuntimeWorktreeDeleteResponse,
} from "../core";
import {
	areFileSystemPathsEqual,
	createTaggedLogger,
	findCardInBoard,
	getRuntimeDetailTerminalTaskId,
	getTaskColumnId,
	isRuntimeManualTerminalTaskId,
	runtimeClearTrashRequestSchema,
	runtimeTaskLifecycleCommandSchema,
} from "../core";
import { sessionSummaryMatchesTask } from "../core/api/task-indicators";
import { hasTaskSessionEvidence } from "../core/task-session-capabilities";
import type { RuntimeDiagnostics } from "../diagnostics";
import {
	type ApplyProjectBoardMutationResult,
	fingerprintTaskLifecycleCommand,
	loadProjectState,
	type PersistedTaskLifecycleOperation,
	ProjectBoardCommandIdentityConflictError,
	type ProjectBoardCommandScope,
	type ProjectBoardCommandService,
	ProjectStateConflictError,
	ProjectTaskLifecycleBusyError,
	ProjectTaskLifecycleIdentityConflictError,
	ProjectTaskLifecycleOperationStore,
} from "../state";
import {
	getLifecycleBoardStepCommandId as getStepCommandId,
	type LifecycleBoardStep,
} from "../state/project-board-command-service";
import { loadTaskImagesForLaunch, TaskImageUnavailableError } from "../state/task-image-store";
import { hasFailedStoredResume, isResumeFailureSummary } from "../terminal/resume-failure";
import type { StopTaskSessionResult } from "../terminal/session-manager-types";
import {
	archiveTaskWorktreeForTrash,
	ensureTaskWorktreeIfDoesntExist,
	pathExists,
	purgeTaskWorkspaceForDelete,
} from "../workdir";
import type { TaskWorktreeRestoreResponse } from "../workdir/task-worktree-lifecycle";
import { completeTaskWorktreeTrashRestore } from "../workdir/task-worktree-trash-branch";

import { clearTrashTasks } from "./clear-trash";
import type { ExactTaskResumeTarget } from "./task-session-start-service";

type BoardCommandService = Pick<ProjectBoardCommandService, "executeLifecycleStep" | "replayLifecycleStep">;

export interface ProjectTaskLifecycleServiceDependencies {
	boardCommands: BoardCommandService;
	startTaskSession: (
		scope: ProjectBoardCommandScope,
		input: RuntimeTaskSessionStartRequest,
		taskCreatedAt: number,
		acceptedCard: RuntimeBoardCard,
		exactResumeTarget?: ExactTaskResumeTarget,
	) => Promise<RuntimeTaskSessionStartResponse>;
	hasTaskExecutionOwnership?: (scope: ProjectBoardCommandScope, taskId: string) => Promise<boolean>;
	/** Serialize workspace preparation and process handoff in one task resource reservation. */
	runTaskStartOperation?: <T>(
		scope: ProjectBoardCommandScope,
		task: RuntimeBoardCard,
		resumeConversation: boolean,
		operation: () => Promise<T>,
	) => Promise<T>;
	stopTaskSession?: (
		scope: ProjectBoardCommandScope,
		taskId: string,
		sessionInstanceId?: string | null,
	) => Promise<StopTaskSessionResult>;
	restartStructuredTaskSession?: (
		scope: ProjectBoardCommandScope,
		task: RuntimeBoardCard,
		operationId: string,
		expectedSessionInstanceId?: string | null,
	) => Promise<RuntimeTaskSessionStartResponse | null>;
	stopTaskWorkspaceTerminals?: (scope: ProjectBoardCommandScope, taskId: string) => Promise<StopTaskSessionResult>;
	onTaskDeleted?: (scope: ProjectBoardCommandScope, taskId: string, taskCreatedAt: number) => Promise<void>;
	getTaskSessionSummary?: (
		scope: ProjectBoardCommandScope,
		taskId: string,
	) => Promise<RuntimeTaskSessionSummary | null> | RuntimeTaskSessionSummary | null;
	ensureTaskWorktree?: (options: {
		cwd: string;
		taskId: string;
		baseRef: string;
		branch?: string | null;
		existingPath?: string;
		retrySetup?: boolean;
		/** Server-validated legacy Trash restore whose persisted workspace path was cleared. */
		restoreFromTrash?: boolean;
		reattachFromTrash?: boolean;
		restoreOnly?: { previouslyHadWorkspace: boolean };
		onSetupProgress?: (phase: "running" | "succeeded" | "failed") => Promise<void>;
	}) => Promise<TaskWorktreeRestoreResponse>;
	archiveTaskWorktree?: typeof archiveTaskWorktreeForTrash;
	completeTaskWorktreeRestore?: typeof completeTaskWorktreeTrashRestore;
	runStoppedTaskWorktreeOperation?: <T>(
		scope: ProjectBoardCommandScope,
		taskId: string,
		operation: () => Promise<T>,
	) => Promise<T>;
	purgeTaskWorkspace?: (options: {
		existingPath?: string;
		folderOnly?: boolean;
		repoPath: string;
		taskId: string;
		operationId?: string;
	}) => Promise<RuntimeWorktreeDeleteResponse>;
	loadState?: (scope: ProjectBoardCommandScope) => Promise<RuntimeProjectStateResponse>;
	operationStore?: ProjectTaskLifecycleOperationStore;
	diagnostics?: Pick<RuntimeDiagnostics, "recordEvent">;
}

/** Per-step timings for permanent deletion, so a slow Clear Trash shows where its time went. */
interface DeleteStepDurations {
	stopMs?: number;
	purgeMs?: number;
	boardMs?: number;
}

interface InFlightOperation {
	fingerprint: string;
	promise: Promise<RuntimeTaskLifecycleResult>;
}

const log = createTaggedLogger("task-lifecycle");
const MAX_SEMANTIC_REBASE_RETRIES = 4;

function toErrorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function isBoardRejection(error: unknown): boolean {
	return (
		error instanceof ProjectStateConflictError ||
		error instanceof ProjectBoardCommandIdentityConflictError ||
		error instanceof TaskImageUnavailableError
	);
}

/** Missing evidence is not a failed transition. Preserve the pending operation for same-ID or startup recovery. */
class LifecycleStateUnavailableError extends Error {}

async function requireLifecycleState<T>(access: () => Promise<T> | T): Promise<T> {
	try {
		return await access();
	} catch (error) {
		if (error instanceof ProjectBoardCommandIdentityConflictError) throw error;
		throw new LifecycleStateUnavailableError(`Could not confirm task lifecycle state: ${toErrorMessage(error)}`, {
			cause: error,
		});
	}
}

function withSessionSummary(
	state: RuntimeProjectStateResponse,
	summary: RuntimeTaskSessionSummary,
): RuntimeProjectStateResponse {
	return {
		...state,
		sessions: { ...state.sessions, [summary.taskId]: summary },
	};
}

function getTaskIdentity(command: RuntimeTaskLifecycleCommand): { taskId: string; taskCreatedAt: number } {
	return command.kind === "create_and_start"
		? { taskId: command.task.taskId, taskCreatedAt: command.task.createdAt }
		: { taskId: command.taskId, taskCreatedAt: command.taskCreatedAt };
}

function isTaskIdentityCurrent(
	card: RuntimeBoardCard | null,
	taskId: string,
	taskCreatedAt: number,
): card is RuntimeBoardCard {
	return card?.id === taskId && card.createdAt === taskCreatedAt;
}

interface SessionObservation {
	sessionInstanceId: string | null;
	startedAt: number | null;
}

function observeSession(summary: RuntimeTaskSessionSummary | null): SessionObservation {
	return { sessionInstanceId: summary?.sessionInstanceId ?? null, startedAt: summary?.startedAt ?? null };
}

function matchesOperationSession(
	operation: PersistedTaskLifecycleOperation,
	summary: RuntimeTaskSessionSummary | null,
	expected?: SessionObservation,
): boolean {
	const task = { id: operation.taskId, createdAt: operation.taskCreatedAt };
	if (summary && !sessionSummaryMatchesTask(task, summary)) return false;
	const current = observeSession(summary);
	if (current.startedAt !== null && current.startedAt > operation.requestedAt) return false;
	return (
		!expected ||
		(current.sessionInstanceId === expected.sessionInstanceId && current.startedAt === expected.startedAt)
	);
}

function isSuccessfulLaunch(
	summary: RuntimeTaskSessionSummary | null | undefined,
	operationId: string,
): summary is RuntimeTaskSessionSummary {
	return summary?.launchOperationId === operationId && summary.startedAt != null;
}

function toPublicOperation(operation: PersistedTaskLifecycleOperation): RuntimeTaskLifecycleOperation {
	const {
		fingerprint: _fingerprint,
		command: _command,
		attempt: _attempt,
		warning: _warning,
		error: _error,
		...publicOperation
	} = operation;
	return publicOperation;
}

function outcomeIsSuccess(outcome: RuntimeTaskLifecycleOutcomeCode | null): boolean {
	return outcome === "completed" || outcome === "completed_with_warning" || outcome === "already_applied";
}

function createSyntheticOperation(
	scope: ProjectBoardCommandScope,
	command: RuntimeTaskLifecycleCommand,
	outcomeCode: "busy" | "identity_conflict",
): RuntimeTaskLifecycleOperation {
	const identity = getTaskIdentity(command);
	const now = Date.now();
	return {
		operationId: command.operationId,
		projectId: scope.projectId,
		taskId: identity.taskId,
		taskCreatedAt: identity.taskCreatedAt,
		kind: command.kind,
		status: "failed",
		phase: "finished",
		sourceColumnId: command.kind === "trash" ? command.sourceColumnId : null,
		targetColumnId: null,
		acceptedBoardRevision: null,
		launchOperationId: null,
		outcomeCode,
		requestedAt: now,
		updatedAt: now,
		completedAt: now,
	};
}

/** Server-owned coordinator for durable task intent and process/worktree effects. */
export class ProjectTaskLifecycleService {
	private readonly operationStore: ProjectTaskLifecycleOperationStore;
	private readonly inFlightByKey = new Map<string, InFlightOperation>();

	constructor(private readonly dependencies: ProjectTaskLifecycleServiceDependencies) {
		this.operationStore = dependencies.operationStore ?? new ProjectTaskLifecycleOperationStore();
	}

	async execute(
		scope: ProjectBoardCommandScope,
		commandInput: RuntimeTaskLifecycleCommand,
	): Promise<RuntimeTaskLifecycleResult> {
		const command = runtimeTaskLifecycleCommandSchema.parse(commandInput);
		const key = JSON.stringify([scope.projectId, command.operationId]);
		const fingerprint = fingerprintTaskLifecycleCommand(command);
		const inFlight = this.inFlightByKey.get(key);
		if (inFlight) {
			if (inFlight.fingerprint !== fingerprint) {
				return await this.syntheticFailure(scope, command, "identity_conflict", "Operation ID was reused.");
			}
			return await inFlight.promise;
		}

		const promise = this.executeOnce(scope, command);
		this.inFlightByKey.set(key, { fingerprint, promise });
		try {
			return await promise;
		} finally {
			if (this.inFlightByKey.get(key)?.promise === promise) {
				this.inFlightByKey.delete(key);
			}
		}
	}

	async clearTrash(
		scope: ProjectBoardCommandScope,
		input: RuntimeClearTrashRequest,
	): Promise<RuntimeClearTrashResult> {
		const request = runtimeClearTrashRequestSchema.parse(input);
		const results = await clearTrashTasks(scope, request, (projectScope, command) =>
			this.execute(projectScope, command),
		);
		return { projectId: scope.projectId, results, state: await this.loadState(scope) };
	}

	async getOperation(
		scope: ProjectBoardCommandScope,
		operationId: string,
	): Promise<RuntimeTaskLifecycleResult | null> {
		const operation = await this.operationStore.get(scope, operationId);
		return operation ? await this.resultFromOperation(scope, operation) : null;
	}

	async recover(scope: ProjectBoardCommandScope): Promise<void> {
		const active = await this.operationStore.listActive(scope);
		if (active.length === 0) {
			return;
		}
		log.info("recovering pending task lifecycle operations", {
			projectId: scope.projectId,
			operationCount: active.length,
		});
		for (const operation of active) {
			try {
				await this.execute(scope, operation.command);
			} catch (error) {
				log.warn("task lifecycle recovery failed", {
					projectId: scope.projectId,
					taskId: operation.taskId,
					taskCreatedAt: operation.taskCreatedAt,
					operationId: operation.operationId,
					operationKind: operation.kind,
					phase: operation.phase,
					attempt: operation.attempt + 1,
					outcome: "recovery_failed",
					error: toErrorMessage(error),
				});
			}
		}
	}

	private async executeOnce(
		scope: ProjectBoardCommandScope,
		command: RuntimeTaskLifecycleCommand,
	): Promise<RuntimeTaskLifecycleResult> {
		let begun: { operation: PersistedTaskLifecycleOperation; replayed: boolean };
		try {
			begun = await this.operationStore.begin(scope, command);
		} catch (error) {
			if (error instanceof ProjectTaskLifecycleBusyError) {
				return await this.syntheticFailure(scope, command, "busy", error.message);
			}
			if (error instanceof ProjectTaskLifecycleIdentityConflictError) {
				return await this.syntheticFailure(scope, command, "identity_conflict", error.message);
			}
			throw error;
		}
		if (begun.operation.status !== "pending") {
			return await this.resultFromOperation(scope, begun.operation);
		}

		log.info("task lifecycle operation accepted", {
			projectId: scope.projectId,
			taskId: begun.operation.taskId,
			taskCreatedAt: begun.operation.taskCreatedAt,
			operationId: begun.operation.operationId,
			operationKind: begun.operation.kind,
			phase: begun.operation.phase,
			attempt: begun.operation.attempt,
			replayed: begun.replayed,
		});

		try {
			if (isRuntimeManualTerminalTaskId(begun.operation.taskId)) {
				return await this.finish(scope, begun.operation, {
					status: "failed",
					outcomeCode: "invalid_transition",
					error: "Task ID is reserved for terminals; its lifecycle cannot be managed safely.",
				});
			}
			switch (command.kind) {
				case "create_and_start":
					return await this.executeCreateAndStart(scope, command, begun.operation);
				case "start":
					return await this.executeStart(scope, command, begun.operation);
				case "trash":
					return await this.executeTrash(scope, command, begun.operation);
				case "restore":
					return await this.executeRestore(scope, command, begun.operation);
				case "stop":
					return await this.executeStop(scope, command, begun.operation);
				case "restart":
					return await this.executeRestart(scope, command, begun.operation);
				case "delete":
					return await this.executeDelete(scope, command, begun.operation);
			}
		} catch (error) {
			if (error instanceof LifecycleStateUnavailableError) throw error;
			if (isBoardRejection(error)) {
				const outcomeCode =
					error instanceof ProjectStateConflictError
						? "revision_conflict"
						: error instanceof TaskImageUnavailableError
							? "invalid_transition"
							: "identity_conflict";
				log.warn("task lifecycle operation rejected by durable board state", {
					projectId: scope.projectId,
					taskId: begun.operation.taskId,
					taskCreatedAt: begun.operation.taskCreatedAt,
					operationId: begun.operation.operationId,
					operationKind: begun.operation.kind,
					phase: begun.operation.phase,
					attempt: begun.operation.attempt,
					outcome: outcomeCode,
					error: toErrorMessage(error),
				});
				return await this.finish(scope, begun.operation, {
					status: "failed",
					outcomeCode,
					error: toErrorMessage(error),
					state: await this.loadState(scope),
				});
			}
			log.error("task lifecycle operation failed unexpectedly", {
				projectId: scope.projectId,
				taskId: begun.operation.taskId,
				taskCreatedAt: begun.operation.taskCreatedAt,
				operationId: begun.operation.operationId,
				operationKind: begun.operation.kind,
				phase: begun.operation.phase,
				attempt: begun.operation.attempt,
				outcome: "unexpected_failure",
				error: toErrorMessage(error),
			});
			return await this.finish(scope, begun.operation, {
				status: "failed",
				outcomeCode: "internal_error",
				error: toErrorMessage(error),
			});
		}
	}

	private async executeCreateAndStart(
		scope: ProjectBoardCommandScope,
		command: Extract<RuntimeTaskLifecycleCommand, { kind: "create_and_start" }>,
		operation: PersistedTaskLifecycleOperation,
	): Promise<RuntimeTaskLifecycleResult> {
		const createResult = await this.beginBoardTransition(scope, operation, "create", {
			commandId: getStepCommandId(command.operationId, "create"),
			expectedRevision: command.expectedRevision,
			command: { ...command.task, kind: "create_task", columnId: "review" },
		});
		if (!createResult?.acceptedChange) {
			return await this.finish(scope, operation, {
				status: "failed",
				outcomeCode: "invalid_transition",
				error: createResult
					? `Task "${command.task.taskId}" already exists.`
					: "Task creation could not be confirmed.",
				state: createResult?.state,
			});
		}
		return await this.executeFreshStart(scope, operation, {
			expectedRevision: createResult.state.revision,
			updatedAt: command.startedAt,
			cols: command.cols,
			rows: command.rows,
		});
	}

	private async executeStart(
		scope: ProjectBoardCommandScope,
		command: Extract<RuntimeTaskLifecycleCommand, { kind: "start" }>,
		operation: PersistedTaskLifecycleOperation,
	): Promise<RuntimeTaskLifecycleResult> {
		return await this.executeFreshStart(scope, operation, {
			expectedRevision: command.expectedRevision,
			requireExactRevision: command.requireExactRevision,
			updatedAt: operation.requestedAt,
			cols: command.cols,
			rows: command.rows,
		});
	}

	private async executeFreshStart(
		scope: ProjectBoardCommandScope,
		operation: PersistedTaskLifecycleOperation,
		options: {
			expectedRevision: number;
			requireExactRevision?: true;
			updatedAt: number;
			cols?: number;
			rows?: number;
		},
	): Promise<RuntimeTaskLifecycleResult> {
		const { taskId, taskCreatedAt, operationId } = operation;
		const precondition = await this.validateTaskIdentity(scope, taskId, taskCreatedAt);
		if (!precondition.ok) return await this.finish(scope, operation, precondition.failure);
		const move = {
			commandId: getStepCommandId(operationId, "move"),
			expectedRevision: options.expectedRevision,
			command: {
				kind: "move_task",
				taskId,
				sourceColumnId: "review",
				targetColumnId: "in_progress",
				targetIndex: 0,
				updatedAt: options.updatedAt,
			},
		} satisfies Parameters<ProjectBoardCommandService["executeLifecycleStep"]>[1];
		const replay = operation.attempt > 1 ? await this.replayBoard(scope, move, operation, "move") : null;
		if (!replay) {
			if (operation.phase !== "requested") {
				return await this.finish(scope, operation, {
					status: "superseded",
					outcomeCode: "superseded",
					error: "The previous Start move could not be confirmed. No new session was launched.",
					state: precondition.state,
				});
			}
			const live = await requireLifecycleState(() => this.dependencies.getTaskSessionSummary?.(scope, taskId));
			const hasChat = [live, precondition.state.sessions[taskId]].some(
				(summary) =>
					summary && sessionSummaryMatchesTask(precondition.card, summary) && hasTaskSessionEvidence(summary),
			);
			if (hasChat || (await this.dependencies.hasTaskExecutionOwnership?.(scope, taskId))) {
				return await this.finish(scope, operation, {
					status: "failed",
					outcomeCode: "invalid_transition",
					error: "This task already has a chat or an active launch. Resume its chat instead of starting fresh.",
					state: precondition.state,
				});
			}
		}
		if (operation.phase === "requested") operation = await this.setPhase(scope, operation, "board_transition");
		const moveResult =
			replay ??
			(options.requireExactRevision
				? await this.executeBoard(scope, operation, "move", move)
				: await this.executeBoardWithSemanticRebase(scope, operation, "move", move));
		if (!moveResult.acceptedChange) {
			return await this.finish(scope, operation, {
				status: "failed",
				outcomeCode: "invalid_transition",
				error: "Start requires a task in Review.",
				state: moveResult.state,
			});
		}
		const card = findCardInBoard(moveResult.state.board, taskId);
		if (!isTaskIdentityCurrent(card, taskId, taskCreatedAt)) {
			return await this.finish(scope, operation, {
				status: "superseded",
				outcomeCode: "stale_task",
				error: "Task identity changed before startup.",
				state: moveResult.state,
			});
		}
		operation = await this.recordBoardAccepted(scope, operation, moveResult.state.revision);
		const existing = await this.getMatchingLaunchSummary(scope, taskId, operationId, taskCreatedAt);
		if (isSuccessfulLaunch(existing, operationId)) {
			return await this.completeWithSummary(scope, operation, moveResult.state, existing, "already_applied");
		}
		if (moveResult.replayed) {
			const compensated = await this.compensateMove(scope, operation, { from: "in_progress", to: "review" });
			return await this.finish(scope, operation, {
				status: "failed",
				outcomeCode: compensated.ok ? "superseded" : "compensation_failed",
				error: compensated.ok
					? "Task startup was interrupted before launch; the task was returned to Review."
					: "Task startup was interrupted and could not be safely compensated.",
				state: compensated.state,
			});
		}
		return await this.launchOrCompensate(scope, operation, card, moveResult.state, {
			resumeConversation: false,
			awaitReview: false,
			cols: options.cols,
			rows: options.rows,
			compensateTo: "review",
		});
	}

	private async executeTrash(
		scope: ProjectBoardCommandScope,
		command: Extract<RuntimeTaskLifecycleCommand, { kind: "trash" }>,
		operation: PersistedTaskLifecycleOperation,
	): Promise<RuntimeTaskLifecycleResult> {
		const precondition = await this.validateTaskIdentity(scope, command.taskId, command.taskCreatedAt);
		if (!precondition.ok) {
			return await this.finish(scope, operation, precondition.failure);
		}
		const moveResult = await this.beginBoardTransition(scope, operation, "move", {
			commandId: getStepCommandId(command.operationId, "move"),
			expectedRevision: command.expectedRevision,
			command: {
				kind: "move_task",
				taskId: command.taskId,
				sourceColumnId: command.sourceColumnId,
				targetColumnId: "trash",
				targetIndex: 0,
				updatedAt: operation.requestedAt,
			},
		});
		if (!moveResult?.acceptedChange) {
			return await this.finish(scope, operation, {
				status: "failed",
				outcomeCode: "invalid_transition",
				error: moveResult
					? "Task is no longer in the expected source column."
					: "The Trash move could not be confirmed.",
				state: moveResult?.state ?? precondition.state,
			});
		}
		operation = await this.recordBoardAccepted(scope, operation, moveResult.state.revision);
		operation = await this.setPhase(scope, operation, "stopping_session");
		const trashed = await this.validateTask(scope, command.taskId, command.taskCreatedAt, "trash");
		if (!trashed.ok) {
			const rollback = moveResult.replayed
				? await this.replayBoard(
						scope,
						{
							commandId: getStepCommandId(operation.operationId, "compensate"),
							expectedRevision: trashed.failure.state.revision,
							command: {
								kind: "move_task",
								taskId: command.taskId,
								sourceColumnId: "trash",
								targetColumnId: command.sourceColumnId,
								targetIndex: 0,
								updatedAt: operation.requestedAt,
							},
						},
						operation,
						"compensate",
					)
				: null;
			return await this.finish(scope, operation, {
				status: "superseded",
				outcomeCode: "superseded",
				error: rollback?.acceptedChange
					? "The accepted Trash move had already been rolled back."
					: "A newer task or column superseded the accepted Trash move.",
				state: rollback?.state ?? trashed.failure.state,
			});
		}
		const summary = await this.getCurrentSessionSummary(scope, command.taskId, trashed.state);
		if (summary && !matchesOperationSession(operation, summary)) {
			// A newer launch for this very card must remain visible. A different
			// generation authorizes neither a stop nor a board mutation.
			const rollback =
				summary.pid !== null && sessionSummaryMatchesTask(trashed.card, summary)
					? await this.compensateMove(scope, operation, { from: "trash", to: command.sourceColumnId })
					: null;
			return await this.finish(scope, operation, {
				status: "superseded",
				outcomeCode: rollback && !rollback.ok ? "compensation_failed" : "stale_task",
				error: "The current session no longer matches this Trash operation.",
				state: rollback?.state ?? trashed.state,
			});
		}
		const stopped = await this.stopTaskAndWorkspaceTerminals(
			scope,
			command.taskId,
			command.operationId,
			summary?.sessionInstanceId ?? null,
		);
		if (!this.didStop(stopped)) {
			const compensated = await this.compensateMove(scope, operation, { from: "trash", to: command.sourceColumnId });
			return await this.finish(scope, operation, {
				status: "failed",
				outcomeCode: stopped.outcome === "timed_out" ? "stop_timed_out" : "stop_failed",
				error: stopped.error,
				state: compensated.state,
			});
		}

		const warning = await this.releaseTrashedTaskBranch(scope, trashed.card, trashed.state, command.operationId);
		return await this.finish(scope, operation, {
			status: warning ? "completed_with_warning" : "completed",
			outcomeCode: warning ? "completed_with_warning" : "completed",
			warning,
		});
	}

	private async executeRestore(
		scope: ProjectBoardCommandScope,
		command: Extract<RuntimeTaskLifecycleCommand, { kind: "restore" }>,
		operation: PersistedTaskLifecycleOperation,
	): Promise<RuntimeTaskLifecycleResult> {
		const precondition = await this.validateTaskIdentity(scope, command.taskId, command.taskCreatedAt);
		if (!precondition.ok) {
			return await this.finish(scope, operation, precondition.failure);
		}
		const moveResult = await this.beginBoardTransition(scope, operation, "move", {
			commandId: getStepCommandId(command.operationId, "move"),
			expectedRevision: command.expectedRevision,
			command: {
				kind: "move_task",
				taskId: command.taskId,
				sourceColumnId: "trash",
				targetColumnId: "review",
				targetIndex: 0,
				updatedAt: operation.requestedAt,
			},
		});
		if (!moveResult?.acceptedChange) {
			return await this.finish(scope, operation, {
				status: "failed",
				outcomeCode: "invalid_transition",
				error: "Could not confirm the move from Trash.",
				state: moveResult?.state ?? precondition.state,
			});
		}
		operation = await this.recordBoardAccepted(scope, operation, moveResult.state.revision);
		// Reconcile a lost response without stopping the restored agent or
		// repeating workspace maintenance. This also covers legacy receipts.
		const existing = await this.getMatchingLaunchSummary(
			scope,
			command.taskId,
			command.operationId,
			command.taskCreatedAt,
		);
		if (moveResult.replayed && existing) {
			return await this.completeRestoredChat(scope, operation, moveResult.state, existing, "already_applied");
		}
		const currentState = await this.loadState(scope);
		const card = findCardInBoard(currentState.board, command.taskId);
		const currentSummary = await this.getCurrentSessionSummary(scope, command.taskId, currentState);
		if (
			!isTaskIdentityCurrent(card, command.taskId, command.taskCreatedAt) ||
			getTaskColumnId(currentState.board, card.id) !== "review" ||
			!matchesOperationSession(operation, currentSummary)
		) {
			return await this.finish(scope, operation, {
				status: "superseded",
				outcomeCode: "stale_task",
				error: "Task or session changed before workspace restore.",
				state: currentState,
			});
		}
		if (operation.phase === "starting_session") {
			return await this.finish(scope, operation, {
				status: "completed_with_warning",
				outcomeCode: "completed_with_warning",
				warning:
					"Task restored to Review, but the previous chat launch could not be confirmed. Check it before resuming.",
				state: currentState,
			});
		}

		const observed = observeSession(currentSummary);
		operation = await this.setPhase(scope, operation, "stopping_session");
		const stopped = await this.stopTaskAndWorkspaceTerminals(
			scope,
			command.taskId,
			command.operationId,
			observed.sessionInstanceId,
		);
		if (!this.didStop(stopped)) {
			const replaced =
				stopped.summary?.taskId === command.taskId &&
				!matchesOperationSession(operation, stopped.summary, observed);
			const compensated = replaced
				? null
				: await this.compensateMove(scope, operation, { from: "review", to: "trash", observed });
			return await this.finish(scope, operation, {
				status: "failed",
				outcomeCode: stopped.outcome === "timed_out" ? "stop_timed_out" : "stop_failed",
				error: stopped.error,
				state: compensated?.state,
			});
		}

		let warning: string | undefined;
		if (
			!moveResult.state.git.folderOnly &&
			card.useWorktree !== false &&
			!(card.workingDirectory && areFileSystemPathsEqual(card.workingDirectory, scope.projectPath))
		) {
			operation = await this.setPhase(scope, operation, "ensuring_worktree");
			try {
				warning = await this.runStoppedWorktreeOperation(scope, card.id, async () => {
					const precondition = await this.validateTask(scope, card.id, card.createdAt, "review");
					if (!precondition.ok) throw new Error(precondition.failure.error);
					const current = precondition.card;
					const summary = await this.getCurrentSessionSummary(scope, current.id, precondition.state);
					const isolatedLaunchPath =
						summary &&
						sessionSummaryMatchesTask(current, summary) &&
						summary.sessionLaunchPath &&
						!areFileSystemPathsEqual(summary.sessionLaunchPath, scope.projectPath);
					const ensured = await (this.dependencies.ensureTaskWorktree ?? ensureTaskWorktreeIfDoesntExist)({
						cwd: scope.projectPath,
						taskId: current.id,
						baseRef: current.baseRef,
						branch: current.branch,
						existingPath: current.workingDirectory ?? undefined,
						retrySetup: operation.attempt === 1,
						restoreFromTrash: !current.workingDirectory,
						reattachFromTrash: true,
						// A desired branch name alone does not prove an old checkout. The
						// worktree owner verifies whether that exact local branch survives.
						restoreOnly: { previouslyHadWorkspace: Boolean(isolatedLaunchPath) },
						onSetupProgress: async (phase) => {
							if (phase === "running") operation = await this.setPhase(scope, operation, "running_setup");
						},
					});
					if (!ensured.ok) throw new Error(ensured.error ?? "Could not restore the task worktree.");
					if (ensured.path && !areFileSystemPathsEqual(current.workingDirectory ?? "", ensured.path)) {
						// Legacy workspaces may survive at a non-default path. Store the
						// verified path before clearing the marker or allowing Resume.
						const saved = await this.executeBoardWithSemanticRebase(scope, operation, "workspace", {
							commandId: getStepCommandId(operation.operationId, "workspace"),
							expectedRevision: precondition.state.revision,
							command: {
								kind: "patch_task",
								taskId: current.id,
								workingDirectory: ensured.path,
								useWorktree: true,
								updatedAt: operation.requestedAt,
							},
						});
						const updated = findCardInBoard(saved.state.board, current.id);
						if (
							!saved.acceptedChange ||
							!isTaskIdentityCurrent(updated, current.id, current.createdAt) ||
							getTaskColumnId(saved.state.board, current.id) !== "review" ||
							!areFileSystemPathsEqual(updated.workingDirectory ?? "", ensured.path)
						) {
							throw new Error("Could not save the restored task workspace.");
						}
					}
					// Review is already committed. Consume the marker under the same
					// reservation before finalizing the lifecycle receipt, so replay
					// can finish cleanup if the runtime stops here.
					const originWarning = ensured.path
						? await this.consumeRestoreOrigin(scope, current.id, ensured.path)
						: undefined;
					return [ensured.warning, originWarning].filter(Boolean).join(" ") || undefined;
				});
			} catch (error) {
				if (error instanceof LifecycleStateUnavailableError) throw error;
				const committed = await this.operationStore.get(scope, operation.operationId);
				if (committed && committed.status !== "pending") return await this.resultFromOperation(scope, committed);
				const compensated = await this.compensateMove(scope, operation, { from: "review", to: "trash", observed });
				return await this.finish(scope, operation, {
					status: "failed",
					outcomeCode: compensated.ok ? "worktree_failed" : "compensation_failed",
					error: toErrorMessage(error),
					state: compensated.state,
				});
			}
		}
		return await this.resumeRestoredChat(scope, operation, card, currentSummary, warning);
	}

	private async resumeRestoredChat(
		scope: ProjectBoardCommandScope,
		operation: PersistedTaskLifecycleOperation,
		card: RuntimeBoardCard,
		previous: RuntimeTaskSessionSummary | null,
		workspaceWarning?: string,
	): Promise<RuntimeTaskLifecycleResult> {
		const finishRestore = async (chatWarning?: string) => {
			const warning = [workspaceWarning, chatWarning].filter(Boolean).join(" ") || undefined;
			return await this.finish(scope, operation, {
				status: warning ? "completed_with_warning" : "completed",
				outcomeCode: warning ? "completed_with_warning" : "completed",
				warning,
			});
		};
		if (!previous || !sessionSummaryMatchesTask(card, previous) || !hasTaskSessionEvidence(previous)) {
			return await finishRestore();
		}
		const { agentId, resumeSessionId } = previous;
		if (!agentId || !resumeSessionId?.trim() || hasFailedStoredResume(previous)) {
			return await finishRestore(
				"Task restored to Review, but there is no exact saved chat to reopen automatically.",
			);
		}
		const launch = async () => {
			const precondition = await this.validateTask(scope, card.id, card.createdAt, "review");
			if (!precondition.ok) throw new Error(precondition.failure.error);
			const current = await this.getCurrentSessionSummary(scope, card.id, precondition.state);
			if (
				!current ||
				!sessionSummaryMatchesTask(precondition.card, current) ||
				current.pid !== null ||
				current.sessionInstanceId !== previous.sessionInstanceId ||
				current.agentId !== agentId ||
				current.resumeSessionId !== resumeSessionId ||
				hasFailedStoredResume(current)
			) {
				throw new Error("The saved chat changed during restore.");
			}
			operation = await this.setPhase(scope, operation, "starting_session");
			return await this.startLifecycleSession(scope, operation, precondition.card, {
				resumeConversation: true,
				awaitReview: true,
				useWorktree: precondition.state.git.folderOnly ? false : precondition.card.useWorktree,
				exactResumeTarget: { agentId, resumeSessionId },
			});
		};
		try {
			const summary = this.dependencies.runTaskStartOperation
				? await this.dependencies.runTaskStartOperation(scope, card, true, launch)
				: await launch();
			return await this.completeRestoredChat(
				scope,
				operation,
				await this.loadState(scope),
				summary,
				"completed",
				workspaceWarning,
			);
		} catch (error) {
			if (error instanceof LifecycleStateUnavailableError) throw error;
			const matching = await this.getMatchingLaunchSummary(scope, card.id, operation.operationId, card.createdAt);
			if (matching) {
				return await this.completeRestoredChat(
					scope,
					operation,
					await this.loadState(scope),
					matching,
					"already_applied",
					workspaceWarning,
				);
			}
			// The task and workspace were already restored. A provider failure must
			// leave them in Review, not put them back in Trash.
			return await finishRestore(
				`Task restored to Review, but the chat could not be reopened: ${toErrorMessage(error)}`,
			);
		}
	}

	private async completeRestoredChat(
		scope: ProjectBoardCommandScope,
		operation: PersistedTaskLifecycleOperation,
		state: RuntimeProjectStateResponse,
		summary: RuntimeTaskSessionSummary,
		outcome: "completed" | "already_applied",
		workspaceWarning?: string,
	): Promise<RuntimeTaskLifecycleResult> {
		const chatWarning = isResumeFailureSummary(summary)
			? `Task restored to Review, but the chat could not be reopened. ${summary.warningMessage}`
			: undefined;
		const warning = [workspaceWarning, chatWarning].filter(Boolean).join(" ") || undefined;
		return await this.completeWithSummary(scope, operation, state, summary, outcome, warning);
	}

	private async executeStop(
		scope: ProjectBoardCommandScope,
		command: Extract<RuntimeTaskLifecycleCommand, { kind: "stop" }>,
		operation: PersistedTaskLifecycleOperation,
	): Promise<RuntimeTaskLifecycleResult> {
		const precondition = await this.validateTask(scope, command.taskId, command.taskCreatedAt, [
			"in_progress",
			"review",
		]);
		if (!precondition.ok) {
			return await this.finish(scope, operation, precondition.failure);
		}
		operation = await this.setPhase(scope, operation, "stopping_session");
		const stopped = await this.stopOne(scope, command.taskId, command.sessionInstanceId ?? undefined);
		if (!this.didStop(stopped)) {
			return await this.finish(scope, operation, {
				status: "failed",
				outcomeCode: stopped.outcome === "timed_out" ? "stop_timed_out" : "stop_failed",
				error: stopped.error,
			});
		}
		return await this.finish(scope, operation, { status: "completed", outcomeCode: "completed" });
	}

	private async executeRestart(
		scope: ProjectBoardCommandScope,
		command: Extract<RuntimeTaskLifecycleCommand, { kind: "restart" }>,
		operation: PersistedTaskLifecycleOperation,
	): Promise<RuntimeTaskLifecycleResult> {
		const precondition = await this.validateTask(scope, command.taskId, command.taskCreatedAt, [
			"in_progress",
			"review",
		]);
		if (!precondition.ok) {
			return await this.finish(scope, operation, precondition.failure);
		}
		const matching = await this.getMatchingLaunchSummary(
			scope,
			command.taskId,
			command.operationId,
			command.taskCreatedAt,
		);
		if (matching)
			return await this.completeWithSummary(scope, operation, precondition.state, matching, "already_applied");
		if (operation.phase === "starting_session") {
			return await this.finish(scope, operation, {
				status: "superseded",
				outcomeCode: "superseded",
				error: "The previous restart could not be confirmed. No new session was launched.",
				state: precondition.state,
			});
		}
		const summary = await this.getCurrentSessionSummary(scope, command.taskId, precondition.state);
		if (
			!(summary && sessionSummaryMatchesTask(precondition.card, summary) && hasTaskSessionEvidence(summary)) &&
			!(await this.dependencies.hasTaskExecutionOwnership?.(scope, command.taskId))
		) {
			return await this.finish(scope, operation, {
				status: "failed",
				outcomeCode: "invalid_transition",
				error: "This task does not have a chat to resume. Start it from Review instead.",
				state: precondition.state,
			});
		}
		const structuredRestart = await this.dependencies.restartStructuredTaskSession?.(
			scope,
			precondition.card,
			command.operationId,
			command.sessionInstanceId,
		);
		if (structuredRestart !== null && structuredRestart !== undefined) {
			if (
				!structuredRestart.ok ||
				!structuredRestart.summary ||
				!sessionSummaryMatchesTask(precondition.card, structuredRestart.summary)
			) {
				return await this.finish(scope, operation, {
					status: "failed",
					outcomeCode: "session_start_failed",
					error: structuredRestart.error ?? "Structured owner restart failed.",
				});
			}
			return await this.completeWithSummary(
				scope,
				operation,
				precondition.state,
				structuredRestart.summary,
				"completed",
			);
		}
		operation = await this.setPhase(scope, operation, "stopping_session");
		const stopped = await this.stopOne(scope, command.taskId, command.sessionInstanceId);
		if (!this.didStop(stopped)) {
			return await this.finish(scope, operation, {
				status: "failed",
				outcomeCode: stopped.outcome === "timed_out" ? "stop_timed_out" : "stop_failed",
				error: stopped.error,
			});
		}
		return await this.launchOrCompensate(scope, operation, precondition.card, precondition.state, {
			resumeConversation: true,
			// Replacing a process is not proof that provider work resumed. Keep the
			// restarted task in neutral Review until a current native hook confirms
			// either work or completion.
			awaitReview: true,
			cols: command.cols,
			rows: command.rows,
			compensateTo: null,
		});
	}

	private async executeDelete(
		scope: ProjectBoardCommandScope,
		command: Extract<RuntimeTaskLifecycleCommand, { kind: "delete" }>,
		operation: PersistedTaskLifecycleOperation,
	): Promise<RuntimeTaskLifecycleResult> {
		const startedAt = Date.now();
		const stepDurationsMs: DeleteStepDurations = {};
		let result: RuntimeTaskLifecycleResult | null = null;
		try {
			result = await this.executeDeleteSteps(scope, command, operation, stepDurationsMs);
			return result;
		} finally {
			this.dependencies.diagnostics?.recordEvent(
				"task.delete_finished",
				{
					durationMs: Date.now() - startedAt,
					...stepDurationsMs,
					outcome: result?.operation.outcomeCode ?? "unexpected_failure",
				},
				{ projectId: scope.projectId, taskId: command.taskId, operationId: command.operationId },
				{ level: result?.ok ? "info" : "warn", essential: true },
			);
		}
	}

	private async executeDeleteSteps(
		scope: ProjectBoardCommandScope,
		command: Extract<RuntimeTaskLifecycleCommand, { kind: "delete" }>,
		operation: PersistedTaskLifecycleOperation,
		stepDurationsMs: DeleteStepDurations,
	): Promise<RuntimeTaskLifecycleResult> {
		const timed = async <T>(step: keyof DeleteStepDurations, run: () => Promise<T>): Promise<T> => {
			const stepStartedAt = Date.now();
			try {
				return await run();
			} finally {
				stepDurationsMs[step] = Date.now() - stepStartedAt;
			}
		};
		const deletion = {
			commandId: getStepCommandId(command.operationId, "delete"),
			expectedRevision: command.expectedRevision,
			command: { kind: "delete_tasks" as const, taskIds: [command.taskId] },
		};
		// The purge has no receipt of its own. Never repeat destructive cleanup
		// after an interrupted handoff to the board step.
		if (operation.phase === "purging_workspace") {
			return await this.finish(scope, operation, {
				status: "failed",
				outcomeCode: "worktree_failed",
				error: "Workspace cleanup could not be confirmed. Check the task before permanently deleting it again.",
			});
		}
		if (operation.phase === "deleting_card") {
			const replay = await this.replayBoard(scope, deletion, operation, "delete");
			return await this.finishDelete(scope, operation, replay);
		}
		const precondition = await this.validateTask(scope, command.taskId, command.taskCreatedAt, "trash");
		if (!precondition.ok) {
			return await this.finish(scope, operation, precondition.failure);
		}
		if (precondition.card.pinned) {
			return await this.finish(scope, operation, {
				status: "failed",
				outcomeCode: "invalid_transition",
				error: "Unpin this task before permanently deleting it.",
				state: precondition.state,
			});
		}
		const summary = await this.getCurrentSessionSummary(scope, command.taskId, precondition.state);
		const observed = observeSession(summary);
		if (
			!matchesOperationSession(operation, summary) ||
			(command.sessionInstanceId !== undefined && command.sessionInstanceId !== observed.sessionInstanceId)
		) {
			return await this.finish(scope, operation, {
				status: "superseded",
				outcomeCode: "stale_task",
				error: "The current session no longer matches this delete operation.",
				state: precondition.state,
			});
		}
		operation = await this.setPhase(scope, operation, "stopping_session");
		const stopped = await timed("stopMs", () =>
			this.stopTaskAndWorkspaceTerminals(scope, command.taskId, command.operationId, observed.sessionInstanceId),
		);
		if (!this.didStop(stopped)) {
			return await this.finish(scope, operation, {
				status: "failed",
				outcomeCode: stopped.outcome === "timed_out" ? "stop_timed_out" : "stop_failed",
				error: stopped.error,
			});
		}
		// Stop and cleanup take separate reservations. Recheck under the latter
		// and retain it until the exact card has been removed.
		const deleted = await this.runStoppedWorktreeOperation(scope, command.taskId, async () => {
			const current = await this.validateTask(scope, command.taskId, command.taskCreatedAt, "trash");
			if (!current.ok) return await this.finish(scope, operation, current.failure);
			const latest = await this.getCurrentSessionSummary(scope, command.taskId, current.state);
			if (current.card.pinned || latest?.pid != null || !matchesOperationSession(operation, latest, observed)) {
				return await this.finish(scope, operation, {
					status: "superseded",
					outcomeCode: "stale_task",
					error: "Task or session changed before permanent deletion.",
					state: current.state,
				});
			}
			operation = await this.setPhase(scope, operation, "purging_workspace");
			if (current.card.useWorktree !== false) {
				const purged = await timed("purgeMs", () =>
					(this.dependencies.purgeTaskWorkspace ?? purgeTaskWorkspaceForDelete)({
						existingPath: current.card.workingDirectory ?? undefined,
						folderOnly: current.state.git.folderOnly,
						repoPath: scope.projectPath,
						taskId: command.taskId,
						operationId: command.operationId,
					}),
				);
				if (!purged.ok) {
					return await this.finish(scope, operation, {
						status: "failed",
						outcomeCode: "worktree_failed",
						error: purged.error ?? "Could not permanently remove the task workspace.",
					});
				}
			}
			operation = await this.setPhase(scope, operation, "deleting_card");
			return await timed("boardMs", () => this.executeBoardWithSemanticRebase(scope, operation, "delete", deletion));
		});
		// onTaskDeleted obtains its own task reservation.
		if ("operation" in deleted) return deleted;
		return await this.finishDelete(scope, operation, deleted);
	}

	private async finishDelete(
		scope: ProjectBoardCommandScope,
		operation: PersistedTaskLifecycleOperation,
		deleted: ApplyProjectBoardMutationResult | null,
	): Promise<RuntimeTaskLifecycleResult> {
		if (
			!deleted ||
			(deleted.replayed && (!deleted.acceptedChange || findCardInBoard(deleted.state.board, operation.taskId)))
		) {
			return await this.finish(scope, operation, {
				status: "superseded",
				outcomeCode: "stale_task",
				error: "Task deletion could not be confirmed.",
				state: deleted?.state,
			});
		}
		if (!deleted.acceptedChange) {
			return await this.finish(scope, operation, {
				status: "failed",
				outcomeCode: "invalid_transition",
				error: "Task could not be permanently deleted.",
				state: deleted.state,
			});
		}
		operation = await this.recordBoardAccepted(scope, operation, deleted.state.revision);
		// Only idempotent finalization remains. A transient failure here must
		// leave deleting_card pending so recovery can verify the receipt again.
		await requireLifecycleState(() =>
			this.dependencies.onTaskDeleted?.(scope, operation.taskId, operation.taskCreatedAt),
		);
		return await this.finish(scope, operation, {
			status: "completed",
			outcomeCode: deleted.replayed ? "already_applied" : "completed",
			state: deleted.state,
		});
	}

	private async launchOrCompensate(
		scope: ProjectBoardCommandScope,
		operation: PersistedTaskLifecycleOperation,
		card: RuntimeBoardCard,
		state: RuntimeProjectStateResponse,
		options: {
			resumeConversation: boolean;
			awaitReview: boolean;
			cols?: number;
			rows?: number;
			compensateTo: "review" | null;
		},
	): Promise<RuntimeTaskLifecycleResult> {
		let warning: string | undefined;
		const launch = async () => {
			if (!state.git.folderOnly && card.useWorktree !== false) {
				operation = await this.setPhase(scope, operation, "ensuring_worktree");
				const ensured = await (this.dependencies.ensureTaskWorktree ?? ensureTaskWorktreeIfDoesntExist)({
					cwd: scope.projectPath,
					taskId: card.id,
					baseRef: card.baseRef,
					branch: card.branch,
					existingPath:
						card.workingDirectory && (await pathExists(card.workingDirectory))
							? card.workingDirectory
							: undefined,
					retrySetup: operation.attempt === 1,
					onSetupProgress: async (phase) => {
						if (phase === "running") operation = await this.setPhase(scope, operation, "running_setup");
					},
				});
				if (!ensured.ok) throw new Error(ensured.error ?? "Could not prepare the task worktree.");
				warning = ensured.warning;
			}
			operation = await this.setPhase(scope, operation, "starting_session");
			return await this.startLifecycleSession(scope, operation, card, {
				...options,
				useWorktree: state.git.folderOnly ? false : card.useWorktree,
			});
		};
		try {
			const summary = this.dependencies.runTaskStartOperation
				? await this.dependencies.runTaskStartOperation(scope, card, options.resumeConversation, launch)
				: await launch();
			return await this.completeWithSummary(
				scope,
				operation,
				await this.loadState(scope),
				summary,
				"completed",
				warning,
			);
		} catch (error) {
			if (error instanceof LifecycleStateUnavailableError) throw error;
			const matching = await this.getMatchingLaunchSummary(scope, card.id, operation.operationId, card.createdAt);
			if (isSuccessfulLaunch(matching, operation.operationId)) {
				return await this.completeWithSummary(
					scope,
					operation,
					await this.loadState(scope),
					matching,
					"already_applied",
					warning,
				);
			}
			return await this.handleLaunchFailure(scope, operation, options.compensateTo, toErrorMessage(error));
		}
	}

	private async startLifecycleSession(
		scope: ProjectBoardCommandScope,
		operation: PersistedTaskLifecycleOperation,
		card: RuntimeBoardCard,
		options: {
			resumeConversation: boolean;
			awaitReview: boolean;
			useWorktree?: boolean;
			cols?: number;
			rows?: number;
			exactResumeTarget?: ExactTaskResumeTarget;
		},
	): Promise<RuntimeTaskSessionSummary> {
		const args = [
			scope,
			{
				taskId: card.id,
				launchOperationId: operation.operationId,
				prompt: options.resumeConversation ? "" : card.prompt,
				images: options.resumeConversation
					? undefined
					: await loadTaskImagesForLaunch(scope.projectId, card.images),
				agentId: card.agentId,
				resumeConversation: options.resumeConversation,
				awaitReview: options.awaitReview,
				baseRef: card.baseRef,
				useWorktree: options.useWorktree,
				cols: options.cols,
				rows: options.rows,
			},
			card.createdAt,
			card,
		] as const;
		const response = options.exactResumeTarget
			? await this.dependencies.startTaskSession(...args, options.exactResumeTarget)
			: await this.dependencies.startTaskSession(...args);
		if (
			!response.ok ||
			!isSuccessfulLaunch(response.summary, operation.operationId) ||
			!sessionSummaryMatchesTask(card, response.summary)
		) {
			throw new Error(response.error ?? "Task session start did not confirm the requested launch.");
		}
		return response.summary;
	}

	private async handleLaunchFailure(
		scope: ProjectBoardCommandScope,
		operation: PersistedTaskLifecycleOperation,
		compensateTo: "review" | null,
		error: string,
	): Promise<RuntimeTaskLifecycleResult> {
		const compensated = compensateTo
			? await this.compensateMove(scope, operation, { from: "in_progress", to: compensateTo })
			: null;
		return await this.finish(scope, operation, {
			status: "failed",
			outcomeCode: compensated && !compensated.ok ? "compensation_failed" : "session_start_failed",
			error,
			state: compensated?.state,
		});
	}

	private async compensateMove(
		scope: ProjectBoardCommandScope,
		operation: PersistedTaskLifecycleOperation,
		move:
			| { from: "in_progress"; to: "review" }
			| { from: "trash"; to: "in_progress" | "review" }
			| { from: "review"; to: "trash"; observed: SessionObservation },
	): Promise<{ ok: boolean; state: RuntimeProjectStateResponse }> {
		const { taskId, taskCreatedAt, requestedAt: updatedAt } = operation;
		const { from: sourceColumnId, to: targetColumnId } = move;
		operation = await this.setPhase(scope, operation, "compensating");
		const state = await this.loadState(scope);
		const card = findCardInBoard(state.board, taskId);
		const matchingLaunch = await this.getMatchingLaunchSummary(scope, taskId, operation.operationId, taskCreatedAt);
		const column = getTaskColumnId(state.board, taskId);
		const input = {
			commandId: getStepCommandId(operation.operationId, "compensate"),
			expectedRevision: state.revision,
			command: { kind: "move_task", taskId, sourceColumnId, targetColumnId, targetIndex: 0, updatedAt },
		} satisfies Parameters<ProjectBoardCommandService["executeLifecycleStep"]>[1];
		if (isTaskIdentityCurrent(card, taskId, taskCreatedAt) && column === targetColumnId && !matchingLaunch) {
			const replay = await this.replayBoard(scope, input, operation, "compensate");
			return { ok: replay?.acceptedChange === true, state: replay?.state ?? state };
		}
		if (
			!isTaskIdentityCurrent(card, taskId, taskCreatedAt) ||
			column !== sourceColumnId ||
			isSuccessfulLaunch(matchingLaunch, operation.operationId)
		) {
			log.warn(
				"task lifecycle compensation suppressed by newer authoritative state",
				this.logFields(operation, { outcome: "superseded", observedRevision: state.revision }),
			);
			return { ok: false, state };
		}
		try {
			const result =
				move.to === "trash"
					? await this.runStoppedWorktreeOperation(scope, taskId, async () => {
							const current = await this.loadState(scope);
							const latest = await this.getCurrentSessionSummary(scope, taskId, current);
							if (latest?.pid != null || !matchesOperationSession(operation, latest, move.observed)) return null;
							return await this.executeBoard(scope, operation, "compensate", input);
						})
					: await this.executeBoard(scope, operation, "compensate", input);
			if (!result) return { ok: false, state: await this.loadState(scope) };
			log.warn(
				"task lifecycle transition compensated",
				this.logFields(operation, {
					outcome: result.acceptedChange ? "compensated" : "compensation_rejected",
					observedRevision: result.state.revision,
				}),
			);
			return { ok: result.acceptedChange, state: result.state };
		} catch (error) {
			if (error instanceof LifecycleStateUnavailableError) throw error;
			log.error(
				"task lifecycle compensation failed",
				this.logFields(operation, { outcome: "compensation_failed", error: toErrorMessage(error) }),
			);
			return { ok: false, state: await this.loadState(scope) };
		}
	}

	private async validateTask(
		scope: ProjectBoardCommandScope,
		taskId: string,
		taskCreatedAt: number,
		expectedColumn: RuntimeTaskLifecycleOperation["sourceColumnId"] | readonly string[],
	): Promise<
		| { ok: true; state: RuntimeProjectStateResponse; card: RuntimeBoardCard }
		| {
				ok: false;
				failure: {
					status: "failed" | "superseded";
					outcomeCode: "stale_task" | "invalid_transition";
					error: string;
					state: RuntimeProjectStateResponse;
				};
		  }
	> {
		const state = await this.loadState(scope);
		const card = findCardInBoard(state.board, taskId);
		if (!isTaskIdentityCurrent(card, taskId, taskCreatedAt)) {
			return {
				ok: false,
				failure: {
					status: "superseded",
					outcomeCode: "stale_task",
					error: "Task identity no longer matches this operation.",
					state,
				},
			};
		}
		const columnId = getTaskColumnId(state.board, taskId);
		const accepted = Array.isArray(expectedColumn)
			? expectedColumn.includes(columnId ?? "")
			: columnId === expectedColumn;
		if (!accepted) {
			return {
				ok: false,
				failure: {
					status: "failed",
					outcomeCode: "invalid_transition",
					error: "Task is no longer in the expected column.",
					state,
				},
			};
		}
		return { ok: true, state, card: card as RuntimeBoardCard };
	}

	private async validateTaskIdentity(
		scope: ProjectBoardCommandScope,
		taskId: string,
		taskCreatedAt: number,
	): Promise<
		| { ok: true; state: RuntimeProjectStateResponse; card: RuntimeBoardCard }
		| {
				ok: false;
				failure: {
					status: "superseded";
					outcomeCode: "stale_task";
					error: string;
					state: RuntimeProjectStateResponse;
				};
		  }
	> {
		const state = await this.loadState(scope);
		const card = findCardInBoard(state.board, taskId);
		if (!isTaskIdentityCurrent(card, taskId, taskCreatedAt)) {
			return {
				ok: false,
				failure: {
					status: "superseded",
					outcomeCode: "stale_task",
					error: "Task identity no longer matches this operation.",
					state,
				},
			};
		}
		return { ok: true, state, card };
	}

	/** Once a transition was attempted, a missing (possibly evicted) receipt is not authority to run it again. */
	private async beginBoardTransition(
		scope: ProjectBoardCommandScope,
		operation: PersistedTaskLifecycleOperation,
		step: "create" | "move",
		input: Parameters<BoardCommandService["executeLifecycleStep"]>[1],
	): Promise<ApplyProjectBoardMutationResult | null> {
		if (operation.phase !== "requested") return await this.replayBoard(scope, input, operation, step);
		const transitioning = await this.setPhase(scope, operation, "board_transition");
		return operation.kind === "trash"
			? await this.executeBoard(scope, transitioning, step, input)
			: await this.executeBoardWithSemanticRebase(scope, transitioning, step, input);
	}

	private async executeBoardWithSemanticRebase(
		scope: ProjectBoardCommandScope,
		operation: PersistedTaskLifecycleOperation,
		step: LifecycleBoardStep,
		input: Parameters<ProjectBoardCommandService["executeLifecycleStep"]>[1],
	) {
		let candidate = input;
		let retryCount = 0;
		while (true) {
			try {
				return await this.executeBoard(scope, operation, step, candidate);
			} catch (error) {
				if (!(error instanceof ProjectStateConflictError) || retryCount >= MAX_SEMANTIC_REBASE_RETRIES) {
					throw error;
				}
				const state = await this.loadState(scope);
				const command = candidate.command;
				const taskId =
					command.kind === "delete_tasks" ? command.taskIds[0] : "taskId" in command ? command.taskId : null;
				const card = taskId ? findCardInBoard(state.board, taskId) : null;
				if (!taskId) {
					throw error;
				}
				if (command.kind === "create_task") {
					// Creating a fresh stable identity commutes with unrelated board
					// mutations such as automatic titles and session projections. The
					// original revision still protects identity: never rebase if that ID
					// appeared while this operation was waiting.
					if (card) {
						throw error;
					}
				} else if (!isTaskIdentityCurrent(card, taskId, operation.taskCreatedAt)) {
					throw error;
				}
				if (command.kind === "move_task" && getTaskColumnId(state.board, taskId) !== command.sourceColumnId) {
					throw error;
				}
				if (command.kind === "delete_tasks" && getTaskColumnId(state.board, taskId) !== "trash") {
					throw error;
				}
				retryCount += 1;
				log.debug("task lifecycle board step semantically rebased", {
					projectId: scope.projectId,
					taskId,
					boardCommandId: input.commandId,
					expectedRevision: candidate.expectedRevision,
					observedRevision: state.revision,
					retryCount,
					maxRetries: MAX_SEMANTIC_REBASE_RETRIES,
				});
				candidate = { ...candidate, expectedRevision: state.revision };
			}
		}
	}

	private async executeBoard(
		scope: ProjectBoardCommandScope,
		operation: PersistedTaskLifecycleOperation,
		step: LifecycleBoardStep,
		input: Parameters<ProjectBoardCommandService["executeLifecycleStep"]>[1],
	) {
		try {
			return await this.dependencies.boardCommands.executeLifecycleStep(scope, input, operation, step);
		} catch (error) {
			if (isBoardRejection(error)) throw error;
			// Journal rename commits the step before the destination files are installed.
			// Look up this exact receipt under recovery, never resubmit the mutation.
			const replay = await this.replayBoard(scope, input, operation, step);
			if (!replay) throw error;
			return replay;
		}
	}

	private async replayBoard(...args: Parameters<BoardCommandService["replayLifecycleStep"]>) {
		return await requireLifecycleState(() => this.dependencies.boardCommands.replayLifecycleStep(...args));
	}

	private async stopOne(
		scope: ProjectBoardCommandScope,
		taskId: string,
		sessionInstanceId?: string | null,
	): Promise<StopTaskSessionResult> {
		if (!this.dependencies.stopTaskSession) {
			return {
				summary: null,
				requestedSessionInstanceId: sessionInstanceId ?? null,
				didExit: true,
				outcome: "not_running",
			};
		}
		try {
			return await this.dependencies.stopTaskSession(scope, taskId, sessionInstanceId);
		} catch (error) {
			return {
				summary: null,
				requestedSessionInstanceId: sessionInstanceId ?? null,
				didExit: false,
				outcome: "failed",
				error: toErrorMessage(error),
			};
		}
	}

	private didStop(result: StopTaskSessionResult): boolean {
		return result.didExit && result.outcome !== "failed" && result.outcome !== "timed_out";
	}

	private async stopTaskAndWorkspaceTerminals(
		scope: ProjectBoardCommandScope,
		taskId: string,
		operationId: string,
		sessionInstanceId: string | null,
	): Promise<StopTaskSessionResult> {
		const taskStop = await this.stopOne(scope, taskId, sessionInstanceId);
		if (!this.didStop(taskStop)) {
			log.warn("task lifecycle stop did not complete", {
				projectId: scope.projectId,
				taskId,
				operationId,
				sessionInstanceId: taskStop.requestedSessionInstanceId,
				outcome: taskStop.outcome,
				error: taskStop.error ?? null,
			});
			return taskStop;
		}
		const shellStop = this.dependencies.stopTaskWorkspaceTerminals
			? await this.dependencies.stopTaskWorkspaceTerminals(scope, taskId).catch(
					(error): StopTaskSessionResult => ({
						summary: null,
						requestedSessionInstanceId: null,
						didExit: false,
						outcome: "failed",
						error: toErrorMessage(error),
					}),
				)
			: await this.stopOne(scope, getRuntimeDetailTerminalTaskId(taskId));
		if (!this.didStop(shellStop)) {
			log.warn("task lifecycle workspace terminal stop did not complete", {
				projectId: scope.projectId,
				taskId,
				operationId,
				outcome: shellStop.outcome,
				error: shellStop.error ?? null,
			});
			return shellStop;
		}
		return taskStop;
	}

	private async getMatchingLaunchSummary(
		scope: ProjectBoardCommandScope,
		taskId: string,
		operationId: string,
		taskCreatedAt: number,
	): Promise<RuntimeTaskSessionSummary | null> {
		const task = { id: taskId, createdAt: taskCreatedAt };
		const matches = (summary: RuntimeTaskSessionSummary | null | undefined): summary is RuntimeTaskSessionSummary =>
			isSuccessfulLaunch(summary, operationId) && sessionSummaryMatchesTask(task, summary);
		const live = await requireLifecycleState(() => this.dependencies.getTaskSessionSummary?.(scope, taskId));
		if (matches(live)) return live;
		const persisted = (await this.loadState(scope)).sessions[taskId];
		return matches(persisted) ? persisted : null;
	}

	private async setPhase(
		scope: ProjectBoardCommandScope,
		operation: PersistedTaskLifecycleOperation,
		phase: PersistedTaskLifecycleOperation["phase"],
	): Promise<PersistedTaskLifecycleOperation> {
		return await requireLifecycleState(() =>
			this.operationStore.update(scope, operation.operationId, (current) => ({ ...current, phase })),
		);
	}

	private async recordBoardAccepted(
		scope: ProjectBoardCommandScope,
		operation: PersistedTaskLifecycleOperation,
		revision: number,
	): Promise<PersistedTaskLifecycleOperation> {
		return await requireLifecycleState(() =>
			this.operationStore.update(scope, operation.operationId, (current) => ({
				...current,
				acceptedBoardRevision: current.acceptedBoardRevision ?? revision,
			})),
		);
	}

	private async completeWithSummary(
		scope: ProjectBoardCommandScope,
		operation: PersistedTaskLifecycleOperation,
		state: RuntimeProjectStateResponse,
		summary: RuntimeTaskSessionSummary,
		outcomeCode: "completed" | "completed_with_warning" | "already_applied",
		warning?: string,
	): Promise<RuntimeTaskLifecycleResult> {
		return await this.finish(scope, operation, {
			status: warning ? "completed_with_warning" : "completed",
			outcomeCode: warning ? "completed_with_warning" : outcomeCode,
			warning,
			state: withSessionSummary(state, summary),
			summary,
		});
	}

	private async runStoppedWorktreeOperation<T>(
		scope: ProjectBoardCommandScope,
		taskId: string,
		operation: () => Promise<T>,
	): Promise<T> {
		return this.dependencies.runStoppedTaskWorktreeOperation
			? await this.dependencies.runStoppedTaskWorktreeOperation(scope, taskId, operation)
			: await operation();
	}

	private async releaseTrashedTaskBranch(
		scope: ProjectBoardCommandScope,
		card: RuntimeBoardCard,
		state: RuntimeProjectStateResponse,
		operationId: string,
	): Promise<string | undefined> {
		if (
			state.git.folderOnly ||
			card.useWorktree === false ||
			(card.workingDirectory && areFileSystemPathsEqual(card.workingDirectory, scope.projectPath))
		)
			return undefined;
		try {
			const archived = await this.runStoppedWorktreeOperation(scope, card.id, async () => {
				const precondition = await this.validateTask(scope, card.id, card.createdAt, "trash");
				if (!precondition.ok) throw new Error(precondition.failure.error);
				return await (this.dependencies.archiveTaskWorktree ?? archiveTaskWorktreeForTrash)({
					repoPath: scope.projectPath,
					taskId: card.id,
					existingPath: precondition.card.workingDirectory ?? undefined,
					operationId,
				});
			});
			if (archived.ok) return undefined;
			throw new Error(archived.error ?? "Git could not release the task branch.");
		} catch (error) {
			return `The task is in Trash and its workspace was preserved, but its branch could not be released: ${toErrorMessage(error)}`;
		}
	}

	private async consumeRestoreOrigin(
		scope: ProjectBoardCommandScope,
		taskId: string,
		existingPath: string,
	): Promise<string | undefined> {
		try {
			await (this.dependencies.completeTaskWorktreeRestore ?? completeTaskWorktreeTrashRestore)({
				repoPath: scope.projectPath,
				taskId,
				existingPath,
			});
			return undefined;
		} catch (error) {
			return `The task was restored, but its saved Trash branch marker could not be cleared: ${toErrorMessage(error)}`;
		}
	}

	private async finish(
		scope: ProjectBoardCommandScope,
		operation: PersistedTaskLifecycleOperation,
		input: {
			status: "completed" | "completed_with_warning" | "failed" | "superseded";
			outcomeCode: RuntimeTaskLifecycleOutcomeCode;
			state?: RuntimeProjectStateResponse;
			summary?: RuntimeTaskSessionSummary | null;
			warning?: string;
			error?: string;
		},
	): Promise<RuntimeTaskLifecycleResult> {
		const completedAt = Date.now();
		const finished = await requireLifecycleState(() =>
			this.operationStore.update(scope, operation.operationId, (current) => ({
				...current,
				status: input.status,
				phase: "finished",
				outcomeCode: input.outcomeCode,
				completedAt,
				warning: input.warning ?? null,
				error: input.error ?? null,
			})),
		);
		let state = input.state ?? (await this.loadState(scope));
		const summary =
			input.summary === undefined
				? await this.getCurrentSessionSummary(scope, operation.taskId, state)
				: input.summary;
		if (summary) {
			state = withSessionSummary(state, summary);
		}
		const ok = outcomeIsSuccess(finished.outcomeCode);
		const fields = this.logFields(finished, { outcome: input.outcomeCode });
		if (ok) {
			log.info("task lifecycle operation completed", fields);
		} else {
			log.warn("task lifecycle operation finished without success", {
				...fields,
				error: input.error ?? null,
			});
		}
		return {
			ok,
			operation: toPublicOperation(finished),
			state,
			summary,
			...(input.warning ? { warning: input.warning } : {}),
			...(input.error ? { error: input.error } : {}),
		};
	}

	private async resultFromOperation(
		scope: ProjectBoardCommandScope,
		operation: PersistedTaskLifecycleOperation,
	): Promise<RuntimeTaskLifecycleResult> {
		let state = await this.loadState(scope);
		const summary = await this.getCurrentSessionSummary(scope, operation.taskId, state);
		if (summary) {
			state = withSessionSummary(state, summary);
		}
		return {
			ok: outcomeIsSuccess(operation.outcomeCode),
			operation: toPublicOperation(operation),
			state,
			summary,
			...(operation.warning ? { warning: operation.warning } : {}),
			...(operation.error ? { error: operation.error } : {}),
		};
	}

	private async getCurrentSessionSummary(
		scope: ProjectBoardCommandScope,
		taskId: string,
		state: RuntimeProjectStateResponse,
	): Promise<RuntimeTaskSessionSummary | null> {
		return await requireLifecycleState(
			async () => (await this.dependencies.getTaskSessionSummary?.(scope, taskId)) ?? state.sessions[taskId] ?? null,
		);
	}

	private async syntheticFailure(
		scope: ProjectBoardCommandScope,
		command: RuntimeTaskLifecycleCommand,
		outcome: "busy" | "identity_conflict",
		error: string,
	): Promise<RuntimeTaskLifecycleResult> {
		const state = await this.loadState(scope);
		const identity = getTaskIdentity(command);
		log.warn("task lifecycle operation rejected", {
			projectId: scope.projectId,
			taskId: identity.taskId,
			taskCreatedAt: identity.taskCreatedAt,
			operationId: command.operationId,
			operationKind: command.kind,
			phase: "requested",
			outcome,
			error,
		});
		return {
			ok: false,
			operation: createSyntheticOperation(scope, command, outcome),
			state,
			summary: state.sessions[identity.taskId] ?? null,
			error,
		};
	}

	private async loadState(scope: ProjectBoardCommandScope): Promise<RuntimeProjectStateResponse> {
		return await requireLifecycleState(() =>
			this.dependencies.loadState ? this.dependencies.loadState(scope) : loadProjectState(scope.projectPath),
		);
	}

	private logFields(operation: PersistedTaskLifecycleOperation, extra: Record<string, unknown> = {}) {
		return {
			projectId: operation.projectId,
			taskId: operation.taskId,
			taskCreatedAt: operation.taskCreatedAt,
			operationId: operation.operationId,
			operationKind: operation.kind,
			phase: operation.phase,
			acceptedBoardRevision: operation.acceptedBoardRevision,
			launchOperationId: operation.launchOperationId,
			attempt: operation.attempt,
			...extra,
		};
	}
}
