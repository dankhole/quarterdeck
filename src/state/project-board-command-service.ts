import { isAbsolute, join, relative, resolve, sep } from "node:path";

import type {
	RuntimeBoardData,
	RuntimeProjectBoardCommand,
	RuntimeProjectBoardCommandBatchEnvelope,
	RuntimeProjectBoardCommandEnvelope,
	RuntimeProjectMetadata,
	RuntimeTaskSessionSummary,
} from "../core";
import {
	applyProjectBoardCommands,
	areFileSystemPathsEqual,
	createTaggedLogger,
	findCardInBoard,
	getTaskColumnId,
	hasTaskSessionEvidence,
	isLifecycleManagedBoardCommand,
	normalizeRuntimeTaskSessionSummary,
	patchTask,
	projectRuntimeSessionsOntoBoard,
	projectRuntimeTaskBaseRefOntoBoard,
	projectRuntimeTaskMetadataOntoBoard,
	runtimeProjectBoardCommandBatchEnvelopeSchema,
	runtimeProjectBoardCommandEnvelopeSchema,
	sessionSummaryMatchesTask,
} from "../core";
import type { RuntimeProjectIntegrationSettings } from "../core/api/integrations.js";
import { parseJiraLink, parsePullRequestLink } from "../integrations/link-parsing.js";
import { createProjectIntegrationSettingsStore } from "../integrations/settings-store.js";
import { getTaskWorktreePathKey } from "../workdir/task-worktree-identity";
import { findTaskPatch } from "../workdir/task-worktree-patch";
import { normalizeTaskIdForWorktreePath } from "../workdir/task-worktree-path";
import { taskWorktreeEntryExists } from "../workdir/task-worktree-restore";
import {
	fingerprintBoardCommandPayload,
	getLegacyLifecycleBoardFingerprints,
	getLifecycleBoardStepCommandId,
	type LifecycleBoardStep,
} from "./legacy-backlog-command-receipts";
import {
	type ApplyProjectBoardMutationResult,
	applyProjectBoardMutation,
	applyProjectBoardMutationById,
	loadSavedProjectStateById,
	replayProjectBoardCommand,
} from "./project-state";
import { readProjectSessionsUnderLock } from "./project-state-index";
import { getTaskWorktreesHomePath } from "./project-state-utils";
import {
	assertTaskPinsAllowedUnderLock,
	hasPendingTaskLifecycleUnderLock,
	type PersistedTaskLifecycleOperation,
} from "./project-task-lifecycle-operation-store";

export { getLifecycleBoardStepCommandId, type LifecycleBoardStep } from "./legacy-backlog-command-receipts";

const log = createTaggedLogger("project-board-command");
const taskLinkSettings = createProjectIntegrationSettingsStore();

function toErrorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export interface ProjectBoardCommandScope {
	projectId: string;
	projectPath: string;
}

type RuntimeCreateTaskCommand = Extract<RuntimeProjectBoardCommand, { kind: "create_task" }>;

export interface ProjectBoardUntitledTaskCreatedEffect {
	type: "untitled_task_created";
	task: Pick<RuntimeCreateTaskCommand, "taskId" | "prompt" | "createdAt" | "agentId">;
}

export interface ProjectBoardPostCommitEvent {
	scope: ProjectBoardCommandScope;
	commandId: string;
	revision: number;
	replayed: boolean;
	effects: readonly ProjectBoardUntitledTaskCreatedEffect[];
}

export type ProjectBoardPostCommitListener = (event: ProjectBoardPostCommitEvent) => Promise<void> | void;

/** Content-free signal for a board mutation committed by this service. */
export interface ProjectBoardCommittedChange {
	projectId: string;
	revision: number;
}

export type ProjectBoardCommittedChangeListener = (change: ProjectBoardCommittedChange) => Promise<void> | void;

export type ExecuteProjectBoardCommandInput = RuntimeProjectBoardCommandEnvelope;
export type ExecuteProjectBoardCommandBatchInput = RuntimeProjectBoardCommandBatchEnvelope;

