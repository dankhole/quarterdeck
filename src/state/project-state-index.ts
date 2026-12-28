import { randomBytes, randomUUID } from "node:crypto";
import { lstatSync, readdirSync } from "node:fs";
import { copyFile, readFile } from "node:fs/promises";
import { basename, win32 } from "node:path";
import { z } from "zod";
import type { RuntimeBoardColumnId, RuntimeBoardData, RuntimeTaskSessionSummary } from "../core";
import {
	areFileSystemPathsEqual,
	createTaggedLogger,
	runtimeBoardDataSchema,
	runtimeProjectDisplayNameSchema,
	runtimeTaskSessionSummarySchema,
} from "../core";
import {
	type ProjectOrganization,
	type ProjectOrganizationRequest,
	type ProjectOrganizationResponse,
	projectOrganizationSchema,
} from "../core/api/project-organization.js";
import { isProjectIdComponent } from "../core/project-id.js";
import { applyProjectOrganizationCommand } from "../core/project-organization.js";
import { assignMissingTaskColors } from "../core/task-card-colors.js";
import { lockedFileSystem } from "../fs/locked-file-system";
import { isNodeError } from "../fs/node-error";
import { type ProjectDirectoryIdentity, projectDirectoryIdentitySchema } from "../fs/project-directory-identity";
import { migrateLegacyBacklog } from "./legacy-backlog-migration";
import { readProjectRelocationJournal } from "./project-relocation-journal";
import {
	type ProjectStateMeta,
	projectStateMetaSchema,
	readStablePreview,
	withProjectStateLock,
} from "./project-state-transaction";
import {
	getProjectBoardPath,
	getProjectDirectoryPath,
	getProjectIndexLockRequest,
	getProjectIndexPath,
	getProjectMetaPath,
	getProjectSessionsPath,
	getProjectsRootPath,
	isUnderWorktreesHome,
} from "./project-state-utils";
import { assertRuntimeWriteAdmission } from "./runtime-write-admission.js";

export {
	MAX_RECENT_BOARD_COMMAND_RECEIPTS,
	type ProjectBoardCommandReceipt,
	type ProjectStateMeta,
	projectStateMetaSchema,
} from "./project-state-transaction";

const INDEX_VERSION = 1;
const PROJECT_ID_COLLISION_SUFFIX_LENGTH = 4;
const PROJECT_ID_BASE_MAX_LENGTH = 80;

const BOARD_COLUMNS: Array<{ id: RuntimeBoardColumnId; title: string }> = [
	{ id: "in_progress", title: "In Progress" },
	{ id: "review", title: "Review" },
	{ id: "trash", title: "Trash" },
];

export interface ProjectIndexEntry {
	projectId: string;
	repoPath: string;
	folderOnly?: boolean;
	displayName?: string;
	metadataRevision?: number;
	directoryIdentity?: ProjectDirectoryIdentity;
}

export type { ProjectDirectoryIdentity } from "../fs/project-directory-identity";

export type RuntimeProjectIndexEntry = ProjectIndexEntry;

interface ProjectIndexFile {
	version: number;
	entries: Record<string, ProjectIndexEntry>;
	repoPathToId: Record<string, string>;
	projectOrder: string[];
	organization?: Omit<ProjectOrganization, "projectOrder">;
}

const projectIndexEntrySchema = z.object({
	projectId: z.string().refine(isProjectIdComponent, "Unsafe project ID."),
	repoPath: z.string().min(1, "Project repository path cannot be empty."),
	folderOnly: z.boolean().optional(),
	displayName: runtimeProjectDisplayNameSchema.optional(),
	metadataRevision: z.number().int().nonnegative().optional().default(0),
	directoryIdentity: projectDirectoryIdentitySchema.optional(),
});

