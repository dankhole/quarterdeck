import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { loadRuntimeConfig, type RuntimeConfigState, updateRuntimeConfig } from "../../src/config";
import { getLogLevel } from "../../src/core/runtime-logger";
import { lockedFileSystem } from "../../src/fs";
import { getProjectPinnedBranchesPath } from "../../src/state";
import { handleLoadConfig } from "../../src/trpc/handlers/load-config";
import { handleSaveConfig } from "../../src/trpc/handlers/save-config";
import { createDefaultRuntimeConfigSaveRequest } from "../utilities/runtime-config-factory";
import { withTemporaryHome } from "../utilities/temp-dir";

const registry = vi.hoisted(() => ({
	buildRuntimeConfigResponse: vi.fn(async (config: unknown) => config),
	getAgentAvailability: vi.fn(async () => ({ installed: true })),
	detectRunnableAgentIds: vi.fn(async () => []),
}));
vi.mock("../../src/config/agent-registry", () => registry);

async function createDeps() {
	const config = await loadRuntimeConfig(null);
	await mkdir(dirname(config.globalConfigPath), { recursive: true });
	await writeFile(config.globalConfigPath, "{}\n");
	return {
		config: {
			getActiveRuntimeConfig: () => config,
			loadScopedRuntimeConfig: async () => config,
			setActiveRuntimeConfig: vi.fn((_config: RuntimeConfigState) => {}),
		},
		getActiveProjectId: (): string | null => "project-1",
		broadcaster: { broadcastLogLevel: vi.fn(), broadcastConfigChanged: vi.fn() },
		runtimeCapabilities: { nativeUiAvailable: false, hostIntegrationMode: "unavailable" } as const,
		onCodeNavigationConfigChanged: vi.fn(async () => {}),
	};
}

async function createActiveProjectDeps() {
	const deps = await createDeps();
	let activeProjectId: string | null = "project-1";
	let activeConfig = await loadRuntimeConfig(activeProjectId);
	deps.getActiveProjectId = () => activeProjectId;
	deps.config.getActiveRuntimeConfig = () => activeConfig;
	deps.config.setActiveRuntimeConfig.mockImplementation((config) => {
		activeConfig = config;
	});
	return {
		...deps,
		selectProject: async (projectId: string | null) => {
			activeProjectId = projectId;
			activeConfig = await loadRuntimeConfig(projectId);
		},
	};
}

function pauseNextConfigWrite(path: string) {
	const originalWrite = lockedFileSystem.writeJsonFileAtomic.bind(lockedFileSystem);
	let releaseWrite = () => {};
	let markWritePaused = () => {};
	const released = new Promise<void>((resolve) => {
		releaseWrite = resolve;
	});
	const paused = new Promise<void>((resolve) => {
		markWritePaused = resolve;
	});
	let pausePending = true;
	vi.spyOn(lockedFileSystem, "writeJsonFileAtomic").mockImplementation(async (target, payload, options) => {
		if (target === path && pausePending) {
			pausePending = false;
			markWritePaused();
			await released;
		}
		await originalWrite(target, payload, options);
	});
	return { paused, releaseWrite };
}

