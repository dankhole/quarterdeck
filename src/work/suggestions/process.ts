import { spawn } from "node:child_process";
import { statSync } from "node:fs";
import { basename, dirname, extname, join } from "node:path";
import type { WorkAgentSettings } from "../../core/api/work.js";
import { resolveWindowsBinaryPath, resolveWindowsCompatibleCommand } from "../../core/index.js";
import { assertRuntimeProcessLaunchAdmission } from "../../core/runtime-process-launch-admission.js";
import { type ConfirmWorkProcessStopped, createWorkProcessStop } from "./process-stop.js";

const MAX_OUTPUT_BYTES = 1_048_576;
const INHERITED_ENV_KEYS = new Set([
	"PATH",
	"PATHEXT",
	"HOME",
	"USER",
	"USERNAME",
	"TERM",
	"COLORTERM",
	"HTTP_PROXY",
	"HTTPS_PROXY",
	"ALL_PROXY",
	"NO_PROXY",
	"USERPROFILE",
	"HOMEDRIVE",
	"HOMEPATH",
	"SYSTEMROOT",
	"WINDIR",
	"COMSPEC",
	"TEMP",
	"TMP",
	"TMPDIR",
	"LOCALAPPDATA",
	"APPDATA",
	"LANG",
	"LC_ALL",
	"LC_ADDRESS",
	"LC_COLLATE",
	"LC_CTYPE",
	"LC_IDENTIFICATION",
	"LC_MEASUREMENT",
	"LC_MESSAGES",
	"LC_MONETARY",
	"LC_NAME",
	"LC_NUMERIC",
	"LC_PAPER",
	"LC_TELEPHONE",
	"LC_TIME",
]);

export type WorkChildKind = WorkAgentSettings["agentId"] | "git";
const PROVIDER_ENV_KEYS: Record<WorkChildKind, ReadonlySet<string>> = {
	claude: new Set([
		"CLAUDE_CONFIG_DIR",
		"CLAUDE_CODE_OAUTH_TOKEN",
		"ANTHROPIC_API_KEY",
		"ANTHROPIC_AUTH_TOKEN",
		"ANTHROPIC_BASE_URL",
	]),
	codex: new Set(["CODEX_HOME", "OPENAI_API_KEY", "OPENAI_BASE_URL"]),
	pi: new Set([
		"PI_CODING_AGENT_DIR",
		"ANTHROPIC_API_KEY",
		"ANTHROPIC_AUTH_TOKEN",
		"ANTHROPIC_OAUTH_TOKEN",
		"OPENAI_API_KEY",
	]),
	git: new Set(["SSH_AUTH_SOCK"]),
};

/** Only standard process settings and the chosen provider’s explicit login/configuration keys. */
export function workChildEnv(kind: WorkChildKind, source = process.env): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {};
	for (const [key, value] of Object.entries(source)) {
		const upper = key.toUpperCase();
		if (INHERITED_ENV_KEYS.has(upper) || PROVIDER_ENV_KEYS[kind].has(upper)) {
			env[key] = value;
		}
	}
	return env;
}

export interface WorkProcessRequest {
	binary: string;
	args: string[];
	cwd: string;
	env: NodeJS.ProcessEnv;
	stdin?: string;
	signal: AbortSignal;
	timeoutMs: number;
}

export type WorkProcessResult =
	| { kind: "exited"; stdout: string; stderr: string; code: number | null }
	| { kind: "timeout" | "cancelled" | "output_limit" | "launch_failed" }
	| { kind: "cleanup_unconfirmed"; retryCleanup: ConfirmWorkProcessStopped };

export type RunWorkProcess = (request: WorkProcessRequest) => Promise<WorkProcessResult>;