export interface ProjectBoardCommandServiceDependencies {
	getAuthoritativeSessions: (
		scope: ProjectBoardCommandScope,
	) => Promise<Record<string, RuntimeTaskSessionSummary>> | Record<string, RuntimeTaskSessionSummary>;
	/** Requests client publication after a commit. Invoked synchronously but never awaited. */
	publishAuthoritativeState?: (
		scope: ProjectBoardCommandScope,
		result: ApplyProjectBoardMutationResult,
	) => Promise<void> | void;
}

export class ProjectBoardBaseRefEditConflictError extends Error {
	constructor() {
		super("Cannot change the base ref: the task changed or already has a checkout or chat.");
		this.name = "ProjectBoardBaseRefEditConflictError";
	}
}

export class ProjectBoardTaskLinkPreconditionError extends Error {
	constructor(kind: "pull request" | "Jira") {
		super(`The ${kind} link URL is unsupported or does not match its details. Preview the link again.`);
		this.name = "ProjectBoardTaskLinkPreconditionError";
	}
}

async function validateNewTaskLinks(
	before: RuntimeBoardData,
	after: RuntimeBoardData,
	taskId: string,
	loadSettings: () => Promise<RuntimeProjectIntegrationSettings>,
): Promise<void> {
	const previous = findCardInBoard(before, taskId);
	const next = findCardInBoard(after, taskId);
	// The reducer copies only accepted link values. Ignore stale guards, clears,
	// and existing links so no ordinary board edit depends on integration settings.
	const pullRequest = next?.pullRequestLink;
	if (pullRequest && pullRequest !== previous?.pullRequestLink) {
		const settings = /^http:/i.test(pullRequest.url) ? await loadSettings() : null;
		const parsed = parsePullRequestLink(pullRequest.url, settings?.repoHost);
		// Provider classification can depend on configured hosts; validate only what the URL proves.
		if (
			!parsed ||
			parsed.host !== pullRequest.host ||
			parsed.namespace !== pullRequest.namespace ||
			parsed.repo !== pullRequest.repo ||
			parsed.number !== pullRequest.number
		) {
			throw new ProjectBoardTaskLinkPreconditionError("pull request");
		}
	}
	const jira = next?.jiraLink;
	if (jira && jira !== previous?.jiraLink) {
		const settings = /^http:/i.test(jira.url) ? await loadSettings() : null;
		const parsed = parseJiraLink(jira.url, settings?.jira);
		if (!parsed || parsed.host !== jira.host || parsed.key !== jira.key) {
			throw new ProjectBoardTaskLinkPreconditionError("Jira");
		}
	}
}

export class ProjectBoardLifecycleCommandRequiredError extends Error {
	constructor(readonly commandKind: RuntimeProjectBoardCommand["kind"]) {
		super("This task transition must be performed through the task lifecycle service.");
		this.name = "ProjectBoardLifecycleCommandRequiredError";
	}
}

/**
 * Runtime-owned persistence boundary for prepared board commands.
 *
 * This service handles board persistence and receipt identity, not transport,
 * process, or worktree policy. Durable receipts make ambiguous retries safe.
 */
export class ProjectBoardCommandService {
	private readonly postCommitListeners = new Set<ProjectBoardPostCommitListener>();
	private readonly committedChangeListeners = new Set<ProjectBoardCommittedChangeListener>();
	private runProjectOperation = <T>(_scope: ProjectBoardCommandScope, operation: () => Promise<T>): Promise<T> =>
		operation();

	constructor(private readonly dependencies: ProjectBoardCommandServiceDependencies) {}

	setProjectOperationRunner(
		runner: <T>(scope: ProjectBoardCommandScope, operation: () => Promise<T>) => Promise<T>,
	): void {
		this.runProjectOperation = runner;
	}

	subscribeToPostCommitEffects(listener: ProjectBoardPostCommitListener): () => void {
		this.postCommitListeners.add(listener);
		return () => {
			this.postCommitListeners.delete(listener);
		};
	}

