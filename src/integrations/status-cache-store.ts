import { randomUUID } from "node:crypto";
import { open, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { runtimeJiraStatusEntrySchema, runtimePullRequestStatusEntrySchema } from "../core/api/integrations.js";
import { createTaggedLogger } from "../core/runtime-logger.js";
import { getProjectDirectoryPath } from "../state/project-state-utils.js";
import { assertRuntimeWriteAdmission, withRuntimeWriteOperation } from "../state/runtime-write-admission.js";

const log = createTaggedLogger("integration-status-cache");
export const MAX_INTEGRATION_CACHE_ENTRIES = 400;
const MAX_CACHE_BYTES = 4 * 1024 * 1024;
const storedFields = { taskId: true, linkId: true, lastSuccess: true, lastAttempt: true } as const;
const storedConfigurationId = z.string().regex(/^[a-f0-9]{64}$/);
const cachedStatusSchema = z.discriminatedUnion("kind", [
	runtimePullRequestStatusEntrySchema
		.pick(storedFields)
		.extend({ kind: z.literal("pullRequest"), configurationId: storedConfigurationId }),
	runtimeJiraStatusEntrySchema
		.pick(storedFields)
		.extend({ kind: z.literal("jira"), configurationId: storedConfigurationId }),
]);
const cacheSchema = z.object({
	version: z.literal(1),
	entries: z.array(cachedStatusSchema).max(MAX_INTEGRATION_CACHE_ENTRIES),
});
export type CachedIntegrationStatus = z.infer<typeof cachedStatusSchema>;

export interface IntegrationStatusCacheStore {
	load(projectId: string): Promise<CachedIntegrationStatus[]>;
	save(projectId: string, entries: CachedIntegrationStatus[]): Promise<void>;
	remove(projectId: string): Promise<void>;
}

export function createIntegrationStatusCacheStore(
	projectDirectory = getProjectDirectoryPath,
): IntegrationStatusCacheStore {
	const pathFor = (projectId: string) => join(projectDirectory(projectId), "integration-status-cache.json");
	return {
		async load(projectId) {
			try {
				const file = await open(pathFor(projectId), "r");
				try {
					const { size } = await file.stat();
					if (size > MAX_CACHE_BYTES) return [];
					const buffer = Buffer.alloc(size + 1);
					const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
					if (bytesRead !== size) return [];
					const parsed = cacheSchema.safeParse(JSON.parse(buffer.toString("utf8", 0, bytesRead)));
					if (parsed.success) return parsed.data.entries;
				} finally {
					await file.close();
				}
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
			}
			log.debug("Status cache read failed", { outcome: "error" });
			return [];
		},
		async save(projectId, entries) {
			const path = pathFor(projectId);
			const temp = `${path}.${randomUUID()}.tmp`;
			const prefix = '{"version":1,"entries":[';
			let bytes = Buffer.byteLength(prefix) + 2;
			const serialized: string[] = [];
			for (const entry of entries.slice(0, MAX_INTEGRATION_CACHE_ENTRIES)) {
				const value = JSON.stringify(entry);
				bytes += Buffer.byteLength(value) + 1;
				if (bytes > MAX_CACHE_BYTES) break;
				serialized.push(value);
			}
			try {
				await withRuntimeWriteOperation([path], async () => {
					try {
						// No mkdir: a detached flush must never recreate a removed project.
						assertRuntimeWriteAdmission(path);
						await writeFile(temp, `${prefix}${serialized.join(",")}]}`, { flag: "wx", mode: 0o600 });
						assertRuntimeWriteAdmission(path);
						await rename(temp, path);
					} finally {
						await rm(temp, { force: true });
					}
				});
			} catch {
				log.debug("Status cache write failed", { outcome: "error" });
			}
		},
		async remove(projectId) {
			const path = pathFor(projectId);
			try {
				await withRuntimeWriteOperation([path], async () => {
					assertRuntimeWriteAdmission(path);
					await rm(path, { force: true });
				});
			} catch {
				log.debug("Status cache removal failed", { outcome: "error" });
			}
		},
	};
}
