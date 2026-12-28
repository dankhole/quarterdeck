import { execFile } from "node:child_process";
import { link, mkdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TaskExecutionOwnership } from "../../src/execution/execution-ownership-contracts";
import { lockedFileSystem } from "../../src/fs/locked-file-system";
import { readSavedRuntimeProcessEvidence } from "../../src/server/runtime-recovery-evidence";
import type { PersistedExecutionHandoffOperation } from "../../src/state/project-execution-ownership-store";
import { ProjectTaskLifecycleOperationStore } from "../../src/state/project-task-lifecycle-operation-store";
import {
	_testing,
	assertNoPendingBackupRestore,
	createBackup,
	listBackups,
	pruneBackups,
	restoreBackup,
	startPeriodicBackups,
	stopPeriodicBackups,
	waitForPendingBackups,
} from "../../src/state/state-backup";
import { digest } from "../../src/state/state-backup-manifest";
import { resolveIntegrationNodeArgs } from "../utilities/integration-server";
import { createTestTaskSessionSummary } from "../utilities/task-session-factory";
import { createTempDir } from "../utilities/temp-dir";

let root: ReturnType<typeof createTempDir>;
let home: string;
const alpha = "alpha";
const beta = "beta";
const projects = (...parts: string[]) => join(home, "projects", ...parts);
const project = (id: string, filename: string) => projects(id, filename);
const globalConfig = () => join(home, "config.json");
const read = async (path: string) => await readFile(path, "utf8");
const write = async (path: string, payload: unknown) => await writeFile(path, JSON.stringify(payload));
const emptyBoard = { columns: [] };
const laterBoard = {
	columns: [
		{
			id: "review",
			title: "Review",
			cards: [{ id: "t", prompt: "Newer work", baseRef: "main", createdAt: 1, updatedAt: 2 }],
		},
	],
};

async function setIndex(ids: string[], suffix = ""): Promise<void> {
	const entries = ids.map((projectId) => ({ projectId, repoPath: join(root.path, `${projectId}${suffix}`) }));
	await write(projects("index.json"), {
		version: 1,
		entries: Object.fromEntries(entries.map((entry) => [entry.projectId, entry])),
		repoPathToId: Object.fromEntries(entries.map((entry) => [entry.repoPath, entry.projectId])),
	});
}

async function snapshot(): Promise<string> {
	const path = await createBackup();
	if (!path) throw new Error("Expected synthetic snapshot.");
	return path;
}

async function makeLegacy(): Promise<string> {
	const path = await snapshot();
	await rm(join(path, "manifest-v2.json"));
	await write(join(path, "manifest.json"), {
		version: 1,
		projectIds: [alpha, beta],
		timestamp: 1,
		trigger: "manual",
	});
	return path;
}

async function expectMissing(path: string): Promise<void> {
	await expect(read(path)).rejects.toMatchObject({ code: "ENOENT" });
}

beforeEach(async () => {
	root = createTempDir("quarterdeck-backup-restore-");
	home = join(root.path, "state");
	vi.stubEnv("QUARTERDECK_STATE_HOME", home);
	vi.stubEnv("QUARTERDECK_BACKUP_HOME", join(root.path, "backups"));
	await mkdir(projects(alpha), { recursive: true });
	await mkdir(projects(beta));
	await setIndex([alpha, beta]);
});

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	root.cleanup();
});

