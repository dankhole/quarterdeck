import { access, open, readFile, stat, unlink } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";

import { runtimeBoardDataSchema, runtimePersistedBoardDataSchema, runtimeTaskSessionSummarySchema } from "../core";
import { lockedFileSystem } from "../fs/locked-file-system";
import { isNodeError } from "../fs/node-error";
import { migrateLegacyBacklog } from "./legacy-backlog-migration";
import {
	getProjectBoardPath,
	getProjectDirectoryLockRequest,
	getProjectDirectoryPath,
	getProjectMetaPath,
	getProjectSessionsPath,
} from "./project-state-utils";
import { assertRuntimeWriteAdmission } from "./runtime-write-admission.js";

export interface ProjectStateMeta {
	revision: number;
	updatedAt: number;
	recentBoardCommands: ProjectBoardCommandReceipt[];
}

export interface ProjectBoardCommandReceipt {
	commandId: string;
	fingerprint: string;
	revision: number;
	appliedAt: number;
	acceptedChange: boolean;
}

export const MAX_RECENT_BOARD_COMMAND_RECEIPTS = 256;

const projectBoardCommandReceiptSchema = z.object({
	commandId: z.string().min(1).max(128),
	fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
	revision: z.number().int().nonnegative(),
	appliedAt: z.number().finite().nonnegative(),
	acceptedChange: z.boolean(),
});

export const projectStateMetaSchema = z.object({
	revision: z.number().int().nonnegative(),
	updatedAt: z.number(),
	recentBoardCommands: z
		.array(projectBoardCommandReceiptSchema)
		.max(MAX_RECENT_BOARD_COMMAND_RECEIPTS)
		.optional()
		.default([]),
});

// New commits are reference-only: inline task image bytes must be externalized
// to the project image store before the journal is written.
const projectStateTransactionSchema = z.object({
	version: z.literal(1),
	board: runtimePersistedBoardDataSchema,
	sessions: z.record(z.string(), runtimeTaskSessionSummarySchema),
	meta: projectStateMetaSchema,
});

// Recover committed receipts and sessions unchanged. Fold old Backlog cards
// into Review and strip retired card fields before installing the board; keep
// inline images intact until the next runtime write externalizes them.
const recoveredProjectStateTransactionSchema = projectStateTransactionSchema.extend({
	board: z.preprocess(migrateLegacyBacklog, runtimeBoardDataSchema),
});

type ProjectStateTransaction = z.infer<typeof projectStateTransactionSchema>;
type RecoveredProjectStateTransaction = z.infer<typeof recoveredProjectStateTransactionSchema>;

// Per-project count of installs started by this process. Lock-free derived
// readers compare it alongside file identity, so this runtime's own commits
// invalidate them without relying on filesystem timestamp resolution.
const installGenerations = new Map<string, number>();

function advanceProjectStateInstallGeneration(projectId: string): void {
	installGenerations.set(projectId, (installGenerations.get(projectId) ?? 0) + 1);
}

/** Changes before any destination file of an in-process install (commit or recovery) is replaced. */
export function getProjectStateInstallGeneration(projectId: string): number {
	return installGenerations.get(projectId) ?? 0;
}

export function getProjectStateTransactionPath(projectId: string): string {
	return join(getProjectDirectoryPath(projectId), "state-transaction.json");
}

export async function readProjectStateFileToken(path: string): Promise<string> {
	try {
		// Committed files are replaced by atomic rename. Include ctime for in-place edits.
		const info = await stat(path, { bigint: true });
		return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(":");
	} catch (error) {
		if (isNodeError(error, "ENOENT")) return "absent";
		throw error;
	}
}

/** True while a commit record awaits installation. */
export async function hasPendingProjectStateTransaction(projectId: string): Promise<boolean> {
	try {
		await access(getProjectStateTransactionPath(projectId));
		return true;
	} catch (error) {
		if (isNodeError(error, "ENOENT")) return false;
		throw error;
	}
}

async function syncFile(path: string): Promise<void> {
	// Windows FlushFileBuffers requires a writable file handle.
	const handle = await open(path, "r+");
	try {
		await handle.sync();
	} finally {
		await handle.close();
	}
}