	/** Fires only after a real board change, never on a receipt replay or session-only write. */
	subscribeToCommittedBoardChanges(listener: ProjectBoardCommittedChangeListener): () => void {
		this.committedChangeListeners.add(listener);
		return () => {
			this.committedChangeListeners.delete(listener);
		};
	}

	async execute(
		scope: ProjectBoardCommandScope,
		input: ExecuteProjectBoardCommandInput,
	): Promise<ApplyProjectBoardMutationResult> {
		const envelope = runtimeProjectBoardCommandEnvelopeSchema.parse(input);
		return await this.executeBatch(scope, {
			commandId: envelope.commandId,
			expectedRevision: envelope.expectedRevision,
			commands: [envelope.command],
		});
	}

	async executeBatch(
		scope: ProjectBoardCommandScope,
		input: ExecuteProjectBoardCommandBatchInput,
	): Promise<ApplyProjectBoardMutationResult> {
		return await this.commitBatch(scope, runtimeProjectBoardCommandBatchEnvelopeSchema.parse(input));
	}

	/** Server-only step execution. Legacy compatibility is limited to the durable lifecycle operation. */
	async executeLifecycleStep(
		scope: ProjectBoardCommandScope,
		input: ExecuteProjectBoardCommandInput,
		operation: PersistedTaskLifecycleOperation,
		step: LifecycleBoardStep,
	): Promise<ApplyProjectBoardMutationResult> {
		const { commandId, expectedRevision, command } = runtimeProjectBoardCommandEnvelopeSchema.parse(input);
		const legacyFingerprints = this.getLifecycleStepLegacyFingerprints(scope, commandId, command, operation, step);
		return await this.commitBatch(
			scope,
			{ commandId, expectedRevision, commands: [command] },
			{ operation, legacyFingerprints },
		);
	}

	/** Look for an already committed step even if its original source-column guard no longer holds. */
	async replayLifecycleStep(
		scope: ProjectBoardCommandScope,
		input: ExecuteProjectBoardCommandInput,
		operation: PersistedTaskLifecycleOperation,
		step: LifecycleBoardStep,
	): Promise<ApplyProjectBoardMutationResult | null> {
		const { commandId, command } = runtimeProjectBoardCommandEnvelopeSchema.parse(input);
		const legacyFingerprints = this.getLifecycleStepLegacyFingerprints(scope, commandId, command, operation, step);
		return await this.runProjectOperation(scope, async () => {
			const sessions = await this.dependencies.getAuthoritativeSessions(scope);
			return await replayProjectBoardCommand(scope.projectPath, sessions, {
				commandId,
				fingerprint: fingerprintBoardCommandPayload([command]),
				legacyFingerprints,
			});
		});
	}

	private getLifecycleStepLegacyFingerprints(
		scope: ProjectBoardCommandScope,
		commandId: string,
		command: RuntimeProjectBoardCommand,
		operation: PersistedTaskLifecycleOperation,
		step: LifecycleBoardStep,
	): string[] {
		if (
			operation.projectId !== scope.projectId ||
			commandId !== getLifecycleBoardStepCommandId(operation.operationId, step)
		) {
			throw new Error("Board step is not associated with the supplied lifecycle operation.");
		}
		return getLegacyLifecycleBoardFingerprints(command, operation, step);
	}