describe("state backup restore admission", { concurrent: false }, () => {
	it("records absence explicitly, restores an empty project and leaves newer unindexed work alone", async () => {
		await setIndex([alpha]);
		const backup = await snapshot();
		await expectMissing(join(backup, "manifest.json"));
		const [entry] = await listBackups();
		expect(entry.manifest).toMatchObject({
			version: 2,
			files: { "config.json": null, "projects/alpha/board.json": null, "projects/alpha/config.json": null },
		});
		await setIndex([alpha, beta]);
		await write(project(beta, "board.json"), laterBoard);
		await write(globalConfig(), { selectedAgentId: "codex" });
		const files = {
			"board.json": laterBoard,
			"config.json": { defaultBaseRef: "later" },
			"pinned-branches.json": ["later"],
			"sessions.json": {},
			"meta.json": { revision: 1, updatedAt: 123 },
		};
		for (const [filename, payload] of Object.entries(files)) await write(project(alpha, filename), payload);
		await restoreBackup(basename(backup));
		for (const filename of Object.keys(files)) await expectMissing(project(alpha, filename));
		await expectMissing(globalConfig());
		expect(await read(project(beta, "board.json"))).toBe(JSON.stringify(laterBoard));
		expect(await read(projects("index.json"))).toBe(await read(join(backup, "projects", "index.json")));
	});

	it("fingerprints both settings files and restores them into a clean home", async () => {
		const before = await _testing.computeStateFingerprint();
		const config = { defaultBaseRef: "develop", worktreeSetupScript: "synthetic" };
		await write(project(alpha, "config.json"), config);
		const afterConfig = await _testing.computeStateFingerprint();
		expect(afterConfig).not.toBe(before);
		await write(project(alpha, "pinned-branches.json"), ["develop"]);
		expect(await _testing.computeStateFingerprint()).not.toBe(afterConfig);
		const backup = await snapshot();
		await rm(home, { recursive: true });
		await restoreBackup(backup);
		expect(await read(project(alpha, "config.json"))).toBe(JSON.stringify(config));
		expect(await read(project(alpha, "pinned-branches.json"))).toBe('["develop"]');
	});

	it.each(["missing", "damaged", "changed", "incomplete manifest", "missing directory"])(
		"rejects %s input in project two before writing project one, config or index",
		async (damage) => {
			await write(project(alpha, "board.json"), emptyBoard);
			await write(project(beta, "board.json"), emptyBoard);
			const backup = await snapshot();
			await write(project(alpha, "board.json"), laterBoard);
			await write(globalConfig(), { keep: true });
			await setIndex([beta, alpha]);
			const index = await read(projects("index.json"));
			const target = join(backup, "projects", beta, "board.json");
			if (damage === "missing") await rm(target);
			if (damage === "damaged") await writeFile(target, "{");
			if (damage === "changed") await write(target, laterBoard);
			if (damage === "missing directory") await rm(join(backup, "projects", beta), { recursive: true });
			if (damage === "incomplete manifest") {
				const file = join(backup, "manifest-v2.json");
				const manifest = JSON.parse(await read(file));
				delete manifest.files["projects/beta/meta.json"];
				await write(file, manifest);
			}
			await expect(restoreBackup(backup)).rejects.toThrow(/backup/i);
			await assertNoPendingBackupRestore();
			expect(await read(project(alpha, "board.json"))).toBe(JSON.stringify(laterBoard));
			expect(await read(globalConfig())).toBe('{"keep":true}');
			expect(await read(projects("index.json"))).toBe(index);
		},
	);

	it("does not let a missing image displace the last usable backup or pass a legacy restore", async () => {
		const legacy = await makeLegacy();
		const usable = await snapshot();
		await write(project(beta, "board.json"), {
			columns: [
				{
					id: "review",
					title: "Review",
					cards: [
						{
							id: "synthetic",
							prompt: "test",
							baseRef: "main",
							createdAt: 1,
							updatedAt: 1,
							images: [{ id: "test", mimeType: "image/png", sha256: "a".repeat(64), byteLength: 1 }],
						},
					],
				},
			],
		});
		await expect(createBackup({ maxBackups: 1 })).rejects.toThrow(/missing or damaged image/i);
		expect((await listBackups()).map((entry) => entry.path)).toEqual([usable, legacy]);
		await writeFile(join(legacy, "projects", beta, "board.json"), await read(project(beta, "board.json")));
		await write(project(beta, "board.json"), laterBoard);
		await expect(restoreBackup(legacy)).rejects.toThrow(/missing or damaged image/i);
		expect(await read(project(beta, "board.json"))).toBe(JSON.stringify(laterBoard));
		await assertNoPendingBackupRestore();
	});

	it("preserves legacy absence, refuses ambiguous coordination journals and never modifies the backup", async () => {
		const backup = await makeLegacy();
		const manifest = await read(join(backup, "manifest.json"));
		await write(project(alpha, "config.json"), { newer: true });
		await restoreBackup(backup);
		expect(await read(project(alpha, "config.json"))).toBe('{"newer":true}');
		const path = project(beta, "lifecycle-operations.json");
		await write(path, { version: 1, operations: [] });
		await expect(restoreBackup(backup)).rejects.toThrow(/legacy backup lacks/i);
		expect(await read(path)).toBe('{"version":1,"operations":[]}');
		expect(await read(join(backup, "manifest.json"))).toBe(manifest);
		await expectMissing(join(backup, "manifest-v2.json"));
	});

	it("does not prune legacy restore points and refuses corrupted legacy payloads", async () => {
		const legacy = await makeLegacy();
		const modern = await snapshot();
		expect(await pruneBackups(0)).toBe(1);
		await expectMissing(join(modern, "manifest-v2.json"));
		await write(join(legacy, "projects", beta, "board.json"), { columns: "bad" });
		await write(globalConfig(), { keep: true });
		await expect(restoreBackup(legacy)).rejects.toThrow(/invalid backup file/i);
		expect(await read(globalConfig())).toBe('{"keep":true}');
		await assertNoPendingBackupRestore();
	});

	it("rejects malformed index mappings and execution journals before touching live files", async () => {
		const legacy = await makeLegacy();
		const index = join(legacy, "projects", "index.json");
		await write(project(alpha, "board.json"), laterBoard);
		await write(index, { ...JSON.parse(await read(index)), repoPathToId: {} });
		await expect(restoreBackup(legacy)).rejects.toThrow(/invalid or unsafe projects/i);
		await writeFile(index, await read(projects("index.json")));
		await write(join(legacy, "projects", beta, "execution-ownership.json"), {
			version: 1,
			owners: {},
			handoffs: [{ operationId: "bad" }],
			interactions: [],
		});
		await expect(restoreBackup(legacy)).rejects.toThrow(/invalid coordination journal/i);
		expect(await read(project(alpha, "board.json"))).toBe(JSON.stringify(laterBoard));
		await assertNoPendingBackupRestore();
	});

	it.each(["snapshot", "live"])("refuses pending permanent delete in the %s journal", async (side) => {
		const legacy = await makeLegacy();
		const before = await snapshot();
		const store = new ProjectTaskLifecycleOperationStore();
		const scope = { projectId: beta, projectPath: join(root.path, beta) };
		await store.begin(scope, {
			kind: "delete",
			operationId: "pending-delete",
			taskId: "t",
			taskCreatedAt: 1,
			expectedRevision: 1,
		});
		await expect(createBackup({ maxBackups: 1 })).rejects.toThrow(/pending operation/i);
		expect((await listBackups()).map((entry) => entry.path)).toEqual([before, legacy]);
		const backup = side === "snapshot" ? legacy : before;
		if (side === "snapshot") {
			await rename(
				project(beta, "lifecycle-operations.json"),
				join(legacy, "projects", beta, "lifecycle-operations.json"),
			);
		}
		await write(project(beta, "board.json"), laterBoard);
		await expect(restoreBackup(backup)).rejects.toThrow(/pending operation/i);
		expect(await read(project(beta, "board.json"))).toBe(JSON.stringify(laterBoard));
		expect(await store.listActive(scope)).toHaveLength(side === "snapshot" ? 0 : 1);
		await assertNoPendingBackupRestore();
	});

	it.each([0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1])("rejects a saved PID of %s before any install", async (pid) => {
		const backup = await makeLegacy();
		const snapshotSessions = join(backup, "projects", beta, "sessions.json");
		await write(snapshotSessions, { t: createTestTaskSessionSummary({ taskId: "t", pid }) });
		await write(project(alpha, "board.json"), laterBoard);
		await expect(restoreBackup(backup)).rejects.toThrow(/invalid backup file: projects\/beta\/sessions/i);
		expect(await read(project(alpha, "board.json"))).toBe(JSON.stringify(laterBoard));
		await expectMissing(project(beta, "sessions.json"));
		await assertNoPendingBackupRestore();
		await write(snapshotSessions, { t: createTestTaskSessionSummary({ taskId: "t", pid: 123 }) });
		await rm(project(alpha, "board.json"));
		await restoreBackup(backup);
		expect((await readSavedRuntimeProcessEvidence(home)).sessionPids).toEqual(new Set([123]));
	});

	it("does not install process evidence hidden from the session decoder", async () => {
		const backup = await makeLegacy();
		await write(join(backup, "projects", beta, "sessions.json"), { ["__proto__"]: { pid: 0 } });
		await expect(restoreBackup(backup)).rejects.toThrow(/process evidence/i);
		await expectMissing(project(beta, "sessions.json"));
		await assertNoPendingBackupRestore();
	});

	it("validates completed legacy Backlog Trash journals on both sides without rewriting their bytes", async () => {
		const store = new ProjectTaskLifecycleOperationStore();
		const scope = { projectId: beta, projectPath: join(root.path, beta) };
		const { operation } = await store.begin(scope, {
			kind: "trash",
			operationId: "legacy-trash",
			taskId: "t",
			taskCreatedAt: 1,
			expectedRevision: 0,
			sourceColumnId: "review",
		});
		const command = { ...operation.command, sourceColumnId: "backlog" };
		const fingerprint = digest(JSON.stringify(command));
		const completed = {
			...operation,
			command,
			fingerprint,
			status: "completed",
			phase: "finished",
			sourceColumnId: "backlog",
		};
		const journal = project(beta, "lifecycle-operations.json");
		await write(journal, { version: 1, operations: [completed] });
		const original = await read(journal);
		const backup = await makeLegacy();
		await write(journal, { version: 1, operations: [{ ...completed, updatedAt: 42 }] });
		await restoreBackup(backup);
		expect(await read(journal)).toBe(original);
		expect(await read(join(backup, "projects", beta, "lifecycle-operations.json"))).toBe(original);
		expect(await store.get(scope, operation.operationId)).toMatchObject({
			fingerprint,
			sourceColumnId: "review",
			command: { sourceColumnId: "review" },
		});
	});

	it.each(["snapshot", "live"])(
		"applies execution-owner identity and duplicate guards to the %s journal",
		async (side) => {
			const owner = {
				projectId: beta,
				taskId: "t",
				provider: "codex",
				providerSessionId: "synthetic",
				providerSessionTreeId: null,
				providerProfileFingerprint: "a".repeat(64),
				configurationFingerprint: null,
				providerVersion: "synthetic",
				protocolSchemaFingerprint: "b".repeat(64),
				historyMode: "paginated",
				state: "structured",
				ownerGeneration: 1,
				ownerSessionInstanceId: "current",
				ownerProcess: {
					processKind: "stdio_app_server",
					pid: 123,
					sessionInstanceId: "current",
					launchOperationId: null,
				},
				activeTurn: null,
				pendingHandoff: null,
				lastFailure: null,
				updatedAt: 1,
			} satisfies TaskExecutionOwnership;
			const handoff = {
				operationId: "handoff",
				projectId: beta,
				taskId: "t",
				fingerprint: "c".repeat(64),
				targetOwner: "structured",
				expectedOwnerGeneration: 0,
				status: "completed",
				outcome: "completed",
				requestedAt: 1,
				updatedAt: 2,
			} satisfies PersistedExecutionHandoffOperation;
			const valid = { version: 1, owners: { t: owner }, handoffs: [handoff], interactions: [] };
			const journal = project(beta, "execution-ownership.json");
			await write(journal, valid);
			const backup = await makeLegacy();
			const target = side === "snapshot" ? join(backup, "projects", beta, "execution-ownership.json") : journal;
			await write(globalConfig(), { keep: true });
			for (const invalid of [
				{ ...valid, handoffs: [handoff, handoff] },
				{ ...valid, owners: { ["__proto__"]: { ownerProcess: { pid: 0 } } } },
				{ ...valid, owners: { t: { ...owner, ownerSessionInstanceId: "different" } } },
			]) {
				await write(target, invalid);
				await expect(restoreBackup(backup)).rejects.toThrow(/invalid coordination journal/i);
				expect(await read(target)).toBe(JSON.stringify(invalid));
				expect(await read(globalConfig())).toBe('{"keep":true}');
				await assertNoPendingBackupRestore();
			}
		},
	);

	it("retries periodic capture once a pending delete settles", async () => {
		const store = new ProjectTaskLifecycleOperationStore();
		const scope = { projectId: beta, projectPath: join(root.path, beta) };
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
		try {
			startPeriodicBackups(1);
			await waitForPendingBackups();
			const { operation } = await store.begin(scope, {
				kind: "delete",
				operationId: "pending-delete",
				taskId: "t",
				taskCreatedAt: 1,
				expectedRevision: 0,
			});
			vi.advanceTimersByTime(60_000);
			await waitForPendingBackups();
			expect(await listBackups()).toEqual([]);
			await store.update(scope, operation.operationId, (op) => ({ ...op, status: "failed", phase: "finished" }));
			vi.advanceTimersByTime(60_000);
			await waitForPendingBackups();
			expect(await listBackups()).toMatchObject([{ manifest: { trigger: "periodic" } }]);
		} finally {
			stopPeriodicBackups();
			await waitForPendingBackups();
			vi.useRealTimers();
		}
	});

	it("rejects reused IDs and populated unindexed destinations before overwriting either", async () => {
		const backup = await snapshot();
		await write(project(beta, "board.json"), laterBoard);
		await setIndex([alpha, beta], "-other");
		await expect(restoreBackup(backup)).rejects.toThrow(/conflicting repository identity/i);
		await setIndex([alpha]);
		await expect(restoreBackup(backup)).rejects.toThrow(/unindexed project/i);
		expect(await read(project(beta, "board.json"))).toBe(JSON.stringify(laterBoard));
	});

	it("rejects traversal, project aliases, and links on either side", async () => {
		const backup = await snapshot();
		await expect(restoreBackup(`../backups/${basename(backup)}`)).rejects.toThrow(/traversal/);
		await expect(restoreBackup(home)).rejects.toThrow(/separate/);
		const path = join(backup, "manifest-v2.json");
		const manifest = JSON.parse(await read(path));
		for (const ids of [["../alpha"], ["a\\b"], ["alpha", "ALPHA"], ["."], ["NUL"]]) {
			await write(path, { ...manifest, projectIds: ids });
			await expect(restoreBackup(backup)).rejects.toThrow(/manifest/);
		}
		await write(path, manifest);
		const target = join(root.path, "other");
		await mkdir(target);
		await write(join(target, "board.json"), laterBoard);
		for (const dir of [join(backup, "projects", beta), projects(beta)]) {
			await rename(dir, `${dir}-original`);
			await symlink(target, dir, process.platform === "win32" ? "junction" : "dir");
			await expect(restoreBackup(backup)).rejects.toThrow(/unsafe/i);
			await rm(dir, { recursive: true });
			await rename(`${dir}-original`, dir);
		}
		await link(join(target, "board.json"), project(beta, "board.json"));
		await expect(restoreBackup(backup)).rejects.toThrow(/unsafe/i);
		expect(await read(join(target, "board.json"))).toBe(JSON.stringify(laterBoard));
		await assertNoPendingBackupRestore();
	});
});

