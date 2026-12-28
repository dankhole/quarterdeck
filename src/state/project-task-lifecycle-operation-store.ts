import { createHash } from "node:crypto";
import { readFile, rename } from "node:fs/promises";
import { z } from "zod";

import {
	createTaggedLogger,
	isRuntimeTaskImageRef,
	type RuntimeTaskLifecycleCommand,
	type RuntimeTaskLifecycleOperation,
	runtimeTaskLifecycleCommandSchema,
	runtimeTaskLifecycleOperationSchema,
} from "../core";
import { isNodeError, lockedFileSystem } from "../fs";
import type { ProjectBoardCommandScope } from "./project-board-command-service";
import { getProjectDirectoryLockRequest, getProjectLifecycleOperationsPath } from "./project-state-utils";
import { assertRuntimeWriteAdmission } from "./runtime-write-admission.js";
import { toTaskImageReference } from "./task-image-store";

const MAX_TERMINAL_OPERATIONS = 200;
const log = createTaggedLogger("task-lifecycle-journal");

const persistedOperationSchema = runtimeTaskLifecycleOperationSchema.extend({
	fingerprint: z.string(),
	command: runtimeTaskLifecycleCommandSchema,
	attempt: z.number().int().positive(),
	warning: z.string().nullable(),
	error: z.string().nullable(),
});
export type PersistedTaskLifecycleOperation = z.infer<typeof persistedOperationSchema>;

const operationJournalSchema = z.object({
	version: z.literal(1),
	operations: z.array(persistedOperationSchema),
});
type OperationJournal = z.infer<typeof operationJournalSchema>;

const EMPTY_JOURNAL: OperationJournal = { version: 1, operations: [] };

export class ProjectTaskLifecycleIdentityConflictError extends Error {
	constructor(readonly operationId: string) {
		super(`Task lifecycle operation "${operationId}" was already used with different content.`);
		this.name = "ProjectTaskLifecycleIdentityConflictError";
	}
}

export class ProjectTaskLifecycleBusyError extends Error {
	constructor(
		readonly operationId: string,
		readonly activeOperationId: string,
	) {
		super(`Task already has an active lifecycle operation "${activeOperationId}".`);
		this.name = "ProjectTaskLifecycleBusyError";
	}
}

export class ProjectTaskLifecycleJournalCorruptionError extends Error {
	constructor(
		readonly projectId: string,
		readonly backupPath: string | null,
	) {
		super(`Task lifecycle journal for project "${projectId}" is invalid.`);
		this.name = "ProjectTaskLifecycleJournalCorruptionError";
	}
}

function isTerminal(operation: RuntimeTaskLifecycleOperation): boolean {
	return operation.status !== "pending";
}

function getTaskIdentity(command: RuntimeTaskLifecycleCommand): { taskId: string; taskCreatedAt: number } {
	return command.kind === "create_and_start"
		? { taskId: command.task.taskId, taskCreatedAt: command.task.createdAt }
		: { taskId: command.taskId, taskCreatedAt: command.taskCreatedAt };
}

function getColumns(command: RuntimeTaskLifecycleCommand): {
	sourceColumnId: RuntimeTaskLifecycleOperation["sourceColumnId"];
	targetColumnId: RuntimeTaskLifecycleOperation["targetColumnId"];
} {
	switch (command.kind) {
		case "create_and_start":
		case "start":
			return { sourceColumnId: "review", targetColumnId: "in_progress" };
		case "trash":
			return { sourceColumnId: command.sourceColumnId, targetColumnId: "trash" };
		case "restore":
			return { sourceColumnId: "trash", targetColumnId: "review" };
		default:
			return { sourceColumnId: null, targetColumnId: null };
	}
}

function fingerprintLifecyclePayload(command: object): string {
	const semanticCommand = { ...command, cols: undefined, rows: undefined };
	return createHash("sha256").update(JSON.stringify(semanticCommand)).digest("hex");
}

export function fingerprintTaskLifecycleCommand(command: RuntimeTaskLifecycleCommand): string {
	return fingerprintLifecyclePayload(command);
}

function matchesLegacyBacklogTrashFingerprint(command: RuntimeTaskLifecycleCommand, fingerprint: string): boolean {
	return (
		command.kind === "trash" &&
		command.sourceColumnId === "review" &&
		fingerprintLifecyclePayload({ ...command, sourceColumnId: "backlog" }) === fingerprint
	);
}

