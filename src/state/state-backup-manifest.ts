import { isUtf8 } from "node:buffer";
import { createHash } from "node:crypto";
import { lstat, readFile, realpath } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { z } from "zod";
import {
	isFileSystemPathWithin,
	isWindowsSafePathComponent,
	projectOrganizationSchema,
	runtimeProjectDisplayNameSchema,
} from "../core";
import { isProjectIdComponent } from "../core/project-id.js";
import { isNodeError } from "../fs/node-error";
import { projectDirectoryIdentitySchema } from "../fs/project-directory-identity";
import {
	BOARD_FILENAME,
	EXECUTION_OWNERSHIP_FILENAME,
	getRuntimeHomePath,
	INDEX_FILENAME,
	LIFECYCLE_OPERATIONS_FILENAME,
	META_FILENAME,
	PINNED_BRANCHES_FILENAME,
	SESSIONS_FILENAME,
} from "./project-state-utils";

// Legacy readers never checked the version and would silently merge a v2 snapshot.
export const MANIFEST_FILENAME = "manifest-v2.json";
export const CONFIG_FILENAME = "config.json";
export const INDEX_KEY = `projects/${INDEX_FILENAME}`;
export const PROJECT_STATE_FILENAMES = [
	CONFIG_FILENAME,
	BOARD_FILENAME,
	SESSIONS_FILENAME,
	META_FILENAME,
	PINNED_BRANCHES_FILENAME,
	LIFECYCLE_OPERATIONS_FILENAME,
	EXECUTION_OWNERSHIP_FILENAME,
] as const;

// Only these generated keys ever become paths. A manifest is evidence about
// their contents, not a list of arbitrary filesystem operations to perform.
export function projectKey(projectId: string, filename: string): string {
	return `projects/${projectId}/${filename}`;
}

const projectIdsSchema = z
	.array(z.string().refine(isProjectIdComponent))
	.refine((ids) => new Set(ids.map((id) => id.toLowerCase())).size === ids.length);

const commonManifest = {
	timestamp: z.number().int().nonnegative().max(8_640_000_000_000_000),
	projectIds: projectIdsSchema,
	trigger: z.enum(["startup", "periodic", "manual"]),
};

// A digest means present; null is explicit absence. An omitted key is never
// evidence for deletion. Version 1 didn't record presence, even for journals.
export type BackupInventory = Record<string, string | null>;
export const backupManifestSchema = z.discriminatedUnion("version", [
	z.strictObject({ ...commonManifest, version: z.literal(1) }),
	z.strictObject({
		...commonManifest,
		version: z.literal(2),
		files: z.record(
			z.string(),
			z
				.string()
				.regex(/^[a-f0-9]{64}$/)
				.nullable(),
		),
	}),
]);
export type BackupManifest = z.infer<typeof backupManifestSchema>;

export function digest(bytes: Buffer | string): string {
	return createHash("sha256").update(bytes).digest("hex");
}

/** Do not follow symlinks/junctions or interpret unreadable inputs as absence. */
export async function hasEntry(path: string, kind: "directory" | "file" | "image"): Promise<boolean> {
	try {
		const info = await lstat(path);
		// Only immutable, content-addressed images can legitimately share an inode.
		if (kind === "directory" ? info.isDirectory() : info.isFile() && (kind === "image" || info.nlink === 1))
			return true;
		throw new Error(`Unsafe backup path: expected a regular ${kind} at ${path}.`);
	} catch (error) {
		if (isNodeError(error, "ENOENT")) return false;
		throw error;
	}
}

export async function readOptionalFile(path: string, kind: "file" | "image" = "file"): Promise<Buffer | null> {
	return (await hasEntry(path, kind)) ? await readFile(path) : null;
}

export function parseJson(bytes: Buffer, path: string): unknown {
	try {
		if (isUtf8(bytes)) return JSON.parse(bytes.toString("utf8")) as unknown;
	} catch {
		// Do not include snippets of configuration or tasks in the error.
	}
	throw new Error(`Invalid JSON in ${path}.`);
}