async function interrupt(): Promise<string> {
	await write(project(alpha, "board.json"), emptyBoard);
	await write(project(beta, "board.json"), emptyBoard);
	await write(project(beta, "meta.json"), { revision: 1, updatedAt: 1 });
	const backup = await snapshot();
	await write(project(alpha, "board.json"), laterBoard);
	await write(project(beta, "board.json"), laterBoard);
	await write(project(beta, "meta.json"), { revision: 2, updatedAt: 2 });
	const writeAtomic = lockedFileSystem.writeTextFileAtomic.bind(lockedFileSystem);
	const fault = vi.spyOn(lockedFileSystem, "writeTextFileAtomic").mockImplementation(async (path, bytes, options) => {
		if (path === project(beta, "meta.json")) throw new Error("injected failure");
		await writeAtomic(path, bytes, options);
	});
	await expect(restoreBackup(backup)).rejects.toThrow(/injected failure.*quarterdeck backup restore/);
	fault.mockRestore();
	expect(await read(project(alpha, "board.json"))).toBe(JSON.stringify(emptyBoard));
	expect(await read(project(beta, "board.json"))).toBe(JSON.stringify(emptyBoard));
	expect(await read(project(beta, "meta.json"))).toContain('"revision":2');
	return backup;
}

describe("interrupted installation", { concurrent: false }, () => {
	it("gates startup, capture, prune and alternate restores until the same immutable snapshot is installed", async () => {
		const backup = await interrupt();
		await expect(assertNoPendingBackupRestore()).rejects.toThrow(/pending/);
		await expect(createBackup()).rejects.toThrow(/pending/);
		await expect(pruneBackups(0)).rejects.toThrow(/pending/);
		await expect(restoreBackup("different")).rejects.toThrow(/pending/);
		await write(join(backup, "projects", beta, "meta.json"), { revision: 999, updatedAt: 999 });
		await restoreBackup(basename(backup));
		expect(await read(project(beta, "meta.json"))).toContain('"revision":1');
		await assertNoPendingBackupRestore();
	});

	it("fails closed even if staged data becomes unreadable or disappears", async () => {
		await interrupt();
		await rm(join(home, "backup-restore", "projects", beta, "meta.json"));
		await expect(restoreBackup()).rejects.toThrow(/missing or changed/i);
		await expect(assertNoPendingBackupRestore()).rejects.toThrow(/pending/);
		expect(await read(project(beta, "meta.json"))).toContain('"revision":2');
	});

	it("resumes in a fresh maintenance CLI without selecting another snapshot or needing the old source", async () => {
		const backup = await interrupt();
		await rm(backup, { recursive: true });
		const run = async (command: string) =>
			await promisify(execFile)(process.execPath, [...resolveIntegrationNodeArgs(), "backup", command], {
				cwd: root.path,
				env: { ...process.env },
				timeout: 15_000,
			});
		await expect(run("create")).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("pending") });
		await expect(run("restore")).resolves.toMatchObject({ stdout: expect.stringContaining("Restored backup") });
		expect(await read(project(beta, "meta.json"))).toContain('"revision":1');
		await assertNoPendingBackupRestore();
	}, 40_000);
});
