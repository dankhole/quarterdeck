import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createProjectRegistry } from "../../../src/server/project-registry";
import { loadSavedProjectStateById } from "../../../src/state";
import { getProjectRelocationJournalPath } from "../../../src/state/project-relocation-journal";
import * as stateIndex from "../../../src/state/project-state-index";
import { getProjectStateTransactionPath, readStablePreview } from "../../../src/state/project-state-transaction";
import {
	getProjectBoardPath,
	getProjectDirectoryLockRequest,
	getProjectDirectoryPath,
	getProjectIndexPath,
	getProjectMetaPath,
	getProjectSessionsPath,
} from "../../../src/state/project-state-utils";
import { installRuntimeWriteAdmission } from "../../../src/state/runtime-write-admission";
import type { RuntimeTrpcContext } from "../../../src/trpc/app-router-context";
import { projectRouter } from "../../../src/trpc/project-procedures";
import { createBoard } from "../../utilities/board-factory";
import { createDefaultMockConfig } from "../../utilities/runtime-config-factory";
import { createTestTaskSessionSummary } from "../../utilities/task-session-factory";
import { createTempDir } from "../../utilities/temp-dir";

const projectId = "saved-project";
let temp: ReturnType<typeof createTempDir>;
let scope: { projectId: string; projectPath: string };

beforeEach(async () => {
	temp = createTempDir("project-preview-");
	vi.stubEnv("QUARTERDECK_STATE_HOME", join(temp.path, "state"));
	scope = { projectId, projectPath: join(temp.path, "offline") };
	await mkdir(getProjectDirectoryPath(projectId), { recursive: true });
	await writeFile(
		getProjectIndexPath(),
		JSON.stringify({
			version: 1,
			entries: { [projectId]: { projectId, repoPath: scope.projectPath } },
			repoPathToId: { [scope.projectPath]: projectId },
		}),
	);
	await writeFile(getProjectBoardPath(projectId), JSON.stringify(createBoard("Saved task")));
	await writeFile(getProjectMetaPath(projectId), JSON.stringify({ revision: 3, updatedAt: 1 }));
});

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	temp.cleanup();
});

function createCaller(
	projectScope = scope,
	projectStateForClient: RuntimeTrpcContext["projectStateForClient"] = vi.fn(),
) {
	const admit: RuntimeTrpcContext["runProjectOperation"] = async (_scope, operation) => await operation();
	const runProjectOperation = vi.fn(admit);
	const loadState = vi.fn();
	const caller = projectRouter.createCaller({
		requestedProjectId: projectScope.projectId,
		projectScope,
		runProjectOperation,
		projectStateForClient,
		projectApi: { loadState },
	} as unknown as RuntimeTrpcContext);
	return { caller, runProjectOperation, loadState };
}

describe("project.getPreview", () => {
	it("projects only saved board sessions without Git, manager admission, repair or filesystem locks", async () => {
		const config = createDefaultMockConfig();
		const probeGitRepository = vi.fn(async () => "not_repository" as const);
		const onTerminalManagerReady = vi.fn();
		const registry = await createProjectRegistry({
			cwd: temp.path,
			loadGlobalRuntimeConfig: async () => config,
			loadRuntimeConfig: async () => config,
			probeGitRepository,
			pathIsDirectory: async () => false,
			onTerminalManagerReady,
		});
		probeGitRepository.mockClear();
		const isCurrent = vi.fn(() => false);
		const release = installRuntimeWriteAdmission({ canonicalStateHome: join(temp.path, "state"), isCurrent });
		try {
			const saved = JSON.stringify({
				"task-1": createTestTaskSessionSummary({
					updatedAt: Date.now(),
					recentProviderHookDeliveryIds: ["00000000-0000-4000-8000-000000000001"],
				}),
				orphan: createTestTaskSessionSummary({ taskId: "orphan" }),
				corrupt: false,
			});
			await writeFile(getProjectSessionsPath(projectId), saved);
			const { caller, runProjectOperation, loadState } = createCaller(scope, registry.projectStateForClient);
			const preview = await caller.getPreview();
			expect(preview).toMatchObject({ repoPath: scope.projectPath, revision: 3, git: { branches: [] } });
			expect(preview.board.columns[1]?.cards[0]?.prompt).toBe("Saved task");
			expect(Object.keys(preview.sessions)).toEqual(["task-1"]);
			expect(preview.sessions["task-1"]?.recentProviderHookDeliveryIds).toEqual([]);
			expect(runProjectOperation).toHaveBeenCalledExactlyOnceWith(scope, expect.any(Function), {
				allowUnavailable: true,
			});
			expect(loadState).not.toHaveBeenCalled();
			expect(onTerminalManagerReady).not.toHaveBeenCalled();
			expect(registry.listManagedProjects()).toEqual([]);
			expect(probeGitRepository).not.toHaveBeenCalled();
			expect(isCurrent).not.toHaveBeenCalled();
			expect(await readFile(getProjectSessionsPath(projectId), "utf8")).toBe(saved);
		} finally {
			release();
			registry.stopMaintenance();
		}
	});

	it("rejects stale and unregistered scopes before accessing any project files", async () => {
		const readFiles = vi.spyOn(stateIndex, "readStableProjectPreview");
		for (const stale of [
			{ ...scope, projectPath: temp.path },
			{ ...scope, projectId: "../not-registered" },
			{ ...scope, projectId: "constructor" },
		]) {
			await expect(createCaller(stale).caller.getPreview()).rejects.toThrow("Project location changed");
		}
		expect(readFiles).not.toHaveBeenCalled();
	});

	it("skips a busy project and fails closed on an unreadable relocation journal", async () => {
		await writeFile(getProjectRelocationJournalPath(projectId), "invalid");
		await expect(createCaller().caller.getPreview()).rejects.toThrow(/JSON|invalid/i);
		const { lockfilePath } = getProjectDirectoryLockRequest(projectId);
		if (!lockfilePath) throw new Error("Missing project lock path");
		await mkdir(lockfilePath);
		await expect(createCaller().caller.getPreview()).rejects.toThrow("Project state is busy");
	});

	it("leaves a pending transaction untouched instead of installing it", async () => {
		const journal = JSON.stringify({
			version: 1,
			board: createBoard("Committed task"),
			sessions: {},
			meta: { revision: 4, updatedAt: 2 },
		});
		await writeFile(getProjectStateTransactionPath(projectId), journal);
		await expect(createCaller().caller.getPreview()).rejects.toThrow("Project state is busy");
		expect(await readFile(getProjectStateTransactionPath(projectId), "utf8")).toBe(journal);
		await expect(loadSavedProjectStateById(projectId)).resolves.toMatchObject({ revision: 4 });
		await expect(readFile(getProjectStateTransactionPath(projectId))).rejects.toMatchObject({ code: "ENOENT" });
	});

	it("discards a read racing an external atomic replacement", async () => {
		const preview = readStablePreview(projectId, async () => {
			const path = getProjectBoardPath(projectId);
			const board = await readFile(path, "utf8");
			await writeFile(`${path}.next`, JSON.stringify(createBoard("Updated")));
			await rename(`${path}.next`, path);
			return board;
		});
		await expect(preview).rejects.toThrow("Project state changed during preview");
	});
});
