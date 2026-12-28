import { mkdir, rename, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";
import { type RuntimeProjectStateResponse, TaskResourceOperationCoordinator } from "../../src/core";
import { getRuntimeTaskWorkspaceTerminalId } from "../../src/core/api/task-session";
import { createProjectRegistry } from "../../src/server/project-registry";
import { buildProjectStateUpdatedMessage } from "../../src/server/runtime-state-messages";
import {
	applyProjectBoardMutation,
	invalidateGitRepositoryInfoCache,
	loadProjectContext,
	loadProjectState,
	ProjectBoardCommandService,
	saveProjectState,
	updateProjectIndexMetadata,
} from "../../src/state";
import { runtimeAppRouter } from "../../src/trpc/app-router";
import type { RuntimeTrpcContext } from "../../src/trpc/app-router-context";
import * as gitUtils from "../../src/workdir/git-utils";
import { commitAll, initGitRepository } from "../utilities/git-env";
import { createDefaultMockConfig } from "../utilities/runtime-config-factory";
import { observeBaseRef } from "../utilities/task-metadata-observation";
import { createTestTaskSessionSummary } from "../utilities/task-session-factory";
import { createTempDir } from "../utilities/temp-dir";

/**
 * Spies on `runGit` so a specific git subcommand (matched by an argument it
 * contains, e.g. "for-each-ref" or "rev-parse") answers with an indeterminate
 * timeout while every other command runs for real against the fixture's repo.
 */
function mockIndeterminateGitCommand(matchArg: string) {
	const originalRunGit = gitUtils.runGit;
	return vi.spyOn(gitUtils, "runGit").mockImplementation(async (cwd, args, options) => {
		if (args.includes(matchArg)) {
			return {
				ok: false,
				stdout: "",
				stderr: "",
				output: "",
				error: "synthetic timeout",
				exitCode: -1,
				timedOut: true,
				terminatedBySignal: false,
				failureKind: "timed_out",
				errorCode: "ETIMEDOUT",
			};
		}
		return originalRunGit(cwd, args, options);
	});
}

function deferred() {
	let resolve!: () => void;
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

async function createFixture() {
	const temp = createTempDir("project-state-publication-");
	vi.stubEnv("QUARTERDECK_STATE_HOME", join(temp.path, "state"));
	const requestedPath = join(temp.path, "project");
	await mkdir(requestedPath);
	initGitRepository(requestedPath);
	await writeFile(join(requestedPath, "README.md"), "Synthetic publication fixture\n");
	commitAll(requestedPath, "Create synthetic fixture");
	const project = await loadProjectContext(requestedPath);
	const scope = { projectId: project.projectId, projectPath: project.repoPath };
	const sessions = {
		task: createTestTaskSessionSummary({
			taskId: "task",
			state: "awaiting_review",
			reviewReason: "hook",
			pid: null,
			sessionLaunchPath: project.repoPath,
		}),
	};
	await saveProjectState(project.repoPath, {
		board: {
			columns: [
				{
					id: "review",
					title: "Review",
					cards: [
						{
							id: "task",
							title: "Preserve metadata",
							prompt: "Synthetic task",
							baseRef: "main",
							createdAt: 1,
							updatedAt: 1,
							useWorktree: false,
							workingDirectory: project.repoPath,
						},
					],
				},
			],
		},
		sessions,
	});
	const config = createDefaultMockConfig();
	const pathIsDirectory = vi.fn(async (path: string) => (await stat(path).catch(() => null))?.isDirectory() ?? false);
	const onTerminalManagerReady = vi.fn();
	const registry = await createProjectRegistry({
		cwd: temp.path,
		loadGlobalRuntimeConfig: async () => config,
		loadRuntimeConfig: async () => config,
		probeGitRepository: async (path) => (path === project.repoPath ? "repository" : "not_repository"),
		pathIsDirectory,
		onTerminalManagerReady,
	});
	const operations = new TaskResourceOperationCoordinator();
	const admission = vi.fn();
	registry.setProjectOperationRunner((projectId, operation) => {
		admission();
		return operations.runProject(projectId, operation);
	});
	const publications: RuntimeProjectStateResponse[] = [];
	const commands = new ProjectBoardCommandService({
		getAuthoritativeSessions: ({ projectId }) => {
			const manager = registry.getTerminalManagerForProject(projectId);
			return manager
				? Object.fromEntries(manager.store.listSummaries().map((summary) => [summary.taskId, summary]))
				: sessions;
		},
		publishAuthoritativeState: async ({ projectId }, result) => {
			const state = await registry.buildProjectStatePublication(projectId, result.state);
			if (state) publications.push(state);
		},
	});
	return {
		project,
		scope,
		registry,
		operations,
		commands,
		publications,
		pathIsDirectory,
		onTerminalManagerReady,
		admission,
		cleanup: () => {
			registry.stopMaintenance();
			for (const { terminalManager } of registry.listManagedProjects()) terminalManager.stopReconciliation();
			temp.cleanup();
		},
	};
}

describe("committed project state publication", { concurrent: false }, () => {
	afterEach(() => {
		vi.unstubAllEnvs();
		vi.restoreAllMocks();
		invalidateGitRepositoryInfoCache();
	});

	it("preserves Git metadata and publishes unavailable drain writes without admission or manager acquisition", async () => {
		const fixture = await createFixture();
		try {
			const initial = await loadProjectState(fixture.project.repoPath);
			expect(initial.git).toMatchObject({ currentBranch: "main", defaultBranch: "main", branches: ["main"] });
			const result = await observeBaseRef(fixture.commands, fixture.scope, "task", "feature");
			expect(result.state.git.branches).toEqual([]);
			// Publication is a scheduled wake-up, not part of the committing caller's path.
			await vi.waitFor(() => expect(fixture.publications.at(-1)?.revision).toBe(result.state.revision));
			const published = fixture.publications.at(-1);
			expect(published).toMatchObject({
				repoPath: initial.repoPath,
				git: initial.git,
				availability: { status: "available" },
				revision: result.state.revision,
				board: result.state.board,
				sessions: result.state.sessions,
			});
			expect(published?.revision).toBeGreaterThan(initial.revision);

			await rename(fixture.project.repoPath, join(dirname(fixture.project.repoPath), "moved"));
			const drainReady = deferred();
			// Create the drain before exclusion, matching an already-running persistence
			// owner. It cannot inherit the exclusive caller's reentrant admission lease.
			const drain = drainReady.promise.then(() =>
				observeBaseRef(fixture.commands, fixture.scope, "task", "after-move"),
			);
			const drained = await fixture.operations.runProjectExclusive(fixture.project.projectId, async () => {
				drainReady.resolve();
				return await drain;
			});
			await vi.waitFor(() => expect(fixture.publications.at(-1)?.revision).toBe(drained.state.revision));
			const unavailable = fixture.publications.at(-1);
			expect(unavailable).toMatchObject({
				revision: drained.state.revision,
				board: drained.state.board,
				availability: { status: "unavailable", reason: "missing" },
			});
			expect(unavailable?.metadataRevision).toBeGreaterThan(published?.metadataRevision ?? 0);
			expect(fixture.admission).not.toHaveBeenCalled();
			expect(fixture.onTerminalManagerReady).not.toHaveBeenCalled();
			expect(fixture.registry.listManagedProjects()).toEqual([]);
		} finally {
			fixture.cleanup();
		}
	});

	it("keeps current running and exited workspace commands in authoritative responses to an unrelated board edit", async () => {
		const fixture = await createFixture();
		try {
			const { scope, registry, commands } = fixture;
			await registry.buildProjectStateSnapshot(scope.projectId);
			const manager = registry.getTerminalManagerForProject(scope.projectId);
			if (!manager) throw new Error("Expected the snapshot to hydrate a terminal manager");
			const running = getRuntimeTaskWorkspaceTerminalId("task", "command", "server");
			const exited = getRuntimeTaskWorkspaceTerminalId("task", "command", "tests");
			const stale = getRuntimeTaskWorkspaceTerminalId("task", "command", "old-generation");
			for (const taskId of [running, exited, stale]) manager.store.ensureEntry(taskId);
			manager.store.update(running, {
				taskCreatedAt: 1,
				sessionInstanceId: "server-1",
				state: "running",
				pid: 3401,
			});
			manager.store.update(exited, { taskCreatedAt: 1, sessionInstanceId: "tests-1", state: "idle", exitCode: 1 });
			manager.store.update(stale, { taskCreatedAt: 0, sessionInstanceId: "old-1", state: "running", pid: 3402 });
			const runProjectOperation: RuntimeTrpcContext["runProjectOperation"] = (_scope, operation) => operation();
			const applyBoardCommands = vi.fn(commands.executeClientBatch.bind(commands));
			const clearTrash = vi.fn<RuntimeTrpcContext["runtimeApi"]["clearTrash"]>();
			const caller = runtimeAppRouter.createCaller({
				projectScope: scope,
				requestedProjectId: scope.projectId,
				projectStateForClient: registry.projectStateForClient,
				runProjectOperation,
				projectApi: {
					applyBoardCommands,
					loadState: () => registry.buildProjectStateSnapshot(scope.projectId),
				},
				runtimeApi: { clearTrash },
			} as unknown as RuntimeTrpcContext);
			const expectWorkspaceStatuses = ({ sessions }: RuntimeProjectStateResponse) => {
				expect(sessions[running]).toMatchObject({
					taskCreatedAt: 1,
					sessionInstanceId: "server-1",
					state: "running",
					pid: 3401,
				});
				expect(sessions[exited]).toMatchObject({
					taskCreatedAt: 1,
					sessionInstanceId: "tests-1",
					state: "idle",
					exitCode: 1,
				});
				expect(sessions[stale]).toBeUndefined();
			};
			const initial = await caller.project.getState();
			expectWorkspaceStatuses(initial);

			const edited = await caller.project.applyBoardCommands({
				commandId: "unrelated-create-task",
				expectedRevision: initial.revision,
				commands: [
					{
						kind: "create_task",
						columnId: "review",
						taskId: "other-task",
						title: "Unrelated board edit",
						prompt: "Synthetic task",
						baseRef: "main",
						createdAt: 2,
					},
				],
			});
			expect(edited.state.revision).toBeGreaterThan(initial.revision);
			expectWorkspaceStatuses(edited.state);

			const rawResult = await applyBoardCommands.mock.results[0]?.value;
			if (!rawResult) throw new Error("Expected a committed board command result");
			expect(Object.keys(rawResult.state.sessions)).toEqual(["task"]);
			expect(Object.keys((await loadProjectState(scope.projectPath)).sessions)).toEqual(["task"]);
			clearTrash.mockResolvedValueOnce({ projectId: scope.projectId, results: [], state: rawResult.state });
			const cleared = await caller.runtime.clearTrash({
				operationId: "unrelated-clear-trash",
				expectedRevision: edited.state.revision,
				tasks: [{ taskId: "different-trash-task", taskCreatedAt: 2 }],
			});
			expectWorkspaceStatuses(cleared.state);
			await vi.waitFor(() => expect(fixture.publications.at(-1)?.revision).toBe(edited.state.revision));
			const published = fixture.publications.at(-1);
			if (!published) throw new Error("Expected an authoritative publication for the committed edit");
			expectWorkspaceStatuses(buildProjectStateUpdatedMessage(scope.projectId, published).projectState);
		} finally {
			fixture.cleanup();
		}
	});

	it("overlays the first task delta when publication was already awaiting enrichment", async () => {
		const fixture = await createFixture();
		const probeReached = deferred();
		const releaseProbe = deferred();
		try {
			const { registry, scope } = fixture;
			const initial = await registry.buildProjectStateSnapshot(scope.projectId);
			const manager = registry.getTerminalManagerForProject(scope.projectId);
			if (!manager) throw new Error("Expected the snapshot to hydrate a terminal manager");
			manager.store.removeEntry("task");
			fixture.pathIsDirectory.mockImplementationOnce(async () => {
				probeReached.resolve();
				await releaseProbe.promise;
				return true;
			});
			const publication = registry.buildProjectStatePublication(scope.projectId, { ...initial, sessions: {} });
			await probeReached.promise;
			manager.store.ensureEntry("task");
			manager.store.update("task", { taskCreatedAt: 1, sessionInstanceId: "new-task-session", state: "running" });
			releaseProbe.resolve();
			expect((await publication)?.sessions.task).toMatchObject({
				taskCreatedAt: 1,
				sessionInstanceId: "new-task-session",
				state: "running",
			});
		} finally {
			releaseProbe.resolve();
			fixture.cleanup();
		}
	});

	it("drops a committed projection when its path or observed metadata revision has been superseded", async () => {
		const fixture = await createFixture();
		const probeReached = deferred();
		const releaseProbe = deferred();
		try {
			const initial = await loadProjectState(fixture.project.repoPath);
			fixture.pathIsDirectory.mockImplementationOnce(async () => {
				probeReached.resolve();
				await releaseProbe.promise;
				return true;
			});
			const publication = fixture.registry.buildProjectStatePublication(fixture.project.projectId, initial);
			await probeReached.promise;
			await updateProjectIndexMetadata({ projectId: fixture.project.projectId, displayName: "A new name" });
			releaseProbe.resolve();
			expect(await publication).toBeNull();

			const movedPath = join(dirname(fixture.project.repoPath), "moved");
			await rename(fixture.project.repoPath, movedPath);
			await updateProjectIndexMetadata({ projectId: fixture.project.projectId, repoPath: movedPath });
			expect(await fixture.registry.buildProjectStatePublication(fixture.project.projectId, initial)).toBeNull();
			expect(fixture.admission).not.toHaveBeenCalled();
			expect(fixture.onTerminalManagerReady).not.toHaveBeenCalled();
		} finally {
			releaseProbe.resolve();
			fixture.cleanup();
		}
	});

	it("publishes the prior good branch list, not an empty one, when a later git probe times out", async () => {
		const fixture = await createFixture();
		try {
			const initial = await loadProjectState(fixture.project.repoPath);
			expect(initial.git.branches).toContain("main");

			// Force a re-probe (as if the 30s TTL had expired) and make the branch
			// listing command specifically indeterminate; every other git command
			// still runs for real.
			invalidateGitRepositoryInfoCache(fixture.project.repoPath);
			mockIndeterminateGitCommand("for-each-ref");

			const result = await observeBaseRef(fixture.commands, fixture.scope, "task", "feature");
			// Publication is scheduled after the commit, not awaited by the command.
			await vi.waitFor(() => expect(fixture.publications.at(-1)?.revision).toBe(result.state.revision));
			const published = fixture.publications.at(-1);
			// The timed-out probe must fall back to the last-known-good branch list,
			// not replace it with an empty one.
			expect(published?.git.branches).toEqual(initial.git.branches);
		} finally {
			fixture.cleanup();
		}
	});

	it("keeps a board command succeeding when the project's git root check times out", async () => {
		const fixture = await createFixture();
		try {
			const initial = await loadProjectState(fixture.project.repoPath);
			expect(initial.git.branches).toContain("main");

			// Simulate the exact scenario this follow-up fixes: a timed-out root
			// check used to throw "No git repository detected" from inside
			// loadFullProjectContext, which backs nearly every write path
			// (loadProjectContext -> applyProjectBoardMutation, saveProjectState,
			// etc). It must now degrade gracefully instead of failing the write.
			invalidateGitRepositoryInfoCache(fixture.project.repoPath);
			mockIndeterminateGitCommand("rev-parse");

			const result = await applyProjectBoardMutation(fixture.project.repoPath, {
				sessions: {},
				mutate: (board) => ({ board, changed: false }),
			});
			expect(result.changed).toBe(false);
			// Resolves at all (instead of rejecting with a misleading "No git
			// repository detected") and, since this process already holds a
			// last-known-good value for this path, falls back to it rather than an
			// empty branch list.
			expect(result.state.git.branches).toEqual(initial.git.branches);
		} finally {
			fixture.cleanup();
		}
	});
});
