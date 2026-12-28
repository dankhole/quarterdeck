import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, open, rename, unlink } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { z } from "zod";
import { areFileSystemPathsEqual } from "../core";
import { lockedFileSystem } from "../fs/locked-file-system";
import { isNodeError } from "../fs/node-error";
import { removeDirectoryWithRetries } from "../fs/remove-path";
import { hasPendingProjectStateTransaction, withProjectStateLock } from "./project-state-transaction";
import {
	getProjectDirectoryPath,
	getProjectIndexLockRequest,
	getProjectsRootPath,
	getRuntimeHomePath,
} from "./project-state-utils";
import { assertRuntimeWriteAdmission, withRuntimeWriteOperation } from "./runtime-write-admission";
import {
	assertSeparateBackupDirectory,
	type BackupManifest,
	backupManifestSchema,
	CONFIG_FILENAME,
	digest,
	hasEntry,
	INDEX_KEY,
	PROJECT_STATE_FILENAMES,
	parseJson,
	projectKey,
	readBackupManifest,
	readOptionalFile,
} from "./state-backup-manifest";
import {
	checkRestoreDestinations,
	inspectSnapshot,
	type RestorePlan,
	syncDirectory,
	writeStagedFile,
} from "./state-backup-preflight";
import {
	getProjectTaskImagesPath,
	linkTaskImageBlobs,
	readTaskImageBlob,
	TASK_IMAGES_DIRNAME,
} from "./task-image-store";

const RETRY = 'A backup restore is pending. Stop Quarterdeck and run "quarterdeck backup restore" to resume it.';
const receiptSchema = z.strictObject({
	version: z.literal(1),
	source: z.string().refine(isAbsolute),
	manifest: backupManifestSchema,
	digest: z.string().regex(/^[a-f0-9]{64}$/),
});

function pendingDirectory(): string {
	return join(getRuntimeHomePath(), "backup-restore");
}

/** Called before startup mutation and before taking any new snapshots. Even an
 * unreadable/incomplete journal blocks admission; only maintenance can resume. */
export async function assertNoPendingBackupRestore(): Promise<void> {
	if (await hasEntry(pendingDirectory(), "directory")) throw new Error(RETRY);
}

function restoreDigest(source: string, manifest: BackupManifest, plan: RestorePlan): string {
	// Bind even a legacy backup's observed presence and bytes to this attempt.
	return digest(JSON.stringify([source, manifest, plan.files]));
}

async function removeTemporaryDirectory(directory: string): Promise<void> {
	try {
		assertRuntimeWriteAdmission(directory);
		await removeDirectoryWithRetries(directory);
	} catch {
		// Neither uncommitted nor retired temporary directories are replayable.
	}
}

async function prepareRestore(source: string) {
	await assertSeparateBackupDirectory(source);
	const manifest = await readBackupManifest(source);
	const home = getRuntimeHomePath();
	assertRuntimeWriteAdmission(home);
	await mkdir(home, { recursive: true, mode: 0o700 });
	assertRuntimeWriteAdmission(home);
	const stage = await mkdtemp(join(home, ".backup-restore.tmp."));
	try {
		const plan = await inspectSnapshot(source, manifest, stage);
		await checkRestoreDestinations(manifest, plan);
		// Recover prior commits only after the complete backup passed preflight.
		// A corrupt live transaction must not strand us in a new restore.
		for (const id of manifest.projectIds) {
			if (await hasPendingProjectStateTransaction(id)) await withProjectStateLock(id, async () => {});
		}
		const receipt = { version: 1, source, manifest, digest: restoreDigest(source, manifest, plan) };
		await writeStagedFile(join(stage, "restore.json"), JSON.stringify(receipt));
		await syncDirectory(stage);
		assertRuntimeWriteAdmission(home);
		await rename(stage, pendingDirectory());
		return { manifest, plan };
	} catch (error) {
		await removeTemporaryDirectory(stage);
		throw error;
	}
}