async function syncProjectDirectory(projectId: string): Promise<void> {
	// Node cannot open directories for fsync on Windows. File contents are still
	// flushed there; rename durability follows the platform filesystem contract.
	if (process.platform === "win32") return;
	const handle = await open(getProjectDirectoryPath(projectId), "r");
	try {
		await handle.sync();
	} finally {
		await handle.close();
	}
}

/** Caller must hold the project directory lock throughout installation. */
async function installProjectStateTransaction(
	projectId: string,
	transaction: ProjectStateTransaction | RecoveredProjectStateTransaction,
): Promise<void> {
	// Flush the journal before replacing any destination, including on recovery
	// of a writer that died immediately after the journal rename.
	await syncFile(getProjectStateTransactionPath(projectId));
	await syncProjectDirectory(projectId);
	for (const [path, payload, compact] of [
		[getProjectBoardPath(projectId), transaction.board, false],
		[getProjectSessionsPath(projectId), transaction.sessions, true],
		[getProjectMetaPath(projectId), transaction.meta, false],
	] as const) {
		await lockedFileSystem.writeJsonFileAtomic(path, payload, { lock: null, compact });
		await syncFile(path);
	}
	// Destination renames must reach disk before the recovery record is removed.
	await syncProjectDirectory(projectId);
	assertRuntimeWriteAdmission(getProjectStateTransactionPath(projectId));
	await unlink(getProjectStateTransactionPath(projectId));
	await syncProjectDirectory(projectId);
}

/**
 * The atomic journal rename commits the complete next state. A failed install
 * leaves the journal intact; every subsequent reader/writer finishes it first.
 * Caller must hold the project directory lock and recover before deriving state.
 */
export async function writeProjectStateTransaction(
	projectId: string,
	state: Omit<ProjectStateTransaction, "version">,
): Promise<void> {
	const transaction = projectStateTransactionSchema.parse({ version: 1, ...state });
	advanceProjectStateInstallGeneration(projectId);
	await lockedFileSystem.writeJsonFileAtomic(getProjectStateTransactionPath(projectId), transaction, {
		lock: null,
		compact: true,
	});
	await installProjectStateTransaction(projectId, transaction);
}

/** Requires the project directory lock. Invalid journals fail closed. */
export async function recoverProjectStateTransaction(projectId: string): Promise<void> {
	const transactionPath = getProjectStateTransactionPath(projectId);
	let raw: string;
	try {
		raw = await readFile(transactionPath, "utf8");
	} catch (error) {
		if (isNodeError(error, "ENOENT")) return;
		throw error;
	}
	const transaction = recoveredProjectStateTransactionSchema.parse(JSON.parse(raw));
	advanceProjectStateInstallGeneration(projectId);
	await installProjectStateTransaction(projectId, transaction);
}

/**
 * A hover must not even create a lock directory. Optimistically serialize its
 * read at the journal check: all three files must retain their identities from
 * before that check through the entire read. Never recover, retry or return a
 * result that could straddle an install. Only for side-effect-free previews.
 */
export async function readStablePreview<T>(projectId: string, read: () => Promise<T>): Promise<T> {
	const paths = [getProjectBoardPath(projectId), getProjectSessionsPath(projectId), getProjectMetaPath(projectId)];
	const generation = getProjectStateInstallGeneration(projectId);
	const before = await Promise.all(paths.map(readProjectStateFileToken));
	const { lockfilePath } = getProjectDirectoryLockRequest(projectId);
	if (
		!lockfilePath ||
		(await readProjectStateFileToken(lockfilePath)) !== "absent" ||
		(await hasPendingProjectStateTransaction(projectId))
	) {
		throw new Error("Project state is busy.");
	}
	const result = await read();
	const after = await Promise.all(paths.map(readProjectStateFileToken));
	if (generation !== getProjectStateInstallGeneration(projectId) || before.some((token, i) => token !== after[i])) {
		throw new Error("Project state changed during preview.");
	}
	return result;
}

/** Serializes reads, repairs, and writes across processes, recovering first. */
export async function withProjectStateLock<T>(projectId: string, operation: () => Promise<T>): Promise<T> {
	return await lockedFileSystem.withLock(getProjectDirectoryLockRequest(projectId), async () => {
		await recoverProjectStateTransaction(projectId);
		return await operation();
	});
}