/** Read-only decoder shared with maintenance. Never repairs or rewrites the supplied journal. */
export function parseTaskLifecycleJournal(raw: string): OperationJournal {
	// Normalize old columns for runtime execution without touching fingerprints.
	// In particular, terminal commands may have been compacted since hashing.
	const migrated: unknown = JSON.parse(raw, (_key, value: unknown) => {
		if (typeof value !== "object" || value === null || !("operationId" in value) || !("command" in value))
			return value;
		const operation = value as Record<string, unknown>;
		const command = operation.command;
		if (
			typeof command === "object" &&
			command !== null &&
			"kind" in command &&
			command.kind === "trash" &&
			"sourceColumnId" in command &&
			command.sourceColumnId === "backlog"
		) {
			operation.command = { ...command, sourceColumnId: "review" };
		}
		if (operation.sourceColumnId === "backlog") operation.sourceColumnId = "review";
		if (operation.targetColumnId === "backlog") operation.targetColumnId = "review";
		return operation;
	});
	return operationJournalSchema.parse(migrated);
}

async function readJournal(scope: ProjectBoardCommandScope): Promise<OperationJournal> {
	const path = getProjectLifecycleOperationsPath(scope.projectId);
	let raw: string;
	try {
		raw = await readFile(path, "utf8");
	} catch (error) {
		if (isNodeError(error, "ENOENT")) {
			return EMPTY_JOURNAL;
		}
		throw error;
	}
	try {
		return parseTaskLifecycleJournal(raw);
	} catch (error) {
		const backupPath = `${path}.corrupt-${Date.now()}`;
		let persistedBackupPath: string | null = null;
		try {
			assertRuntimeWriteAdmission(path);
			await rename(path, backupPath);
			persistedBackupPath = backupPath;
		} catch (backupError) {
			log.error("failed to back up corrupt lifecycle journal", {
				projectId: scope.projectId,
				error: backupError instanceof Error ? backupError.message : String(backupError),
			});
		}
		log.error("task lifecycle journal is corrupt", {
			projectId: scope.projectId,
			backupPath: persistedBackupPath,
			error: error instanceof Error ? error.message : String(error),
		});
		throw new ProjectTaskLifecycleJournalCorruptionError(scope.projectId, persistedBackupPath);
	}
}

/**
 * Retained terminal operations keep attachment metadata but not image bytes.
 * Pending operations keep the exact command: crash recovery replays it, and
 * its board-step and lifecycle fingerprints must match the originals. Terminal
 * replay compares the incoming command with the stored fingerprint only.
 */
function compactTerminalOperation(operation: PersistedTaskLifecycleOperation): PersistedTaskLifecycleOperation {
	const command = operation.command;
	if (!isTerminal(operation) || command.kind !== "create_and_start") return operation;
	const images = command.task.images;
	if (!images?.some((image) => !isRuntimeTaskImageRef(image))) return operation;
	return {
		...operation,
		command: { ...command, task: { ...command.task, images: images.map(toTaskImageReference) } },
	};
}

function pruneJournal(journal: OperationJournal): OperationJournal {
	const active = journal.operations.filter((operation) => !isTerminal(operation));
	const terminal = journal.operations
		.filter(isTerminal)
		.sort((left, right) => right.updatedAt - left.updatedAt)
		.slice(0, MAX_TERMINAL_OPERATIONS)
		.map(compactTerminalOperation);
	return { version: 1, operations: [...active, ...terminal] };
}

async function writeJournal(scope: ProjectBoardCommandScope, journal: OperationJournal): Promise<void> {
	await lockedFileSystem.writeJsonFileAtomic(
		getProjectLifecycleOperationsPath(scope.projectId),
		pruneJournal(journal),
		{
			lock: null,
		},
	);
}

/** Caller must hold the project directory lock shared with lifecycle begin/finish. */
export async function assertTaskPinsAllowedUnderLock(
	scope: ProjectBoardCommandScope,
	tasks: readonly { id: string; createdAt: number }[],
): Promise<void> {
	if (tasks.length === 0) return;
	const journal = await readJournal(scope);
	const deleting = journal.operations.some(
		(operation) =>
			operation.kind === "delete" &&
			operation.status === "pending" &&
			tasks.some((task) => task.id === operation.taskId && task.createdAt === operation.taskCreatedAt),
	);
	if (deleting) {
		throw new Error("Cannot pin a task while its permanent deletion is in progress.");
	}
}

/** Caller must hold the project directory lock shared with lifecycle begin/finish. */
export async function hasPendingTaskLifecycleUnderLock(
	scope: ProjectBoardCommandScope,
	task: { id: string; createdAt: number },
): Promise<boolean> {
	const journal = await readJournal(scope);
	return journal.operations.some(
		(operation) =>
			operation.status === "pending" && operation.taskId === task.id && operation.taskCreatedAt === task.createdAt,
	);
}

