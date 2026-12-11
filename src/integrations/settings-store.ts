import { randomUUID } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import {
	EMPTY_RUNTIME_PROJECT_INTEGRATION_SETTINGS,
	type RuntimeProjectIntegrationSettings,
	runtimeProjectIntegrationSettingsSchema,
} from "../core/api/integrations.js";
import { createTaggedLogger } from "../core/runtime-logger.js";
import { lockedFileSystem } from "../fs/locked-file-system.js";
import { isNodeError } from "../fs/node-error.js";
import { getProjectDirectoryPath } from "../state/project-state-utils.js";
import { assertRuntimeWriteAdmission, withRuntimeWriteOperation } from "../state/runtime-write-admission.js";
import type { ProjectIntegrationSettingsStore } from "./contracts.js";
import { normalizeIntegrationBaseUrl } from "./host-normalization.js";

const log = createTaggedLogger("integration-settings");

export function getProjectIntegrationSettingsPath(projectId: string): string {
	return join(getProjectDirectoryPath(projectId), "integrations.json");
}

export function normalizeProjectIntegrationSettings(input: unknown): RuntimeProjectIntegrationSettings {
	const parsed = runtimeProjectIntegrationSettingsSchema.safeParse(input);
	if (!parsed.success) throw new Error("Invalid project integration settings.");
	const { repoHost, jira } = parsed.data;
	const normalizedRepoHost = repoHost && normalizeIntegrationBaseUrl(repoHost.baseUrl);
	const normalizedJira = jira && normalizeIntegrationBaseUrl(jira.baseUrl);
	if ((repoHost && !normalizedRepoHost) || (jira && !normalizedJira)) {
		throw new Error(
			"Enter an HTTPS or explicitly HTTP integration base URL without credentials, a query, or a fragment.",
		);
	}
	const normalized = runtimeProjectIntegrationSettingsSchema.safeParse({
		repoHost: repoHost && normalizedRepoHost ? { ...repoHost, baseUrl: normalizedRepoHost.baseUrl } : null,
		jira: jira && normalizedJira ? { ...jira, baseUrl: normalizedJira.baseUrl } : null,
	});
	if (!normalized.success) throw new Error("Invalid normalized project integration settings.");
	return normalized.data;
}

/** Runtime-only snapshot: never return this file identity over the browser API. */
export interface ProjectIntegrationCleanupSnapshot {
	settings: RuntimeProjectIntegrationSettings;
	credentialNamespace: string | null;
}

export interface ScopedProjectIntegrationSettingsStore extends ProjectIntegrationSettingsStore {
	loadSnapshot(projectId: string): Promise<ProjectIntegrationCleanupSnapshot>;
}

export function createProjectIntegrationSettingsStore(): ScopedProjectIntegrationSettingsStore {
	const warnedPaths = new Set<string>();
	const loadSnapshot = async (projectId: string): Promise<ProjectIntegrationCleanupSnapshot> => {
		const path = getProjectIntegrationSettingsPath(projectId);
		try {
			const raw = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
			const settings = normalizeProjectIntegrationSettings(raw);
			const namespace = raw.credentialNamespace;
			const credentialNamespace =
				typeof namespace === "string" && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(namespace)
					? namespace
					: null;
			warnedPaths.delete(path);
			return { settings, credentialNamespace };
		} catch (error) {
			if (isNodeError(error, "ENOENT")) {
				// A project that has never used integrations isn't a failure.
				warnedPaths.delete(path);
			} else if (!warnedPaths.has(path)) {
				warnedPaths.add(path);
				log.warn("Could not read project integration settings; treating integrations as disabled.", {
					projectId,
				});
			}
			return { settings: { ...EMPTY_RUNTIME_PROJECT_INTEGRATION_SETTINGS }, credentialNamespace: null };
		}
	};
	return {
		loadSnapshot,
		async load(projectId) {
			return (await loadSnapshot(projectId)).settings;
		},
		async save(projectId, settings) {
			const path = getProjectIntegrationSettingsPath(projectId);
			const normalized = normalizeProjectIntegrationSettings(settings);
			const lock = { path, serializeInProcess: true };
			await lockedFileSystem.withLock(lock, async () => {
				const current = await loadSnapshot(projectId);
				const credentialNamespace =
					current.credentialNamespace ?? (normalized.repoHost || normalized.jira ? randomUUID() : null);
				await lockedFileSystem.writeJsonFileAtomic(path, { ...normalized, credentialNamespace }, { lock: null });
			});
			warnedPaths.delete(path);
		},
		async remove(projectId) {
			const path = getProjectIntegrationSettingsPath(projectId);
			// Don't take a lock that would mkdir a project already removed from state.
			await withRuntimeWriteOperation([path], async () => {
				assertRuntimeWriteAdmission(path);
				await rm(path, { force: true });
			});
			warnedPaths.delete(path);
		},
	};
}