	private async commitBatch(
		scope: ProjectBoardCommandScope,
		envelope: ExecuteProjectBoardCommandBatchInput,
		lifecycle?: { operation: PersistedTaskLifecycleOperation; legacyFingerprints: readonly string[] },
	): Promise<ApplyProjectBoardMutationResult> {
		return await this.runProjectOperation(scope, async () => {
			const fingerprint = fingerprintBoardCommandPayload(envelope.commands);
			const sessions = await this.dependencies.getAuthoritativeSessions(scope);
			const result = await applyProjectBoardMutation(scope.projectPath, {
				expectedRevision: envelope.expectedRevision,
				sessions,
				commandIdentity: {
					commandId: envelope.commandId,
					fingerprint,
					legacyFingerprints: lifecycle?.legacyFingerprints,
				},
				mutate: (board) => {
					const operation = lifecycle?.operation;
					const stepCommand = envelope.commands[0];
					if (operation && stepCommand && stepCommand.kind !== "create_task") {
						// An exact receipt attests to the historical write, not the identity
						// of today's card. Guard first-seen mutations under the project lock.
						const matchesTask =
							stepCommand.kind === "delete_tasks"
								? stepCommand.taskIds.length === 1 && stepCommand.taskIds[0] === operation.taskId
								: "taskId" in stepCommand && stepCommand.taskId === operation.taskId;
						if (
							!matchesTask ||
							findCardInBoard(board, operation.taskId)?.createdAt !== operation.taskCreatedAt ||
							(stepCommand.kind === "patch_task" &&
								(operation.kind !== "restore" || getTaskColumnId(board, operation.taskId) !== "review"))
						)
							return { board, changed: false };
					}
					return applyProjectBoardCommands(board, envelope.commands);
				},
				validateMutationUnderLock: async (before, after) => {
					let validatedLinkTasks: Set<string> | undefined;
					let linkSettings: Promise<RuntimeProjectIntegrationSettings> | undefined;
					for (const command of envelope.commands) {
						if (command.kind === "set_task_links") {
							if (validatedLinkTasks?.has(command.taskId)) continue;
							validatedLinkTasks ??= new Set();
							validatedLinkTasks.add(command.taskId);
							await validateNewTaskLinks(before, after, command.taskId, () => {
								linkSettings ??= taskLinkSettings.load(scope.projectId);
								return linkSettings;
							});
							continue;
						}
						if (command.kind !== "update_task" || !command.unassignedBaseRefChange) continue;
						const task = findCardInBoard(before, command.taskId);
						if (
							!task ||
							task.createdAt !== command.expectedTaskCreatedAt ||
							getTaskColumnId(before, command.taskId) !== "review" ||
							task.baseRef !== command.unassignedBaseRefChange.expected ||
							task.workingDirectory ||
							(await hasPendingTaskLifecycleUnderLock(scope, task))
						) {
							throw new ProjectBoardBaseRefEditConflictError();
						}
						const persistedSessions = (await readProjectSessionsUnderLock(scope.projectId)).sessions;
						const taskRoot = join(getTaskWorktreesHomePath(), normalizeTaskIdForWorktreePath(task.id));
						if (
							[sessions[task.id], persistedSessions[task.id]].some(
								(summary) =>
									summary && sessionSummaryMatchesTask(task, summary) && hasTaskSessionEvidence(summary),
							) ||
							// A failed launch or project rename can leave a workspace without projected metadata.
							(await taskWorktreeEntryExists(taskRoot)) ||
							(await findTaskPatch(task.id))
						) {
							throw new ProjectBoardBaseRefEditConflictError();
						}
					}
					if (!envelope.commands.some((command) => "pinned" in command && command.pinned === true)) return;
					const previouslyPinned = new Set(
						before.columns.flatMap((column) => column.cards.filter((card) => card.pinned).map((card) => card.id)),
					);
					const newlyPinned = after.columns
						.flatMap((column) => column.cards)
						.filter((card) => card.pinned && !previouslyPinned.has(card.id));
					await assertTaskPinsAllowedUnderLock(scope, newlyPinned);
				},
			});
			this.requestPublication(scope, result, "authoritative board state publication failed", envelope.commandId);
			this.publishCommittedBoardChange(scope.projectId, result);
			this.publishPostCommitEffects(scope, envelope.commandId, envelope.commands, result);
			return result;
		});
	}

	async executeClientBatch(
		scope: ProjectBoardCommandScope,
		input: ExecuteProjectBoardCommandBatchInput,
	): Promise<ApplyProjectBoardMutationResult> {
		const envelope = runtimeProjectBoardCommandBatchEnvelopeSchema.parse(input);
		const managed = envelope.commands.find(isLifecycleManagedBoardCommand);
		if (managed) {
			throw new ProjectBoardLifecycleCommandRequiredError(managed.kind);
		}
		return await this.executeBatch(scope, envelope);
	}