describe("configuration saves and language-server lifetime", () => {
	beforeEach(() => {
		vi.restoreAllMocks();
		registry.buildRuntimeConfigResponse.mockReset().mockImplementation(async (config: unknown) => config);
	});

	it("keeps sessions for a complete unchanged Settings submission and unrelated changes", async () => {
		await withTemporaryHome(async () => {
			const deps = await createDeps();
			const fields = createDefaultRuntimeConfigSaveRequest();
			await handleSaveConfig(null, structuredClone(fields), deps);
			await handleSaveConfig(null, { ...structuredClone(fields), terminalFontWeight: 450 }, deps);
			expect(deps.onCodeNavigationConfigChanged).not.toHaveBeenCalled();
			expect((await loadRuntimeConfig(null)).terminalFontWeight).toBe(450);
		});
	});

	it("resets for effective enabled or server changes in either save scope", async () => {
		await withTemporaryHome(async () => {
			const deps = await createDeps();
			await handleSaveConfig(null, { codeNavigationEnabled: true }, deps);
			const scope = { projectId: "project-1", projectPath: "/synthetic/project" };
			const lspServers = structuredClone((await loadRuntimeConfig(null)).lspServers);
			const server = lspServers[0];
			if (!server) throw new Error("Expected the default language server");
			server.args.push("--example-option");
			await handleSaveConfig(scope, { lspServers }, deps);
			await handleSaveConfig(scope, { lspServers: structuredClone(lspServers) }, deps);
			expect(deps.onCodeNavigationConfigChanged).toHaveBeenCalledTimes(2);
		});
	});

	it("observes opposing overlapping saves against persisted state rather than the cached active state", async () => {
		await withTemporaryHome(async () => {
			const deps = await createDeps();
			let releaseFirstResponse = () => {};
			let markFirstPersisted = () => {};
			const firstResponse = new Promise<void>((resolve) => {
				releaseFirstResponse = resolve;
			});
			const firstPersisted = new Promise<void>((resolve) => {
				markFirstPersisted = resolve;
			});
			registry.buildRuntimeConfigResponse.mockImplementationOnce(async (config: unknown) => {
				markFirstPersisted();
				await firstResponse;
				return config;
			});
			const enabling = handleSaveConfig(null, { codeNavigationEnabled: true }, deps);
			await firstPersisted;
			try {
				// The provider deliberately still returns the original false value.
				await handleSaveConfig(null, { codeNavigationEnabled: false }, deps);
			} finally {
				releaseFirstResponse();
				await enabling;
			}
			expect((await loadRuntimeConfig(null)).codeNavigationEnabled).toBe(false);
			expect(deps.onCodeNavigationConfigChanged).toHaveBeenCalledTimes(2);
		});
	});

	it("retains current global changes and caller project fields when saving from stale active state", async () => {
		await withTemporaryHome(async () => {
			const deps = await createDeps();
			const projectFields: Pick<
				RuntimeConfigState,
				| "projectConfigPath"
				| "shortcuts"
				| "pinnedBranches"
				| "defaultBaseRef"
				| "defaultUseWorktree"
				| "worktreeSetupScript"
			> = {
				projectConfigPath: "/synthetic/project-config.json",
				shortcuts: [{ label: "Build", command: "npm run build" }],
				pinnedBranches: ["main"],
				defaultBaseRef: "main",
				defaultUseWorktree: false,
				worktreeSetupScript: "npm ci",
			};
			Object.assign(deps.config.getActiveRuntimeConfig(), projectFields);
			await handleSaveConfig(null, { codeNavigationEnabled: true }, deps);
			await handleSaveConfig(null, { terminalFontWeight: 450 }, deps);
			const saved = deps.config.setActiveRuntimeConfig.mock.lastCall?.[0];
			expect(saved).toMatchObject({ ...projectFields, codeNavigationEnabled: true, terminalFontWeight: 450 });
			expect((await loadRuntimeConfig(null)).codeNavigationEnabled).toBe(true);
			expect(deps.onCodeNavigationConfigChanged).toHaveBeenCalledTimes(1);
		});
	});

	it("does not reset on validation or persistence failures", async () => {
		await withTemporaryHome(async () => {
			const deps = await createDeps();
			await expect(handleSaveConfig(null, { codeNavigationEnabled: "invalid" }, deps)).rejects.toThrow();
			vi.spyOn(lockedFileSystem, "writeJsonFileAtomic").mockRejectedValueOnce(new Error("save failed"));
			await expect(handleSaveConfig(null, { codeNavigationEnabled: true }, deps)).rejects.toThrow("save failed");
			expect(deps.onCodeNavigationConfigChanged).not.toHaveBeenCalled();
		});
	});

	it("never publishes global fallback values when saving only a healthy project", async () => {
		await withTemporaryHome(async () => {
			vi.spyOn(console, "warn").mockImplementation(() => {});
			const deps = await createActiveProjectDeps();
			const scope = { projectId: "project-1", projectPath: "/synthetic/project" };
			const enabled = { workEnabled: true, codeNavigationEnabled: true, logLevel: "info" };
			await handleSaveConfig(null, enabled, deps);
			const globalPath = deps.config.getActiveRuntimeConfig().globalConfigPath;
			await writeFile(globalPath, "{");
			deps.config.setActiveRuntimeConfig.mockClear();
			await expect(handleSaveConfig(null, { workEnabled: false }, deps)).rejects.toThrow("malformed");
			await expect(handleSaveConfig(scope, { codeNavigationEnabled: false }, deps)).rejects.toThrow("malformed");
			expect(deps.config.setActiveRuntimeConfig).not.toHaveBeenCalled();
			const saved = await handleSaveConfig(scope, { defaultBaseRef: "main" }, deps);
			expect(saved).toMatchObject({ ...enabled, defaultBaseRef: "main" });
			expect(deps.config.getActiveRuntimeConfig()).toEqual(saved);
			expect(deps.onCodeNavigationConfigChanged).toHaveBeenCalledTimes(1);
			expect(getLogLevel()).toBe("info");
			expect(await readFile(globalPath, "utf8")).toBe("{");
		});
	});

	it("retains active shortcuts and pins when a global save cannot read those files", async () => {
		await withTemporaryHome(async () => {
			vi.spyOn(console, "warn").mockImplementation(() => {});
			const deps = await createActiveProjectDeps();
			const scope = { projectId: "project-1", projectPath: "/synthetic/project" };
			await handleSaveConfig(
				scope,
				{ shortcuts: [{ label: "Build", command: "build" }], pinnedBranches: ["main"] },
				deps,
			);
			const before = deps.config.getActiveRuntimeConfig();
			if (!before.projectConfigPath) throw new Error("Expected project config path");
			await writeFile(before.projectConfigPath, "{");
			await writeFile(getProjectPinnedBranchesPath(scope.projectId), "[");
			const saved = await handleSaveConfig(scope, { terminalFontWeight: 500 }, deps);
			expect(saved).toEqual({ ...before, terminalFontWeight: 500 });
			expect(deps.config.getActiveRuntimeConfig()).toEqual(saved);
		});
	});

	it("blocks a cached fallback draft from overwriting shortcuts repaired before restart", async () => {
		await withTemporaryHome(async () => {
			vi.spyOn(console, "warn").mockImplementation(() => {});
			const deps = await createActiveProjectDeps();
			const scope = { projectId: "project-1", projectPath: "/synthetic/project" };
			const path = deps.config.getActiveRuntimeConfig().projectConfigPath;
			if (!path) throw new Error("Expected project config path");
			await mkdir(dirname(path), { recursive: true });
			await writeFile(path, "{");
			await deps.selectProject(scope.projectId);
			deps.config.loadScopedRuntimeConfig = async () => deps.config.getActiveRuntimeConfig();
			const repaired = JSON.stringify({ shortcuts: [{ label: "Recovered", command: "recover" }] });
			await writeFile(path, repaired);
			const reopened = await handleLoadConfig(scope, deps);
			expect(reopened.shortcuts).toEqual([]);
			const shortcuts = [...reopened.shortcuts, { label: "New", command: "new" }];
			await expect(handleSaveConfig(scope, { shortcuts }, deps)).rejects.toThrow("restart Quarterdeck");
			expect(await readFile(path, "utf8")).toBe(repaired);
			expect(deps.config.setActiveRuntimeConfig).not.toHaveBeenCalled();
		});
	});

	it.each(["project settings", "pinned branches"])(
		"publishes only committed changes when %s fail, then retries only outstanding destinations",
		async (failure) => {
			await withTemporaryHome(async () => {
				const deps = await createActiveProjectDeps();
				const scope = { projectId: "project-1", projectPath: "/synthetic/project" };
				await updateRuntimeConfig(scope.projectId, {
					codeNavigationEnabled: true,
					defaultBaseRef: "before",
					pinnedBranches: ["before"],
				});
				await deps.selectProject(scope.projectId);
				const { globalConfigPath, projectConfigPath } = deps.config.getActiveRuntimeConfig();
				const pinsPath = getProjectPinnedBranchesPath(scope.projectId);
				const projectCommitted = failure === "pinned branches";
				const failedPath = projectCommitted ? pinsPath : projectConfigPath;
				const originalWrite = lockedFileSystem.writeJsonFileAtomic.bind(lockedFileSystem);
				let fail = true;
				const writes = vi
					.spyOn(lockedFileSystem, "writeJsonFileAtomic")
					.mockImplementation(async (path, payload, options) => {
						if (fail && path === failedPath) throw new Error("injected persistence failure");
						await originalWrite(path, payload, options);
					});
				const changes = {
					codeNavigationEnabled: false,
					workEnabled: true,
					logLevel: "info",
					defaultBaseRef: " after ",
					pinnedBranches: ["after", "after"],
				};
				const saved = projectCommitted ? "global settings, project settings" : "global settings";
				await expect(handleSaveConfig(scope, changes, deps)).rejects.toThrow(
					`Settings partially saved: ${saved}. Could not save ${failure}. Retry`,
				);
				expect(writes.mock.calls.map(([path]) => path)).toEqual(
					projectCommitted
						? [globalConfigPath, projectConfigPath, pinsPath]
						: [globalConfigPath, projectConfigPath],
				);
				// Runtime-server forwards this setter to workApi.setEnabled, even on partial failures.
				expect(deps.config.setActiveRuntimeConfig).toHaveBeenCalledWith(
					expect.objectContaining({ workEnabled: true }),
				);
				expect(deps.config.getActiveRuntimeConfig()).toMatchObject({
					codeNavigationEnabled: false,
					logLevel: "info",
					defaultBaseRef: projectCommitted ? "after" : "before",
					pinnedBranches: ["before"],
				});
				expect(deps.config.getActiveRuntimeConfig()).toEqual(await loadRuntimeConfig(scope.projectId));
				expect(getLogLevel()).toBe("info");
				expect(deps.broadcaster.broadcastLogLevel).toHaveBeenCalledWith("info");
				expect(deps.broadcaster.broadcastConfigChanged).toHaveBeenCalledWith(scope.projectId);
				expect(deps.onCodeNavigationConfigChanged).toHaveBeenCalledTimes(1);
				expect(registry.buildRuntimeConfigResponse).not.toHaveBeenCalled();

				fail = false;
				writes.mockClear();
				await handleSaveConfig(scope, changes, deps);
				expect(writes.mock.calls.map(([path]) => path)).toEqual(
					projectCommitted ? [pinsPath] : [projectConfigPath, pinsPath],
				);
				expect(deps.config.getActiveRuntimeConfig()).toEqual(await loadRuntimeConfig(scope.projectId));
				expect(deps.config.getActiveRuntimeConfig()).toMatchObject({
					defaultBaseRef: "after",
					pinnedBranches: ["after"],
				});
				writes.mockClear();
				await handleSaveConfig(scope, changes, deps);
				expect(writes).not.toHaveBeenCalled();
				expect(deps.onCodeNavigationConfigChanged).toHaveBeenCalledTimes(1);
			});
		},
	);

	it("retains project fields saved while a global save waits for the persistence lock", async () => {
		await withTemporaryHome(async () => {
			const deps = await createActiveProjectDeps();
			const projectFields = {
				shortcuts: [{ label: "Build", command: "npm run build" }],
				pinnedBranches: ["feature"],
				defaultBaseRef: "feature",
				defaultUseWorktree: false,
				worktreeSetupScript: "npm ci",
			};
			const projectConfigPath = deps.config.getActiveRuntimeConfig().projectConfigPath;
			if (!projectConfigPath) throw new Error("Expected active project config path");
			const gate = pauseNextConfigWrite(projectConfigPath);
			const projectSave = handleSaveConfig(
				{ projectId: "project-1", projectPath: "/synthetic/project" },
				projectFields,
				deps,
			);
			await gate.paused;
			const globalSave = handleSaveConfig(null, { terminalFontWeight: 450 }, deps);
			gate.releaseWrite();
			await Promise.all([projectSave, globalSave]);
			expect(deps.config.getActiveRuntimeConfig()).toMatchObject({ ...projectFields, terminalFontWeight: 450 });
			expect(await loadRuntimeConfig("project-1")).toMatchObject({ ...projectFields, terminalFontWeight: 450 });
		});
	});

	it("does not roll back a newer log level while an earlier save retires language sessions", async () => {
		await withTemporaryHome(async () => {
			const deps = await createActiveProjectDeps();
			let release = () => {};
			let started = () => {};
			const waiting = new Promise<void>((resolve) => {
				release = resolve;
			});
			const entered = new Promise<void>((resolve) => {
				started = resolve;
			});
			deps.onCodeNavigationConfigChanged.mockImplementationOnce(async () => {
				started();
				await waiting;
			});
			const first = handleSaveConfig(null, { codeNavigationEnabled: true, logLevel: "debug" }, deps);
			await entered;
			try {
				await handleSaveConfig(null, { logLevel: "warn" }, deps);
			} finally {
				release();
				await first;
			}
			expect(getLogLevel()).toBe("warn");
			expect(deps.broadcaster.broadcastLogLevel.mock.lastCall?.[0]).toBe("warn");
		});
	});

	it("shares globals saved from an inactive project while preserving active project settings", async () => {
		await withTemporaryHome(async () => {
			const deps = await createActiveProjectDeps();
			await handleSaveConfig(
				{ projectId: "project-1", projectPath: "/synthetic/one" },
				{
					shortcuts: [{ label: "Build", command: "npm run build" }],
					defaultBaseRef: "main",
					defaultUseWorktree: false,
				},
				deps,
			);
			await handleSaveConfig(
				{ projectId: "project-2", projectPath: "/synthetic/two" },
				{
					terminalFontWeight: 450,
					shortcuts: [{ label: "Test", command: "npm test" }],
					defaultBaseRef: "develop",
					defaultUseWorktree: true,
				},
				deps,
			);
			expect(deps.config.getActiveRuntimeConfig()).toMatchObject({
				terminalFontWeight: 450,
				defaultBaseRef: "main",
				defaultUseWorktree: false,
				shortcuts: [{ label: "Build", command: "npm run build" }],
			});
			expect(deps.config.getActiveRuntimeConfig()).toEqual(await loadRuntimeConfig("project-1"));
		});
	});

	it.each(["project-2", null])(
		"publishes global changes with the current project after switching to %s",
		async (projectId) => {
			await withTemporaryHome(async () => {
				const deps = await createActiveProjectDeps();
				await updateRuntimeConfig("project-2", {
					shortcuts: [{ label: "Test", command: "npm test" }],
					pinnedBranches: ["develop"],
					defaultBaseRef: "develop",
					defaultUseWorktree: false,
					worktreeSetupScript: "npm install",
				});
				const gate = pauseNextConfigWrite(deps.config.getActiveRuntimeConfig().globalConfigPath);
				const globalSave = handleSaveConfig(null, { terminalFontWeight: 450 }, deps);
				await gate.paused;
				try {
					await deps.selectProject(projectId);
				} finally {
					gate.releaseWrite();
					await globalSave;
				}
				expect(deps.getActiveProjectId()).toBe(projectId);
				expect(deps.config.getActiveRuntimeConfig()).toEqual(await loadRuntimeConfig(projectId));
				expect(deps.config.getActiveRuntimeConfig().terminalFontWeight).toBe(450);
			});
		},
	);

	it.each(["broadcast", "response"])(
		"resets a committed change before a %s failure and leaves an unchanged retry alone",
		async (failure) => {
			await withTemporaryHome(async () => {
				const deps = await createDeps();
				if (failure === "broadcast") {
					deps.broadcaster.broadcastLogLevel.mockImplementationOnce(() => {
						throw new Error("broadcast failed");
					});
				} else {
					registry.buildRuntimeConfigResponse.mockRejectedValueOnce(new Error("response failed"));
				}
				await expect(handleSaveConfig(null, { codeNavigationEnabled: true }, deps)).rejects.toThrow(
					`${failure} failed`,
				);
				expect((await loadRuntimeConfig(null)).codeNavigationEnabled).toBe(true);
				expect(deps.onCodeNavigationConfigChanged).toHaveBeenCalledTimes(1);
				await handleSaveConfig(null, { codeNavigationEnabled: true }, deps);
				expect(deps.onCodeNavigationConfigChanged).toHaveBeenCalledTimes(1);
			});
		},
	);
});
