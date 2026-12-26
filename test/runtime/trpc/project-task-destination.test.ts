import { mkdir, rename, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { GitRepositoryProbeResult } from "../../../src/projects/git-repository-probe";
import { createProjectRegistry } from "../../../src/server/project-registry";
import {
	invalidateGitRepositoryInfoCache,
	loadProjectContext,
	loadSavedProjectStateById,
	saveProjectState,
	updateProjectIndexMetadata,
} from "../../../src/state";
import { getProjectStateTransactionPath } from "../../../src/state/project-state-transaction";
import type { RuntimeTrpcContext } from "../../../src/trpc/app-router-context";
import type { ProjectApiContext } from "../../../src/trpc/project-api-shared";
import { createStateOps } from "../../../src/trpc/project-api-state";
import { projectRouter } from "../../../src/trpc/project-procedures";
import * as gitUtils from "../../../src/workdir/git-utils";
import { createBoard } from "../../utilities/board-factory";
import { deferred } from "../../utilities/project-relocation-fixture";
import { createDefaultMockConfig } from "../../utilities/runtime-config-factory";
import { createTestTaskSessionSummary } from "../../utilities/task-session-factory";
import { createTempDir } from "../../utilities/temp-dir";

const destination = { purpose: "task-destination" } as const;
const neutralGit = { currentBranch: null, defaultBranch: null, branches: [] };

async function createFixture(gitProbeCacheTtlMs = 0) {
	const temp = createTempDir("task-destination-");
	onTestFinished(() => {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
		invalidateGitRepositoryInfoCache();
		temp.cleanup();
	});
	vi.stubEnv("QUARTERDECK_STATE_HOME", join(temp.path, "state"));
	const path = join(temp.path, "project");
	await mkdir(path);
	const runGit = vi.spyOn(gitUtils, "runGit").mockImplementation(async (cwd, args) => {
		const stdout = args.includes("--show-toplevel") ? cwd : "main";
		return { ok: true, stdout, stderr: "", output: stdout, error: null, exitCode: 0, timedOut: false };
	});
	const { projectId, repoPath } = await loadProjectContext(path, { folderOnly: false });
	const board = createBoard("Current task");
	const sessions = { "task-1": createTestTaskSessionSummary({ updatedAt: Date.now() }) };
	await saveProjectState(repoPath, { board, sessions });
	const config = createDefaultMockConfig();
	const probeGitRepository = vi.fn(async (): Promise<GitRepositoryProbeResult> => "repository");
	const registry = await createProjectRegistry({
		cwd: temp.path,
		registerCwdProject: false,
		loadGlobalRuntimeConfig: async () => config,
		loadRuntimeConfig: async () => config,
		probeGitRepository,
		gitProbeCacheTtlMs,
		pathIsDirectory: async (cwd) => (await stat(cwd).catch(() => null))?.isDirectory() ?? false,
	});
	onTestFinished(() => {
		registry.stopMaintenance();
		for (const { terminalManager } of registry.listManagedProjects()) terminalManager.stopReconciliation();
	});
	const scope = { projectId, projectPath: repoPath };
	const runProjectOperation: RuntimeTrpcContext["runProjectOperation"] = (_scope, operation) => operation();
	const caller = projectRouter.createCaller({
		projectScope: scope,
		requestedProjectId: projectId,
		runProjectOperation,
		projectStateForClient: registry.projectStateForClient,
		projectApi: createStateOps({ deps: { data: registry } } as unknown as ProjectApiContext),
	} as unknown as RuntimeTrpcContext);
	probeGitRepository.mockClear();
	runGit.mockClear();
	return { caller, registry, projectId, repoPath, board, sessions, runGit, probeGitRepository };
}

describe("project.getState task destination", () => {
	it("recovers the latest committed board and projects live sessions while ordinary Git enrichment is blocked", async () => {
		const { caller, registry, projectId, repoPath, board, sessions, runGit, probeGitRepository } =
			await createFixture(30_000);
		const initial = await caller.getState();
		const manager = registry.getTerminalManagerForProject(projectId);
		if (!manager) throw new Error("Expected a hydrated manager");
		manager.store.update("task-1", { warningMessage: "Live only" });
		manager.store.ensureEntry("orphan");
		invalidateGitRepositoryInfoCache(repoPath);
		const gate = deferred();
		runGit.mockImplementationOnce(async () => {
			await gate.promise;
			return { ok: true, stdout: repoPath, stderr: "", output: repoPath, error: null, exitCode: 0, timedOut: false };
		});
		const ordinary = caller.getState();
		try {
			await vi.waitFor(() => expect(runGit).toHaveBeenCalledOnce());
			probeGitRepository.mockClear();
			board.columns[1].cards[0].prompt = "Committed after hydration";
			await writeFile(
				getProjectStateTransactionPath(projectId),
				JSON.stringify({
					version: 1,
					board,
					sessions,
					meta: { revision: initial.revision + 1, updatedAt: Date.now() },
				}),
			);
			const result = caller.getState(destination);
			const received = vi.fn();
			void result.then(received, received);
			await vi.waitFor(() => expect(received).toHaveBeenCalledOnce());
			const state = await result;
			expect(state.revision).toBe(initial.revision + 1);
			expect(state.board.columns[1].cards[0].prompt).toBe("Committed after hydration");
			expect(state.git).toEqual(neutralGit);
			expect(state.sessions["task-1"].warningMessage).toBe("Live only");
			expect(state.sessions.orphan).toBeUndefined();
			expect((await loadSavedProjectStateById(projectId))?.sessions["task-1"].warningMessage).toBeNull();
			expect(probeGitRepository).not.toHaveBeenCalled();
			expect(runGit).toHaveBeenCalledOnce();
		} finally {
			gate.resolve();
			expect((await ordinary).git.currentBranch).toBe("main");
		}
		expect((await caller.getState(destination)).git).toEqual(initial.git);
	});

	it("keeps cold and indeterminate reads on the full snapshot path and rechecks folder availability", async () => {
		const { caller, registry, projectId, repoPath, probeGitRepository } = await createFixture();
		invalidateGitRepositoryInfoCache(repoPath);
		expect((await caller.getState(destination)).git.currentBranch).toBe("main");
		const manager = registry.getTerminalManagerForProject(projectId);
		if (!manager) throw new Error("Expected cold hydration");
		manager.store.update("task-1", { warningMessage: "Live only" });
		probeGitRepository.mockResolvedValueOnce("indeterminate");
		invalidateGitRepositoryInfoCache(repoPath);
		expect((await caller.getState(destination)).git.currentBranch).toBe("main");

		await rename(repoPath, `${repoPath}-moved`);
		const unavailable = await caller.getState(destination);
		expect(unavailable.availability).toEqual({ status: "unavailable", reason: "missing" });
		expect(unavailable.git).toEqual(neutralGit);
		expect(unavailable.sessions["task-1"].warningMessage).toBeNull();
	});

	it("does not trust an expired Git root verdict for a warm destination", async () => {
		const { caller, probeGitRepository } = await createFixture();
		await caller.getState();
		probeGitRepository.mockResolvedValue("not_repository");
		expect((await caller.getState(destination)).availability?.status).toBe("unavailable");
	});

	it("does not adopt an old manager after an observation remembers a new registered path", async () => {
		const { caller, registry, projectId, repoPath } = await createFixture();
		await caller.getState();
		registry.getTerminalManagerForProject(projectId)?.store.update("task-1", { warningMessage: "Old manager" });
		const moved = `${repoPath}-moved`;
		await rename(repoPath, moved);
		await updateProjectIndexMetadata({ projectId, repoPath: moved });
		await registry.checkProjectAvailability(projectId);
		const state = await registry.buildProjectStateSnapshot(projectId, destination);
		expect(state.repoPath).toBe(moved);
		expect(state.git.currentBranch).toBe("main");
		expect(state.sessions["task-1"].warningMessage).toBeNull();
	});
});