function resolveWorkCommand({ binary, args, env }: WorkProcessRequest) {
	if (process.platform === "win32" && basename(binary, extname(binary)).toLowerCase() === "codex") {
		const resolved = resolveWindowsBinaryPath(binary, env);
		if (resolved?.extension === ".cmd" || resolved?.extension === ".ps1") {
			const shimDir = dirname(resolved.path);
			const parentDir = dirname(shimDir);
			const modulesDir =
				basename(shimDir).toLowerCase() === ".bin" && basename(parentDir).toLowerCase() === "node_modules"
					? parentDir
					: join(shimDir, "node_modules");
			const entry = join(modulesDir, "@openai", "codex", "bin", "codex.js");
			// The PowerShell npm shim can split config strings and rejects the standalone stdin `-`.
			if (statSync(entry, { throwIfNoEntry: false })?.isFile()) {
				return { binary: process.execPath, args: [entry, ...args] };
			}
		}
	}
	return resolveWindowsCompatibleCommand(binary, args, process.platform, env);
}

/** Bounded, direct spawn. Prompts are sent through stdin, never args, logs, or the environment. */
export function createWorkProcessRunner(
	createStop: typeof createWorkProcessStop = createWorkProcessStop,
): RunWorkProcess {
	return async (request) => {
		if (request.signal.aborted) return { kind: "cancelled" };
		if (request.timeoutMs <= 0) return { kind: "timeout" };
		try {
			const command = resolveWorkCommand(request);
			assertRuntimeProcessLaunchAdmission();
			const child = spawn(command.binary, command.args, {
				cwd: request.cwd,
				env: request.env,
				detached: process.platform !== "win32",
				windowsHide: true,
				windowsVerbatimArguments: "commandLine" in command && command.commandLine !== undefined,
				stdio: ["pipe", "pipe", "pipe"],
			});
			return await new Promise<WorkProcessResult>((resolve) => {
				const stdout: Buffer[] = [];
				const stderr: Buffer[] = [];
				let bytes = 0;
				let settled = false;
				let stopping = false;
				const finish = (result: WorkProcessResult): void => {
					if (settled) return;
					settled = true;
					clearTimeout(timer);
					request.signal.removeEventListener("abort", cancel);
					resolve(result);
				};
				const stop = (kind: "timeout" | "cancelled" | "output_limit"): void => {
					if (settled || stopping) return;
					stopping = true;
					stdout.length = 0;
					stderr.length = 0;
					child.stdin.destroy();
					const pid = child.pid;
					if (!pid) {
						finish({ kind });
						return;
					}
					const retryCleanup = createStop(pid, () => child.exitCode !== null || child.signalCode !== null);
					void retryCleanup()
						.catch(() => false)
						.then((confirmed) => {
							child.stdout.destroy();
							child.stderr.destroy();
							child.unref();
							finish(confirmed ? { kind } : { kind: "cleanup_unconfirmed", retryCleanup });
						});
				};
				const cancel = () => stop("cancelled");
				const timer = setTimeout(() => stop("timeout"), request.timeoutMs);
				const capture = (chunks: Buffer[]) => (chunk: Buffer) => {
					if (stopping || settled) return;
					bytes += chunk.byteLength;
					if (bytes > MAX_OUTPUT_BYTES) stop("output_limit");
					else chunks.push(chunk);
				};
				child.stdout.on("data", capture(stdout));
				child.stderr.on("data", capture(stderr));
				child.once("error", () => {
					if (!stopping) finish({ kind: "launch_failed" });
				});
				child.once("close", (code) => {
					if (!stopping)
						finish({
							kind: "exited",
							code,
							stdout: Buffer.concat(stdout).toString("utf8"),
							stderr: Buffer.concat(stderr).toString("utf8"),
						});
				});
				child.stdin.on("error", () => undefined);
				request.signal.addEventListener("abort", cancel, { once: true });
				if (request.signal.aborted) cancel();
				else child.stdin.end(request.stdin);
			});
		} catch {
			return { kind: "launch_failed" };
		}
	};
}

export const runWorkProcess = createWorkProcessRunner();
