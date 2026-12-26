import { randomBytes } from "node:crypto";
import { lstatSync } from "node:fs";
import { mkdir, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { isFileSystemPathWithin } from "../../src/core/path-comparison.js";
import { isWindowsSafePathComponent } from "../../src/core/windows-path-component.js";

export const AGENT_LAB_REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

export function getAgentLabArtifactRoot(repoRoot = AGENT_LAB_REPO_ROOT): string {
	const override = process.env.QUARTERDECK_AGENT_LAB_ARTIFACT_ROOT?.trim();
	if (override) return resolve(override);
	const testResultsPath = join(repoRoot, "test-results");
	const agentLabPath = join(testResultsPath, "agent-lab");
	const followsSharedSymlink = [testResultsPath, agentLabPath].some((path) => {
		try {
			return lstatSync(path).isSymbolicLink();
		} catch {
			return false;
		}
	});
	return followsSharedSymlink ? join(repoRoot, ".agent-lab-results") : agentLabPath;
}

function sanitizeRunName(value: string): string {
	const sanitized = value
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 40);
	return sanitized || "run";
}

export function createAgentLabRunId(name = "run", now = new Date()): string {
	const timestamp = now
		.toISOString()
		.replace(/[-:]/g, "")
		.replace(/\.\d{3}Z$/, "Z");
	return `${sanitizeRunName(name)}-${timestamp}-${randomBytes(3).toString("hex")}`;
}

export function assertSafeRunId(runId: string, platform: NodeJS.Platform = process.platform): string {
	if (!/^[a-z0-9][a-z0-9-]{0,100}$/i.test(runId) || (platform === "win32" && !isWindowsSafePathComponent(runId))) {
		throw new Error(`Invalid agent-lab run id: ${JSON.stringify(runId)}`);
	}
	return runId;
}

export function resolveRunArtifactDir(runId: string, artifactRoot = getAgentLabArtifactRoot()): string {
	const safeRunId = assertSafeRunId(runId);
	const resolvedRoot = resolve(artifactRoot);
	const artifactDir = resolve(resolvedRoot, safeRunId);
	if (!isFileSystemPathWithin(resolvedRoot, artifactDir)) {
		throw new Error(`Agent-lab artifact path escaped its root: ${artifactDir}`);
	}
	return artifactDir;
}

const WINDOWS_RENAME_RETRY_DELAYS_MS = [25, 50, 100, 200] as const;
const WINDOWS_TRANSIENT_RENAME_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);

async function publishLabEvidence(temporaryPath: string, path: string): Promise<void> {
	// Windows scanners can briefly hold the target (or the new temp file). Retry
	// only the same atomic rename, never rewrite or remove the published evidence.
	for (const waitMs of WINDOWS_RENAME_RETRY_DELAYS_MS) {
		try {
			await rename(temporaryPath, path);
			return;
		} catch (error) {
			if (
				process.platform !== "win32" ||
				typeof error !== "object" ||
				error === null ||
				!("code" in error) ||
				!WINDOWS_TRANSIENT_RENAME_CODES.has(String(error.code))
			)
				throw error;
		}
		await delay(waitMs);
	}
	await rename(temporaryPath, path);
}

export async function writeJsonAtomic(path: string, value: unknown): Promise<void> {
	await mkdir(dirname(path), { recursive: true, mode: 0o700 });
	const temporaryPath = `${path}.tmp-${process.pid}-${randomBytes(3).toString("hex")}`;
	try {
		await writeFile(temporaryPath, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
		await publishLabEvidence(temporaryPath, path);
	} catch (error) {
		// A failed publication must leave the last complete manifest in place.
		await unlink(temporaryPath).catch(() => undefined);
		throw error;
	}
}

export function isProcessAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return typeof error === "object" && error !== null && "code" in error && error.code === "EPERM";
	}
}
