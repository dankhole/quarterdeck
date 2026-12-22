import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { chmod, mkdir, mkdtemp, readdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { afterEach, describe, expect, it, vi } from "vitest";
import { preparePiModelDiscovery } from "../../../src/config/pi-model-discovery.js";
import { RECOMMENDED_PI_VERSION, SUPPORTED_PI_VERSIONS } from "../../../src/core/agent-catalog.js";
import * as quarterdeckCommand from "../../../src/core/quarterdeck-command.js";

const roots: string[] = [];
const available = [
	{
		provider: "alpha",
		id: "first",
		name: "Friendly First",
		baseUrl: "private-endpoint",
		headers: { secret: "private-key" },
	},
	{ provider: "alpha", id: "second", name: "Friendly Second" },
	{ provider: "local", id: "qwen:7b", name: "Qwen" },
];

afterEach(async () => {
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function fixture(version: string = RECOMMENDED_PI_VERSION, managed = false) {
	const root = await mkdtemp(join(tmpdir(), "quarterdeck-pi-discovery-"));
	roots.push(root);
	const prefix = managed ? join(root, "install", "releases", version) : join(root, "prefix");
	const packageDir = join(prefix, "node_modules", "@earendil-works", "pi-coding-agent");
	const cwd = join(root, "project");
	const agentDir = join(root, "profile");
	const binary = join(packageDir, "dist", "bundle", "cli.js");
	const put = async (path: string, contents: string) => {
		await mkdir(dirname(path), { recursive: true });
		await writeFile(path, contents);
	};
	await Promise.all([mkdir(cwd, { recursive: true }), mkdir(agentDir, { recursive: true })]);
	await put(
		join(packageDir, "package.json"),
		JSON.stringify({
			name: "@earendil-works/pi-coding-agent",
			version,
			type: "module",
			bin: { pi: "dist/bundle/cli.js" },
		}),
	);
	await put(binary, "#!/usr/bin/env node\nthrow new Error('CLI must never execute');\n");
	await chmod(binary, 0o755);
	await put(
		join(packageDir, "dist/config.js"),
		`
export const CONFIG_DIR_NAME = ".pi";
export const getAgentDir = () => process.env.PI_CODING_AGENT_DIR;
`,
	);
	await put(
		join(packageDir, "dist/core/settings-manager.js"),
		`
export class SettingsManager {
  static fromStorage(storage) {
    const snapshots = {};
    for (const scope of ["global", "project"]) storage.withLock(scope, content => {
      snapshots[scope] = content ? JSON.parse(content.replace(/^\\uFEFF/, "")) : {};
    });
    const settings = { ...snapshots.global, ...snapshots.project };
    return {
      getEnabledModels: () => settings.enabledModels,
      getDefaultProvider: () => settings.defaultProvider,
      getDefaultModel: () => settings.defaultModel,
      getDefaultThinkingLevel: () => settings.defaultThinkingLevel,
      getModelThinkingLevel: (provider, id) => settings.modelThinkingLevels?.[provider + '/' + id],
      drainErrors: () => [],
    };
  }
}
`,
	);
	await put(
		join(packageDir, "dist/core/auth-storage.js"),
		`
import { readFileSync } from "node:fs";
export class ReadOnlyAuthStorage {
  constructor(path) { this.data = JSON.parse(readFileSync(path, "utf8")); }
}
`,
	);
	await put(
		join(packageDir, "dist/core/model-runtime.js"),
		`
import { readFile } from "node:fs/promises";
export class ModelRuntime {
  static async create(options) {
    if (options.allowModelNetwork !== false || process.env.PI_OFFLINE !== "1") throw new Error("Unsafe network");
    if (options.credentials.data.secret !== "private-credential") throw new Error("Wrong auth storage");
    for (const method of ["write", "delete"]) {
      let rejected = false;
      try { await options.modelsStore[method]("alpha", {}); } catch { rejected = true; }
      if (!rejected) throw new Error("Writable model storage");
    }
    const cached = await options.modelsStore.read("alpha");
    if (process.env.TEST_PI_FAIL) throw new Error("private-endpoint private-credential");
    const custom = await readFile(options.modelsPath, "utf8").then(JSON.parse, error => {
      if (error.code !== "ENOENT") throw error;
    });
    const models = custom?.models ?? cached?.models ?? ${JSON.stringify(available)};
    options.signal.throwIfAborted();
    const available = models.filter(model => !model.requires || model.requires === options.credentials.data.token);
    return {
      getAvailableSnapshot: () => available,
      getModel: (provider, id) => models.find(model => model.provider === provider && model.id === id),
      hasConfiguredAuth: provider => available.some(model => model.provider === provider),
      getError: () => process.env.TEST_PI_RUNTIME_ERROR,
    };
  }
}
`,
	);
	await put(join(agentDir, "auth.json"), JSON.stringify({ secret: "private-credential" }));
	const scope = async (patterns: string[], indices = [1, 0]) => {
		await put(
			join(packageDir, "dist/core/model-resolver.js"),
			`
export function resolveModelScopeFromModels(patterns, available) {
  if (JSON.stringify(patterns) !== ${JSON.stringify(JSON.stringify(patterns))}) throw new Error("Patterns changed");
  return {
    scopedModels: ${JSON.stringify(indices)}.map((i, n) => ({ model: available[i], thinkingLevel: patterns[n]?.split(':').at(-1) === 'high' ? 'high' : undefined })),
    diagnostics: [{ message: "private-pattern", pattern: "private-pattern" }],
  };
}
export async function findInitialModel({ scopedModels, isContinuing, defaultProvider, defaultModelId, modelRuntime }) {
  if (scopedModels.length || isContinuing) throw new Error("Wrong lookup path");
  const saved = modelRuntime.getModel(defaultProvider, defaultModelId);
  const available = modelRuntime.getAvailableSnapshot();
  const model = saved && modelRuntime.hasConfiguredAuth(saved.provider)
    ? saved : available.find(model => model.provider === 'alpha' && model.id === 'second') ?? available[0];
  return { model, thinkingLevel: 'minimal', fallbackMessage: 'private-fallback-detail' };
}
`,
		);
	};
	await scope([]);
	return { root, prefix, packageDir, cwd, agentDir, binary, put, scope };
}

async function managedFixture(version: string = RECOMMENDED_PI_VERSION) {
	const f = await fixture(version, true);
	const launcher = join(f.root, "bin", "pi");
	const pointer = join(f.root, "install", "current-version");
	const releaseBin = join(f.prefix, "node_modules", ".bin", "pi");
	await f.put(launcher, await readFile(new URL("../../fixtures/pi/managed-launcher.sh", import.meta.url), "utf8"));
	await chmod(launcher, 0o755);
	await f.put(pointer, `${version}\n`);
	await mkdir(dirname(releaseBin));
	await symlink("../@earendil-works/pi-coding-agent/dist/bundle/cli.js", releaseBin);
	return { ...f, launcher, pointer, releaseBin };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

async function enableThinkingSdk(f: Fixture) {
	const sdk = join(f.packageDir, "node_modules/@earendil-works/pi-ai");
	await f.put(join(sdk, "package.json"), JSON.stringify({ type: "module" }));
	await f.put(join(f.packageDir, "dist/core/defaults.js"), "export const DEFAULT_THINKING_LEVEL = 'medium';");
	await f.put(
		join(sdk, "dist/models.js"),
		`const ordered = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
export const modelsAreEqual = (a, b) => a.provider === b.provider && a.id === b.id;
export const getSupportedThinkingLevels = model => ({ first: ['off', 'low', 'medium'], second: ['low', 'medium', 'high'] })[model.id] ?? ['off'];
export function clampThinkingLevel(model, requested) {
  const levels = getSupportedThinkingLevels(model);
  return levels.find(level => ordered.indexOf(level) >= ordered.indexOf(requested)) ?? levels.at(-1);
}`,
	);
}

function fixtureEnv(f: Fixture, extraEnv: NodeJS.ProcessEnv = {}) {
	return {
		...process.env,
		HOME: f.root,
		USERPROFILE: f.root,
		QUARTERDECK_STATE_HOME: join(f.root, "state"),
		PI_CODING_AGENT_DIR: f.agentDir,
		...extraEnv,
	};
}

async function run(f: Fixture, binary = f.binary, extraEnv: NodeJS.ProcessEnv = {}) {
	const command = await preparePiModelDiscovery(binary, f.cwd);
	expect(command.binary).toBe(process.execPath);
	expect(command.args.slice(0, 2)).toEqual(["--input-type=module", "--eval"]);
	expect(command.args[2]).not.toMatch(/\bimport\s*\(/);
	const { code, stdout, stderr } = await new Promise<{ code: string | number; stdout: string; stderr: string }>(
		(resolve) => {
			const child = execFile(
				command.binary,
				command.args,
				{ cwd: f.cwd, encoding: "utf8", timeout: 5_000, env: fixtureEnv(f, extraEnv) },
				(error, stdout, stderr) => resolve({ code: error?.code ?? 0, stdout, stderr }),
			);
			child.stdin?.end("refresh\n");
		},
	);
	const lines = stdout.trimEnd().split("\n");
	expect(lines).toHaveLength(2);
	expect(lines[0]).toBe('{"ready":true}');
	return { code, stdout: lines[1], stderr };
}

async function snapshot(root: string): Promise<Record<string, string>> {
	const files = await readdir(root, { recursive: true, withFileTypes: true });
	const entries = await Promise.all(
		files
			.filter((file) => file.isFile())
			.map(async (file) => {
				const path = join(file.parentPath, file.name);
				return [path, await readFile(path, "utf8")] as const;
			}),
	);
	return Object.fromEntries(entries);
}

describe("installed Pi metadata discovery", () => {
	it.each(SUPPORTED_PI_VERSIONS)("uses the installed SDK for allowlisted Pi %s", async (version) => {
		const f = await fixture(version);
		expect((await run(f)).code).toBe(0);
	});

	it("reuses one child while rereading project settings, catalog and auth, and flushes on EOF", async () => {
		const f = await fixture();
		await f.scope(["project"], [0]);
		const command = await preparePiModelDiscovery(f.binary, f.cwd);
		const child = spawn(command.binary, command.args, { cwd: f.cwd, env: fixtureEnv(f), stdio: "pipe" });
		const finished = once(child, "close", { signal: AbortSignal.timeout(4_500) });
		// Observe an early subprocess error even if it occurs before the test reaches EOF.
		void finished.catch(() => {});
		const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
		const expectLine = async (expected: object) =>
			expect(await lines.next()).toEqual({
				done: false,
				value: JSON.stringify(expected),
			});
		let stderr = "";
		child.stderr.setEncoding("utf8").on("data", (text: string) => {
			stderr += text;
		});
		const projectSettings = join(f.cwd, ".pi/settings.json");
		const catalog = join(f.agentDir, "models.json");
		try {
			await expectLine({ ready: true });
			child.stdin.write("refresh\n");
			await expectLine({
				models: available.map(({ provider, id }) => ({ provider, id })),
				defaultModel: { provider: "alpha", id: "second" },
			});
			await f.put(projectSettings, "private-invalid-json");
			child.stdin.write("refresh\n");
			await expectLine({ error: "settings" });
			await f.put(projectSettings, '{"enabledModels":["project"]}');
			await f.put(
				catalog,
				JSON.stringify({ models: [{ provider: "alpha", id: "new", requires: "new-auth" }, ...available] }),
			);
			child.stdin.write("refresh\n");
			const first = { provider: "alpha", id: "first" };
			await expectLine({ models: [first], defaultModel: first });
			await f.put(join(f.agentDir, "auth.json"), '{"secret":"private-credential","token":"new-auth"}');
			child.stdin.end("refresh\nrefresh\n");
			const next = { provider: "alpha", id: "new" };
			await expectLine({ models: [next], defaultModel: next });
			await expectLine({ models: [next], defaultModel: next });
			expect(await finished).toEqual([0, null]);
			expect(stderr).toBe("");
		} finally {
			child.kill();
		}
	});

	it("changes installation identity when the same-version package is replaced", async () => {
		const f = await fixture();
		const first = await preparePiModelDiscovery(f.binary, f.cwd);
		expect((await preparePiModelDiscovery(f.binary, f.cwd)).installationKey).toBe(first.installationKey);
		const manifest = join(f.packageDir, "package.json");
		await f.put(manifest, `${await readFile(manifest, "utf8")}\n`);
		expect((await preparePiModelDiscovery(f.binary, f.cwd)).installationKey).not.toBe(first.installationKey);
	});

	it("refuses an unvalidated newer SDK before building a probe", async () => {
		const f = await fixture("999.0.0");
		await expect(preparePiModelDiscovery(f.binary, f.cwd)).rejects.toMatchObject({ reason: "version" });
	});

	it("uses the admitted Node executable without forwarding the CLI or inherited preload flags", async () => {
		const f = await fixture();
		const resolveNode = vi
			.spyOn(quarterdeckCommand, "resolveQuarterdeckCommandParts")
			.mockReturnValue(["admitted-node-wrapper", "must-not-forward-cli"]);
		const command = await preparePiModelDiscovery(f.binary, f.cwd);
		expect(resolveNode).toHaveBeenCalledWith({ execPath: process.execPath, argv: process.argv, execArgv: [] });
		expect(command.binary).toBe("admitted-node-wrapper");
		expect(command.args.slice(0, 2)).toEqual(["--input-type=module", "--eval"]);
		expect(command.args).not.toContain("must-not-forward-cli");
	});

	it("sanitizes native installation admission failures", async () => {
		const f = await fixture();
		vi.spyOn(quarterdeckCommand, "resolveQuarterdeckCommandParts").mockImplementation(() => {
			throw new Error("private installation path");
		});
		await expect(preparePiModelDiscovery(f.binary, f.cwd)).rejects.toMatchObject({ reason: "launch" });
	});
	it("keeps the catalog read-only and usable when the installed SDK has no thinking metadata", async () => {
		const f = await fixture();
		await f.put(
			join(f.agentDir, "settings.json"),
			JSON.stringify({ extensions: ["private-extension"], packages: ["must-not-install"] }),
		);
		await f.put(join(f.cwd, ".pi/settings.json"), JSON.stringify({ extensions: ["must-not-execute"] }));
		const before = await snapshot(f.root);
		const result = await run(f);
		expect(result).toEqual({
			code: 0,
			stdout: JSON.stringify({
				models: available.map(({ provider, id }) => ({ provider, id })),
				defaultModel: { provider: "alpha", id: "second" },
			}),
			stderr: "",
		});
		expect(await snapshot(f.root)).toEqual(before);
	});

	it("uses the selected SDK’s per-model capabilities and isolates missing or invalid metadata", async () => {
		const f = await fixture();
		const moduleName = "node_modules/@earendil-works/pi-ai";
		const sdk = join(f.packageDir, moduleName);
		const taskSdk = join(f.cwd, moduleName);
		const manifest = JSON.stringify({ type: "module", exports: { "./models": { import: "./dist/models.js" } } });
		for (const dir of [sdk, taskSdk]) await f.put(join(dir, "package.json"), manifest);
		await f.put(join(taskSdk, "dist/models.js"), "export const getSupportedThinkingLevels = () => ['max'];");
		await f.put(
			join(sdk, "dist/models.js"),
			`export function getSupportedThinkingLevels(model) {
  if (model.name === "Friendly First" && model.headers.secret === "private-key") return ["low", "xhigh"];
  if (model.name === "Qwen") return ["off", "private-model-detail"];
  throw new Error("private-provider-detail");
}`,
		);
		const result = await run(f);
		expect(result).toEqual({
			code: 0,
			stdout: JSON.stringify({
				models: [
					{ provider: "alpha", id: "first", thinkingLevels: ["low", "xhigh"] },
					{ provider: "alpha", id: "second" },
					{ provider: "local", id: "qwen:7b" },
				],
				defaultModel: { provider: "alpha", id: "second" },
			}),
			stderr: "",
		});
	});

	it.each([
		["alpha", "first", "first", "medium"],
		["local", "qwen:7b", "second", "high"],
	])(
		"uses fresh scoped defaults with saved model %s/%s",
		async (savedProvider, savedId, expectedId, expectedThinking) => {
			const f = await fixture();
			await enableThinkingSdk(f);
			const enabledModels = ["alpha/second:high", "alpha/first:high"];
			await f.scope(enabledModels);
			await f.put(
				join(f.agentDir, "settings.json"),
				JSON.stringify({
					enabledModels,
					defaultProvider: savedProvider,
					defaultModel: savedId,
					defaultThinkingLevel: "low",
					modelThinkingLevels: { "alpha/first": "off" },
				}),
			);
			expect(JSON.parse((await run(f)).stdout)).toEqual({
				models: [
					{
						provider: "alpha",
						id: "second",
						thinkingLevels: ["low", "medium", "high"],
						defaultThinkingLevel: "low",
					},
					{
						provider: "alpha",
						id: "first",
						thinkingLevels: ["off", "low", "medium"],
						defaultThinkingLevel: "off",
					},
				],
				defaultModel: { provider: "alpha", id: expectedId },
				defaultThinkingLevel: expectedThinking,
			});
		},
	);

	it("uses explicit-model thinking rules for an inherited model with no scope suffix", async () => {
		const f = await fixture();
		await enableThinkingSdk(f);
		await f.scope(["alpha/first"], [0]);
		await f.put(
			join(f.agentDir, "settings.json"),
			JSON.stringify({ enabledModels: ["alpha/first"], modelThinkingLevels: { "alpha/first": "off" } }),
		);
		expect(JSON.parse((await run(f)).stdout)).toEqual({
			models: [
				{ provider: "alpha", id: "first", thinkingLevels: ["off", "low", "medium"], defaultThinkingLevel: "off" },
			],
			defaultModel: { provider: "alpha", id: "first" },
			defaultThinkingLevel: "off",
		});
	});

	it("uses native unscoped model fallback, but resolves thinking from the selected model and project settings", async () => {
		const f = await fixture();
		await enableThinkingSdk(f);
		await f.put(
			join(f.agentDir, "models.json"),
			JSON.stringify({ models: [...available, { provider: "locked", id: "unavailable", requires: "missing" }] }),
		);
		await f.put(
			join(f.agentDir, "settings.json"),
			JSON.stringify({ defaultProvider: "locked", defaultModel: "unavailable", defaultThinkingLevel: "low" }),
		);
		await f.put(join(f.cwd, ".pi/settings.json"), JSON.stringify({ defaultThinkingLevel: "max" }));
		expect(JSON.parse((await run(f)).stdout)).toEqual({
			models: [
				{
					provider: "alpha",
					id: "first",
					thinkingLevels: ["off", "low", "medium"],
					defaultThinkingLevel: "medium",
				},
				{
					provider: "alpha",
					id: "second",
					thinkingLevels: ["low", "medium", "high"],
					defaultThinkingLevel: "high",
				},
				{ provider: "local", id: "qwen:7b", thinkingLevels: ["off"], defaultThinkingLevel: "off" },
			],
			defaultModel: { provider: "alpha", id: "second" },
			defaultThinkingLevel: "high",
		});
	});

	it("honors an available saved unscoped model and the Pi SDK built-in thinking default", async () => {
		const f = await fixture();
		await enableThinkingSdk(f);
		await f.put(
			join(f.agentDir, "settings.json"),
			JSON.stringify({ defaultProvider: "alpha", defaultModel: "first" }),
		);
		expect(JSON.parse((await run(f)).stdout)).toMatchObject({
			defaultModel: { provider: "alpha", id: "first" },
			defaultThinkingLevel: "medium",
		});
	});

	it("omits defaults when Pi finds no available model", async () => {
		const f = await fixture();
		await enableThinkingSdk(f);
		await f.put(join(f.agentDir, "models.json"), '{"models":[]}');
		expect(JSON.parse((await run(f)).stdout)).toEqual({ models: [] });
	});

	it("forwards glob, suffix, literal-colon, bracket and fuzzy-name patterns unchanged, preserving native order", async () => {
		const f = await fixture();
		const patterns = ["alpha/second:high", "ALPHA/*:low", "local/qwen:7b", "bracket[1m]", "Friendly", "alpha/second"];
		await f.put(join(f.agentDir, "settings.json"), JSON.stringify({ enabledModels: patterns }));
		await f.scope(patterns);
		const result = await run(f);
		expect(result.code).toBe(0);
		expect(JSON.parse(result.stdout)).toEqual({
			models: [
				{ provider: "alpha", id: "second" },
				{ provider: "alpha", id: "first" },
			],
			defaultModel: { provider: "alpha", id: "second" },
		});
		expect(result.stderr).toBe("");
	});

	it("uses the project override instead of combining model scopes", async () => {
		const f = await fixture();
		await f.put(join(f.agentDir, "settings.json"), JSON.stringify({ enabledModels: ["global"] }));
		await f.put(join(f.cwd, ".pi/settings.json"), JSON.stringify({ enabledModels: ["project"] }));
		await f.scope(["project"], [2]);
		const model = { provider: "local", id: "qwen:7b" };
		expect(JSON.parse((await run(f)).stdout)).toEqual({ models: [model], defaultModel: model });
	});

	it.each([undefined, "", "{}", '{"enabledModels":[]}'])(
		"treats absent or empty scope as unrestricted: %s",
		async (content) => {
			const f = await fixture();
			if (content !== undefined) await f.put(join(f.agentDir, "settings.json"), content);
			const result = await run(f);
			expect(result.code).toBe(0);
			expect(JSON.parse(result.stdout).models).toHaveLength(available.length);
		},
	);

	it("allows an empty project scope to clear the global scope", async () => {
		const f = await fixture();
		await f.put(join(f.agentDir, "settings.json"), '{"enabledModels":["restricted"]}');
		await f.put(join(f.cwd, ".pi/settings.json"), '{"enabledModels":[]}');
		expect(JSON.parse((await run(f)).stdout).models).toHaveLength(available.length);
	});

	it("retains zero matches rather than replacing the scope with every model", async () => {
		const f = await fixture();
		await f.put(join(f.agentDir, "settings.json"), '{"enabledModels":["absent"]}');
		await f.scope(["absent"], []);
		expect(JSON.parse((await run(f)).stdout)).toEqual({
			models: [],
			defaultModel: { provider: "alpha", id: "second" },
		});
	});

	it("restores cached catalogs through a BOM-tolerant read-only store", async () => {
		const f = await fixture();
		await f.put(
			join(f.agentDir, "models-store.json"),
			`\uFEFF${JSON.stringify({ alpha: { models: [available[2]] } })}`,
		);
		const before = await snapshot(f.root);
		const model = { provider: "local", id: "qwen:7b" };
		expect(JSON.parse((await run(f)).stdout)).toEqual({ models: [model], defaultModel: model });
		expect(await snapshot(f.root)).toEqual(before);
	});

	it.each([
		'{"enabledModels":"private-pattern"}',
		'{"enabledModels":[123]}',
		'{"enabledModels":null}',
		"private-invalid-json",
	])("rejects malformed settings without exposing their contents: %s", async (contents) => {
		const f = await fixture();
		await f.put(join(f.agentDir, "settings.json"), contents);
		expect(await run(f)).toEqual({ code: 0, stdout: '{"error":"settings"}', stderr: "" });
	});

	it.each(["TEST_PI_FAIL", "TEST_PI_RUNTIME_ERROR"])("suppresses private native errors: %s", async (key) => {
		const f = await fixture();
		expect(await run(f, f.binary, { [key]: "private-credential" })).toEqual({
			code: 0,
			stdout: '{"error":"catalog"}',
			stderr: "",
		});
	});

	it.skipIf(process.platform === "win32")(
		"resolves the first PATH executable through its symlink, not a second installation",
		async () => {
			const f = await fixture();
			const binDir = join(f.root, "bin");
			await mkdir(binDir);
			await symlink(f.binary, join(binDir, "pi"));
			vi.stubEnv("PATH", `${binDir}${delimiter}${process.env.PATH ?? ""}`);
			const command = await preparePiModelDiscovery("pi", f.cwd);
			expect(command.args[2]).toContain("pi-coding-agent/dist/core/model-runtime.js");
			expect((await run(f, "pi")).code).toBe(0);
		},
	);

	describe.skipIf(process.platform === "win32")("POSIX managed Pi launcher", () => {
		it("loads models from the active release through the PATH launcher symlink", async () => {
			const f = await managedFixture();
			const pathDir = join(f.root, "path bin");
			await mkdir(pathDir);
			await symlink("../bin/pi", join(pathDir, "pi"));
			vi.stubEnv("PATH", `${pathDir}${delimiter}${process.env.PATH ?? ""}`);
			expect(await run(f, "pi")).toEqual({
				code: 0,
				stdout: JSON.stringify({
					models: available.map(({ provider, id }) => ({ provider, id })),
					defaultModel: { provider: "alpha", id: "second" },
				}),
				stderr: "",
			});
		});

		it("changes the helper identity when Pi switches releases", async () => {
			const [firstVersion, nextVersion] = SUPPORTED_PI_VERSIONS;
			const f = await managedFixture(firstVersion);
			const first = await preparePiModelDiscovery(f.launcher, f.cwd);
			const next = await managedFixture(nextVersion);
			await rename(next.prefix, join(f.root, "install", "releases", nextVersion));
			await f.put(f.pointer, `${nextVersion}\n`);
			const second = await preparePiModelDiscovery(f.launcher, f.cwd);
			expect(second.installationKey).not.toBe(first.installationKey);
			expect(second.args[2]).toContain(`/releases/${nextVersion}/node_modules/`);
		});

		it.each(["../1.9.0\n", "..\n", "1.9.0", "\n"])("rejects an invalid release pointer: %j", async (value) => {
			const f = await managedFixture();
			await f.put(f.pointer, value);
			await expect(preparePiModelDiscovery(f.launcher, f.cwd)).rejects.toMatchObject({ reason: "installation" });
		});

		it("rejects a release executable that points at a different package", async () => {
			const f = await managedFixture();
			const other = await fixture();
			await rm(f.releaseBin);
			await symlink(other.binary, f.releaseBin);
			await expect(preparePiModelDiscovery(f.launcher, f.cwd)).rejects.toMatchObject({ reason: "installation" });
		});

		it("rejects a changed launcher even when its size and release layout match", async () => {
			const f = await managedFixture();
			await f.put(f.launcher, (await readFile(f.launcher, "utf8")).replace("readlink", "anything"));
			await expect(preparePiModelDiscovery(f.launcher, f.cwd)).rejects.toMatchObject({ reason: "installation" });
		});

		it("rejects a managed release whose manifest disagrees with the pointer", async () => {
			const [firstVersion, nextVersion] = SUPPORTED_PI_VERSIONS;
			const f = await managedFixture(firstVersion);
			const manifest = join(f.packageDir, "package.json");
			await f.put(
				manifest,
				JSON.stringify({ ...JSON.parse(await readFile(manifest, "utf8")), version: nextVersion }),
			);
			await expect(preparePiModelDiscovery(f.launcher, f.cwd)).rejects.toMatchObject({ reason: "installation" });
		});

		it("rejects a managed release outside the supported version allowlist", async () => {
			const f = await managedFixture("999.0.0");
			await expect(preparePiModelDiscovery(f.launcher, f.cwd)).rejects.toMatchObject({ reason: "version" });
		});
	});

	it("recognizes a standard Windows npm shim without executing it", async () => {
		const f = await fixture();
		const shimPath = join(f.root, "prefix", "pi.cmd");
		await f.put(
			shimPath,
			[
				"@ECHO off",
				"GOTO start",
				":find_dp0",
				"SET dp0=%~dp0",
				"EXIT /b",
				":start",
				"SETLOCAL",
				"CALL :find_dp0",
				"",
				'IF EXIST "%dp0%\\node.exe" (',
				'  SET "_prog=%dp0%\\node.exe"',
				") ELSE (",
				'  SET "_prog=node"',
				"  SET PATHEXT=%PATHEXT:;.JS;=;%",
				")",
				"",
				'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@earendil-works\\pi-coding-agent\\dist\\bundle\\cli.js" %*',
				"",
			].join("\r\n"),
		);
		await chmod(shimPath, 0o755);
		expect((await run(f, shimPath)).code).toBe(0);
		await f.put(shimPath, `${await readFile(shimPath, "utf8")}\r\necho private-wrapper`);
		await expect(preparePiModelDiscovery(shimPath, f.cwd)).rejects.toMatchObject({ reason: "installation" });
	});

	it.each(["name", "version", "bin"])("fails closed on incompatible package %s", async (field) => {
		const f = await fixture();
		const path = join(f.packageDir, "package.json");
		await f.put(
			path,
			JSON.stringify({ ...JSON.parse(await readFile(path, "utf8")), [field]: "private-wrong-value" }),
		);
		await expect(preparePiModelDiscovery(f.binary, f.cwd)).rejects.toMatchObject({
			reason: field === "version" ? "version" : "installation",
		});
	});

	it("rejects standalone executables and arbitrary wrappers without reflecting their paths", async () => {
		const f = await fixture();
		const wrapper = join(f.root, process.platform === "win32" ? "private-wrapper.cmd" : "private-wrapper");
		await f.put(wrapper, "#!/bin/sh\necho private-secret\n");
		await chmod(wrapper, 0o755);
		await expect(preparePiModelDiscovery(wrapper, f.cwd)).rejects.toMatchObject({ reason: "installation" });
	});
});