export function resolveBackupPath(home: string, name: string): string {
	if (isAbsolute(name) && !name.includes("\0") && !name.split(/[\\/]/).includes("..")) {
		if (process.platform === "win32" && (!/^[a-z]:[\\/]/i.test(name) || name.slice(2).includes(":"))) {
			throw new Error("Specify an absolute local backup path, not a device, stream or network path.");
		}
		return resolve(name);
	}
	if (!isWindowsSafePathComponent(name) || /[\\/]/.test(name)) {
		throw new Error("Specify a single backup directory name or an absolute path without traversal.");
	}
	return join(home, name);
}

export async function assertSeparateBackupDirectory(path: string): Promise<void> {
	if (!(await hasEntry(path, "directory"))) throw new Error(`Backup not found: ${path}`);
	const directory = await realpath(path);
	const home = getRuntimeHomePath();
	const state = (await hasEntry(home, "directory")) ? await realpath(home) : home;
	if (isFileSystemPathWithin(state, directory) || isFileSystemPathWithin(directory, state)) {
		throw new Error("The backup directory must be separate from the runtime state home.");
	}
}

export async function readBackupManifest(directory: string): Promise<BackupManifest> {
	const current = join(directory, MANIFEST_FILENAME);
	const legacy = join(directory, "manifest.json");
	const v2 = await hasEntry(current, "file");
	if (v2 && (await hasEntry(legacy, "file"))) throw new Error("Ambiguous backup format.");
	const path = v2 ? current : legacy;
	const bytes = await readOptionalFile(path);
	const result = backupManifestSchema.safeParse(bytes && parseJson(bytes, path));
	if (!result.success || result.data.version !== (v2 ? 2 : 1))
		throw new Error(`No valid manifest found in backup: ${directory}`);
	return result.data;
}

const indexSchema = z.object({
	version: z.number().int().min(1).max(4),
	organization: projectOrganizationSchema.omit({ projectOrder: true }).optional(),
	entries: z.record(
		z.string(),
		z.object({
			repoPath: z
				.string()
				.min(1)
				.refine((path) => isAbsolute(path) && !path.includes("\0")),
			projectId: z.string(),
			displayName: runtimeProjectDisplayNameSchema.optional(),
			metadataRevision: z.number().int().nonnegative().optional(),
			folderOnly: z.boolean().optional(),
			directoryIdentity: projectDirectoryIdentitySchema.optional(),
		}),
	),
	repoPathToId: z.record(z.string(), z.string()),
	projectOrder: z.array(z.string()).optional(),
});

export type SnapshotEntries = z.infer<typeof indexSchema>["entries"];

export function snapshotEntries(bytes: Buffer | null): SnapshotEntries {
	if (!bytes) return {};
	const raw = parseJson(bytes, INDEX_KEY);
	const index = indexSchema.safeParse(raw);
	if (index.success && typeof raw === "object" && raw && "entries" in raw && raw.entries) {
		// Check the raw keys too: object decoders may strip special keys such as __proto__.
		const ids = projectIdsSchema.safeParse(Object.keys(raw.entries));
		const { entries, repoPathToId, version, organization } = index.data;
		const groups = organization?.groups ?? [];
		const groupIds = new Set(groups.map((group) => group.id));
		if (
			ids.success &&
			(version !== 2 || organization) &&
			groupIds.size === groups.length &&
			new Set(groups.map((group) => group.name.toLowerCase())).size === groups.length &&
			Object.entries(organization?.membership ?? {}).every(
				([id, group]) => Object.hasOwn(entries, id) && groupIds.has(group),
			) &&
			ids.data.every((id) => entries[id]?.projectId === id && repoPathToId[entries[id].repoPath] === id) &&
			Object.entries(repoPathToId).every(([path, id]) => entries[id]?.repoPath === path)
		) {
			return entries;
		}
	}
	throw new Error("Invalid or unsafe projects/index.json in state snapshot.");
}

export function discoverProjectIds(bytes: Buffer | null): string[] {
	return Object.keys(snapshotEntries(bytes));
}