	async reconcileRuntimeSessions(scope: ProjectBoardCommandScope): Promise<ApplyProjectBoardMutationResult> {
		const sessions = await this.dependencies.getAuthoritativeSessions(scope);
		return await this.persistRuntimeProjection(scope, sessions, (board) =>
			projectRuntimeSessionsOntoBoard(board, Object.values(sessions), scope.projectPath),
		);
	}

	/** Internal relocation commit. The caller has stopped and detached every project writer. */
	async relocateProjectPaths(
		projectId: string,
		oldPath: string,
		newPath: string,
		taskWorkingDirectories: Readonly<Record<string, string>>,
	): Promise<ApplyProjectBoardMutationResult> {
		const saved = await loadSavedProjectStateById(projectId);
		if (!saved) throw new Error("Project no longer exists.");
		const rebasePath = (path: string): string => {
			const child = relative(oldPath, path);
			return child === "" || (!isAbsolute(child) && child !== ".." && !child.startsWith(`..${sep}`))
				? resolve(newPath, child)
				: path;
		};
		const sessions = Object.fromEntries(
			Object.entries(saved.sessions).map(([taskId, session]) => [
				taskId,
				{
					...normalizeRuntimeTaskSessionSummary(session, { invalidateNativeWorkEvidence: true }),
					sessionLaunchPath: session.sessionLaunchPath ? rebasePath(session.sessionLaunchPath) : null,
					pid: null,
					startupRecoveryRequired: false,
				},
			]),
		);
		const result = await applyProjectBoardMutationById(projectId, {
			sessions,
			persistSessionsOnNoop: true,
			mutate: (board) => {
				let changed = false;
				const columns = board.columns.map((column) => ({
					...column,
					cards: column.cards.map((card) => {
						const workingDirectory =
							taskWorkingDirectories[card.id] ??
							(card.workingDirectory ? rebasePath(card.workingDirectory) : card.workingDirectory);
						if (workingDirectory === card.workingDirectory) return card;
						changed = true;
						return { ...card, workingDirectory };
					}),
				}));
				return { board: changed ? { ...board, columns } : board, changed };
			},
		});
		this.publishCommittedBoardChange(projectId, result);
		return result;
	}

	/** Record a prepared task workspace, without giving its terminal board or agent lifecycle authority. */
	async assignPreparedTaskWorktree(
		scope: ProjectBoardCommandScope,
		input: {
			taskId: string;
			taskCreatedAt: number;
			baseRef: string;
			branch?: string | null;
			observedBranch: string | null;
			path: string;
		},
	): Promise<void> {
		await this.executeInternalMutation(
			scope,
			(board) => {
				const card = findCardInBoard(board, input.taskId);
				if (!card || card.workingDirectory) return { board, changed: false };
				const result = patchTask(board, card.id, { workingDirectory: input.path, useWorktree: true }, Date.now());
				return { board: result.board, changed: result.updated };
			},
			async (board) => {
				const card = findCardInBoard(board, input.taskId);
				if (
					!card ||
					card.createdAt !== input.taskCreatedAt ||
					getTaskColumnId(board, input.taskId) === "trash" ||
					card.useWorktree === false ||
					card.baseRef !== input.baseRef ||
					(await hasPendingTaskLifecycleUnderLock(scope, card))
				) {
					throw new Error("The task checkout changed while its worktree was being prepared.");
				}
				if (
					card.workingDirectory &&
					!areFileSystemPathsEqual(card.workingDirectory, input.path) &&
					(await getTaskWorktreePathKey(card.workingDirectory)) !== (await getTaskWorktreePathKey(input.path))
				) {
					throw new Error("The task now has a different checkout.");
				}
				if (
					card.branch !== input.branch &&
					!(card.workingDirectory && input.observedBranch && card.branch === input.observedBranch)
				) {
					throw new Error("The task branch changed while its worktree was being prepared.");
				}
			},
		);
	}