const projectIndexFileSchema = z
	.object({
		version: z.union([z.literal(INDEX_VERSION), z.literal(2), z.literal(3), z.literal(4)]),
		organization: projectOrganizationSchema.omit({ projectOrder: true }).optional(),
		entries: z.record(z.string(), projectIndexEntrySchema),
		repoPathToId: z.record(z.string(), z.string().min(1, "Project ID cannot be empty.")),
		projectOrder: z.array(z.string()).optional().default([]),
	})
	.superRefine((index, context) => {
		if (index.version === 2 && !index.organization)
			context.addIssue({
				code: "custom",
				path: ["organization"],
				message: "Version 2 requires project organization metadata.",
			});
		if (index.organization) {
			const groups = index.organization.groups;
			if (
				new Set(groups.map((group) => group.id)).size !== groups.length ||
				new Set(groups.map((group) => group.name.toLowerCase())).size !== groups.length
			) {
				context.addIssue({
					code: "custom",
					path: ["organization", "groups"],
					message: "Group IDs and names must be unique.",
				});
			}
			for (const [projectId, groupId] of Object.entries(index.organization.membership)) {
				if (!index.entries[projectId] || !groups.some((group) => group.id === groupId))
					context.addIssue({
						code: "custom",
						path: ["organization", "membership", projectId],
						message: "Membership must reference an existing project and group.",
					});
			}
		}

		for (const [projectId, entry] of Object.entries(index.entries)) {
			if (entry.projectId !== projectId) {
				context.addIssue({
					code: z.ZodIssueCode.custom,
					path: ["entries", projectId, "projectId"],
					message: `Project ID must match entry key "${projectId}".`,
				});
			}
			const mappedProjectId = index.repoPathToId[entry.repoPath];
			if (mappedProjectId !== projectId) {
				context.addIssue({
					code: z.ZodIssueCode.custom,
					path: ["entries", projectId, "repoPath"],
					message: `Missing repoPathToId mapping for "${entry.repoPath}" to "${projectId}".`,
				});
			}
		}

		for (const [repoPath, projectId] of Object.entries(index.repoPathToId)) {
			const entry = index.entries[projectId];
			if (!entry) {
				context.addIssue({
					code: z.ZodIssueCode.custom,
					path: ["repoPathToId", repoPath],
					message: `Mapped project "${projectId}" does not exist in entries.`,
				});
				continue;
			}
			if (entry.repoPath !== repoPath) {
				context.addIssue({
					code: z.ZodIssueCode.custom,
					path: ["repoPathToId", repoPath],
					message: `Mapped repoPath does not match project entry path "${entry.repoPath}".`,
				});
			}
		}
	});

const projectSessionsOuterSchema = z.record(z.string(), z.unknown());

export interface ReadProjectSessionsWarning {
	taskId: string;
	reason: string;
}

export interface ReadProjectSessionsResult {
	sessions: Record<string, RuntimeTaskSessionSummary>;
	droppedCount: number;
	warnings: ReadProjectSessionsWarning[];
	backupPath: string | null;
}

const projectStateLog = createTaggedLogger("project-state");
const warnedInvalidLinks = new Set<string>();

function parseSessionsLeniently(raw: Record<string, unknown>): {
	sessions: Record<string, RuntimeTaskSessionSummary>;
	warnings: ReadProjectSessionsWarning[];
	migratedCount: number;
} {
	const sessions: Record<string, RuntimeTaskSessionSummary> = {};
	const warnings: ReadProjectSessionsWarning[] = [];
	let migratedCount = 0;
	for (const [taskId, entry] of Object.entries(raw)) {
		const normalized = normalizePersistedSessionEntry(entry);
		if (normalized.warningReason) {
			warnings.push({ taskId, reason: normalized.warningReason });
			continue;
		}
		if (normalized.migrated) {
			migratedCount += 1;
		}
		const parsed = runtimeTaskSessionSummarySchema.safeParse(normalized.entry);
		if (!parsed.success) {
			warnings.push({ taskId, reason: formatSchemaIssues(parsed.error) });
			continue;
		}
		if (parsed.data.taskId !== taskId) {
			warnings.push({
				taskId,
				reason: `Session taskId "${parsed.data.taskId}" does not match record key.`,
			});
			continue;
		}
		sessions[taskId] = parsed.data;
	}
	return { sessions, warnings, migratedCount };
}

async function backUpCorruptSessionsFile(sessionsPath: string): Promise<string | null> {
	const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
	const backupPath = `${sessionsPath}.corrupt-${timestamp}-${randomBytes(3).toString("hex")}`;
	try {
		assertRuntimeWriteAdmission(sessionsPath);
		await copyFile(sessionsPath, backupPath);
		return backupPath;
	} catch (error) {
		projectStateLog.warn("failed to back up corrupt sessions.json", {
			sessionsPath,
			backupPath,
			error: error instanceof Error ? error.message : String(error),
		});
		return null;
	}
}

