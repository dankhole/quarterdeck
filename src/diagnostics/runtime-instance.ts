import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { Dirent } from "node:fs";
import { mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import {
	normalizeDiagnosticErrorClass,
	type PublicRuntimeDiagnosticDescriptor,
	publicRuntimeDiagnosticDescriptorSchema,
	type RuntimeDiagnosticDescriptor,
	type RuntimeDiagnosticDescriptorStatus,
	runtimeDiagnosticDescriptorSchema,
} from "../core/api/diagnostics.js";
import type { RuntimeProcessIdentity } from "../core/api/runtime-management.js";
import { getRuntimeHomePath } from "../core/runtime-state-home.js";
import { runWindowsProcessSnapshot } from "../core/windows-process-snapshot.js";
import { removeDirectoryWithRetries } from "../fs/remove-path.js";
import { queryManagedProcessIdentities } from "../terminal/managed-process-ownership.js";
import { getDiagnosticErrorClass } from "./bounded-value.js";
import { ensurePrivateDiagnosticDirectories } from "./private-path.js";

const COMPLETED_INSTANCE_RETENTION = 3;
const BIRTH_LOOKUP_TIMEOUT_MS = 2_500;

function platformFamily(): RuntimeDiagnosticDescriptor["platform"] {
	if (process.platform === "darwin") return "mac";
	if (process.platform === "linux") return "linux";
	if (process.platform === "win32") return "windows";
	return "other";
}

// Bind this private descriptor to its own process, not to an ownership claim
// found by PID. Desktop and runtime recorders can belong to different launches.
async function currentWindowsCreationIdentity(): Promise<string | undefined> {
	if (process.platform !== "win32") return undefined;
	try {
		// Bound the wait independently of PowerShell teardown on a timed-out probe.
		const rows = await Promise.race([
			queryManagedProcessIdentities([process.pid], {
				runProcessSnapshot: (pids) => runWindowsProcessSnapshot(pids, false, BIRTH_LOOKUP_TIMEOUT_MS),
			}),
			delay(BIRTH_LOOKUP_TIMEOUT_MS, undefined, { ref: false }),
		]);
		if (!rows) return undefined;
		const [row] = rows;
		if (rows.length === 1 && row?.pid === process.pid && /^[1-9]\d{17}$/u.test(row.creationTime)) {
			return `windows:${row.creationTime}`;
		}
	} catch {
		// An unavailable probe must not prevent legacy-compatible diagnostics.
	}
	return undefined;
}

function nodeMajorVersion(): number {
	const parsed = Number.parseInt(process.versions.node.split(".")[0] ?? "", 10);
	return Number.isFinite(parsed) && parsed > 0 ? parsed : 1;
}

async function writeJsonAtomic(path: string, value: unknown): Promise<void> {
	const tempPath = `${path}.${process.pid}.${randomUUID()}.tmp`;
	await writeFile(tempPath, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
	await rename(tempPath, path);
}

export function getDiagnosticsRootPath(stateHome = getRuntimeHomePath()): string {
	return join(stateHome, "diagnostics");
}

export function getDiagnosticInstancesRootPath(stateHome = getRuntimeHomePath()): string {
	return join(getDiagnosticsRootPath(stateHome), "instances");
}

export function getDiagnosticBundlesRootPath(stateHome = getRuntimeHomePath()): string {
	return join(getDiagnosticsRootPath(stateHome), "bundles");
}

export type DiagnosticInstanceEndpointOptions =
	| { processKind?: "runtime"; host: string; port: number; admittedProcess?: RuntimeProcessIdentity }
	| { processKind: "desktop"; host: null; port: null };

export type CreateRuntimeDiagnosticInstanceOptions = DiagnosticInstanceEndpointOptions & {
	stateHome?: string;
	quarterdeckVersion: string;
	onPersistenceFailure?: (error: Error) => void;
};

export class RuntimeDiagnosticInstance {
	readonly directory: string;
	readonly journalDirectory: string;
	readonly descriptorPath: string;
	private descriptor: RuntimeDiagnosticDescriptor;
	private readonly birthLookup: Promise<void>;
	private persistent = true;
	private persistenceFailureClass: string | null = null;
	private didReportPersistenceFailure = false;
	private directoryPrepared = false;

	private constructor(
		directory: string,
		private readonly diagnosticsRoot: string,
		descriptor: RuntimeDiagnosticDescriptor,
		private readonly onPersistenceFailure: (error: Error) => void,
	) {
		this.directory = directory;
		this.journalDirectory = descriptor.journalDirectory;
		this.descriptorPath = join(directory, "runtime.json");
		this.descriptor = descriptor;
		// Never delay initial persistence or race a status update with a background
		// write. A late result rides the next normal descriptor write instead.
		this.birthLookup = descriptor.creationIdentity
			? Promise.resolve()
			: currentWindowsCreationIdentity().then((identity) => {
					if (identity) this.descriptor.creationIdentity = identity;
				});
	}

	static async create(options: CreateRuntimeDiagnosticInstanceOptions): Promise<RuntimeDiagnosticInstance> {
		const runtimeInstanceId = randomUUID();
		const diagnosticsRoot = getDiagnosticsRootPath(options.stateHome);
		const instancesRoot = getDiagnosticInstancesRootPath(options.stateHome);
		const directory = join(instancesRoot, runtimeInstanceId);
		const journalDirectory = join(directory, "journal");
		// The current lease already verified our birth before startup. Persist it
		// on the first write, even if startup fails before another status update.
		const admitted = options.processKind === "desktop" ? undefined : options.admittedProcess;
		const creationIdentity =
			process.platform === "win32" &&
			admitted?.pid === process.pid &&
			/^windows:[1-9]\d{17}$/u.test(admitted.creationIdentity)
				? admitted.creationIdentity
				: undefined;
		const descriptor = runtimeDiagnosticDescriptorSchema.parse({
			...(creationIdentity && { creationIdentity }),
			version: 1,
			processKind: options.processKind ?? "runtime",
			runtimeInstanceId,
			status: "starting",
			pid: process.pid,
			host: options.host,
			port: options.port,
			quarterdeckVersion: options.quarterdeckVersion,
			nodeMajorVersion: nodeMajorVersion(),
			platform: platformFamily(),
			startedAt: new Date().toISOString(),
			readyAt: null,
			stoppedAt: null,
			diagnosticToken: randomBytes(32).toString("base64url"),
			journalDirectory,
			failure: null,
		});
		const instance = new RuntimeDiagnosticInstance(
			directory,
			diagnosticsRoot,
			descriptor,
			options.onPersistenceFailure ?? (() => undefined),
		);
		try {
			await instance.prepareDirectory();
			await mkdir(journalDirectory, { recursive: true, mode: 0o700 });
		} catch (error) {
			instance.notePersistenceFailure(error);
		}
		await instance.persist();
		if (instance.persistent) {
			await pruneFinalizedDiagnosticInstances(instancesRoot, runtimeInstanceId).catch(() => undefined);
		}
		return instance;
	}

	getDescriptor(): RuntimeDiagnosticDescriptor {
		return structuredClone(this.descriptor);
	}

	getPublicDescriptor(): PublicRuntimeDiagnosticDescriptor {
		return publicRuntimeDiagnosticDescriptorSchema.parse(this.descriptor);
	}

	getPersistenceHealth(): { persistent: boolean; failureClass: string | null } {
		return { persistent: this.persistent, failureClass: this.persistenceFailureClass };
	}

	verifyToken(candidate: string | undefined): boolean {
		if (!candidate) return false;
		const expected = Buffer.from(this.descriptor.diagnosticToken);
		const received = Buffer.from(candidate);
		return expected.length === received.length && timingSafeEqual(expected, received);
	}

	async markReady(host: string | null, port: number | null): Promise<void> {
		this.descriptor = runtimeDiagnosticDescriptorSchema.parse({
			...this.descriptor,
			status: "ready",
			host,
			port,
			readyAt: new Date().toISOString(),
			stoppedAt: null,
			failure: null,
		});
		await this.birthLookup;
		await this.persist();
	}

	async markStopping(): Promise<void> {
		await this.updateStatus("stopping");
	}

	async markStopped(): Promise<void> {
		this.descriptor = {
			...this.descriptor,
			status: "stopped",
			stoppedAt: new Date().toISOString(),
		};
		await this.persist();
	}

	async markFailed(failureClass: string): Promise<void> {
		this.descriptor = {
			...this.descriptor,
			status: "failed",
			stoppedAt: new Date().toISOString(),
			failure: normalizeDiagnosticErrorClass(failureClass),
		};
		await this.persist();
	}

	private async updateStatus(status: RuntimeDiagnosticDescriptorStatus): Promise<void> {
		this.descriptor = { ...this.descriptor, status };
		await this.persist();
	}

	private async persist(): Promise<void> {
		try {
			await this.prepareDirectory();
			await writeJsonAtomic(this.descriptorPath, this.descriptor);
			this.notePersistenceSuccess();
		} catch (error) {
			this.notePersistenceFailure(error);
		}
	}

	private async prepareDirectory(): Promise<void> {
		if (this.directoryPrepared) return;
		await ensurePrivateDiagnosticDirectories([this.diagnosticsRoot, this.directory]);
		this.directoryPrepared = true;
	}

	private notePersistenceSuccess(): void {
		this.persistent = true;
		this.persistenceFailureClass = null;
		this.didReportPersistenceFailure = false;
	}

	private notePersistenceFailure(error: unknown): void {
		const normalized = error instanceof Error ? error : new Error(String(error));
		this.persistent = false;
		this.persistenceFailureClass = getDiagnosticErrorClass(error);
		if (this.didReportPersistenceFailure) return;
		this.didReportPersistenceFailure = true;
		this.onPersistenceFailure(normalized);
	}
}

export async function readRuntimeDiagnosticDescriptor(path: string): Promise<RuntimeDiagnosticDescriptor> {
	const contents = await readFile(path, "utf8");
	return runtimeDiagnosticDescriptorSchema.parse(JSON.parse(contents) as unknown);
}

export interface DiscoveredRuntimeDiagnosticInstance {
	descriptor: RuntimeDiagnosticDescriptor;
	descriptorPath: string;
	pidAlive: boolean;
}

export function isDiagnosticProcessAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return typeof error === "object" && error !== null && "code" in error && error.code === "EPERM";
	}
}