async function resumeRestore(requested: string | undefined) {
	const directory = pendingDirectory();
	const path = join(directory, "restore.json");
	const bytes = await readOptionalFile(path);
	const parsed = receiptSchema.safeParse(bytes && parseJson(bytes, path));
	if (!parsed.success) throw new Error(`Invalid pending backup restore record at ${path}.`);
	const { source, manifest, digest: expected } = parsed.data;
	if (requested && !areFileSystemPathsEqual(requested, source)) throw new Error(RETRY);
	const plan = await inspectSnapshot(directory, manifest);
	if (restoreDigest(source, manifest, plan) !== expected) throw new Error("Pending backup restore is damaged.");
	await checkRestoreDestinations(manifest, plan, true);
	return { manifest, plan };
}

async function installFile(key: string, manifest: BackupManifest, plan: RestorePlan): Promise<void> {
	const path = join(getRuntimeHomePath(), key);
	const expected = plan.files[key];
	if (expected === null) {
		if (manifest.version === 1) return;
		assertRuntimeWriteAdmission(path);
		try {
			await unlink(path);
		} catch (error) {
			if (!isNodeError(error, "ENOENT")) throw error;
		}
		return;
	}
	const bytes = await readOptionalFile(join(pendingDirectory(), key));
	if (!bytes || digest(bytes) !== expected) throw new Error(`Damaged staged backup file: ${key}.`);
	await lockedFileSystem.writeTextFileAtomic(path, bytes.toString("utf8"), { lock: null, mode: 0o600 });
	const handle = await open(path, "r+");
	try {
		await handle.sync();
	} finally {
		await handle.close();
	}
}

async function installSnapshot(manifest: BackupManifest, plan: RestorePlan): Promise<void> {
	await lockedFileSystem.withLock(getProjectIndexLockRequest(), async () => {
		for (const id of manifest.projectIds) {
			await withProjectStateLock(id, async () => {
				const source = join(pendingDirectory(), "projects", id, TASK_IMAGES_DIRNAME);
				await linkTaskImageBlobs(source, getProjectTaskImagesPath(id), { verifySource: true });
				// The generic linker skips vanished/invalid sources. A restore cannot.
				for (const hash of plan.images.get(id) ?? []) {
					if (!(await readTaskImageBlob(id, hash)))
						throw new Error(`Failed to install project image for "${id}".`);
				}
				for (const filename of PROJECT_STATE_FILENAMES) await installFile(projectKey(id, filename), manifest, plan);
				await syncDirectory(getProjectDirectoryPath(id));
			});
		}
		await installFile(CONFIG_FILENAME, manifest, plan);
		await installFile(INDEX_KEY, manifest, plan);
		await syncDirectory(getProjectsRootPath());
		await syncDirectory(getRuntimeHomePath());
	});
}

/** Maintenance lease required. The directory rename publishes one complete
 * redo record. No progress cursor: each replacement/removal is idempotent. */
export async function restoreUnderMaintenance(
	requested: string | undefined,
	latest: () => Promise<string>,
): Promise<BackupManifest> {
	const home = getRuntimeHomePath();
	return await withRuntimeWriteOperation([home], async () => {
		const { manifest, plan } = (await hasEntry(pendingDirectory(), "directory"))
			? await resumeRestore(requested)
			: await prepareRestore(requested ?? (await latest()));
		const retired = join(home, `.backup-restore.tmp.${randomUUID()}`);
		try {
			// Order publication before the very first live replacement, also on retry.
			await syncDirectory(home);
			await installSnapshot(manifest, plan);
			assertRuntimeWriteAdmission(home);
			await rename(pendingDirectory(), retired);
		} catch (error) {
			const message = error instanceof Error ? error.message : "Installation failed.";
			throw new Error(`${message} ${RETRY}`, { cause: error });
		}
		// The install is complete. Never advise selecting another snapshot if
		// only flushing the retirement or cleaning up the spent copy fails.
		try {
			await syncDirectory(home);
		} catch (error) {
			throw new Error("The backup was installed but the filesystem could not confirm journal retirement.", {
				cause: error,
			});
		}
		await removeTemporaryDirectory(retired);
		return manifest;
	});
}
