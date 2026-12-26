import { mkdir, rename } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createProjectRegistry } from "../../../src/server/project-registry";
import { loadProjectContext } from "../../../src/state";
import { createDefaultMockConfig } from "../../utilities/runtime-config-factory";
import { createTempDir } from "../../utilities/temp-dir";

describe("narrow mobile Activity state", { concurrent: false }, () => {
	afterEach(() => vi.unstubAllEnvs());

	it("reads board and sessions without manager hydration, and refuses a replaced folder identity", async () => {
		const temp = createTempDir("mobile-activity-state-");
		vi.stubEnv("QUARTERDECK_STATE_HOME", join(temp.path, "state"));
		const projectPath = join(temp.path, "project");
		await mkdir(projectPath);
		const project = await loadProjectContext(projectPath, { folderOnly: true });
		const config = createDefaultMockConfig();
		const probe = vi.fn(async () => "repository" as const);
		const registry = await createProjectRegistry({
			cwd: temp.path,
			registerCwdProject: false,
			loadGlobalRuntimeConfig: async () => config,
			loadRuntimeConfig: async () => config,
			probeGitRepository: probe,
			pathIsDirectory: async () => true,
		});
		try {
			probe.mockClear(); // Registry startup may probe its own cwd, not this indexed folder.
			expect(registry.listManagedProjects()).toHaveLength(0);
			const state = await registry.loadActivityState(project.projectId);
			expect(state).toMatchObject({
				repoPath: project.repoPath,
				metadataRevision: project.metadataRevision ?? 0,
				availability: { status: "available" },
				sessions: {},
			});
			expect(registry.listManagedProjects()).toHaveLength(0);
			expect(probe).not.toHaveBeenCalled();
			await rename(projectPath, `${projectPath}-old`);
			await mkdir(projectPath);
			await expect(registry.loadActivityState(project.projectId)).rejects.toThrow("unavailable");
		} finally {
			registry.stopMaintenance();
			temp.cleanup();
		}
	});
});
