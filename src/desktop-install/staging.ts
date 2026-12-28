import { lstat, readdir, rm, rmdir } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { z } from "zod";
import { runtimeProcessIdentitySchema } from "../core/api/runtime-management.js";
import {
	inspectRuntimeProcess,
	readRuntimeHostIdentity,
	readRuntimeProcessIdentity,
} from "../server/runtime-process-identity.js";
import {
	type DesktopInstallationOwner,
	desktopInstallationOwnerSchema,
} from "../shared/desktop-installation-contract.js";
import { DesktopInstallationError } from "./errors.js";
import { readDesktopJson } from "./files.js";
import { validateDesktopDirectoryAncestors } from "./path-safety.js";
import { assertDesktopPrivateDirectory } from "./private-directory.js";
import { desktopPathExists, writeDesktopJson } from "./transaction-files.js";

const stagePrefix = ".Quarterdeck-install-";
const stageId = z.uuidv4().lowercase();
const ownerFile = "stage-owner.json";
const stageLimit = 4;
const stageSchema = z.strictObject({
	schemaVersion: z.literal(1),
	id: stageId,
	appPath: z.string(),
	owner: desktopInstallationOwnerSchema,
	host: z.string(),
	process: runtimeProcessIdentitySchema,
});

export async function writeDesktopStageOwner(
	stage: string,
	id: string,
	appPath: string,
	owner: DesktopInstallationOwner,
	identity?: { host: string; process: { pid: number; creationIdentity: string } },
): Promise<void> {
	const processIdentity = identity?.process ?? (await readRuntimeProcessIdentity(process.pid));
	if (!processIdentity)
		throw new DesktopInstallationError(
			"incomplete_installation",
			"Could not establish the installer process identity.",
		);
	await writeDesktopJson(join(stage, ownerFile), {
		schemaVersion: 1,
		id,
		appPath,
		owner,
		host: identity?.host ?? (await readRuntimeHostIdentity()),
		process: processIdentity,
	});
}

async function desktopStagePaths(appPath: string): Promise<string[]> {
	const parent = dirname(appPath);
	return (await readdir(parent))
		.filter((name) => name.startsWith(stagePrefix) && stageId.safeParse(name.slice(stagePrefix.length)).success)
		.map((name) => join(parent, name));
}

async function inspectDesktopStage(appPath: string, stage: string) {
	const directory = await lstat(stage, { bigint: true });
	if (!directory.isDirectory() || directory.isSymbolicLink()) return null;
	const marker = join(stage, ownerFile);
	if (!(await desktopPathExists(marker))) return { directory, process: null };
	await assertDesktopPrivateDirectory(stage);
	const parsed = stageSchema.safeParse(await readDesktopJson(marker));
	if (
		!parsed.success ||
		basename(stage) !== `${stagePrefix}${parsed.data.id}` ||
		parsed.data.appPath !== appPath ||
		parsed.data.host !== (await readRuntimeHostIdentity())
	)
		return null;
	return { directory, process: parsed.data.process };
}

/** Bound recognized attempts, not unrelated or unverifiable entries in Programs/Applications. */
export async function desktopStageLimitReached(appPath: string, reservation?: string): Promise<boolean> {
	// Publish our owner marker before the final count. Concurrent preparers
	// see one another's reservations, not just the previous downloads.
	const stages = (await desktopStagePaths(appPath)).filter((path) => path !== reservation);
	if (stages.length < stageLimit) return false;
	let attempts = 0;
	for (const stage of stages) {
		const record = await inspectDesktopStage(appPath, stage).catch(() => null);
		if (record?.process && ++attempts >= stageLimit) return true;
	}
	return false;
}

export type DesktopStageDirectory = { dev: bigint; ino: bigint };

export async function assertDesktopStageRemovable(stage: string, expected: DesktopStageDirectory): Promise<void> {
	await validateDesktopDirectoryAncestors(stage);
	const directory = await lstat(stage, { bigint: true });
	if (!directory.isDirectory() || expected.dev !== directory.dev || expected.ino !== directory.ino)
		throw new DesktopInstallationError("installation_changed", "The installation stage changed during cleanup.");
	if (await desktopPathExists(join(stage, "backup.app")))
		throw new DesktopInstallationError("installation_changed", "An unexpected installation backup was retained.");
	const mount = join(stage, "mount");
	if (await desktopPathExists(mount)) {
		const info = await lstat(mount, { bigint: true });
		if (!info.isDirectory() || info.isSymbolicLink() || info.dev !== directory.dev)
			throw new DesktopInstallationError(
				"incomplete_installation",
				"A private installation mount remains attached; staging was retained.",
			);
	}
}

/** Only for our own allocation, a verified transaction, or an admitted, proven-dead attempt. */
export async function removeDesktopStage(stage: string, expected: DesktopStageDirectory): Promise<void> {
	await assertDesktopStageRemovable(stage, expected);
	const names = await readdir(stage);
	// Never recursively remove the root: interruption must leave ownership evidence until all payload is gone.
	for (const name of names) {
		if (name !== ownerFile) await rm(join(stage, name), { recursive: true });
	}
	if ((await readdir(stage)).some((name) => name !== ownerFile))
		throw new DesktopInstallationError("installation_changed", "New installation stage contents were retained.");
	await rm(join(stage, ownerFile), { force: true });
	await rmdir(stage);
}

/** Caller holds exclusive admission and has resolved the journal. Age never grants ownership. */
export async function reapDesktopStages(appPath: string, activeStage: string | null): Promise<void> {
	for (const stage of await desktopStagePaths(appPath)) {
		if (stage === activeStage) continue;
		try {
			const record = await inspectDesktopStage(appPath, stage);
			if (!record) continue;
			if (!record.process) {
				// Allocation publishes the marker with the directory. Legacy cleanup could leave an empty shell.
				// Nonrecursive rmdir is the emptiness check, including if contents appear during inspection.
				await assertDesktopPrivateDirectory(stage);
				await rmdir(stage);
			} else if ((await inspectRuntimeProcess(record.process)) === "dead") {
				await removeDesktopStage(stage, record.directory);
			}
		} catch {
			/* Retain unverifiable, nonempty unmarked, busy or partially cleaned stages. */
		}
	}
}