export class ProjectTaskLifecycleOperationStore {
	async begin(
		scope: ProjectBoardCommandScope,
		commandInput: RuntimeTaskLifecycleCommand,
	): Promise<{ operation: PersistedTaskLifecycleOperation; replayed: boolean }> {
		const command = runtimeTaskLifecycleCommandSchema.parse(commandInput);
		const fingerprint = fingerprintTaskLifecycleCommand(command);
		return await lockedFileSystem.withLock(getProjectDirectoryLockRequest(scope.projectId), async () => {
			const journal = await readJournal(scope);
			const existing = journal.operations.find((candidate) => candidate.operationId === command.operationId);
			if (existing) {
				if (
					existing.fingerprint !== fingerprint &&
					!matchesLegacyBacklogTrashFingerprint(command, existing.fingerprint)
				) {
					throw new ProjectTaskLifecycleIdentityConflictError(command.operationId);
				}
				if (isTerminal(existing)) return { operation: existing, replayed: true };
				// A same-ID client retry is recovery too. Neither path may regain
				// first-attempt privileges (notably worktree setup and fresh launch).
				const operation = { ...existing, attempt: existing.attempt + 1, updatedAt: Date.now() };
				await writeJournal(scope, {
					...journal,
					operations: journal.operations.map((entry) => (entry === existing ? operation : entry)),
				});
				return { operation, replayed: true };
			}

			const identity = getTaskIdentity(command);
			const active = journal.operations.find(
				(candidate) =>
					candidate.status === "pending" &&
					candidate.taskId === identity.taskId &&
					candidate.taskCreatedAt === identity.taskCreatedAt,
			);
			if (active) {
				throw new ProjectTaskLifecycleBusyError(command.operationId, active.operationId);
			}

			const now = Date.now();
			const columns = getColumns(command);
			const operation: PersistedTaskLifecycleOperation = {
				operationId: command.operationId,
				fingerprint,
				command,
				attempt: 1,
				projectId: scope.projectId,
				taskId: identity.taskId,
				taskCreatedAt: identity.taskCreatedAt,
				kind: command.kind,
				status: "pending",
				phase: "requested",
				...columns,
				acceptedBoardRevision: null,
				launchOperationId:
					command.kind === "start" || command.kind === "restore" || command.kind === "restart"
						? command.operationId
						: command.kind === "create_and_start"
							? command.operationId
							: null,
				outcomeCode: null,
				requestedAt: now,
				updatedAt: now,
				completedAt: null,
				warning: null,
				error: null,
			};
			await writeJournal(scope, {
				version: 1,
				operations: [...journal.operations, operation],
			});
			return { operation, replayed: false };
		});
	}

	async update(
		scope: ProjectBoardCommandScope,
		operationId: string,
		updater: (operation: PersistedTaskLifecycleOperation) => PersistedTaskLifecycleOperation,
	): Promise<PersistedTaskLifecycleOperation> {
		return await lockedFileSystem.withLock(getProjectDirectoryLockRequest(scope.projectId), async () => {
			const journal = await readJournal(scope);
			const index = journal.operations.findIndex((candidate) => candidate.operationId === operationId);
			const current = journal.operations[index];
			if (index < 0 || !current) {
				throw new Error(`Task lifecycle operation "${operationId}" was not found.`);
			}
			// A late response failure cannot rewrite a durable terminal outcome.
			// Still run normal journal compaction and legacy normalization on update.
			const next = isTerminal(current)
				? current
				: persistedOperationSchema.parse({
						...updater(current),
						operationId: current.operationId,
						fingerprint: current.fingerprint,
						command: current.command,
						projectId: current.projectId,
						taskId: current.taskId,
						taskCreatedAt: current.taskCreatedAt,
						kind: current.kind,
						updatedAt: Date.now(),
					});
			const operations = journal.operations.slice();
			operations[index] = next;
			await writeJournal(scope, { version: 1, operations });
			return next;
		});
	}

	async get(scope: ProjectBoardCommandScope, operationId: string): Promise<PersistedTaskLifecycleOperation | null> {
		return await lockedFileSystem.withLock(getProjectDirectoryLockRequest(scope.projectId), async () => {
			const journal = await readJournal(scope);
			return journal.operations.find((candidate) => candidate.operationId === operationId) ?? null;
		});
	}

	async listActive(scope: ProjectBoardCommandScope): Promise<PersistedTaskLifecycleOperation[]> {
		return await lockedFileSystem.withLock(getProjectDirectoryLockRequest(scope.projectId), async () => {
			const journal = await readJournal(scope);
			return journal.operations.filter((operation) => operation.status === "pending");
		});
	}
}