async function writeRepairedSessionsFile(
	sessionsPath: string,
	sessions: Record<string, RuntimeTaskSessionSummary>,
): Promise<boolean> {
	try {
		await lockedFileSystem.writeJsonFileAtomic(sessionsPath, sessions, {
			lock: null,
			compact: true,
		});
		return true;
	} catch (error) {
		projectStateLog.warn("failed to write repaired sessions.json", {
			sessionsPath,
			error: error instanceof Error ? error.message : String(error),
		});
		return false;
	}
}

interface PersistedSessionEntryNormalization {
	entry: unknown;
	migrated: boolean;
	warningReason?: string;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOwnRecordKey(record: Record<string, unknown>, key: string): boolean {
	return Object.hasOwn(record, key);
}

function omitRecordKey(record: Record<string, unknown>, omittedKey: string): Record<string, unknown> {
	const next: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(record)) {
		if (key !== omittedKey) {
			next[key] = value;
		}
	}
	return next;
}

function normalizePersistedSessionEntry(entry: unknown): PersistedSessionEntryNormalization {
	if (!isPlainRecord(entry) || !hasOwnRecordKey(entry, "projectPath")) {
		return { entry, migrated: false };
	}

	const normalized = omitRecordKey(entry, "projectPath");
	if (hasOwnRecordKey(normalized, "sessionLaunchPath")) {
		return { entry: normalized, migrated: true };
	}

	const legacyProjectPath = entry.projectPath;
	if (legacyProjectPath !== null && typeof legacyProjectPath !== "string") {
		return {
			entry,
			migrated: false,
			warningReason: "Legacy session projectPath must be a string or null.",
		};
	}

	normalized.sessionLaunchPath = legacyProjectPath;
	return { entry: normalized, migrated: true };
}

// --- JSON parsing helpers ---

async function readJsonFile(path: string): Promise<unknown | null> {
	try {
		const raw = await readFile(path, "utf8");
		try {
			return JSON.parse(raw) as unknown;
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			throw new Error(`Malformed JSON in ${path}. ${message}`);
		}
	} catch (error) {
		if (isNodeError(error, "ENOENT")) {
			return null;
		}
		const message = error instanceof Error ? error.message : String(error);
		throw new Error(`Could not read JSON file at ${path}. ${message}`);
	}
}

function formatSchemaIssuePath(pathSegments: PropertyKey[]): string {
	if (pathSegments.length === 0) {
		return "root";
	}
	return pathSegments
		.map((segment) => {
			if (typeof segment === "number") {
				return `[${segment}]`;
			}
			return String(segment);
		})
		.join(".");
}

function formatSchemaIssues(error: z.ZodError, maxIssues = 5): string {
	const issues = error.issues;
	const formatted = issues
		.slice(0, maxIssues)
		.map((issue) => `${formatSchemaIssuePath(issue.path)}: ${issue.message}`);
	if (issues.length > maxIssues) {
		formatted.push(`(${issues.length - maxIssues} more)`);
	}
	return formatted.join("; ");
}

function parsePersistedStateFile<T>(
	filePath: string,
	fileLabel: string,
	raw: unknown | null,
	schema: z.ZodType<T>,
	defaultValue: T,
): T {
	if (raw === null) {
		return defaultValue;
	}
	const parsed = schema.safeParse(raw);
	if (!parsed.success) {
		throw new Error(
			`Invalid ${fileLabel} file at ${filePath}. ` +
				`Fix or remove the file. Validation errors: ${formatSchemaIssues(parsed.error)}`,
		);
	}
	return parsed.data;
}

// --- Board/Sessions/Meta I/O ---

export function createEmptyBoard(): RuntimeBoardData {
	return {
		columns: BOARD_COLUMNS.map((column) => ({
			id: column.id,
			title: column.title,
			cards: [],
		})),
	};
}

function createEmptyProjectIndex(): ProjectIndexFile {
	return {
		version: INDEX_VERSION,
		entries: {},
		repoPathToId: {},
		projectOrder: [],
	};
}