	async reconcileRuntimeMetadata(
		scope: ProjectBoardCommandScope,
		metadata: RuntimeProjectMetadata,
	): Promise<ApplyProjectBoardMutationResult> {
		const sessions = await this.dependencies.getAuthoritativeSessions(scope);
		return await this.persistRuntimeProjection(scope, sessions, (board) =>
			projectRuntimeTaskMetadataOntoBoard(board, metadata.taskWorktrees, scope.projectPath),
		);
	}

	async reconcileRuntimeTaskBaseRef(
		scope: ProjectBoardCommandScope,
		taskId: string,
		baseRef: string,
	): Promise<ApplyProjectBoardMutationResult> {
		const sessions = await this.dependencies.getAuthoritativeSessions(scope);
		return await this.persistRuntimeProjection(scope, sessions, (board) =>
			projectRuntimeTaskBaseRefOntoBoard(board, taskId, baseRef),
		);
	}

	/** Assign a comparison ref to branchless folder tasks before enabling Git. */
	async resolveMissingTaskBaseRefs(
		scope: ProjectBoardCommandScope,
		baseRef: string,
	): Promise<ApplyProjectBoardMutationResult> {
		if (!baseRef.trim()) throw new Error("A Git base ref is required to enable Git.");
		return await this.executeInternalMutation(scope, (board) => {
			let changed = false;
			const columns = board.columns.map((column) => ({
				...column,
				cards: column.cards.map((card) => {
					if (card.baseRef.trim()) return card;
					changed = true;
					return { ...card, baseRef, updatedAt: Date.now() };
				}),
			}));
			return { board: changed ? { ...board, columns } : board, changed };
		});
	}

	async setGeneratedTaskTitle(
		scope: ProjectBoardCommandScope,
		taskId: string,
		taskCreatedAt: number,
		title: string,
		updatedAt: number = Date.now(),
		options: {
			expectedTitle?: string | null;
			/** null expects missing legacy provenance; omission keeps the automatic-title guard. */
			expectedAutoGenerated?: boolean | null;
			isCurrent?: (board: RuntimeBoardData) => boolean;
		} = {},
	): Promise<ApplyProjectBoardMutationResult> {
		return await this.executeInternalMutation(scope, (board) => {
			const card = findCardInBoard(board, taskId);
			const expectedTitle = options.expectedTitle ?? null;
			const expectedAutoGenerated = options.expectedAutoGenerated;
			if (
				!card ||
				card.createdAt !== taskCreatedAt ||
				card.title !== expectedTitle ||
				(expectedAutoGenerated === undefined
					? card.titleAutoGenerated === false
					: (card.titleAutoGenerated ?? null) !== expectedAutoGenerated) ||
				(options.isCurrent && !options.isCurrent(board))
			) {
				return { board, changed: false };
			}
			const normalizedTitle = title.trim();
			if (!normalizedTitle || card.title?.trim() === normalizedTitle) {
				return { board, changed: false };
			}
			return {
				board: {
					...board,
					columns: board.columns.map((column) => ({
						...column,
						cards: column.cards.map((candidate) =>
							candidate === card
								? { ...candidate, title: normalizedTitle, titleAutoGenerated: true, updatedAt }
								: candidate,
						),
					})),
				},
				changed: true,
			};
		});
	}

	private publishCommittedBoardChange(projectId: string, result: ApplyProjectBoardMutationResult): void {
		if (!result.changed) return;
		const change: ProjectBoardCommittedChange = { projectId, revision: result.state.revision };
		for (const listener of this.committedChangeListeners) {
			try {
				void Promise.resolve(listener(change)).catch((error) => {
					log.warn("board committed-change listener failed", {
						projectId,
						error: toErrorMessage(error),
					});
				});
			} catch (error) {
				log.warn("board committed-change listener failed", {
					projectId,
					error: toErrorMessage(error),
				});
			}
		}
	}

