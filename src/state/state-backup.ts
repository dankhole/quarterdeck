// State backup system for Quarterdeck.
// Snapshots critical state files to ~/.quarterdeck-backups/ so they survive
// a wipe of ~/.quarterdeck/. Supports manual and periodic backups with
// automatic pruning of old snapshots.
//
// Backup layout:
//   ~/.quarterdeck-backups/
//     {ISO-timestamp}-{uuid}/
//       manifest-v2.json (legacy snapshots have manifest.json)
//       config.json
//       projects/
//         index.json
//         {projectId}/
//           config.json, board.json, sessions.json, meta.json, pinned-branches.json,
//           lifecycle-operations.json, execution-ownership.json,
//           images/{sha256} (hard links to immutable task image blobs)

import { isUtf8 } from "node:buffer";
import { randomUUID } from "node:crypto";
import { lstat, mkdir, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { z } from "zod";
import { createTaggedLogger, normalizeDiagnosticErrorClass } from "../core";
import { lockedFileSystem } from "../fs/locked-file-system";
import { removeDirectoryWithRetries } from "../fs/remove-path";
import { getProjectRelocationJournalPath } from "./project-relocation-journal";
import { getProjectStateTransactionPath, withProjectStateLock } from "./project-state-transaction";
import {
	getProjectDirectoryPath,
	getProjectIndexLockRequest,
	getProjectIndexPath,
	getProjectsRootPath,
	getRuntimeHomePath,
} from "./project-state-utils";
import { assertRuntimeWriteAdmission } from "./runtime-write-admission.js";
import {
	assertSeparateBackupDirectory,
	type BackupInventory,
	type BackupManifest,
	CONFIG_FILENAME,
	digest,
	discoverProjectIds,
	hasEntry,
	INDEX_KEY,
	MANIFEST_FILENAME,
	PROJECT_STATE_FILENAMES,
	projectKey,
	readBackupManifest,
	readOptionalFile,
	resolveBackupPath,
} from "./state-backup-manifest";
import { inspectSnapshot } from "./state-backup-preflight";
import { assertNoPendingBackupRestore, restoreUnderMaintenance } from "./state-backup-restore";
import {
	getProjectTaskImagesPath,
	isTaskImageSha256,
	linkTaskImageBlobs,
	TASK_IMAGES_DIRNAME,
} from "./task-image-store";

export type { BackupManifest } from "./state-backup-manifest";
export { assertNoPendingBackupRestore } from "./state-backup-restore";

const DEFAULT_BACKUP_HOME = join(homedir(), ".quarterdeck-backups");
const DEFAULT_MAX_BACKUPS = 10;
const backupLog = createTaggedLogger("state-backup");

export interface BackupListEntry {
	name: string;
	path: string;
	manifest: BackupManifest;
}

// --- Path helpers ---

export function getBackupHomePath(): string {
	const override = process.env.QUARTERDECK_BACKUP_HOME;
	if (override) {
		return resolve(override);
	}
	return DEFAULT_BACKUP_HOME;
}

function toBackupDirectoryName(date: Date): string {
	return date.toISOString().replace(/[:.]/g, "-");
}

// --- Core operations ---

export interface CreateBackupOptions {
	trigger?: BackupManifest["trigger"];
	maxBackups?: number;
}

/**
 * Create a state backup snapshot. Returns the backup directory path,
 * or null if there was nothing to back up.
 */
export function createBackup(options: CreateBackupOptions = {}): Promise<string | null> {
	// Location changes commit board/session paths before their indexed path. Keep
	// the index fixed until all project snapshots have rejected pending moves.
	return trackBackupOperation(createAdmittedBackup(options));
}

async function createAdmittedBackup(options: CreateBackupOptions): Promise<string | null> {
	await assertNoPendingBackupRestore();
	await hasEntry(getProjectsRootPath(), "directory");
	// All settings writes take the global config lock, including project-only
	// saves. Keep config and pins on the same side of each such save.
	return await lockedFileSystem.withLocks(
		[getProjectIndexLockRequest(), { path: join(getRuntimeHomePath(), CONFIG_FILENAME) }],
		async () => await createBackupUnderIndexLock(options),
	);
}

const pendingBackupOperations = new Set<Promise<unknown>>();

function trackBackupOperation<T>(operation: Promise<T>): Promise<T> {
	pendingBackupOperations.add(operation);
	void operation.then(
		() => pendingBackupOperations.delete(operation),
		() => pendingBackupOperations.delete(operation),
	);
	return operation;
}

/** Stop periodic admission first, then retain ownership until all started backup I/O settles. */
export async function waitForPendingBackups(): Promise<void> {
	while (pendingBackupOperations.size > 0) {
		await Promise.allSettled(Array.from(pendingBackupOperations));
	}
}

async function createBackupUnderIndexLock(options: CreateBackupOptions): Promise<string | null> {
	const trigger = options.trigger ?? "manual";
	const maxBackups = options.maxBackups ?? DEFAULT_MAX_BACKUPS;

	const runtimeHome = getRuntimeHomePath();
	assertRuntimeWriteAdmission(runtimeHome);
	const index = await readOptionalFile(getProjectIndexPath());
	const config = await readOptionalFile(join(runtimeHome, CONFIG_FILENAME));
	if (!index && !config) return null;
	const projectIds = discoverProjectIds(index);
	const now = new Date();
	const backupHome = getBackupHomePath();
	assertRuntimeWriteAdmission(runtimeHome);
	await mkdir(backupHome, { recursive: true, mode: 0o700 });
	await assertSeparateBackupDirectory(backupHome);
	// An existing snapshot (including an old-format one) is never reused or cleaned up on failure.
	const backupDir = join(backupHome, `${toBackupDirectoryName(now)}-${randomUUID()}`);
	assertRuntimeWriteAdmission(runtimeHome);
	await mkdir(backupDir, { mode: 0o700 });
	const files: BackupInventory = {};
	async function capture(key: string, bytes: Buffer | null): Promise<void> {
		files[key] = bytes ? digest(bytes) : null;
		if (!bytes) return;
		if (!isUtf8(bytes)) throw new Error(`Invalid UTF-8 in ${key}; cannot create a lossless backup.`);
		await lockedFileSystem.writeTextFileAtomic(join(backupDir, key), bytes.toString("utf8"), {
			lock: null,
			mode: 0o600,
			admissionPaths: [runtimeHome],
		});
	}

	try {
		await capture(CONFIG_FILENAME, config);
		await capture(INDEX_KEY, index);
		for (const projectId of projectIds) {
			await hasEntry(getProjectDirectoryPath(projectId), "directory");
			await hasEntry(getProjectStateTransactionPath(projectId), "file");
			const projectBackup = join(backupDir, "projects", projectId);
			assertRuntimeWriteAdmission(runtimeHome);
			await mkdir(projectBackup, { mode: 0o700 });
			await withProjectStateLock(projectId, async () => {
				if (await hasEntry(getProjectRelocationJournalPath(projectId), "file")) {
					throw new Error(
						`Project "${projectId}" has a folder relocation awaiting recovery. Finish it before backing up.`,
					);
				}
				const images = getProjectTaskImagesPath(projectId);
				if (await hasEntry(images, "directory")) {
					const destination = join(projectBackup, TASK_IMAGES_DIRNAME);
					const hashes = (await readdir(images)).filter(isTaskImageSha256);
					if ((await linkTaskImageBlobs(images, destination, { admissionPath: runtimeHome })) !== hashes.length) {
						throw new Error(`Could not capture all task images for project "${projectId}".`);
					}
					for (const hash of hashes) files[projectKey(projectId, `${TASK_IMAGES_DIRNAME}/${hash}`)] = hash;
				}
				for (const filename of PROJECT_STATE_FILENAMES) {
					const key = projectKey(projectId, filename);
					await capture(key, await readOptionalFile(join(runtimeHome, key)));
				}
			});
		}

		// Manifest written last — acts as the commit signal.
		const manifest: BackupManifest = {
			timestamp: now.getTime(),
			version: 2,
			files,
			projectIds,
			trigger,
		};
		// A pending intent or missing blob must not displace the last restore
		// point. Verify the captured bytes, not a newer view of the live files.
		// Failure leaves the periodic fingerprint unchanged for the next tick.
		await inspectSnapshot(backupDir, manifest);
		assertRuntimeWriteAdmission(runtimeHome);
		await lockedFileSystem.writeJsonFileAtomic(join(backupDir, MANIFEST_FILENAME), manifest, {
			lock: null,
			admissionPaths: [runtimeHome],
		});
	} catch (error) {
		// Clean up incomplete backup directory so it doesn't accumulate as junk.
		try {
			assertRuntimeWriteAdmission(runtimeHome);
			await removeDirectoryWithRetries(backupDir);
		} catch {
			/* A lost owner leaves its partial backup for later maintenance. */
		}
		throw error;
	}

	await pruneBackups(maxBackups);
	return backupDir;
}

/** List all valid backups, newest-first. */
export async function listBackups(): Promise<BackupListEntry[]> {
	const backupHome = getBackupHomePath();
	if (!(await hasEntry(backupHome, "directory"))) return [];
	await assertSeparateBackupDirectory(backupHome);
	const backups: BackupListEntry[] = [];
	for (const entry of await readdir(backupHome, { withFileTypes: true })) {
		if (!entry.isDirectory()) continue;
		try {
			const path = resolveBackupPath(backupHome, entry.name);
			const manifest = await readBackupManifest(path);
			backups.push({ name: entry.name, path, manifest });
		} catch {
			// Incomplete, unsupported, or unsafe snapshots are not candidates for pruning.
		}
	}

	backups.sort((a, b) => b.manifest.timestamp - a.manifest.timestamp);
	return backups;
}

/** Caller holds runtime maintenance. Without an argument, finish a pending
 * restore before considering the latest available snapshot. */
export async function restoreBackup(backupPathOrName?: string): Promise<BackupManifest> {
	const requested =
		backupPathOrName === undefined ? undefined : resolveBackupPath(getBackupHomePath(), backupPathOrName);
	return await restoreUnderMaintenance(requested, async () => {
		const latest = (await listBackups())[0];
		if (!latest) throw new Error("No backups available to restore.");
		return latest.path;
	});
}

/** Remove backups older than the most recent `keep` backups. */
export async function pruneBackups(keep: number = DEFAULT_MAX_BACKUPS): Promise<number> {
	await assertNoPendingBackupRestore();
	// Keep pre-upgrade restore points for old readers. Never recursively remove
	// imported/user-named directories just because they have a readable manifest.
	const backups = (await listBackups()).filter(({ name, manifest }) => {
		const prefix = `${toBackupDirectoryName(new Date(manifest.timestamp))}-`;
		return (
			manifest.version === 2 && name.startsWith(prefix) && z.uuidv4().safeParse(name.slice(prefix.length)).success
		);
	});
	if (backups.length <= keep) {
		return 0;
	}

	const toRemove = backups.slice(keep);
	let removed = 0;
	for (const backup of toRemove) {
		try {
			assertRuntimeWriteAdmission(getRuntimeHomePath());
			await removeDirectoryWithRetries(backup.path);
			removed += 1;
		} catch {
			// Best-effort pruning.
		}
	}
	return removed;
}

// --- Periodic backup timer ---

let periodicTimer: ReturnType<typeof setInterval> | null = null;
let lastFingerprint: string | null = null;
let periodicGeneration = 0;

/** Lightweight change detection via mtime + size — avoids reading file contents every tick. */
async function computeStateFingerprint(): Promise<string> {
	await assertNoPendingBackupRestore();
	await hasEntry(getProjectsRootPath(), "directory");
	const parts: string[] = [];
	const runtimeHome = getRuntimeHomePath();
	const indexPath = getProjectIndexPath();

	for (const path of [join(runtimeHome, CONFIG_FILENAME), indexPath]) {
		try {
			const info = await lstat(path);
			parts.push(`${path}:${info.mtimeMs}:${info.size}`);
		} catch {
			parts.push(`${path}:missing`);
		}
	}

	for (const projectId of discoverProjectIds(await readOptionalFile(indexPath))) {
		await hasEntry(getProjectDirectoryPath(projectId), "directory");
		await hasEntry(getProjectStateTransactionPath(projectId), "file");
		await withProjectStateLock(projectId, async () => {
			for (const filename of PROJECT_STATE_FILENAMES) {
				const path = join(getProjectDirectoryPath(projectId), filename);
				try {
					const info = await lstat(path);
					parts.push(`${path}:${info.mtimeMs}:${info.size}`);
				} catch {
					parts.push(`${path}:missing`);
				}
			}
		});
	}

	return parts.join("|");
}

export function startPeriodicBackups(intervalMinutes: number): void {
	stopPeriodicBackups();
	if (intervalMinutes <= 0) {
		return;
	}
	const generation = periodicGeneration;

	// Capture initial fingerprint so first tick can compare.
	trackBackupOperation(computeStateFingerprint())
		.then((fp) => {
			if (generation === periodicGeneration) lastFingerprint = fp;
		})
		.catch((error: unknown) => {
			backupLog.warn("failed to establish periodic backup fingerprint", {
				errorClass: error instanceof Error ? normalizeDiagnosticErrorClass(error.name) : "UnknownError",
			});
		});

	periodicTimer = setInterval(
		() => {
			void trackBackupOperation(runPeriodicBackupTick(generation));
		},
		intervalMinutes * 60 * 1000,
	);

	// Don't keep the process alive just for backups.
	periodicTimer.unref();
}

export function stopPeriodicBackups(): void {
	periodicGeneration += 1;
	if (periodicTimer !== null) {
		clearInterval(periodicTimer);
		periodicTimer = null;
	}
	lastFingerprint = null;
}

async function runPeriodicBackupTick(generation: number): Promise<void> {
	try {
		const fingerprint = await computeStateFingerprint();
		if (generation !== periodicGeneration) return;
		// Skip if the initial fingerprint hasn't been captured yet (async race on first tick)
		// or if nothing has changed since the last backup.
		if (lastFingerprint === null || fingerprint === lastFingerprint) {
			lastFingerprint = fingerprint;
			return;
		}
		const path = await createBackup({ trigger: "periodic" });
		if (generation === periodicGeneration) lastFingerprint = fingerprint;
		backupLog.info("periodic backup completed", { created: path !== null });
	} catch (error) {
		// Periodic backup failure is non-critical.
		backupLog.warn("periodic backup failed", {
			errorClass: error instanceof Error ? normalizeDiagnosticErrorClass(error.name) : "UnknownError",
		});
	}
}

export const _testing = {
	computeStateFingerprint,
};