function parseProjectIndex(rawIndex: unknown | null): ProjectIndexFile {
	const indexPath = getProjectIndexPath();
	return parsePersistedStateFile(indexPath, "index.json", rawIndex, projectIndexFileSchema, createEmptyProjectIndex());
}

export function parseProjectStateSavePayload<T>(payload: T, schema: z.ZodType<T>): T {
	const parsed = schema.safeParse(payload);
	if (!parsed.success) {
		throw new Error(`Invalid project state save payload. ${formatSchemaIssues(parsed.error)}`);
	}
	return parsed.data;
}

async function readProjectBoardFile(projectId: string): Promise<RuntimeBoardData> {
	const boardPath = getProjectBoardPath(projectId);
	const rawBoard = await readJsonFile(boardPath);
	const board = parsePersistedStateFile(
		boardPath,
		"board.json",
		migrateLegacyBacklog(rawBoard),
		runtimeBoardDataSchema,
		createEmptyBoard(),
	);
	return assignMissingTaskColors(board);
}

/** Requires withProjectStateLock; never read a partial transaction. */
export async function readProjectBoardUnderLock(projectId: string): Promise<RuntimeBoardData> {
	const board = await readProjectBoardFile(projectId);
	// JSON cannot contain explicit undefined; a present key with that value was dropped by the read schema.
	const hasInvalidLinks = board.columns.some(({ cards }) =>
		cards.some(
			(card) =>
				(card.pullRequestLink === undefined && Object.hasOwn(card, "pullRequestLink")) ||
				(card.jiraLink === undefined && Object.hasOwn(card, "jiraLink")),
		),
	);
	if (!hasInvalidLinks) {
		warnedInvalidLinks.delete(projectId);
	} else if (!warnedInvalidLinks.has(projectId)) {
		warnedInvalidLinks.add(projectId);
		projectStateLog.warn("Ignored invalid task links in board.json.", { projectId });
	}
	return board;
}

export async function loadProjectBoardById(projectId: string): Promise<RuntimeBoardData> {
	return await withProjectStateLock(projectId, async () => await readProjectBoardUnderLock(projectId));
}

async function readProjectSessionsFile(sessionsPath: string): Promise<ReturnType<typeof parseSessionsLeniently>> {
	const rawSessions = await readJsonFile(sessionsPath);
	if (rawSessions === null) return { sessions: {}, warnings: [], migratedCount: 0 };
	const outer = projectSessionsOuterSchema.safeParse(rawSessions);
	if (!outer.success) {
		throw new Error(
			`Invalid sessions.json file at ${sessionsPath}. ` +
				`Fix or remove the file. Validation errors: ${formatSchemaIssues(outer.error)}`,
		);
	}
	return parseSessionsLeniently(outer.data);
}

/** Requires withProjectStateLock; never read a partial transaction. */
export async function readProjectSessionsUnderLock(projectId: string): Promise<ReadProjectSessionsResult> {
	const sessionsPath = getProjectSessionsPath(projectId);
	const { sessions, warnings, migratedCount } = await readProjectSessionsFile(sessionsPath);
	let backupPath: string | null = null;
	let repaired = false;
	if (warnings.length > 0) {
		backupPath = await backUpCorruptSessionsFile(sessionsPath);
		repaired = backupPath !== null && (await writeRepairedSessionsFile(sessionsPath, sessions));
		projectStateLog.warn("dropped invalid sessions.json entries", {
			projectId,
			sessionsPath,
			backupPath,
			repaired,
			droppedCount: warnings.length,
			migratedCount,
			warnings,
		});
	} else if (migratedCount > 0) {
		repaired = await writeRepairedSessionsFile(sessionsPath, sessions);
		projectStateLog.info("migrated legacy session launch paths in sessions.json", {
			projectId,
			sessionsPath,
			repaired,
			migratedCount,
		});
	}
	return {
		sessions,
		droppedCount: warnings.length,
		warnings,
		backupPath,
	};
}

async function readProjectMetaFile(projectId: string): Promise<ProjectStateMeta> {
	const metaPath = getProjectMetaPath(projectId);
	const rawMeta = await readJsonFile(metaPath);
	return parsePersistedStateFile(metaPath, "meta.json", rawMeta, projectStateMetaSchema, {
		revision: 0,
		updatedAt: 0,
		recentBoardCommands: [],
	});
}