	private publishPostCommitEffects(
		scope: ProjectBoardCommandScope,
		commandId: string,
		commands: readonly RuntimeProjectBoardCommand[],
		result: ApplyProjectBoardMutationResult,
	): void {
		if (!result.acceptedChange || this.postCommitListeners.size === 0) {
			return;
		}
		const seenTaskIds = new Set<string>();
		const effects: ProjectBoardUntitledTaskCreatedEffect[] = [];
		for (const command of commands) {
			if (command.kind !== "create_task" || seenTaskIds.has(command.taskId)) {
				continue;
			}
			seenTaskIds.add(command.taskId);
			const card = findCardInBoard(result.state.board, command.taskId);
			if (card?.createdAt !== command.createdAt || card.title !== null) {
				continue;
			}
			effects.push({
				type: "untitled_task_created",
				task: {
					taskId: card.id,
					prompt: card.prompt,
					createdAt: card.createdAt,
					...(card.agentId ? { agentId: card.agentId } : {}),
				},
			});
		}
		if (effects.length === 0) {
			return;
		}
		const event: ProjectBoardPostCommitEvent = {
			scope,
			commandId,
			revision: result.state.revision,
			replayed: result.replayed,
			effects,
		};
		for (const listener of this.postCommitListeners) {
			try {
				void Promise.resolve(listener(event)).catch((error) => {
					log.warn("board post-commit listener failed", {
						projectId: scope.projectId,
						commandId,
						error: toErrorMessage(error),
					});
				});
			} catch (error) {
				log.warn("board post-commit listener failed", {
					projectId: scope.projectId,
					commandId,
					error: toErrorMessage(error),
				});
			}
		}
	}

	private async executeInternalMutation(
		scope: ProjectBoardCommandScope,
		mutate: Parameters<typeof applyProjectBoardMutation>[1]["mutate"],
		validateMutationUnderLock?: Parameters<typeof applyProjectBoardMutation>[1]["validateMutationUnderLock"],
	): Promise<ApplyProjectBoardMutationResult> {
		return await this.runProjectOperation(scope, async () => {
			const sessions = await this.dependencies.getAuthoritativeSessions(scope);
			return await this.persistRuntimeProjection(scope, sessions, mutate, validateMutationUnderLock);
		});
	}

	/** Runtime persistence/metadata owners are explicitly detached and drained before relocation commits.
	 * Their final writes must remain outside admission or that drain would wait behind its own exclusion.
	 */
	private async persistRuntimeProjection(
		scope: ProjectBoardCommandScope,
		sessions: Record<string, RuntimeTaskSessionSummary>,
		mutate: Parameters<typeof applyProjectBoardMutation>[1]["mutate"],
		validateMutationUnderLock?: Parameters<typeof applyProjectBoardMutation>[1]["validateMutationUnderLock"],
	): Promise<ApplyProjectBoardMutationResult> {
		const result = await applyProjectBoardMutationById(scope.projectId, {
			sessions,
			persistSessionsOnNoop: true,
			mutate,
			validateMutationUnderLock,
		});
		if (result.changed) {
			this.requestPublication(scope, result, "authoritative runtime projection publication failed");
			this.publishCommittedBoardChange(scope.projectId, result);
		}
		return result;
	}

	/**
	 * Persistence has already committed. Publication is a wake-up hint for
	 * connected clients, so its Git/availability work never extends the
	 * command, hook-durability, or projection caller's path; a later
	 * publication, replay, or reconnect delivers the same authoritative state.
	 */
	private requestPublication(
		scope: ProjectBoardCommandScope,
		result: ApplyProjectBoardMutationResult,
		failureMessage: string,
		commandId?: string,
	): void {
		const publish = this.dependencies.publishAuthoritativeState;
		if (!publish) return;
		const logFailure = (error: unknown): void => {
			log.warn(failureMessage, {
				projectId: scope.projectId,
				...(commandId ? { commandId } : {}),
				error: toErrorMessage(error),
			});
		};
		try {
			void Promise.resolve(publish(scope, result)).catch(logFailure);
		} catch (error) {
			logFailure(error);
		}
	}
}