export async function discoverRuntimeDiagnosticInstances(
	stateHome = getRuntimeHomePath(),
): Promise<DiscoveredRuntimeDiagnosticInstance[]> {
	const instancesRoot = getDiagnosticInstancesRootPath(stateHome);
	let entries: Dirent[];
	try {
		entries = await readdir(instancesRoot, { withFileTypes: true });
	} catch {
		return [];
	}
	const discovered = (
		await Promise.all(
			entries
				.filter((entry) => entry.isDirectory())
				.map(async (entry): Promise<DiscoveredRuntimeDiagnosticInstance | null> => {
					const descriptorPath = join(instancesRoot, entry.name, "runtime.json");
					try {
						const descriptor = await readRuntimeDiagnosticDescriptor(descriptorPath);
						if (descriptor.runtimeInstanceId !== entry.name) return null;
						return { descriptor, descriptorPath, pidAlive: isDiagnosticProcessAlive(descriptor.pid) };
					} catch {
						return null;
					}
				}),
		)
	).filter((entry): entry is DiscoveredRuntimeDiagnosticInstance => entry !== null);
	return discovered.sort((left, right) => right.descriptor.startedAt.localeCompare(left.descriptor.startedAt));
}

async function pruneFinalizedDiagnosticInstances(
	instancesRoot: string,
	activeRuntimeInstanceId: string,
): Promise<void> {
	const instances = await discoverRuntimeDiagnosticInstances(join(instancesRoot, "..", ".."));
	const finalized = instances.filter(
		(instance) => instance.descriptor.runtimeInstanceId !== activeRuntimeInstanceId && !instance.pidAlive,
	);
	for (const instance of finalized.slice(COMPLETED_INSTANCE_RETENTION)) {
		const directory = join(instancesRoot, instance.descriptor.runtimeInstanceId);
		await removeDirectoryWithRetries(directory);
	}
}