/** Requires withProjectStateLock; never read a partial transaction. */
export { readProjectMetaFile as readProjectMetaUnderLock };

/** Hover is the only unlocked reader of these files. Never perform repairs or recovery here. */
export async function readStableProjectPreview(projectId: string) {
	return await readStablePreview(projectId, async () => {
		if (await readProjectRelocationJournal(projectId)) throw new Error("Project relocation is pending.");
		const board = await readProjectBoardFile(projectId);
		const meta = await readProjectMetaFile(projectId);
		const { sessions } = await readProjectSessionsFile(getProjectSessionsPath(projectId));
		return { board, sessions, revision: meta.revision };
	});
}

// --- Index CRUD ---

export async function readProjectIndex(): Promise<ProjectIndexFile> {
	const raw = await readJsonFile(getProjectIndexPath());
	return parseProjectIndex(raw);
}

async function writeProjectIndex(index: ProjectIndexFile): Promise<void> {
	await lockedFileSystem.writeJsonFileAtomic(getProjectIndexPath(), index, {
		lock: null,
	});
}

function toProjectIdBase(repoPath: string, platform: NodeJS.Platform): string {
	const trimmed = repoPath.trim().replace(/[\\/]+$/g, "");
	const folderName = (platform === "win32" ? win32.basename(trimmed) : basename(trimmed)) || "project";
	const normalized = folderName
		.normalize("NFKD")
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, PROJECT_ID_BASE_MAX_LENGTH)
		.replace(/-+$/g, "");
	const base = normalized || "project";
	// Keep new IDs portable without invalidating legacy POSIX-only device names on read.
	return isProjectIdComponent(base, "win32") ? base : `project-${base}`;
}

function createProjectIdCollisionSuffix(length: number): string {
	const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
	let suffix = "";
	while (suffix.length < length) {
		const bytes = randomBytes(length);
		for (const byte of bytes) {
			suffix += alphabet[byte % alphabet.length] ?? "";
			if (suffix.length === length) {
				break;
			}
		}
	}
	return suffix;
}

function readProjectPathEntry(path: string) {
	try {
		return lstatSync(path);
	} catch (error) {
		if (isNodeError(error, "ENOENT")) return null;
		throw error;
	}
}

function createProjectId(index: ProjectIndexFile, repoPath: string, platform: NodeJS.Platform): string {
	// Under the index lock, reserve names only for new registrations. Restore and
	// interrupted removal can leave unindexed state; never inspect or adopt it.
	const reserved = new Set(Object.keys(index.entries).map((id) => id.toLowerCase()));
	const root = getProjectsRootPath();
	const info = readProjectPathEntry(root);
	if (info) {
		if (!info.isDirectory()) throw new Error(`Expected a projects directory at ${root}.`);
		for (const name of readdirSync(root)) reserved.add(name.toLowerCase());
	}

	const baseId = toProjectIdBase(repoPath, platform);
	for (let attempt = 0; attempt <= 256; attempt += 1) {
		const candidate =
			attempt === 0 ? baseId : `${baseId}-${createProjectIdCollisionSuffix(PROJECT_ID_COLLISION_SUFFIX_LENGTH)}`;
		if (reserved.has(candidate)) continue;
		// Native lookups can resolve additional filesystem aliases. Only absence
		// is safe; lstat does not follow dangling links and propagates access errors.
		if (!readProjectPathEntry(getProjectDirectoryPath(candidate))) return candidate;
	}

	throw new Error(`Could not generate a unique project ID for ${repoPath}.`);
}

export function ensureProjectEntry(
	index: ProjectIndexFile,
	repoPath: string,
	platform: NodeJS.Platform = process.platform,
): { index: ProjectIndexFile; entry: ProjectIndexEntry; changed: boolean } {
	if (isUnderWorktreesHome(repoPath, platform)) {
		throw new Error(`Cannot add a Quarterdeck worktree as a project: ${repoPath}`);
	}

	const existingEntry = findProjectEntry(index, repoPath, platform);
	if (existingEntry) return { index, entry: existingEntry, changed: false };

	const projectId = createProjectId(index, repoPath, platform);

	const entry: ProjectIndexEntry = {
		projectId,
		repoPath,
	};

	return {
		index: {
			...index,
			...(index.organization
				? { organization: { ...index.organization, revision: index.organization.revision + 1 } }
				: {}),
			entries: {
				...index.entries,
				[projectId]: entry,
			},
			repoPathToId: {
				...index.repoPathToId,
				[repoPath]: projectId,
			},
			projectOrder: [...index.projectOrder, projectId],
		},
		entry,
		changed: true,
	};
}

