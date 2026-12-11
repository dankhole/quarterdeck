import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { access, lstat, realpath, stat } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import { delimiter, dirname, isAbsolute, join, parse, resolve } from "node:path";
import { resolveWindowsCompatibleCommand } from "../core/windows-cmd-launch";
import type { SpawnCodexAppServerTransportOptions } from "../execution/codex-app-server-client";
import type { NativeTaskSessionProfileEnvironment } from "../terminal/session-manager-types";

export interface CodexAccountQuotaLaunchContext {
	readonly environment: Readonly<NodeJS.ProcessEnv>;
}

export interface CodexAccountQuotaInput {
	binary: string;
	cwd: string;
	profileEnvironment: NativeTaskSessionProfileEnvironment;
	launchContext: CodexAccountQuotaLaunchContext;
}

const windows = process.platform === "win32";
const helperEnvironmentKeys = new Set([
	"PATH",
	"PATHEXT",
	"SYSTEMROOT",
	"WINDIR",
	"COMSPEC",
	"USERPROFILE",
	"APPDATA",
	"LOCALAPPDATA",
	"TEMP",
	"TMP",
	"TMPDIR",
	"XDG_CONFIG_HOME",
	"XDG_DATA_HOME",
	"XDG_RUNTIME_DIR",
	"DBUS_SESSION_BUS_ADDRESS",
]);
const authOrExecutionOverride =
	/^(?:CODEX_|OPENAI_|AZURE_OPENAI_|CHATGPT_|OTEL_|DYLD_|LD_|NODE_OPTIONS$|NODE_PATH$|BASH_ENV$|ENV$|(?:HTTPS?|ALL|NO)_PROXY$|SSL_CERT_|SSLKEYLOGFILE$|CURL_CA_BUNDLE$)/iu;

/** Capture only noncredential launch inputs. Unknown CLI arguments are not replayed or interpreted. */
export function captureCodexAccountQuotaLaunchContext(
	baseArgs: readonly string[],
	environment: NodeJS.ProcessEnv,
): CodexAccountQuotaLaunchContext | undefined {
	if (baseArgs.length > 0) return undefined;
	const safe: NodeJS.ProcessEnv = {};
	for (const [key, value] of Object.entries(environment)) {
		const normalized = windows ? key.toUpperCase() : key;
		if (value !== undefined && normalized !== "CODEX_HOME" && authOrExecutionOverride.test(key)) return undefined;
		if (helperEnvironmentKeys.has(normalized) && value !== undefined) safe[normalized] = value;
	}
	return Object.freeze({ environment: Object.freeze(safe) });
}

// Use the installed CLI's profile, but never supply project cwd to the subprocess or start a thread.
const readonlyArgs = [
	"app-server",
	"--listen",
	"stdio://",
	...[
		"analytics.enabled=false",
		"feedback.enabled=false",
		"check_for_update_on_startup=false",
		"otel.exporter='none'",
		"otel.metrics_exporter='none'",
		"otel.trace_exporter='none'",
		"otel.log_user_prompt=false",
	].flatMap((config) => ["-c", config]),
];
const MAX_ANCESTORS = 32;
const MAX_PATH_ENTRIES = 64;

async function optionalStat(path: string, link = false) {
	try {
		return await (link ? lstat : stat)(path, { bigint: true });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
}

async function hasUnverifiedProjectConfiguration(cwd: string, profile: string, signal: AbortSignal): Promise<boolean> {
	for (let index = 0; index < MAX_ANCESTORS; index += 1) {
		signal.throwIfAborted();
		// Don't load or interpret project-owned config to decide whether it's safe.
		const codexDir = join(cwd, ".codex");
		if ((await optionalStat(join(codexDir, "config.toml"), true)) && (await realpath(codexDir)) !== profile)
			return true;
		const parent = dirname(cwd);
		if (parent === cwd) return false;
		cwd = parent;
	}
	return true;
}

async function resolveCommand(binary: string, env: NodeJS.ProcessEnv, signal: AbortSignal) {
	if (!binary || (!isAbsolute(binary) && /[\\/]/u.test(binary))) return null;
	const path = env.PATH?.split(delimiter).map((entry) => (windows ? entry.replace(/^"(.*)"$/u, "$1") : entry));
	// Empty/relative PATH entries could execute a project file or choose a different binary in neutral cwd.
	if (!path?.length || path.length > MAX_PATH_ENTRIES || path.some((entry) => !isAbsolute(entry))) return null;
	if (windows) {
		const launch = resolveWindowsCompatibleCommand(binary, [...readonlyArgs], process.platform, env);
		return launch.commandLine
			? { binary: launch.binary, args: [launch.commandLine], windowsVerbatimArguments: true }
			: { binary: launch.binary, args: launch.args };
	}
	for (const candidate of isAbsolute(binary) ? [binary] : path.map((entry) => join(entry, binary))) {
		signal.throwIfAborted();
		const info = await optionalStat(candidate);
		if (!info?.isFile()) continue;
		try {
			await access(candidate, constants.X_OK);
			return { binary: candidate, args: [...readonlyArgs] };
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EACCES") throw error;
		}
	}
	return null;
}

export interface PreparedCodexQuotaLaunch {
	profile: string;
	signature: string;
	transport: SpawnCodexAppServerTransportOptions;
}

export async function prepareCodexQuotaLaunch(
	input: CodexAccountQuotaInput,
	signal: AbortSignal,
): Promise<PreparedCodexQuotaLaunch | null> {
	if (!input.launchContext || !isAbsolute(input.cwd)) return null;
	const launchCwd = await realpath(input.cwd);
	const env = { ...input.launchContext.environment };
	const { CODEX_HOME: codexHome, HOME: home } = input.profileEnvironment;
	if (home === "" || codexHome === "") return null;
	const nativeHome = home === undefined || windows ? userInfo().homedir : null;
	const effectiveHome = home === undefined ? nativeHome : resolve(launchCwd, home);
	if (!effectiveHome || !isAbsolute(effectiveHome)) return null;
	if (windows && codexHome === undefined && nativeHome !== effectiveHome) return null;
	if (home !== undefined) env.HOME = effectiveHome;
	const profile = await realpath(
		codexHome === undefined ? join(effectiveHome, ".codex") : resolve(launchCwd, codexHome),
	);
	if (!(await stat(profile)).isDirectory()) return null;
	const neutralCwd = parse(tmpdir()).root;
	// If the user profile is also this directory's .codex, its config is a user layer, not an alternate workspace layer.
	for (const cwd of new Set([input.cwd, launchCwd, neutralCwd])) {
		if (await hasUnverifiedProjectConfiguration(cwd, profile, signal)) return null;
	}
	const command = await resolveCommand(input.binary, env, signal);
	if (!command) return null;
	env.CODEX_HOME = profile;
	const signature = createHash("sha256")
		.update(JSON.stringify([command, Object.entries(env).sort()]))
		.digest("hex");
	return {
		profile,
		signature,
		transport: { ...command, cwd: neutralCwd, env, maxMessageBytes: 256 * 1024, maxStdoutBytes: 512 * 1024 },
	};
}

/** File metadata only; never read the credential store or persist this observation. */
export async function readCodexQuotaProfileRevision(
	profile: string,
): Promise<{ auth: string | null; config: string | null }> {
	const identity = async (file: string) => {
		const info = await optionalStat(join(profile, file));
		if (!info) return null;
		if (!info.isFile()) throw new Error("Unsupported Codex profile file type.");
		return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(":");
	};
	const [auth, config] = await Promise.all([identity("auth.json"), identity("config.toml")]);
	return { auth, config };
}
