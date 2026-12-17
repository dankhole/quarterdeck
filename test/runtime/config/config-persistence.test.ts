import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
	loadGlobalRuntimeConfig,
	loadRuntimeConfig,
	saveRuntimeConfig,
	setAgentProbeTimeoutMsForTests,
	updateRuntimeConfig,
} from "../../../src/config";
import { createDefaultRuntimeConfigSaveRequest } from "../../utilities/runtime-config-factory";
import { createTempDir } from "../../utilities/temp-dir";
import { withTemporaryEnv, writeFakeVersionedCommand } from "./runtime-config-helpers";

describe("runtime-config persistence", { concurrent: false }, () => {
	// These tests probe real (near-instant) fake binaries. Pin the probe timeout
	// to a short value so a run never depends on the production default's
	// duration or on how loaded the host machine is.
	beforeEach(() => {
		setAgentProbeTimeoutMsForTests(2_000);
	});
	afterEach(() => {
		setAgentProbeTimeoutMsForTests(null);
	});

	it("treats null projectId as global-only config scope", async () => {
		const { path: tempHome, cleanup: cleanupHome } = createTempDir("quarterdeck-home-runtime-config-home-scope-");
		const { path: tempBin, cleanup: cleanupBin } = createTempDir("quarterdeck-bin-runtime-config-home-scope-");

		try {
			writeFakeVersionedCommand(tempBin, "claude", "2.1.198 (Claude Code)");
			await withTemporaryEnv({ home: tempHome, pathPrefix: tempBin, replacePath: true }, async () => {
				const state = await loadRuntimeConfig(null);
				expect(state.globalConfigPath).toBe(join(tempHome, ".quarterdeck", "config.json"));
				expect(state.projectConfigPath).toBeNull();
				expect(state.shortcuts).toEqual([]);

				const updated = await updateRuntimeConfig(null, {
					selectedAgentId: "claude",
				});
				expect(updated.selectedAgentId).toBe("claude");
				expect(updated.projectConfigPath).toBeNull();

				const globalPayload = JSON.parse(readFileSync(join(tempHome, ".quarterdeck", "config.json"), "utf8")) as {
					selectedAgentId?: string;
					shortcuts?: unknown;
				};
				expect(globalPayload.selectedAgentId).toBeUndefined();
				expect(globalPayload.shortcuts).toBeUndefined();
			});
		} finally {
			cleanupBin();
			cleanupHome();
		}
	});

	it("loads global runtime config without a project scope", async () => {
		const { path: tempHome, cleanup: cleanupHome } = createTempDir("quarterdeck-home-runtime-config-global-only-");

		try {
			await withTemporaryEnv({ home: tempHome }, async () => {
				const state = await loadGlobalRuntimeConfig();
				expect(state.globalConfigPath).toBe(join(tempHome, ".quarterdeck", "config.json"));
				expect(state.projectConfigPath).toBeNull();
				expect(state.shortcuts).toEqual([]);
				expect(state.claudeLaunchPermissionMode).toBe("inherit");
				expect(state.codexApprovalsReviewer).toBe("inherit");
			});
		} finally {
			cleanupHome();
		}
	});

	it("persists generated-worktree visibility globally and defaults it off", async () => {
		const { path: tempHome, cleanup } = createTempDir("quarterdeck-generated-worktrees-");
		try {
			await withTemporaryEnv({ home: tempHome }, async () => {
				expect((await loadGlobalRuntimeConfig()).showGeneratedWorktrees).toBe(false);
				const configPath = join(tempHome, ".quarterdeck", "config.json");
				for (const showGeneratedWorktrees of [true, false]) {
					const updated = await updateRuntimeConfig("project-a", { showGeneratedWorktrees });
					expect(updated.showGeneratedWorktrees).toBe(showGeneratedWorktrees);
					expect(JSON.parse(readFileSync(configPath, "utf8")).showGeneratedWorktrees).toBe(showGeneratedWorktrees);
					expect((await loadGlobalRuntimeConfig()).showGeneratedWorktrees).toBe(showGeneratedWorktrees);
					expect((await loadRuntimeConfig("project-b")).showGeneratedWorktrees).toBe(showGeneratedWorktrees);
					const projectConfigPath = join(tempHome, ".quarterdeck", "projects", "project-a", "config.json");
					if (existsSync(projectConfigPath)) {
						expect(JSON.parse(readFileSync(projectConfigPath, "utf8"))).not.toHaveProperty(
							"showGeneratedWorktrees",
						);
					}
				}
			});
		} finally {
			cleanup();
		}
	});

	it("persists branch folder grouping globally, defaults off, and never writes a project override", async () => {
		const { path: tempHome, cleanup } = createTempDir("quarterdeck-branch-folders-");
		try {
			await withTemporaryEnv({ home: tempHome }, async () => {
				expect((await loadGlobalRuntimeConfig()).groupBranchesByFolder).toBe(false);
				const configPath = join(tempHome, ".quarterdeck", "config.json");
				for (const groupBranchesByFolder of [true, false]) {
					const updated = await updateRuntimeConfig("project-a", { groupBranchesByFolder });
					expect(updated.groupBranchesByFolder).toBe(groupBranchesByFolder);
					expect(JSON.parse(readFileSync(configPath, "utf8")).groupBranchesByFolder).toBe(groupBranchesByFolder);
					expect((await loadGlobalRuntimeConfig()).groupBranchesByFolder).toBe(groupBranchesByFolder);
					expect((await loadRuntimeConfig("project-b")).groupBranchesByFolder).toBe(groupBranchesByFolder);
					const projectConfigPath = join(tempHome, ".quarterdeck", "projects", "project-a", "config.json");
					if (existsSync(projectConfigPath)) {
						expect(JSON.parse(readFileSync(projectConfigPath, "utf8"))).not.toHaveProperty(
							"groupBranchesByFolder",
						);
					}
				}
			});
		} finally {
			cleanup();
		}
	});

	it("persists the Claude launch permission mode globally", async () => {
		const { path: tempHome, cleanup: cleanupHome } = createTempDir("quarterdeck-home-claude-permissions-");

		try {
			await withTemporaryEnv({ home: tempHome }, async () => {
				const updated = await updateRuntimeConfig(null, {
					claudeLaunchPermissionMode: "acceptEdits",
				});
				expect(updated.claudeLaunchPermissionMode).toBe("acceptEdits");

				const globalPayload = JSON.parse(readFileSync(join(tempHome, ".quarterdeck", "config.json"), "utf8")) as {
					claudeLaunchPermissionMode?: string;
				};
				expect(globalPayload.claudeLaunchPermissionMode).toBe("acceptEdits");

				const reloaded = await loadGlobalRuntimeConfig();
				expect(reloaded.claudeLaunchPermissionMode).toBe("acceptEdits");
			});
		} finally {
			cleanupHome();
		}
	});

	it.each([true, false])(
		"ignores and removes retired display-summary settings (%s) on config save",
		async (enabled) => {
			const { path: tempHome, cleanup } = createTempDir("quarterdeck-retired-display-summary-");
			try {
				await withTemporaryEnv({ home: tempHome }, async () => {
					const configDir = join(tempHome, ".quarterdeck");
					const retiredSettings = {
						showSummaryOnCards: enabled,
						showSummaryOnHover: enabled,
						llmSummaryPolishEnabled: enabled,
					};
					mkdirSync(configDir, { recursive: true });
					writeFileSync(join(configDir, "config.json"), JSON.stringify(retiredSettings));
					const loaded = await loadGlobalRuntimeConfig();
					for (const setting of Object.keys(retiredSettings)) expect(loaded).not.toHaveProperty(setting);
					await updateRuntimeConfig(null, { codeNavigationEnabled: true });
					const saved = JSON.parse(readFileSync(join(configDir, "config.json"), "utf8"));
					for (const setting of Object.keys(retiredSettings)) expect(saved).not.toHaveProperty(setting);
					expect(saved.codeNavigationEnabled).toBe(true);
				});
			} finally {
				cleanup();
			}
		},
	);

	it.each([true, false])(
		"ignores and removes the retired Pi tool approval setting (%s) on config save",
		async (enabled) => {
			const { path: tempHome, cleanup: cleanupHome } = createTempDir("quarterdeck-home-retired-pi-tool-approvals-");
			try {
				await withTemporaryEnv({ home: tempHome }, async () => {
					const configDir = join(tempHome, ".quarterdeck");
					mkdirSync(configDir, { recursive: true });
					writeFileSync(join(configDir, "config.json"), JSON.stringify({ piToolApprovalsEnabled: enabled }));
					expect(await loadGlobalRuntimeConfig()).not.toHaveProperty("piToolApprovalsEnabled");
					await updateRuntimeConfig(null, { codeNavigationEnabled: true });
					const saved = JSON.parse(readFileSync(join(configDir, "config.json"), "utf8"));
					expect(saved).not.toHaveProperty("piToolApprovalsEnabled");
					expect(saved.codeNavigationEnabled).toBe(true);
				});
			} finally {
				cleanupHome();
			}
		},
	);

	it("persists the Codex launch permission mode globally", async () => {
		const { path: tempHome, cleanup: cleanupHome } = createTempDir("quarterdeck-home-codex-auto-review-");

		try {
			await withTemporaryEnv({ home: tempHome }, async () => {
				const updated = await updateRuntimeConfig(null, {
					codexApprovalsReviewer: "dangerously_bypass",
				});
				expect(updated.codexApprovalsReviewer).toBe("dangerously_bypass");

				const globalPayload = JSON.parse(readFileSync(join(tempHome, ".quarterdeck", "config.json"), "utf8")) as {
					codexApprovalsReviewer?: string;
				};
				expect(globalPayload.codexApprovalsReviewer).toBe("dangerously_bypass");

				const reloaded = await loadGlobalRuntimeConfig();
				expect(reloaded.codexApprovalsReviewer).toBe("dangerously_bypass");
			});
		} finally {
			cleanupHome();
		}
	});

	it("ignores and removes the retired Claude renderer setting on config save", async () => {
		const { path: tempHome, cleanup: cleanupHome } = createTempDir("quarterdeck-home-claude-fullscreen-");
		try {
			await withTemporaryEnv({ home: tempHome }, async () => {
				const configDir = join(tempHome, ".quarterdeck");
				mkdirSync(configDir, { recursive: true });
				writeFileSync(join(configDir, "config.json"), JSON.stringify({ claudeFullscreenEnabled: false }));
				expect(await loadGlobalRuntimeConfig()).not.toHaveProperty("claudeFullscreenEnabled");
				await updateRuntimeConfig(null, { codeNavigationEnabled: true });
				const saved = JSON.parse(readFileSync(join(configDir, "config.json"), "utf8"));
				expect(saved).not.toHaveProperty("claudeFullscreenEnabled");
				expect(saved.codeNavigationEnabled).toBe(true);
			});
		} finally {
			cleanupHome();
		}
	});

	it("loads a config containing the retired statusline setting without error, and removes it on save", async () => {
		const { path: tempHome, cleanup: cleanupHome } = createTempDir("quarterdeck-home-retired-statusline-");
		try {
			await withTemporaryEnv({ home: tempHome }, async () => {
				const configDir = join(tempHome, ".quarterdeck");
				mkdirSync(configDir, { recursive: true });
				writeFileSync(join(configDir, "config.json"), JSON.stringify({ statuslineEnabled: true }));
				expect(await loadGlobalRuntimeConfig()).not.toHaveProperty("statuslineEnabled");
				await updateRuntimeConfig(null, { codeNavigationEnabled: true });
				const saved = JSON.parse(readFileSync(join(configDir, "config.json"), "utf8"));
				expect(saved).not.toHaveProperty("statuslineEnabled");
				expect(saved.codeNavigationEnabled).toBe(true);
			});
		} finally {
			cleanupHome();
		}
	});

	it("does not inherit a stale global defaultBaseRef into project-scoped config", async () => {
		const { path: tempHome, cleanup: cleanupHome } = createTempDir(
			"quarterdeck-home-runtime-config-project-base-ref-isolation-",
		);
		const projectId = "test-project";

		try {
			const runtimeConfigDir = join(tempHome, ".quarterdeck");
			mkdirSync(runtimeConfigDir, { recursive: true });
			writeFileSync(join(runtimeConfigDir, "config.json"), JSON.stringify({ defaultBaseRef: "main" }), "utf8");
			mkdirSync(join(runtimeConfigDir, "projects", projectId), { recursive: true });

			await withTemporaryEnv({ home: tempHome }, async () => {
				const stateWithoutProjectPin = await loadRuntimeConfig(projectId);
				expect(stateWithoutProjectPin.defaultBaseRef).toBe("");

				await updateRuntimeConfig(projectId, {
					defaultBaseRef: "master",
				});

				const stateWithProjectPin = await loadRuntimeConfig(projectId);
				expect(stateWithProjectPin.defaultBaseRef).toBe("master");
			});
		} finally {
			cleanupHome();
		}
	});

	it("persists false worktree defaults only in project config and preserves them on partial saves", async () => {
		const { path: tempHome, cleanup } = createTempDir("quarterdeck-home-worktree-default-");
		try {
			const configDir = join(tempHome, ".quarterdeck");
			mkdirSync(configDir, { recursive: true });
			writeFileSync(join(configDir, "config.json"), "{}", "utf8");
			await withTemporaryEnv({ home: tempHome }, async () => {
				expect((await loadRuntimeConfig("project-a")).defaultUseWorktree).toBe(true);
				const updated = await updateRuntimeConfig("project-a", { defaultUseWorktree: false });
				expect(updated.defaultUseWorktree).toBe(false);
				expect((await loadRuntimeConfig("project-a")).defaultUseWorktree).toBe(false);
				expect((await loadRuntimeConfig("project-b")).defaultUseWorktree).toBe(true);
				expect((await loadGlobalRuntimeConfig()).defaultUseWorktree).toBe(true);
				const projectConfigPath = join(configDir, "projects", "project-a", "config.json");
				expect(JSON.parse(readFileSync(projectConfigPath, "utf8"))).toEqual({ defaultUseWorktree: false });

				await updateRuntimeConfig("project-a", { terminalFontWeight: 450 });
				await updateRuntimeConfig("project-a", { worktreeSetupScript: "npm ci" });
				expect((await loadRuntimeConfig("project-a")).defaultUseWorktree).toBe(false);
				expect(JSON.parse(readFileSync(join(configDir, "config.json"), "utf8"))).not.toHaveProperty(
					"defaultUseWorktree",
				);

				await updateRuntimeConfig("project-a", { defaultUseWorktree: true });
				expect((await loadRuntimeConfig("project-a")).defaultUseWorktree).toBe(true);
				expect(JSON.parse(readFileSync(projectConfigPath, "utf8"))).toEqual({ worktreeSetupScript: "npm ci" });
				await expect(updateRuntimeConfig(null, { defaultUseWorktree: false })).rejects.toThrow(
					"without a selected project",
				);
			});
		} finally {
			cleanup();
		}
	});

	it.each([undefined, null, "false", 0])("defaults invalid project worktree values (%s) to true", async (value) => {
		const { path: tempHome, cleanup } = createTempDir("quarterdeck-home-worktree-default-invalid-");
		try {
			const configDir = join(tempHome, ".quarterdeck");
			const projectDir = join(configDir, "projects", "project-a");
			mkdirSync(projectDir, { recursive: true });
			writeFileSync(join(configDir, "config.json"), JSON.stringify({ defaultUseWorktree: false }));
			writeFileSync(join(projectDir, "config.json"), JSON.stringify({ defaultUseWorktree: value }));
			await withTemporaryEnv({ home: tempHome }, async () => {
				expect((await loadRuntimeConfig("project-a")).defaultUseWorktree).toBe(true);
				expect((await loadGlobalRuntimeConfig()).defaultUseWorktree).toBe(true);
			});
		} finally {
			cleanup();
		}
	});

	it("saves and resets project worktree defaults through the full save path", async () => {
		const { path: tempHome, cleanup } = createTempDir("quarterdeck-home-worktree-default-save-");
		try {
			const configDir = join(tempHome, ".quarterdeck");
			mkdirSync(configDir, { recursive: true });
			writeFileSync(join(configDir, "config.json"), JSON.stringify({ defaultUseWorktree: false }));
			await withTemporaryEnv({ home: tempHome }, async () => {
				const saved = await saveRuntimeConfig(
					"project-a",
					createDefaultRuntimeConfigSaveRequest({ defaultUseWorktree: false }),
				);
				expect(saved.defaultUseWorktree).toBe(false);
				expect((await loadRuntimeConfig("project-a")).defaultUseWorktree).toBe(false);
				expect(JSON.parse(readFileSync(join(configDir, "config.json"), "utf8"))).not.toHaveProperty(
					"defaultUseWorktree",
				);
				// Older callers omit the newly optional field; full saves resolve to the default.
				const { defaultUseWorktree: _defaultUseWorktree, ...legacyConfig } =
					createDefaultRuntimeConfigSaveRequest();
				expect((await saveRuntimeConfig("project-a", legacyConfig)).defaultUseWorktree).toBe(true);
				expect((await loadRuntimeConfig("project-a")).defaultUseWorktree).toBe(true);
				expect(existsSync(join(configDir, "projects", "project-a", "config.json"))).toBe(false);
			});
		} finally {
			cleanup();
		}
	});

	it("persists setup scripts only for their project, preserving shell syntax and clearing blank scripts", async () => {
		const { path: tempHome, cleanup } = createTempDir("quarterdeck-home-worktree-setup-");
		const script = "cat <<'EOF' > setup.txt\n  keep whitespace\nEOF\n";
		try {
			const configDir = join(tempHome, ".quarterdeck");
			mkdirSync(configDir, { recursive: true });
			writeFileSync(join(configDir, "config.json"), "{}", "utf8");
			await withTemporaryEnv({ home: tempHome }, async () => {
				const updated = await updateRuntimeConfig("project-a", { worktreeSetupScript: script });
				expect(updated.worktreeSetupScript).toBe(script);
				expect((await loadRuntimeConfig("project-a")).worktreeSetupScript).toBe(script);
				expect((await loadRuntimeConfig("project-b")).worktreeSetupScript).toBe("");
				expect((await loadGlobalRuntimeConfig()).worktreeSetupScript).toBe("");
				expect(JSON.parse(readFileSync(join(configDir, "config.json"), "utf8"))).not.toHaveProperty(
					"worktreeSetupScript",
				);
				expect(JSON.parse(readFileSync(join(configDir, "projects", "project-a", "config.json"), "utf8"))).toEqual({
					worktreeSetupScript: script,
				});

				await updateRuntimeConfig("project-a", { shortcuts: [{ label: "Test", command: "npm test" }] });
				expect((await loadRuntimeConfig("project-a")).worktreeSetupScript).toBe(script);
				await updateRuntimeConfig("project-a", { worktreeSetupScript: " \n\t" });
				expect((await loadRuntimeConfig("project-a")).worktreeSetupScript).toBe("");
				expect(JSON.parse(readFileSync(join(configDir, "projects", "project-a", "config.json"), "utf8"))).toEqual({
					shortcuts: [{ id: expect.any(String), label: "Test", command: "npm test" }],
				});
				await expect(updateRuntimeConfig(null, { worktreeSetupScript: script })).rejects.toThrow(
					"without a selected project",
				);
			});
		} finally {
			cleanup();
		}
	});

	it("assigns repeatable legacy IDs and persists command metadata across reorder, rename, and reload", async () => {
		const { path: tempHome, cleanup } = createTempDir("quarterdeck-home-command-config-");
		try {
			const configDir = join(tempHome, ".quarterdeck");
			const projectDir = join(configDir, "projects", "project-a");
			const projectConfigPath = join(projectDir, "config.json");
			const legacyRows = [
				{ label: "Launch", command: "npm run dev", icon: "rocket" },
				{ label: "Launch", command: "npm run dev", icon: "rocket" },
				{ id: "saved-test", label: "Test", command: "npm test", kind: "test" },
			];
			mkdirSync(projectDir, { recursive: true });
			writeFileSync(join(configDir, "config.json"), "{}", "utf8");
			writeFileSync(projectConfigPath, JSON.stringify({ shortcuts: legacyRows, worktreeSetupScript: "npm ci" }));

			await withTemporaryEnv({ home: tempHome }, async () => {
				const first = (await loadRuntimeConfig("project-a")).shortcuts;
				const ids = first.map((row) => row.id);
				expect(ids).toEqual([expect.stringMatching(/^legacy-/), expect.stringMatching(/^legacy-/), "saved-test"]);
				expect(new Set(ids).size).toBe(3);
				expect((await loadRuntimeConfig("project-a")).shortcuts).toEqual(first);
				expect(JSON.parse(readFileSync(projectConfigPath, "utf8")).shortcuts).toEqual(legacyRows);

				// An explicit save persists migrated IDs even when there are no semantic changes.
				await updateRuntimeConfig("project-a", { shortcuts: first });
				expect(
					JSON.parse(readFileSync(projectConfigPath, "utf8")).shortcuts.map(({ id }: { id: string }) => id),
				).toEqual(ids);

				const [firstLaunch, secondLaunch, test] = first;
				if (!firstLaunch || !secondLaunch || !test) throw new Error("Expected three project shortcuts");
				const edited = [
					{ ...test, label: "Unit tests" },
					{
						...secondLaunch,
						label: "Dev server",
						kind: "run" as const,
						preview: { port: 4200, path: "/app", taskPort: true },
					},
					firstLaunch,
				];
				await updateRuntimeConfig("project-a", { shortcuts: edited });
				const reloaded = await loadRuntimeConfig("project-a");
				expect(reloaded.shortcuts).toEqual(edited);
				expect(reloaded.worktreeSetupScript).toBe("npm ci");
				expect((await loadRuntimeConfig("project-b")).shortcuts).toEqual([]);
				expect((await loadGlobalRuntimeConfig()).shortcuts).toEqual([]);
			});
		} finally {
			cleanup();
		}
	});

	it("preserves legacy invalid command labels but rejects new or renamed collisions", async () => {
		const { path: tempHome, cleanup } = createTempDir("quarterdeck-home-shortcut-labels-");
		try {
			const configDir = join(tempHome, ".quarterdeck");
			const projectDir = join(configDir, "projects", "project-a");
			const run = { id: "run", label: "Verify", command: "npm run verify", kind: "run" } as const;
			const test = { id: "test", label: "verify", command: "npm test", kind: "test" } as const;
			const long = { id: "long", label: "a".repeat(31), command: "npm run something" };
			mkdirSync(projectDir, { recursive: true });
			writeFileSync(join(configDir, "config.json"), "{}");
			writeFileSync(join(projectDir, "config.json"), JSON.stringify({ shortcuts: [run, test, long] }));
			await withTemporaryEnv({ home: tempHome }, async () => {
				await updateRuntimeConfig("project-a", { defaultUseWorktree: false });
				expect((await loadRuntimeConfig("project-a")).shortcuts).toEqual([run, test, long]);
				await expect(
					updateRuntimeConfig("project-a", { shortcuts: [run, { ...test, label: " VERIFY " }, long] }),
				).rejects.toThrow("not already used");
				await expect(
					updateRuntimeConfig("project-a", { shortcuts: [run, test, { ...long, label: "b".repeat(31) }] }),
				).rejects.toThrow("30 characters or fewer");
				const fixed = [run, { ...test, label: "Verify tests" }, long];
				await updateRuntimeConfig("project-a", { shortcuts: fixed });
				expect((await loadRuntimeConfig("project-a")).shortcuts).toEqual(fixed);
			});
		} finally {
			cleanup();
		}
	});

	it("ignores invalid preview settings on legacy reads but rejects them on saves", async () => {
		const { path: tempHome, cleanup } = createTempDir("quarterdeck-home-invalid-preview-");
		try {
			const configDir = join(tempHome, ".quarterdeck");
			const projectDir = join(configDir, "projects", "project-a");
			const projectConfigPath = join(projectDir, "config.json");
			const shortcut = { id: "dev", label: "Dev", command: "npm run dev" };
			const invalid = { ...shortcut, preview: { port: 3000, path: "//example.test" } };
			const original = JSON.stringify({ shortcuts: [invalid] });
			mkdirSync(projectDir, { recursive: true });
			writeFileSync(join(configDir, "config.json"), "{}", "utf8");
			writeFileSync(projectConfigPath, original);
			await withTemporaryEnv({ home: tempHome }, async () => {
				const loaded = (await loadRuntimeConfig("project-a")).shortcuts;
				expect(loaded).toEqual([shortcut]);
				expect(loaded[0]).not.toHaveProperty("preview");
				await expect(updateRuntimeConfig("project-a", { shortcuts: [invalid] })).rejects.toThrow("local path");
				await expect(
					saveRuntimeConfig("project-a", createDefaultRuntimeConfigSaveRequest({ shortcuts: [invalid] })),
				).rejects.toThrow("local path");
				expect(readFileSync(projectConfigPath, "utf8")).toBe(original);
			});
		} finally {
			cleanup();
		}
	});

	it("ignores global setup scripts and writes project setup through the full save path", async () => {
		const { path: tempHome, cleanup } = createTempDir("quarterdeck-home-worktree-setup-save-");
		try {
			const configDir = join(tempHome, ".quarterdeck");
			mkdirSync(configDir, { recursive: true });
			writeFileSync(join(configDir, "config.json"), JSON.stringify({ worktreeSetupScript: "wrong" }), "utf8");
			await withTemporaryEnv({ home: tempHome }, async () => {
				expect((await loadRuntimeConfig("project-a")).worktreeSetupScript).toBe("");
				await saveRuntimeConfig(
					"project-a",
					createDefaultRuntimeConfigSaveRequest({ worktreeSetupScript: "npm ci" }),
				);
				expect((await loadRuntimeConfig("project-a")).worktreeSetupScript).toBe("npm ci");
				expect(JSON.parse(readFileSync(join(configDir, "config.json"), "utf8"))).not.toHaveProperty(
					"worktreeSetupScript",
				);
				await saveRuntimeConfig("project-a", createDefaultRuntimeConfigSaveRequest());
				expect(existsSync(join(configDir, "projects", "project-a", "config.json"))).toBe(false);
			});
		} finally {
			cleanup();
		}
	});

	it("save omits default keys when they were not previously set", async () => {
		const { path: tempHome, cleanup: cleanupHome } = createTempDir("quarterdeck-home-runtime-config-omit-defaults-");
		const projectId = "test-project";

		try {
			const runtimeConfigDir = join(tempHome, ".quarterdeck");
			mkdirSync(runtimeConfigDir, { recursive: true });
			writeFileSync(join(runtimeConfigDir, "config.json"), "{}", "utf8");
			const projectDir = join(runtimeConfigDir, "projects", projectId);
			mkdirSync(projectDir, { recursive: true });

			await withTemporaryEnv({ home: tempHome }, async () => {
				await loadRuntimeConfig(projectId);
				await saveRuntimeConfig(projectId, createDefaultRuntimeConfigSaveRequest());

				const globalPayload = JSON.parse(readFileSync(join(tempHome, ".quarterdeck", "config.json"), "utf8")) as {
					selectedAgentId?: string;
					readyForReviewNotificationsEnabled?: boolean;
				};
				expect(globalPayload.selectedAgentId).toBeUndefined();
				expect(globalPayload.readyForReviewNotificationsEnabled).toBeUndefined();
				expect(existsSync(join(projectDir, "config.json"))).toBe(false);
			});
		} finally {
			cleanupHome();
		}
	});

	it("prunes retired worktree add-dir keys from existing global config", async () => {
		const { path: tempHome, cleanup: cleanupHome } = createTempDir("quarterdeck-home-runtime-config-prune-add-dir-");
		const projectId = "test-project";

		try {
			const runtimeConfigDir = join(tempHome, ".quarterdeck");
			mkdirSync(runtimeConfigDir, { recursive: true });
			writeFileSync(
				join(runtimeConfigDir, "config.json"),
				JSON.stringify({
					worktreeAddParentGitDir: true,
					worktreeAddQuarterdeckDir: true,
				}),
				"utf8",
			);

			await withTemporaryEnv({ home: tempHome }, async () => {
				await saveRuntimeConfig(projectId, createDefaultRuntimeConfigSaveRequest());

				const globalPayload = JSON.parse(
					readFileSync(join(tempHome, ".quarterdeck", "config.json"), "utf8"),
				) as Record<string, unknown>;
				expect(globalPayload).not.toHaveProperty("worktreeAddParentGitDir");
				expect(globalPayload).not.toHaveProperty("worktreeAddQuarterdeckDir");
			});
		} finally {
			cleanupHome();
		}
	});

	it("removes an existing empty project config file when no shortcuts are saved", async () => {
		const { path: tempHome, cleanup: cleanupHome } = createTempDir("quarterdeck-home-runtime-config-cleanup-empty-");
		const { path: tempBin, cleanup: cleanupBin } = createTempDir("quarterdeck-bin-runtime-config-cleanup-empty-");
		const projectId = "test-project";

		try {
			const runtimeConfigDir = join(tempHome, ".quarterdeck");
			const projectDir = join(runtimeConfigDir, "projects", projectId);
			mkdirSync(projectDir, { recursive: true });
			writeFileSync(join(projectDir, "config.json"), "{}", "utf8");

			writeFakeVersionedCommand(tempBin, "claude", "2.1.198 (Claude Code)");
			await withTemporaryEnv({ home: tempHome, pathPrefix: tempBin, replacePath: true }, async () => {
				await loadRuntimeConfig(projectId);
				await saveRuntimeConfig(
					projectId,
					createDefaultRuntimeConfigSaveRequest({
						selectedAgentId: "claude",
					}),
				);

				expect(existsSync(join(projectDir, "config.json"))).toBe(false);
			});
		} finally {
			cleanupBin();
			cleanupHome();
		}
	});

	it("removes the project config file when the last shortcut is deleted", async () => {
		const { path: tempHome, cleanup: cleanupHome } = createTempDir("quarterdeck-home-runtime-config-remove-last-");
		const { path: tempBin, cleanup: cleanupBin } = createTempDir("quarterdeck-bin-runtime-config-remove-last-");
		const projectId = "test-project";

		try {
			const projectDir = join(tempHome, ".quarterdeck", "projects", projectId);
			mkdirSync(projectDir, { recursive: true });

			writeFakeVersionedCommand(tempBin, "claude", "2.1.198 (Claude Code)");
			await withTemporaryEnv({ home: tempHome, pathPrefix: tempBin, replacePath: true }, async () => {
				await loadRuntimeConfig(projectId);
				await saveRuntimeConfig(
					projectId,
					createDefaultRuntimeConfigSaveRequest({
						selectedAgentId: "claude",
						shortcuts: [{ label: "Ship", command: "npm run ship", icon: "rocket" }],
					}),
				);
				expect(existsSync(join(projectDir, "config.json"))).toBe(true);

				await updateRuntimeConfig(projectId, {
					shortcuts: [],
				});

				expect(existsSync(join(projectDir, "config.json"))).toBe(false);
			});
		} finally {
			cleanupBin();
			cleanupHome();
		}
	});

	it("updateRuntimeConfig supports partial updates", async () => {
		const { path: tempHome, cleanup: cleanupHome } = createTempDir("quarterdeck-home-runtime-config-partial-");
		const { path: tempBin, cleanup: cleanupBin } = createTempDir("quarterdeck-bin-runtime-config-partial-");

		try {
			writeFakeVersionedCommand(tempBin, "claude", "2.1.198 (Claude Code)");
			await withTemporaryEnv({ home: tempHome, pathPrefix: tempBin, replacePath: true }, async () => {
				await loadRuntimeConfig(null);

				const updated = await updateRuntimeConfig(null, {
					selectedAgentId: "claude",
				});
				expect(updated.selectedAgentId).toBe("claude");

				const globalPayload = JSON.parse(readFileSync(join(tempHome, ".quarterdeck", "config.json"), "utf8")) as {
					selectedAgentId?: string;
					selectedShortcutLabel?: string;
					readyForReviewNotificationsEnabled?: boolean;
				};
				expect(globalPayload.selectedAgentId).toBeUndefined();
				expect(globalPayload.selectedShortcutLabel).toBeUndefined();
				expect(globalPayload.readyForReviewNotificationsEnabled).toBeUndefined();
			});
		} finally {
			cleanupBin();
			cleanupHome();
		}
	});

	it("preserves concurrent config updates across processes", async () => {
		const { path: tempHome, cleanup: cleanupHome } = createTempDir("quarterdeck-home-runtime-config-concurrent-");
		const { path: tempBin, cleanup: cleanupBin } = createTempDir("quarterdeck-bin-runtime-config-concurrent-");

		try {
			writeFakeVersionedCommand(tempBin, "claude", "2.1.198 (Claude Code)");
			await withTemporaryEnv({ home: tempHome, pathPrefix: tempBin, replacePath: true }, async () => {
				await loadRuntimeConfig(null);

				const [selectedAgentState, notificationsState] = await Promise.all([
					updateRuntimeConfig(null, {
						selectedAgentId: "claude",
					}),
					updateRuntimeConfig(null, {
						readyForReviewNotificationsEnabled: false,
					}),
				]);

				expect(selectedAgentState.selectedAgentId).toBe("claude");
				expect(notificationsState.readyForReviewNotificationsEnabled).toBe(false);

				const reloaded = await loadRuntimeConfig(null);
				expect(reloaded.selectedAgentId).toBe("claude");
				expect(reloaded.readyForReviewNotificationsEnabled).toBe(false);
			});
		} finally {
			cleanupBin();
			cleanupHome();
		}
	});
});