export function findProjectEntry(
	index: ProjectIndexFile,
	repoPath: string,
	platform: NodeJS.Platform = process.platform,
): ProjectIndexEntry | null {
	const projectId =
		index.repoPathToId[repoPath] ??
		Object.values(index.entries).find((entry) => areFileSystemPathsEqual(entry.repoPath, repoPath, platform))
			?.projectId;
	if (!projectId) {
		return null;
	}
	const entry = index.entries[projectId];
	if (!entry || !areFileSystemPathsEqual(entry.repoPath, repoPath, platform)) {
		return null;
	}
	return entry;
}

export async function listProjectIndexEntries(): Promise<RuntimeProjectIndexEntry[]> {
	return projectIndexEntries(await readProjectIndex());
}

function projectIndexEntries(index: ProjectIndexFile): RuntimeProjectIndexEntry[] {
	const entries = Object.values(index.entries).map((entry) => ({
		...entry,
		metadataRevision: entry.metadataRevision ?? 0,
	}));
	const order = index.projectOrder;
	if (order.length === 0) {
		return entries.sort((left, right) => left.repoPath.localeCompare(right.repoPath));
	}
	const positionMap = new Map(order.map((id, i) => [id, i]));
	return entries.sort((left, right) => {
		const leftPos = positionMap.get(left.projectId) ?? Number.MAX_SAFE_INTEGER;
		const rightPos = positionMap.get(right.projectId) ?? Number.MAX_SAFE_INTEGER;
		if (leftPos !== rightPos) {
			return leftPos - rightPos;
		}
		return left.repoPath.localeCompare(right.repoPath);
	});
}

export interface UpdateProjectIndexMetadataInput {
	projectId: string;
	expectedPath?: string;
	displayName?: string | null;
	repoPath?: string;
	directoryIdentity?: ProjectDirectoryIdentity;
	/** Publishes a newly observed availability state even when identity metadata is unchanged. */
	touch?: boolean;
}

/** Updates identity metadata without replacing the project, its state, or navigation membership. */
export async function updateProjectIndexMetadata(
	input: UpdateProjectIndexMetadataInput,
): Promise<RuntimeProjectIndexEntry> {
	return await lockedFileSystem.withLock(getProjectIndexLockRequest(), async () => {
		const index = await readProjectIndex();
		const entry = index.entries[input.projectId];
		if (!entry) throw new Error(`Unknown project ID: ${input.projectId}`);
		if (input.expectedPath !== undefined && !areFileSystemPathsEqual(entry.repoPath, input.expectedPath)) {
			throw new Error("The project folder changed in another window. Refresh the project and try again.");
		}
		const nextPath = input.repoPath ?? entry.repoPath;
		if (!nextPath.trim()) throw new Error("Project folder path cannot be empty.");
		if (input.repoPath !== undefined && isUnderWorktreesHome(nextPath)) {
			throw new Error("A Quarterdeck task worktree cannot be used as a project folder.");
		}
		if (
			input.repoPath !== undefined &&
			Object.values(index.entries).some(
				(other) => other.projectId !== entry.projectId && areFileSystemPathsEqual(other.repoPath, nextPath),
			)
		) {
			throw new Error("This folder is already registered to another project.");
		}
		const displayName =
			input.displayName === null
				? undefined
				: input.displayName === undefined
					? entry.displayName
					: runtimeProjectDisplayNameSchema.parse(input.displayName);
		const directoryIdentity = input.directoryIdentity ?? entry.directoryIdentity;
		const changed =
			input.touch === true ||
			entry.repoPath !== nextPath ||
			entry.displayName !== displayName ||
			entry.directoryIdentity?.device !== directoryIdentity?.device ||
			entry.directoryIdentity?.inode !== directoryIdentity?.inode ||
			entry.directoryIdentity?.darwinBirthtimeNs !== directoryIdentity?.darwinBirthtimeNs;
		if (!changed) return { ...entry, metadataRevision: entry.metadataRevision ?? 0 };

		const next: ProjectIndexEntry = {
			...entry,
			repoPath: nextPath,
			metadataRevision: (entry.metadataRevision ?? 0) + 1,
		};
		if (displayName === undefined) delete next.displayName;
		else next.displayName = displayName;
		if (directoryIdentity) next.directoryIdentity = directoryIdentity;
		delete index.repoPathToId[entry.repoPath];
		index.repoPathToId[nextPath] = entry.projectId;
		index.entries[entry.projectId] = next;
		index.version = 4;
		await writeProjectIndex(index);
		return next;
	});
}

