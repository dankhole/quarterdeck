import { isUtf8 } from "node:buffer";
import { mkdir, open, readdir, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import {
	areFileSystemPathsEqual,
	isRuntimeTaskImageRef,
	normalizeFileSystemPathForComparison,
	runtimeBoardDataSchema,
	runtimeTaskSessionSummarySchema,
} from "../core";
import { matchesProjectDirectoryIdentity } from "../fs/project-directory-identity";
import { migrateLegacyBacklog } from "./legacy-backlog-migration";
import { parseExecutionOwnershipJournal } from "./project-execution-ownership-store";
import { getProjectRelocationJournalPath } from "./project-relocation-journal";
import { getProjectStateTransactionPath, projectStateMetaSchema } from "./project-state-transaction";
import {
	BOARD_FILENAME,
	EXECUTION_OWNERSHIP_FILENAME,
	getProjectDirectoryPath,
	getProjectIndexPath,
	getProjectsRootPath,
	getRuntimeHomePath,
	LIFECYCLE_OPERATIONS_FILENAME,
	META_FILENAME,
	PINNED_BRANCHES_FILENAME,
	SESSIONS_FILENAME,
} from "./project-state-utils";
import { parseTaskLifecycleJournal } from "./project-task-lifecycle-operation-store";
import { assertRuntimeWriteAdmission } from "./runtime-write-admission";
import {
	type BackupInventory,
	type BackupManifest,
	CONFIG_FILENAME,
	digest,
	hasEntry,
	INDEX_KEY,
	PROJECT_STATE_FILENAMES,
	parseJson,
	projectKey,
	readOptionalFile,
	type SnapshotEntries,
	snapshotEntries,
} from "./state-backup-manifest";
import { isTaskImageSha256, TASK_IMAGES_DIRNAME } from "./task-image-store";

const objectSchema = z.record(z.string(), z.unknown());
const fileSchemas = {
	[CONFIG_FILENAME]: objectSchema,
	[PINNED_BRANCHES_FILENAME]: z.array(z.string()),
	[META_FILENAME]: projectStateMetaSchema,
	// Recovery and maintenance inspect saved process evidence before any repair
	// can run. Match runtime-recovery-evidence.collectPid, not just the UI schema.
	[SESSIONS_FILENAME]: z
		.record(
			z.string(),
			runtimeTaskSessionSummarySchema.refine(({ pid }) => pid === null || (Number.isSafeInteger(pid) && pid > 0)),
		)
		.refine((sessions) => Object.entries(sessions).every(([id, session]) => id === session.taskId)),
};

// Zod records skip this own key, but process recovery walks every saved
// value. Never install evidence that the schema did not actually validate.
function checkEvidenceKeys(record: unknown): void {
	if (record && typeof record === "object" && Object.hasOwn(record, "__proto__")) {
		throw new Error("Invalid task key in saved process evidence.");
	}
}

// Runtime recovery can dispatch a pending operation, including permanent
// deletion. Restoring bytes is never authority to replay or discard that work.
function assertInactiveJournal(bytes: Buffer, id: string, filename: string): void {
	const key = projectKey(id, filename);
	let pending: boolean;
	try {
		if (filename === LIFECYCLE_OPERATIONS_FILENAME) {
			if (!isUtf8(bytes)) throw new Error("Invalid UTF-8.");
			const { operations } = parseTaskLifecycleJournal(bytes.toString("utf8"));
			if (operations.some((operation) => operation.projectId !== id)) throw new Error("Mismatched project.");
			pending = operations.some((operation) => operation.status === "pending");
		} else {
			const raw = parseJson(bytes, key);
			if (raw && typeof raw === "object" && "owners" in raw) checkEvidenceKeys(raw.owners);
			const { handoffs, interactions, owners } = parseExecutionOwnershipJournal(id, raw);
			pending =
				handoffs.some((operation) => operation.status === "pending") ||
				interactions.some((operation) => operation.status === "pending") ||
				Object.values(owners).some((owner) => owner.pendingHandoff !== null);
		}
	} catch {
		throw new Error(`Invalid coordination journal: ${key}.`);
	}
	if (pending) {
		throw new Error(
			`A pending operation in ${key} prevents a safe backup or restore. Resolve live operations or choose another snapshot.`,
		);
	}
}

/** Only used in the fresh, private staging tree. Never links to the original backup. */
export async function writeStagedFile(path: string, content: Buffer | string): Promise<void> {
	assertRuntimeWriteAdmission(path);
	await writeFile(path, content, { mode: 0o600, flag: "wx", flush: true });
}

export async function syncDirectory(path: string): Promise<void> {
	// Windows flushes file contents but Node cannot open directories for fsync there.
	if (process.platform === "win32") return;
	const directory = await open(path, "r");
	try {
		await directory.sync();
	} finally {
		await directory.close();
	}
}

async function makeDirectory(path: string): Promise<void> {
	assertRuntimeWriteAdmission(path);
	await mkdir(path, { mode: 0o700 });
}

export interface RestorePlan {
	entries: SnapshotEntries;
	files: BackupInventory;
	images: Map<string, string[]>;
}

/** Inspect every input before admitting a restore. On first admission, copy the
 * exact bytes checked here. On retry, inspect only that sealed copy. */
export async function inspectSnapshot(source: string, manifest: BackupManifest, stage?: string): Promise<RestorePlan> {
	const files: BackupInventory = {};
	const images = new Map<string, string[]>();
	async function inspect(key: string, kind: "file" | "image" = "file"): Promise<Buffer | null> {
		const bytes = await readOptionalFile(join(source, key), kind);
		files[key] = bytes ? digest(bytes) : null;
		if (manifest.version === 2 && manifest.files[key] !== files[key]) {
			throw new Error(`Missing or changed backup file: ${key}.`);
		}
		if (bytes && stage) await writeStagedFile(join(stage, key), bytes);
		return bytes;
	}

	await hasEntry(join(source, "projects"), "directory");
	if (stage) await makeDirectory(join(stage, "projects"));
	const config = await inspect(CONFIG_FILENAME);
	if (config && !objectSchema.safeParse(parseJson(config, CONFIG_FILENAME)).success) {
		throw new Error("Invalid global config.json in backup.");
	}
	const index = await inspect(INDEX_KEY);
	const entries = snapshotEntries(index);
	const ids = Object.keys(entries);
	if ((!index && !config) || !isDeepStrictEqual(ids.sort(), [...manifest.projectIds].sort())) {
		throw new Error("Backup index and manifest do not match or the backup is empty.");
	}

	for (const id of manifest.projectIds) {
		const root = join(source, "projects", id);
		if (!(await hasEntry(root, "directory"))) throw new Error(`Missing project directory in backup: ${id}.`);
		for (const journal of [getProjectRelocationJournalPath(id), getProjectStateTransactionPath(id)]) {
			if (await hasEntry(join(root, basename(journal)), "file")) {
				throw new Error(`Backup contains an unfinished folder relocation or transaction for project "${id}".`);
			}
		}
		const projectStage = stage && join(stage, "projects", id);
		if (projectStage) await makeDirectory(projectStage);
		const imageSizes = new Map<string, number>();
		const imageRoot = join(root, TASK_IMAGES_DIRNAME);
		if (await hasEntry(imageRoot, "directory")) {
			const imageStage = projectStage && join(projectStage, TASK_IMAGES_DIRNAME);
			if (imageStage) await makeDirectory(imageStage);
			for (const hash of (await readdir(imageRoot)).sort()) {
				if (!isTaskImageSha256(hash)) throw new Error(`Unexpected backup image entry for project "${id}".`);
				const key = projectKey(id, `${TASK_IMAGES_DIRNAME}/${hash}`);
				const bytes = await inspect(key, "image");
				if (!bytes || files[key] !== hash) throw new Error(`Damaged image in backup: ${key}.`);
				imageSizes.set(hash, bytes.length);
			}
			if (imageStage) await syncDirectory(imageStage);
		}
		images.set(id, [...imageSizes.keys()]);
		for (const filename of PROJECT_STATE_FILENAMES) {
			const key = projectKey(id, filename);
			const bytes = await inspect(key);
			if (!bytes) continue;
			if (manifest.version === 1 && filename === CONFIG_FILENAME)
				throw new Error(`Unexpected legacy backup file: ${key}.`);
			if (filename === LIFECYCLE_OPERATIONS_FILENAME || filename === EXECUTION_OWNERSHIP_FILENAME) {
				assertInactiveJournal(bytes, id, filename);
				continue;
			}
			const raw = parseJson(bytes, key);
			if (filename === SESSIONS_FILENAME) checkEvidenceKeys(raw);
			if (filename !== BOARD_FILENAME) {
				if (!fileSchemas[filename].safeParse(raw).success) throw new Error(`Invalid backup file: ${key}.`);
				continue;
			}
			const board = runtimeBoardDataSchema.safeParse(migrateLegacyBacklog(raw));
			if (!board.success) throw new Error(`Invalid backup file: ${key}.`);
			for (const column of board.data.columns) {
				for (const card of column.cards) {
					for (const image of card.images ?? []) {
						if (isRuntimeTaskImageRef(image) && imageSizes.get(image.sha256) !== image.byteLength) {
							throw new Error(`Missing or damaged image referenced by ${key}.`);
						}
					}
				}
			}
		}
		if (projectStage) await syncDirectory(projectStage);
	}
	if (stage) await syncDirectory(join(stage, "projects"));
	if (manifest.version === 2 && !isDeepStrictEqual(files, manifest.files)) {
		throw new Error("Backup files do not match the complete manifest.");
	}
	return { entries, files, images };
}

function checkIdentities(current: SnapshotEntries, restored: SnapshotEntries): void {
	const paths = new Map<string, string>();
	const ids = new Map<string, string>();
	for (const [id, entry] of [...Object.entries(current), ...Object.entries(restored)]) {
		const path = normalizeFileSystemPathForComparison(entry.repoPath);
		const key = id.toLowerCase();
		const previous = current[id];
		if (
			(paths.has(path) && paths.get(path) !== id) ||
			(ids.has(key) && ids.get(key) !== id) ||
			(previous &&
				(!areFileSystemPathsEqual(previous.repoPath, entry.repoPath) ||
					Boolean(previous.folderOnly) !== Boolean(entry.folderOnly) ||
					(previous.directoryIdentity &&
						entry.directoryIdentity &&
						!matchesProjectDirectoryIdentity(previous.directoryIdentity, entry.directoryIdentity))))
		)
			throw new Error(
				`Conflicting repository identity for project "${id}". Restore into an empty state home instead.`,
			);
		paths.set(path, id);
		ids.set(key, id);
	}
}

export async function checkRestoreDestinations(
	manifest: BackupManifest,
	plan: RestorePlan,
	resuming = false,
): Promise<void> {
	const projects = getProjectsRootPath();
	let current: SnapshotEntries = {};
	await hasEntry(join(getRuntimeHomePath(), CONFIG_FILENAME), "file");
	if (await hasEntry(projects, "directory")) {
		current = snapshotEntries(await readOptionalFile(getProjectIndexPath()));
		// Include unindexed directories too; never let old work be silently adopted.
		for (const entry of await readdir(projects, { withFileTypes: true })) {
			if (entry.isSymbolicLink()) throw new Error("Unsafe link in the live projects directory.");
			if (!entry.isDirectory()) continue;
			if (await hasEntry(getProjectRelocationJournalPath(entry.name), "file")) {
				throw new Error(
					`Project "${entry.name}" has a folder relocation awaiting recovery. Finish it before restoring.`,
				);
			}
			for (const filename of [LIFECYCLE_OPERATIONS_FILENAME, EXECUTION_OWNERSHIP_FILENAME]) {
				const path = join(projects, entry.name, filename);
				const bytes = await readOptionalFile(path);
				if (bytes) assertInactiveJournal(bytes, entry.name, filename);
			}
		}
	}
	checkIdentities(current, plan.entries);
	for (const id of manifest.projectIds) {
		const root = getProjectDirectoryPath(id);
		if (!(await hasEntry(root, "directory"))) continue;
		if (!resuming && !current[id] && (await readdir(root)).length > 0) {
			throw new Error(
				`Cannot overwrite unindexed project directory "${id}". Restore into an empty state home instead.`,
			);
		}
		const pending = await hasEntry(getProjectStateTransactionPath(id), "file");
		for (const filename of PROJECT_STATE_FILENAMES) {
			const present = await hasEntry(join(root, filename), "file");
			// A missing legacy coordination journal or board component cannot
			// safely be deleted OR mixed with newer state. Settings can be retained.
			if (
				manifest.version === 1 &&
				filename !== CONFIG_FILENAME &&
				filename !== PINNED_BRANCHES_FILENAME &&
				!plan.files[projectKey(id, filename)] &&
				(present ||
					(pending &&
						(filename === BOARD_FILENAME || filename === SESSIONS_FILENAME || filename === META_FILENAME)))
			) {
				throw new Error(
					`Legacy backup lacks ${projectKey(id, filename)}. Restore into an empty state home instead.`,
				);
			}
		}
		const images = join(root, TASK_IMAGES_DIRNAME);
		if (await hasEntry(images, "directory")) {
			for (const hash of plan.images.get(id) ?? []) await hasEntry(join(images, hash), "image");
		}
	}
}
