import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	getRuntimeGlobalConfigPath,
	getRuntimeProjectConfigPath,
	loadGlobalRuntimeConfig,
	loadRuntimeConfig,
	saveRuntimeConfig,
	updateGlobalRuntimeConfig,
	updateRuntimeConfig,
} from "../../../src/config";
import { preserveUnavailableRuntimeConfig } from "../../../src/config/runtime-config";
import { lockedFileSystem } from "../../../src/fs";
import { getProjectPinnedBranchesPath } from "../../../src/state";
import { createDefaultRuntimeConfigSaveRequest } from "../../utilities/runtime-config-factory";
import { withTemporaryHome } from "../../utilities/temp-dir";

const detectRunnableAgentIds = vi.hoisted(() => vi.fn(async () => ["codex"]));
vi.mock("../../../src/config/agent-registry", () => ({ detectRunnableAgentIds }));

const projectId = "project-a";

async function seed(path: string, contents: string | Buffer) {
	await mkdir(dirname(path), { recursive: true });
	await writeFile(path, contents);
}

describe("runtime settings recovery", () => {
	beforeEach(() => {
		detectRunnableAgentIds.mockClear();
		vi.spyOn(console, "warn").mockImplementation(() => {});
	});
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it.each([
		["truncated JSON", Buffer.from('{"private-setting":')],
		["null", Buffer.from("null")],
		["array", Buffer.from("[]")],
		["invalid UTF-8 in a JSON string", Buffer.from('{"private-setting":"\xff"}', "latin1")],
	] as const)("preserves %s on startup and blocks replacements until restart", async (_name, bytes) => {
		await withTemporaryHome(async () => {
			const path = getRuntimeGlobalConfigPath();
			await seed(path, bytes);
			await seed(getRuntimeProjectConfigPath(projectId), '{"defaultBaseRef":"main"}');
			const global = await loadGlobalRuntimeConfig();
			expect(global.selectedAgentId).toBe("claude");
			expect((await loadRuntimeConfig(projectId)).defaultBaseRef).toBe("main");
			expect(detectRunnableAgentIds).not.toHaveBeenCalled();
			expect(console.warn).toHaveBeenCalledWith(expect.any(String), expect.stringContaining("Repair or restore"));
			expect(JSON.stringify(vi.mocked(console.warn).mock.calls)).not.toContain("private-setting");
			await expect(updateGlobalRuntimeConfig(global, { codeNavigationEnabled: true })).rejects.toThrow(
				/config.json is malformed.*Repair or restore/,
			);
			await expect(saveRuntimeConfig(null, createDefaultRuntimeConfigSaveRequest())).rejects.toThrow("malformed");
			await updateRuntimeConfig(projectId, { defaultBaseRef: "develop" });
			expect(await readFile(path)).toEqual(bytes);
			await writeFile(path, '{"terminalFontWeight":450}');
			await expect(updateGlobalRuntimeConfig(global, { codeNavigationEnabled: true })).rejects.toThrow(
				"restart Quarterdeck",
			);
			expect(await readFile(path, "utf8")).toBe('{"terminalFontWeight":450}');
			expect((await loadRuntimeConfig(projectId)).defaultBaseRef).toBe("develop");
		});
	});

	it("distinguishes an unreadable file from a missing one", async () => {
		await withTemporaryHome(async () => {
			const path = getRuntimeGlobalConfigPath();
			await mkdir(path, { recursive: true });
			expect((await loadGlobalRuntimeConfig()).selectedAgentId).toBe("claude");
			expect(detectRunnableAgentIds).not.toHaveBeenCalled();
			await expect(updateRuntimeConfig(null, { terminalFontWeight: 450 })).rejects.toThrow(
				/config.json is unreadable.*permissions/,
			);
			const onUpdated = vi.fn();
			for (const field of ["remoteCompanionEnabled", "workEnabled", "codeNavigationEnabled"]) {
				await expect(updateRuntimeConfig(null, { [field]: false }, onUpdated)).rejects.toThrow("unreadable");
			}
			expect(onUpdated).not.toHaveBeenCalled();
			expect((await stat(path)).isDirectory()).toBe(true);
		});
	});

	it("rechecks first-run absence after detection and preserves a file created during the probe", async () => {
		await withTemporaryHome(async () => {
			const path = getRuntimeGlobalConfigPath();
			detectRunnableAgentIds.mockImplementationOnce(async () => {
				await seed(path, "{");
				return ["codex"];
			});
			expect((await loadGlobalRuntimeConfig()).selectedAgentId).toBe("claude");
			expect(await readFile(path, "utf8")).toBe("{");
		});
	});

	it("only auto-selects on confirmed absence, never during an unrelated project save", async () => {
		await withTemporaryHome(async () => {
			await updateRuntimeConfig(projectId, { defaultBaseRef: "main" });
			expect(detectRunnableAgentIds).not.toHaveBeenCalled();
			await expect(stat(getRuntimeGlobalConfigPath())).rejects.toMatchObject({ code: "ENOENT" });
			expect((await loadGlobalRuntimeConfig()).selectedAgentId).toBe("codex");
			expect(JSON.parse(await readFile(getRuntimeGlobalConfigPath(), "utf8"))).toEqual({ selectedAgentId: "codex" });
		});
	});

	it("preserves unavailable globals across selection without copying the old project's settings", async () => {
		await withTemporaryHome(async () => {
			await seed(getRuntimeGlobalConfigPath(), '{"workEnabled":true,"codeNavigationEnabled":true}');
			await seed(getRuntimeProjectConfigPath(projectId), '{"defaultBaseRef":"old"}');
			await seed(getProjectPinnedBranchesPath(projectId), '["old"]');
			const active = await loadRuntimeConfig(projectId);
			await seed(getRuntimeGlobalConfigPath(), "{");
			await seed(getRuntimeProjectConfigPath("project-b"), "{");
			await seed(getProjectPinnedBranchesPath("project-b"), "[");
			const next = await loadRuntimeConfig("project-b");
			expect(preserveUnavailableRuntimeConfig("project-b", next, active)).toMatchObject({
				workEnabled: true,
				codeNavigationEnabled: true,
				projectConfigPath: getRuntimeProjectConfigPath("project-b"),
				defaultBaseRef: "",
				pinnedBranches: [],
			});
		});
	});

	it("normalizes legacy fields without rewriting clean destinations", async () => {
		await withTemporaryHome(async () => {
			const global = getRuntimeGlobalConfigPath();
			const project = getRuntimeProjectConfigPath(projectId);
			const pins = getProjectPinnedBranchesPath(projectId);
			const globalBytes = '{"selectedAgentId":"retired", "terminalFontWeight":450}';
			const projectBytes = '{"defaultUseWorktree":"false", "defaultBaseRef":" main "}';
			await seed(global, globalBytes);
			await seed(project, projectBytes);
			await seed(pins, '["old",null,"old"]');
			expect(await loadRuntimeConfig(projectId)).toMatchObject({
				selectedAgentId: "claude",
				terminalFontWeight: 450,
				defaultUseWorktree: true,
				defaultBaseRef: "main",
				pinnedBranches: ["old"],
			});
			const writes = vi.spyOn(lockedFileSystem, "writeJsonFileAtomic");
			await updateRuntimeConfig(projectId, { pinnedBranches: ["new"] });
			expect(writes.mock.calls.map(([path]) => path)).toEqual([pins]);
			expect(await readFile(global, "utf8")).toBe(globalBytes);
			expect(await readFile(project, "utf8")).toBe(projectBytes);
		});
	});

	it("keeps bad project and pins bytes through unrelated saves and preflights all dirty destinations", async () => {
		await withTemporaryHome(async () => {
			const global = getRuntimeGlobalConfigPath();
			const project = getRuntimeProjectConfigPath(projectId);
			const pins = getProjectPinnedBranchesPath(projectId);
			await seed(global, '{"terminalFontWeight":450}');
			await seed(project, "{");
			await seed(pins, "{}");
			const writes = vi.spyOn(lockedFileSystem, "writeJsonFileAtomic");
			const loaded = await updateRuntimeConfig(projectId, { terminalFontWeight: 500 });
			expect(loaded).toMatchObject({ terminalFontWeight: 500, shortcuts: [], pinnedBranches: [] });
			expect(writes.mock.calls.map(([path]) => path)).toEqual([global]);
			writes.mockClear();
			await expect(updateRuntimeConfig(projectId, { shortcuts: [] })).rejects.toThrow("malformed");
			await expect(updateRuntimeConfig(projectId, { pinnedBranches: [] })).rejects.toThrow("malformed");
			await expect(
				updateRuntimeConfig(projectId, { terminalFontWeight: 600, defaultBaseRef: "main" }),
			).rejects.toThrow(/project-a.*config.json is malformed/);
			await expect(
				updateRuntimeConfig(projectId, { terminalFontWeight: 600, pinnedBranches: ["main"] }),
			).rejects.toThrow(/pinned-branches.json is malformed/);
			await expect(saveRuntimeConfig(projectId, createDefaultRuntimeConfigSaveRequest())).rejects.toThrow(
				"malformed",
			);
			expect(writes).not.toHaveBeenCalled();
			expect(await readFile(project, "utf8")).toBe("{");
			expect(await readFile(pins, "utf8")).toBe("{}");
		});
	});
});