export async function removeProjectIndexEntry(projectId: string): Promise<boolean> {
	return await lockedFileSystem.withLock(getProjectIndexLockRequest(), async () => {
		const index = await readProjectIndex();
		const entry = index.entries[projectId];
		if (!entry) {
			return false;
		}
		delete index.entries[projectId];
		delete index.repoPathToId[entry.repoPath];
		index.projectOrder = index.projectOrder.filter((id) => id !== projectId);
		if (index.organization) {
			delete index.organization.membership[projectId];
			index.organization.revision++;
		}
		await writeProjectIndex(index);
		return true;
	});
}

export async function updateProjectOrder(orderedIds: string[]): Promise<void> {
	await lockedFileSystem.withLock(getProjectIndexLockRequest(), async () => {
		const index = await readProjectIndex();
		const validIds = orderedIds.filter((id) => index.entries[id] !== undefined);
		const includedIds = new Set(validIds);
		const missingIds = Object.keys(index.entries).filter((id) => !includedIds.has(id));
		index.projectOrder = [...new Set(validIds), ...missingIds];
		if (index.organization) index.organization.revision++;
		await writeProjectIndex(index);
	});
}

export async function writeProjectIndexSafe(index: ProjectIndexFile): Promise<void> {
	await writeProjectIndex(index);
}

/** Read membership and the indexed project set from the same atomic file snapshot. */
export async function readProjectNavigationIndex() {
	const index = await readProjectIndex();
	return { entries: projectIndexEntries(index), organization: projectIndexOrganization(index) };
}

function projectIndexOrganization(index: ProjectIndexFile): ProjectOrganization | null {
	return index.organization
		? { ...index.organization, projectOrder: projectIndexEntries(index).map((entry) => entry.projectId) }
		: null;
}

export function assignIndexedProjectGroup(index: ProjectIndexFile, projectId: string, groupId: string): void {
	const current = projectIndexOrganization(index);
	if (!current) throw new Error("This group no longer exists.");
	const { projectOrder, ...organization } = applyProjectOrganizationCommand(current, {
		type: "move",
		projectIds: [projectId],
		groupId,
		beforeProjectId: null,
	});
	index.projectOrder = projectOrder;
	index.organization = organization;
}

export async function updateProjectOrganization(
	input: ProjectOrganizationRequest,
): Promise<ProjectOrganizationResponse> {
	return lockedFileSystem.withLock(getProjectIndexLockRequest(), async () => {
		const index = await readProjectIndex();
		const current = projectIndexOrganization(index);
		if ((current?.revision ?? 0) !== input.expectedRevision) {
			return { ok: false, error: "Project groups changed in another window. Try again.", organization: current };
		}
		try {
			const next = applyProjectOrganizationCommand(
				current ?? {
					id: randomUUID(),
					revision: 0,
					groups: [],
					membership: {},
					projectOrder: projectIndexEntries(index).map((entry) => entry.projectId),
				},
				input.command,
			);
			const { projectOrder, ...organization } = next;
			index.version = Math.max(index.version, 2); // Never downgrade metadata unknown to older runtimes.
			index.projectOrder = projectOrder;
			index.organization = organization;
			await writeProjectIndex(index);
			return { ok: true, organization: next };
		} catch (error) {
			return {
				ok: false,
				error: error instanceof Error ? error.message : "Could not save project groups.",
				organization: current,
			};
		}
	});
}
