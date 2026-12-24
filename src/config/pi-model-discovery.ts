import { hash } from "node:crypto";
import { constants } from "node:fs";
import { access, readFile, realpath, stat } from "node:fs/promises";
import { basename, delimiter, dirname, extname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";

import { isSupportedPiVersion } from "../core/agent-catalog.js";
import { PI_THINKING_LEVELS } from "../core/api/pi-models.js";
import { resolveWindowsBinaryPath } from "../core/command-discovery.js";
import { resolveQuarterdeckCommandParts } from "../core/quarterdeck-command.js";
import { PiModelDiscoveryError } from "./pi-model-discovery-error.js";
import type { PiModelDiscoveryCommand } from "./pi-model-discovery-worker.js";

const PACKAGE_NAME = "@earendil-works/pi-coding-agent";
const CLI_ENTRY = "dist/bundle/cli.js";
const packageSchema = z.object({
	name: z.literal(PACKAGE_NAME),
	version: z.string(),
	bin: z.object({ pi: z.literal(CLI_ENTRY) }),
});

async function resolveBinary(binary: string): Promise<string> {
	if (process.platform === "win32") {
		const selected = resolveWindowsBinaryPath(binary);
		if (!selected) throw new PiModelDiscoveryError("missing");
		return selected.path;
	}
	const candidates = binary.includes("/")
		? [resolve(binary)]
		: (process.env.PATH ?? "")
				.split(delimiter)
				.filter(Boolean)
				.map((entry) => resolve(entry, binary));
	for (const candidate of candidates) {
		try {
			await access(candidate, constants.X_OK);
			if ((await stat(candidate)).isFile()) return candidate;
		} catch {
			// Match direct PATH lookup, never shell aliases or fallback shell discovery.
		}
	}
	throw new PiModelDiscoveryError("missing");
}

/** Recognize npm's Node .cmd shim as data; never evaluate it or accept arbitrary target paths. */
function npmCommandShim(target: string): string {
	return [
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
		`endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\${target}" %*`,
		"",
	].join("\n");
}

// Recognize the POSIX launcher emitted by https://pi.dev/install.sh without running a shell.
// The upstream template is pinned in test/fixtures/pi/managed-launcher.sh.
async function resolveManagedLauncher(launcher: string): Promise<{ entry: string; version: string }> {
	const signature = "da0c6a49fe94aadc9765cc7afc6ba6b17e553eed0247d0385c160bc188f5cfbb";
	if ((await stat(launcher)).size !== 1467 || hash("sha256", await readFile(launcher)) !== signature) {
		throw new PiModelDiscoveryError("installation");
	}
	const installDir = resolve(dirname(launcher), "../install");
	const pointer = join(installDir, "current-version");
	const pointerStat = await stat(pointer);
	if (!pointerStat.isFile() || pointerStat.size > 1024) throw new PiModelDiscoveryError("installation");
	const version = /^([\w.+-]+)\n/.exec(await readFile(pointer, "utf8"))?.[1];
	if (!version || version === "." || version === "..") throw new PiModelDiscoveryError("installation");
	const modules = join(installDir, "releases", version, "node_modules");
	const bin = join(modules, ".bin", "pi");
	await access(bin, constants.X_OK);
	const entry = await realpath(bin);
	if (entry !== join(modules, PACKAGE_NAME, CLI_ENTRY) || !(await stat(entry)).isFile()) {
		throw new PiModelDiscoveryError("installation");
	}
	return { entry, version };
}

async function resolveInstalledPackage(binary: string): Promise<{ packageDir: string; installationKey: string }> {
	const selected = await resolveBinary(binary);
	let entry = await realpath(selected);
	let managedVersion: string | undefined;
	if (process.platform !== "win32" && basename(entry) === "pi") {
		({ entry, version: managedVersion } = await resolveManagedLauncher(entry));
	} else if (extname(entry).toLowerCase() === ".cmd") {
		const shim = (await readFile(entry, "utf8")).replaceAll("\r\n", "\n");
		const targets = [
			"node_modules\\@earendil-works\\pi-coding-agent\\dist\\bundle\\cli.js",
			"..\\@earendil-works\\pi-coding-agent\\dist\\bundle\\cli.js",
		];
		const target = targets.find((candidate) => shim === npmCommandShim(candidate));
		if (!target) throw new PiModelDiscoveryError("installation");
		entry = await realpath(resolve(dirname(entry), ...target.split("\\")));
	}
	const packageDir = resolve(dirname(entry), "../..");
	const manifest = join(packageDir, "package.json");
	const pkg = packageSchema.parse(JSON.parse(await readFile(manifest, "utf8")));
	if (!isSupportedPiVersion(pkg.version)) throw new PiModelDiscoveryError("version");
	if ((managedVersion && managedVersion !== pkg.version) || entry !== (await realpath(join(packageDir, CLI_ENTRY)))) {
		throw new PiModelDiscoveryError("installation");
	}
	const fingerprints = await Promise.all(
		[manifest, entry].map(async (path) => {
			const { dev, ino, size, mtimeNs, ctimeNs } = await stat(path, { bigint: true });
			return [dev, ino, size, mtimeNs, ctimeNs].map(String);
		}),
	);
	return { packageDir, installationKey: JSON.stringify([packageDir, pkg.version, fingerprints]) };
}

/** Build the offline probe for a package already verified by the caller (including candidate smoke tests). */
export function buildPiModelDiscoverySource(packageDir: string, cwd: string): string {
	const moduleUrl = (relative: string): string =>
		JSON.stringify(pathToFileURL(join(packageDir, "dist", relative)).href);
	const modelRuntimeUrl = moduleUrl("core/model-runtime.js");
	return `import { readFile } from "node:fs/promises";
import { createRequire, findPackageJSON } from "node:module";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { CONFIG_DIR_NAME, getAgentDir } from ${moduleUrl("config.js")};
import { SettingsManager } from ${moduleUrl("core/settings-manager.js")};
import { ReadOnlyAuthStorage } from ${moduleUrl("core/auth-storage.js")};
import { ModelRuntime } from ${modelRuntimeUrl};
import * as modelResolver from ${moduleUrl("core/model-resolver.js")};

// No CLI main, session, resource loader, extensions, or credential resolution requests.
process.env.PI_OFFLINE = "1";
const knownThinkingLevels = new Set(${JSON.stringify(PI_THINKING_LEVELS)});
const requireSdk = createRequire(${modelRuntimeUrl});
function optionalMetadata(read) {
 try { return read(); } catch {
  // Missing SDK metadata or private native errors must not hide usable catalog rows.
 }
}
const ai = optionalMetadata(() => {
 // Resolve from Pi’s model runtime, not the checkout or task directory. Pi AI exports
 // this synchronous ESM module as ./models with an import-only condition.
 const packageJson = findPackageJSON("@earendil-works/pi-ai", ${modelRuntimeUrl});
 if (packageJson) return requireSdk(join(dirname(packageJson), "dist/models.js"));
});
const nativeDefaultThinking = optionalMetadata(() => requireSdk(${JSON.stringify(join(packageDir, "dist/core/defaults.js"))}).DEFAULT_THINKING_LEVEL);
function modelIdentity({ provider, id }) {
 return { provider, id };
}
function inheritedThinkingLevel(settings, model, scopeThinkingLevel) {
 return optionalMetadata(() => {
  // CLI scope suffix (inherited model only), then Pi SDK's per-model, global and built-in defaults.
  const perModel = () => settings.getModelThinkingLevel(model.provider, model.id) || undefined;
  const requested = scopeThinkingLevel ?? perModel() ?? settings.getDefaultThinkingLevel() ?? nativeDefaultThinking;
  if (requested === undefined) return undefined;
  const clamped = ai?.clampThinkingLevel?.(model, requested);
  if (knownThinkingLevels.has(clamped)) return clamped;
 });
}
function catalogModel(model, settings) {
 const thinkingLevels = optionalMetadata(() => {
  const levels = ai?.getSupportedThinkingLevels?.(model);
  if (Array.isArray(levels) && levels.length <= knownThinkingLevels.size && levels.every(level => knownThinkingLevels.has(level))) {
   return levels;
  }
 });
 return { ...modelIdentity(model), thinkingLevels, defaultThinkingLevel: inheritedThinkingLevel(settings, model) };
}
async function inheritedDefaults(settings, modelRuntime, scopedModels) {
 try {
  const defaultProvider = settings.getDefaultProvider();
  const defaultModelId = settings.getDefaultModel();
  let model, scopeThinkingLevel;
  if (scopedModels.length > 0) {
   // Pi main keeps a saved model in scope ahead of the first entry. The SDK alone
   // would pick the first scoped entry, so only use its resolver for the unscoped path.
   const savedModel = defaultProvider && defaultModelId ? modelRuntime.getModel(defaultProvider, defaultModelId) : undefined;
   const savedInScope = savedModel && scopedModels.find(entry => ai.modelsAreEqual(entry.model, savedModel));
   ({ model, thinkingLevel: scopeThinkingLevel } = savedInScope ?? scopedModels[0]);
  } else {
   const selection = await modelResolver.findInitialModel?.({ scopedModels, isContinuing: false, defaultProvider, defaultModelId, modelRuntime });
   // createAgentSession uses the resolver's model but resolves thinking separately.
   model = selection?.model;
  }
  if (model) return {
   defaultModel: modelIdentity(model),
   defaultThinkingLevel: inheritedThinkingLevel(settings, model, scopeThinkingLevel),
  };
 } catch {
  // No claim about defaults when the installed SDK cannot resolve them safely.
 }
}
async function discover() {
 const signal = AbortSignal.timeout(4_000);
 let failure = "settings";
 try {
  const agentDir = getAgentDir();
  const readOptional = async (path) => {
    try { return await readFile(path, { encoding: "utf8", signal }); }
    catch (error) { if (error.code === "ENOENT") return undefined; throw error; }
  };
  const [global, project] = await Promise.all([
    readOptional(join(agentDir, "settings.json")),
    readOptional(join(${JSON.stringify(cwd)}, CONFIG_DIR_NAME, "settings.json")),
  ]);
  const readonly = () => { throw new Error("Read-only discovery"); };
  const settings = SettingsManager.fromStorage({
    withLock(scope, callback) {
      if (callback(scope === "global" ? global : project) !== undefined) readonly();
    },
  });
  if (settings.drainErrors().length) readonly();
  const patterns = settings.getEnabledModels();
  if (patterns !== undefined && (!Array.isArray(patterns) || patterns.some(p => typeof p !== "string"))) readonly();
  failure = "catalog";
  const cached = await readOptional(join(agentDir, "models-store.json"));
  const cache = cached ? JSON.parse(cached.replace(/^\\uFEFF/, "")) : {};
  if (!cache || typeof cache !== "object" || Array.isArray(cache)) readonly();
  const runtime = await ModelRuntime.create({
    credentials: new ReadOnlyAuthStorage(join(agentDir, "auth.json")),
    modelsPath: join(agentDir, "models.json"),
    modelsStore: {
      async read(providerId) { signal.throwIfAborted(); return Object.hasOwn(cache, providerId) ? cache[providerId] : undefined; },
      async write() { readonly(); },
      async delete() { readonly(); },
    },
    allowModelNetwork: false,
    signal,
  });
  const available = runtime.getAvailableSnapshot();
  if (runtime.getError()) readonly();
  const scopedModels = patterns?.length ? modelResolver.resolveModelScopeFromModels(patterns, available).scopedModels : [];
  const models = patterns?.length ? scopedModels.map(entry => entry.model) : available;
  const defaults = await inheritedDefaults(settings, runtime, scopedModels);
  signal.throwIfAborted();
  return { models: models.map(model => catalogModel(model, settings)), ...defaults };
 } catch {
  // Native errors can contain private settings, endpoints, or credentials. Emit none of them.
  return { error: signal.aborted ? "timeout" : failure };
 }
}

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity, terminal: false });
const write = (value) => new Promise((resolve, reject) => {
  process.stdout.write(JSON.stringify(value) + "\\n", error => error ? reject(error) : resolve());
});
// Subscribe before yielding to stdout, so early stdin and EOF cannot be lost.
const requests = lines[Symbol.asyncIterator]();
await write({ ready: true });
for await (const request of requests) {
  if (request === "refresh") await write(await discover());
}
`;
}

/** Prepare metadata-only discovery from the exact selected npm Pi installation, never another SDK copy. */
export async function preparePiModelDiscovery(binary: string, cwd: string): Promise<PiModelDiscoveryCommand> {
	let installation: Awaited<ReturnType<typeof resolveInstalledPackage>>;
	try {
		installation = await resolveInstalledPackage(binary);
	} catch (error) {
		if (error instanceof PiModelDiscoveryError) throw error;
		throw new PiModelDiscoveryError("installation");
	}
	try {
		// Retain native desktop admission, but neither the CLI entrypoint nor inherited --import/--require flags.
		const [node] = resolveQuarterdeckCommandParts({
			execPath: process.execPath,
			argv: process.argv,
			execArgv: [],
		});
		if (!node) throw new PiModelDiscoveryError("launch");
		return {
			binary: node,
			args: ["--input-type=module", "--eval", buildPiModelDiscoverySource(installation.packageDir, cwd)],
			installationKey: installation.installationKey,
		};
	} catch {
		throw new PiModelDiscoveryError("launch");
	}
}
