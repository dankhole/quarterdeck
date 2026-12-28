import { randomBytes } from "node:crypto";
import { copyFile, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { z } from "zod";
import type {
	RuntimeBoardData,
	RuntimeGitRepositoryInfo,
	RuntimePersistedBoardData,
	RuntimeProjectStateResponse,
	RuntimeProjectStateWarning,
	RuntimeTaskSessionSummary,
} from "../core";
import {
	areFileSystemPathsEqual,
	createTaggedLogger,
	pruneOrphanSessionsForPersist,
	runtimeBoardDataSchema,
	runtimeTaskSessionSummarySchema,
} from "../core";
import { lockedFileSystem } from "../fs/locked-file-system";
import { readProjectDirectoryIdentity } from "../fs/project-directory-identity";
import { removeDirectoryWithRetries } from "../fs/remove-path";
import type { ProjectBoardCommandScope } from "./project-board-command-service";
import {
	assignIndexedProjectGroup,
	ensureProjectEntry,
	findProjectEntry,
	MAX_RECENT_BOARD_COMMAND_RECEIPTS,
	type ProjectBoardCommandReceipt,
	type ProjectDirectoryIdentity,
	type ProjectIndexEntry,
	parseProjectStateSavePayload,
	type ReadProjectSessionsResult,
	readProjectBoardUnderLock,
	readProjectIndex,
	readProjectMetaUnderLock,
	readProjectSessionsUnderLock,
	readStableProjectPreview,
	writeProjectIndexSafe,
} from "./project-state-index";
import { type ProjectStateMeta, withProjectStateLock, writeProjectStateTransaction } from "./project-state-transaction";
import {
	detectGitRepositoryInfo,
	getProjectDirectoryLockRequest,
	getProjectDirectoryPath,
	getProjectIndexLockRequest,
	getProjectSessionsPath,
	getProjectsRootLockRequest,
	resolveProjectPath,
	SESSIONS_FILENAME,
} from "./project-state-utils";
import { assertRuntimeWriteAdmission } from "./runtime-write-admission.js";
import {
	collectDroppedTaskImagesUnderLock,
	externalizeBoardForCommitUnderLock,
	readProjectBoardForWriteUnderLock,
} from "./task-image-maintenance";
import { projectTaskImageRefs } from "./task-image-store";

export type { RuntimeProjectIndexEntry } from "./project-state-index";
export {
	listProjectIndexEntries,
	loadProjectBoardById,
	removeProjectIndexEntry,
	updateProjectOrder,
} from "./project-state-index";
// Re-export everything consumers need from sub-modules.
export {
	getProjectDirectoryPath,
	getProjectsRootPath,
	getRuntimeHomePath,
	getTaskWorktreesHomePath,
	isUnderWorktreesHome,
} from "./project-state-utils";

export interface RuntimeProjectContext extends RuntimeProjectScopeContext {
	git: RuntimeGitRepositoryInfo;
}

export interface RuntimeProjectScopeContext extends ProjectIndexEntry {
	statePath: string;
}

export interface LoadProjectContextOptions {
	groupId?: string;
	autoCreateIfMissing?: boolean;
	/** Explicit project mode; omitted for ordinary lookup. */
	folderOnly?: boolean;
}

const persistedProjectStateSaveRequestSchema = z.object({
	board: runtimeBoardDataSchema,
	sessions: z.record(z.string(), runtimeTaskSessionSummarySchema),
	expectedRevision: z.number().int().nonnegative().optional(),
});

const persistedProjectSessionsSaveRequestSchema = persistedProjectStateSaveRequestSchema.pick({ sessions: true });
const mutationBoardSchema = persistedProjectStateSaveRequestSchema.pick({ board: true });

interface PersistedProjectStateSaveRequest {
	board: RuntimeBoardData;
	sessions: Record<string, RuntimeTaskSessionSummary>;
	expectedRevision?: number;
}

type ProjectSessions = Record<string, RuntimeTaskSessionSummary>;

/** Acquire the owner before entering the lock. Both callbacks must be synchronous and memory-only. */
export interface ProjectBoardSessionSource {
	readSessionsUnderLock: () => ProjectSessions;
	assertCurrent?: () => void;
}

export type ApplyProjectBoardMutationInput = {
	expectedRevision?: number;
	mutate: (board: RuntimeBoardData, sessions: ProjectSessions) => { board: RuntimeBoardData; changed: boolean };
	/** Runs under the project lock, after receipt/revision checks and before persistence. */
	validateMutationUnderLock?: (
		before: RuntimeBoardData,
		after: RuntimeBoardData,
		sessions: ProjectSessions,
	) => Promise<void>;
	persistSessionsOnNoop?: boolean;
	commandIdentity?: ProjectBoardCommandIdentity;
} & (
	| { sessionSource: ProjectBoardSessionSource }
	| { remapSavedSessions: (sessions: ProjectSessions) => ProjectSessions }
	/** Explicit snapshots are only for isolated setup/maintenance with no active runtime writer. */
	| { sessions: ProjectSessions }
);

interface ProjectBoardCommandIdentity {
	commandId: string;
	fingerprint: string;
	legacyFingerprints?: readonly string[];
}

export interface ApplyProjectBoardMutationResult {
	state: RuntimeProjectStateResponse;
	changed: boolean;
	acceptedChange: boolean;
	replayed: boolean;
}

export interface SaveProjectSessionsOptions {
	clearPendingWarnings?: boolean;
}

export interface ProjectSessionsPruneResult {
	projectId: string;
	beforeCount: number;
	afterCount: number;
	prunedCount: number;
	prunedTaskIds: string[];
	backupPath: string | null;
}

const projectStateLog = createTaggedLogger("project-state");

function toProjectStateResponse(
	context: RuntimeProjectContext,
	board: RuntimeBoardData,
	sessions: Record<string, RuntimeTaskSessionSummary>,
	revision: number,
	warnings?: RuntimeProjectStateWarning[],
): RuntimeProjectStateResponse {
	const response: RuntimeProjectStateResponse = {
		repoPath: context.repoPath,
		statePath: context.statePath,
		git: context.git,
		// Published state never carries image bytes, even before a legacy board migrates.
		board: projectTaskImageRefs(board),
		sessions,
		revision,
		metadataRevision: context.metadataRevision ?? 0,
	};
	if (warnings && warnings.length > 0) {
		response.warnings = warnings;
	}
	return response;
}

export class ProjectStateConflictError extends Error {
	readonly currentRevision: number;

	constructor(expectedRevision: number, currentRevision: number) {
		super(`Project state revision mismatch: expected ${expectedRevision}, current ${currentRevision}.`);
		this.name = "ProjectStateConflictError";
		this.currentRevision = currentRevision;
	}
}

export class ProjectBoardCommandIdentityConflictError extends Error {
	readonly commandId: string;

	constructor(commandId: string) {
		super(`Project board command "${commandId}" was already used with different content.`);
		this.name = "ProjectBoardCommandIdentityConflictError";
		this.commandId = commandId;
	}
}

function assertExpectedRevision(expectedRevision: number | undefined, currentRevision: number): void {
	if (
		typeof expectedRevision === "number" &&
		Number.isInteger(expectedRevision) &&
		expectedRevision >= 0 &&
		expectedRevision !== currentRevision
	) {
		throw new ProjectStateConflictError(expectedRevision, currentRevision);
	}
}

async function writeProjectStateFiles(
	projectId: string,
	board: RuntimePersistedBoardData,
	sessions: Record<string, RuntimeTaskSessionSummary>,
	currentRevision: number,
	recentBoardCommands: ProjectBoardCommandReceipt[],
): Promise<number> {
	const nextRevision = currentRevision + 1;
	const nextMeta = {
		revision: nextRevision,
		updatedAt: Date.now(),
		recentBoardCommands,
	};

	await writeProjectStateTransaction(projectId, { board, sessions, meta: nextMeta });

	pendingSessionsWarningByProjectId.delete(projectId);
	return nextRevision;
}

function appendBoardCommandReceipt(
	receipts: ProjectBoardCommandReceipt[],
	receipt: ProjectBoardCommandReceipt,
): ProjectBoardCommandReceipt[] {
	return [...receipts, receipt].slice(-MAX_RECENT_BOARD_COMMAND_RECEIPTS);
}

// Startup terminal-manager hydration can read and repair sessions.json before
// a browser client asks for the initial snapshot. Keep that warning alive until
// the next authoritative save so the UI still sees what was repaired.
const pendingSessionsWarningByProjectId = new Map<string, RuntimeProjectStateWarning>();

function recordSessionsRepairWarning(projectId: string, result: ReadProjectSessionsResult): void {
	if (result.droppedCount === 0) return;
	pendingSessionsWarningByProjectId.set(projectId, {
		kind: "sessions_corruption",
		droppedCount: result.droppedCount,
		backupPath: result.backupPath,
	});
}

async function canonicalizeProjectInputPath(cwd: string): Promise<string> {
	const resolvedCwd = resolve(cwd);
	try {
		return await realpath(resolvedCwd);
	} catch {
		return resolvedCwd;
	}
}

function toProjectScopeContext(input: ProjectIndexEntry): RuntimeProjectScopeContext {
	return {
		...input,
		metadataRevision: input.metadataRevision ?? 0,
		statePath: getProjectDirectoryPath(input.projectId),
	};
}

async function loadProjectScopeByRepoPath(repoPath: string): Promise<RuntimeProjectScopeContext | null> {
	const index = await readProjectIndex();
	const existingEntry = findProjectEntry(index, repoPath);
	return existingEntry ? toProjectScopeContext(existingEntry) : null;
}

// Keep scope lookup cheap: request routing, hooks, and project management only
// need identity/path data. Add git metadata through RuntimeProjectContext instead
// so those hot paths do not accidentally reintroduce blocking repository probes.
async function loadFullProjectContext(scope: RuntimeProjectScopeContext): Promise<RuntimeProjectContext> {
	return {
		...scope,
		git: scope.folderOnly
			? { folderOnly: true, currentBranch: null, defaultBranch: null, branches: [] }
			: await detectGitRepositoryInfo(scope.repoPath),
	};
}

function toSavedProjectContext(scope: RuntimeProjectScopeContext): RuntimeProjectContext {
	return {
		...scope,
		git: {
			...(scope.folderOnly ? { folderOnly: true } : {}),
			currentBranch: null,
			defaultBranch: null,
			branches: [],
		},
	};
}

export async function loadProjectContext(
	cwd: string,
	options: LoadProjectContextOptions = {},
): Promise<RuntimeProjectContext> {
	const autoCreateIfMissing = options.autoCreateIfMissing ?? true;
	const canonicalCwd = await canonicalizeProjectInputPath(cwd);
	if (options.folderOnly === undefined && options.groupId === undefined) {
		const exactIndexedScope = await loadProjectScopeByRepoPath(canonicalCwd);
		if (exactIndexedScope) return await loadFullProjectContext(exactIndexedScope);
	}

	const repoPath = options.folderOnly !== undefined ? canonicalCwd : await resolveProjectPath(canonicalCwd);
	if (!autoCreateIfMissing) {
		const existingScope = await loadProjectScopeByRepoPath(repoPath);
		if (!existingScope) {
			throw new Error(`Project ${repoPath} is not added to Quarterdeck yet.`);
		}
		return await loadFullProjectContext(existingScope);
	}

	let directoryIdentity: ProjectDirectoryIdentity | undefined;
	try {
		directoryIdentity = await readProjectDirectoryIdentity(repoPath);
	} catch {
		// A legacy or temporarily unavailable root can still retain its indexed identity.
	}
	const scope = await lockedFileSystem.withLock(getProjectIndexLockRequest(), async () => {
		let index = await readProjectIndex();
		const existingEntry = findProjectEntry(index, repoPath);
		const ensured = existingEntry
			? { index, entry: existingEntry, changed: false }
			: ensureProjectEntry(index, repoPath);
		index = ensured.index;
		const identityAdded = !ensured.entry.directoryIdentity && directoryIdentity !== undefined;
		const modeChanged = options.folderOnly !== undefined && Boolean(ensured.entry.folderOnly) !== options.folderOnly;
		if (identityAdded) ensured.entry.directoryIdentity = directoryIdentity;
		if (identityAdded || modeChanged) {
			ensured.entry.metadataRevision = (ensured.entry.metadataRevision ?? 0) + 1;
			index.version = 4;
		}
		if (options.folderOnly !== undefined) ensured.entry.folderOnly = options.folderOnly;
		if (options.groupId !== undefined) assignIndexedProjectGroup(index, ensured.entry.projectId, options.groupId);
		if (ensured.changed || identityAdded || options.folderOnly !== undefined || options.groupId !== undefined) {
			await writeProjectIndexSafe(index);
		}

		return toProjectScopeContext(ensured.entry);
	});
	return await loadFullProjectContext(scope);
}

export async function loadProjectScopeById(projectId: string): Promise<RuntimeProjectScopeContext | null> {
	const index = await readProjectIndex();
	const entry = index.entries[projectId];
	if (!Object.hasOwn(index.entries, projectId) || !entry) {
		return null;
	}
	return toProjectScopeContext(entry);
}

export async function loadProjectContextById(projectId: string): Promise<RuntimeProjectContext | null> {
	const scope = await loadProjectScopeById(projectId);
	if (!scope) {
		return null;
	}
	try {
		return await loadFullProjectContext(scope);
	} catch {
		return null;
	}
}

export async function removeProjectStateFiles(projectId: string): Promise<void> {
	await lockedFileSystem.withLocks(
		[getProjectsRootLockRequest(), getProjectDirectoryLockRequest(projectId)],
		async () => {
			await removeDirectoryWithRetries(getProjectDirectoryPath(projectId));
		},
	);
}

async function loadProjectStateFromContext(context: RuntimeProjectContext): Promise<RuntimeProjectStateResponse> {
	return await withProjectStateLock(
		context.projectId,
		async () => await readProjectStateFromContextUnderLock(context),
	);
}

async function readProjectStateFromContextUnderLock(
	context: RuntimeProjectContext,
): Promise<RuntimeProjectStateResponse> {
	const board = await readProjectBoardUnderLock(context.projectId);
	const meta = await readProjectMetaUnderLock(context.projectId);
	// Session reads may repair legacy/corrupt entries. Complete that work before
	// releasing the lock, including when another state file is unreadable.
	const sessionsResult = await readProjectSessionsUnderLock(context.projectId);
	recordSessionsRepairWarning(context.projectId, sessionsResult);
	const pendingWarning = pendingSessionsWarningByProjectId.get(context.projectId);
	const warnings = pendingWarning ? [pendingWarning] : [];
	return toProjectStateResponse(context, board, sessionsResult.sessions, meta.revision, warnings);
}

export async function loadProjectState(
	cwd: string,
	options: LoadProjectContextOptions = {},
): Promise<RuntimeProjectStateResponse> {
	return await loadProjectStateFromContext(await loadProjectContext(cwd, options));
}

export async function loadProjectStateById(projectId: string): Promise<RuntimeProjectStateResponse | null> {
	const context = await loadProjectContextById(projectId);
	return context ? await loadProjectStateFromContext(context) : null;
}

/** Reads retained state without requiring the project's directory, repository, or a terminal manager. */
export async function loadSavedProjectStateById(projectId: string): Promise<RuntimeProjectStateResponse | null> {
	const scope = await loadProjectScopeById(projectId);
	return scope ? await loadProjectStateFromContext(toSavedProjectContext(scope)) : null;
}

/** Non-authoritative, saved-only read. Never visit the repository or repair saved state on hover. */
export async function loadSavedProjectPreview(
	projectId: string,
	projectPath: string,
): Promise<RuntimeProjectStateResponse> {
	const scope = await loadProjectScopeById(projectId);
	if (!scope || !areFileSystemPathsEqual(scope.repoPath, projectPath)) throw new Error("Project location changed.");
	const { board, sessions, revision } = await readStableProjectPreview(projectId);
	const current = await loadProjectScopeById(projectId);
	if (current?.repoPath !== scope.repoPath || current.metadataRevision !== scope.metadataRevision) {
		throw new Error("Project changed during preview.");
	}
	return toProjectStateResponse(toSavedProjectContext(scope), board, sessions, revision);
}

/** Reads the count-bearing board and its revision under the same project lock. */
export async function loadProjectBoardSnapshotById(
	projectId: string,
): Promise<{ board: RuntimeBoardData; revision: number }> {
	return await withProjectStateLock(projectId, async () => {
		const [board, meta] = await Promise.all([
			readProjectBoardUnderLock(projectId),
			readProjectMetaUnderLock(projectId),
		]);
		return { board, revision: meta.revision };
	});
}

export async function saveProjectState(
	cwd: string,
	payload: PersistedProjectStateSaveRequest,
): Promise<RuntimeProjectStateResponse> {
	const parsedPayload = parseProjectStateSavePayload(payload, persistedProjectStateSaveRequestSchema);
	const context = await loadProjectContext(cwd);
	return await withProjectStateLock(context.projectId, async () => {
		const currentMeta = await readProjectMetaUnderLock(context.projectId);
		assertExpectedRevision(parsedPayload.expectedRevision, currentMeta.revision);
		const previousBoard = await readProjectBoardUnderLock(context.projectId);
		const board = await externalizeBoardForCommitUnderLock(context.projectId, previousBoard, parsedPayload.board);
		const sessions = parsedPayload.sessions;
		const nextRevision = await writeProjectStateFiles(
			context.projectId,
			board,
			sessions,
			currentMeta.revision,
			currentMeta.recentBoardCommands,
		);
		await collectDroppedTaskImagesUnderLock(context.projectId, previousBoard, board);

		return toProjectStateResponse(context, board, sessions, nextRevision);
	});
}

/**
 * A session owner and receipt belong to the admitted project, not whichever project
 * a new realpath lookup might discover. Never register a replacement, probe it for
 * Git metadata, or even take its state lock (lock entry can install a journal).
 */
async function loadBoardCommandContext(target: ProjectBoardCommandScope | string): Promise<RuntimeProjectContext> {
	const projectPath = typeof target === "string" ? resolve(target) : target.projectPath;
	// Path-only callers must already name the exact indexed root, before resolving links.
	const scope =
		typeof target === "string"
			? await loadProjectScopeByRepoPath(projectPath)
			: await loadProjectScopeById(target.projectId);
	if (
		!scope ||
		(typeof target !== "string" && scope.projectId !== target.projectId) ||
		!areFileSystemPathsEqual(scope.repoPath, await canonicalizeProjectInputPath(projectPath))
	) {
		throw new Error("Project location changed before the board command.");
	}
	return await loadFullProjectContext(scope);
}

/**
 * Applies a pure board mutation while holding the project state lock.
 *
 * This is the persistence seam for runtime-owned board commands. It is not a
 * public/browser API: runtime writers supply a synchronous session reader and
 * reducer so projection and persistence share one lock-held store snapshot.
 */
export async function applyProjectBoardMutation(
	target: ProjectBoardCommandScope | string,
	input: ApplyProjectBoardMutationInput,
): Promise<ApplyProjectBoardMutationResult> {
	return await applyProjectBoardMutationFromContext(await loadBoardCommandContext(target), input);
}

/** Internal board-command persistence for identity-preserving maintenance while the folder is unavailable. */
export async function applyProjectBoardMutationById(
	projectId: string,
	input: ApplyProjectBoardMutationInput,
): Promise<ApplyProjectBoardMutationResult> {
	const scope = await loadProjectScopeById(projectId);
	if (scope?.projectId !== projectId) throw new Error(`Unknown project ID: ${projectId}`);
	return await applyProjectBoardMutationFromContext(toSavedProjectContext(scope), input);
}

/** Reconcile a committed lifecycle step without creating a receipt if none exists. */
export async function replayProjectBoardCommand(
	target: ProjectBoardCommandScope | string,
	sessions: ProjectSessions | (() => ProjectSessions),
	identity: ProjectBoardCommandIdentity,
): Promise<ApplyProjectBoardMutationResult | null> {
	const context = await loadBoardCommandContext(target);
	return await withProjectStateLock(context.projectId, async () => {
		const meta = await readProjectMetaUnderLock(context.projectId);
		return await replayBoardCommandUnderLock(context, sessions, meta, identity, () =>
			readProjectBoardUnderLock(context.projectId),
		);
	});
}

function parseBoardSessionsUnderLock(source: ProjectSessions | (() => ProjectSessions)): ProjectSessions {
	const sessions = typeof source === "function" ? source() : source;
	return parseProjectStateSavePayload({ sessions }, persistedProjectSessionsSaveRequestSchema).sessions;
}

async function replayBoardCommandUnderLock(
	context: RuntimeProjectContext,
	sessions: ProjectSessions | (() => ProjectSessions),
	meta: ProjectStateMeta,
	identity: ProjectBoardCommandIdentity,
	readBoard: () => Promise<RuntimeBoardData>,
): Promise<ApplyProjectBoardMutationResult | null> {
	const receipt = meta.recentBoardCommands.find((candidate) => candidate.commandId === identity.commandId);
	if (!receipt) return null;
	if (receipt.fingerprint !== identity.fingerprint && !identity.legacyFingerprints?.includes(receipt.fingerprint)) {
		throw new ProjectBoardCommandIdentityConflictError(identity.commandId);
	}
	const board = await readBoard();
	const pendingWarning = pendingSessionsWarningByProjectId.get(context.projectId);
	return {
		state: toProjectStateResponse(
			context,
			board,
			pruneOrphanSessionsForPersist(parseBoardSessionsUnderLock(sessions), board),
			meta.revision,
			pendingWarning ? [pendingWarning] : undefined,
		),
		changed: false,
		acceptedChange: receipt.acceptedChange,
		replayed: true,
	};
}

function prepareBoardMutationForCommit(
	board: RuntimeBoardData,
	parsedSessions: Record<string, RuntimeTaskSessionSummary>,
) {
	// Only the board was mutated. Pruning selects from the validated session snapshot;
	// the transaction writer still validates the complete journal before committing it.
	const sessions = pruneOrphanSessionsForPersist(parsedSessions, board);
	return { ...parseProjectStateSavePayload({ board }, mutationBoardSchema), sessions };
}

async function applyProjectBoardMutationFromContext(
	context: RuntimeProjectContext,
	input: ApplyProjectBoardMutationInput,
): Promise<ApplyProjectBoardMutationResult> {
	return await withProjectStateLock(context.projectId, async () => {
		const currentMeta = await readProjectMetaUnderLock(context.projectId);
		let sessions: ProjectSessions | (() => ProjectSessions);
		if ("sessionSource" in input) {
			sessions = () => {
				input.sessionSource.assertCurrent?.();
				return input.sessionSource.readSessionsUnderLock();
			};
		} else if ("remapSavedSessions" in input) {
			const saved = await readProjectSessionsUnderLock(context.projectId);
			recordSessionsRepairWarning(context.projectId, saved);
			sessions = input.remapSavedSessions(saved.sessions);
		} else {
			sessions = input.sessions;
		}
		const commandIdentity = input.commandIdentity;
		if (commandIdentity) {
			const replay = await replayBoardCommandUnderLock(context, sessions, currentMeta, commandIdentity, () =>
				readProjectBoardForWriteUnderLock(context.projectId, (result) =>
					recordSessionsRepairWarning(context.projectId, result),
				),
			);
			if (replay) return replay;
		}
		assertExpectedRevision(input.expectedRevision, currentMeta.revision);

		const currentBoard = await readProjectBoardForWriteUnderLock(context.projectId, (result) =>
			recordSessionsRepairWarning(context.projectId, result),
		);
		// A session-only write can advance durability without changing currentMeta.revision.
		// Sample after acquiring the lock, never before context lookup or while queued.
		const parsedSessions = parseBoardSessionsUnderLock(sessions);
		const mutation = input.mutate(currentBoard, parsedSessions);
		await input.validateMutationUnderLock?.(currentBoard, mutation.board, parsedSessions);
		if (!mutation.changed && !commandIdentity) {
			const prunedSessions = pruneOrphanSessionsForPersist(parsedSessions, currentBoard);
			let persistedSessions: Record<string, RuntimeTaskSessionSummary>;
			if (input.persistSessionsOnNoop) {
				if ("sessionSource" in input) input.sessionSource.assertCurrent?.();
				await lockedFileSystem.writeJsonFileAtomic(getProjectSessionsPath(context.projectId), prunedSessions, {
					lock: null,
					compact: true,
				});
				persistedSessions = prunedSessions;
			} else {
				persistedSessions = (await readProjectSessionsUnderLock(context.projectId)).sessions;
			}
			const pendingWarning = pendingSessionsWarningByProjectId.get(context.projectId);
			return {
				state: toProjectStateResponse(
					context,
					currentBoard,
					persistedSessions,
					currentMeta.revision,
					pendingWarning ? [pendingWarning] : undefined,
				),
				changed: false,
				acceptedChange: false,
				replayed: false,
			};
		}

		// A first-seen no-op command still journals its receipt and consumes one revision.
		const nextBoard = mutation.changed ? mutation.board : currentBoard;
		const parsedMutation = prepareBoardMutationForCommit(nextBoard, parsedSessions);
		const persistedBoard = await externalizeBoardForCommitUnderLock(
			context.projectId,
			currentBoard,
			parsedMutation.board,
		);
		const anticipatedRevision = currentMeta.revision + 1;
		const recentBoardCommands = commandIdentity
			? appendBoardCommandReceipt(currentMeta.recentBoardCommands, {
					commandId: commandIdentity.commandId,
					fingerprint: commandIdentity.fingerprint,
					revision: anticipatedRevision,
					appliedAt: Date.now(),
					acceptedChange: mutation.changed,
				})
			: currentMeta.recentBoardCommands;
		if ("sessionSource" in input) input.sessionSource.assertCurrent?.();
		const nextRevision = await writeProjectStateFiles(
			context.projectId,
			persistedBoard,
			parsedMutation.sessions,
			currentMeta.revision,
			recentBoardCommands,
		);
		if (mutation.changed) await collectDroppedTaskImagesUnderLock(context.projectId, currentBoard, persistedBoard);
		return {
			state: toProjectStateResponse(context, persistedBoard, parsedMutation.sessions, nextRevision),
			changed: mutation.changed,
			acceptedChange: mutation.changed,
			replayed: false,
		};
	});
}

export async function saveProjectSessions(
	cwd: string,
	sessions: Record<string, RuntimeTaskSessionSummary>,
	options: SaveProjectSessionsOptions = {},
): Promise<Record<string, RuntimeTaskSessionSummary>> {
	const parsed = parseProjectStateSavePayload({ sessions }, persistedProjectSessionsSaveRequestSchema);
	const context =
		(await loadProjectScopeByRepoPath(await canonicalizeProjectInputPath(cwd))) ?? (await loadProjectContext(cwd));
	return await writeProjectSessions(context.projectId, parsed.sessions, options);
}

/** Shutdown must not follow a moved or redirected folder, register a project, or launch Git. */
export async function saveProjectSessionsById(
	projectId: string,
	sessions: Record<string, RuntimeTaskSessionSummary>,
	options: SaveProjectSessionsOptions = {},
): Promise<Record<string, RuntimeTaskSessionSummary>> {
	const parsed = parseProjectStateSavePayload({ sessions }, persistedProjectSessionsSaveRequestSchema);
	const scope = await loadProjectScopeById(projectId);
	if (!scope) throw new Error(`Unknown project ID: ${projectId}`);
	return await writeProjectSessions(scope.projectId, parsed.sessions, options);
}

async function writeProjectSessions(
	projectId: string,
	sessions: Record<string, RuntimeTaskSessionSummary>,
	options: SaveProjectSessionsOptions,
): Promise<Record<string, RuntimeTaskSessionSummary>> {
	return await withProjectStateLock(projectId, async () => {
		await lockedFileSystem.writeJsonFileAtomic(getProjectSessionsPath(projectId), sessions, {
			lock: null,
			compact: true,
		});

		if (options.clearPendingWarnings ?? true) {
			pendingSessionsWarningByProjectId.delete(projectId);
		}

		return sessions;
	});
}

async function backUpSessionsBeforePrune(statePath: string): Promise<string | null> {
	const sessionsPath = join(statePath, SESSIONS_FILENAME);
	const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
	const backupPath = `${sessionsPath}.pruned-${timestamp}-${randomBytes(3).toString("hex")}`;
	try {
		assertRuntimeWriteAdmission(sessionsPath);
		await copyFile(sessionsPath, backupPath);
		return backupPath;
	} catch (error) {
		projectStateLog.warn("failed to back up sessions.json before orphan prune", {
			sessionsPath,
			backupPath,
			error: error instanceof Error ? error.message : String(error),
		});
		return null;
	}
}

export async function pruneProjectSessionsForBoard(cwd: string): Promise<ProjectSessionsPruneResult> {
	const context = await loadProjectContext(cwd);
	return await withProjectStateLock(context.projectId, async () => {
		const projectState = await readProjectStateFromContextUnderLock(context);
		const prunedSessions = pruneOrphanSessionsForPersist(projectState.sessions, projectState.board);
		const prunedTaskIds = Object.keys(projectState.sessions).filter((taskId) => !(taskId in prunedSessions));
		const beforeCount = Object.keys(projectState.sessions).length;
		const afterCount = Object.keys(prunedSessions).length;

		if (prunedTaskIds.length === 0) {
			return {
				projectId: context.projectId,
				beforeCount,
				afterCount,
				prunedCount: 0,
				prunedTaskIds: [],
				backupPath: null,
			};
		}

		const backupPath = await backUpSessionsBeforePrune(projectState.statePath);
		await lockedFileSystem.writeJsonFileAtomic(getProjectSessionsPath(context.projectId), prunedSessions, {
			lock: null,
			compact: true,
		});
		projectStateLog.warn("pruned orphan session summaries from sessions.json", {
			projectId: context.projectId,
			statePath: projectState.statePath,
			beforeCount,
			afterCount,
			prunedCount: prunedTaskIds.length,
			backupPath,
		});

		return {
			projectId: context.projectId,
			beforeCount,
			afterCount,
			prunedCount: prunedTaskIds.length,
			prunedTaskIds,
			backupPath,
		};
	});
}
