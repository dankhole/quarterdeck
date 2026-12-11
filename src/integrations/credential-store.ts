import { type SpawnOptionsWithStdioTuple, spawn } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import { type KillProcessTree, terminateProcessTree } from "../core/process-termination.js";
import { assertRuntimeProcessLaunchAdmission } from "../core/runtime-process-launch-admission.js";
import { getWindowsEnvironmentValue } from "../core/windows-system-paths.js";
import type {
	IntegrationCredentialKey,
	IntegrationCredentialOperationOptions,
	IntegrationCredentialReadResult,
	IntegrationCredentialStore,
	IntegrationCredentialWriteResult,
} from "./contracts.js";
import { createMacOSCredentialBackend } from "./credential-store-macos.js";
import { createWindowsCredentialBackend } from "./credential-store-windows.js";
import { isIntegrationHostKey } from "./host-normalization.js";

export const INTEGRATION_CREDENTIAL_RESOURCE = "Quarterdeck Integrations";
const COMMAND_TIMEOUT_MS = 5_000;
const MAX_COMMAND_OUTPUT_LENGTH = 8_192;
const unavailable = { status: "unavailable", reason: "Credential store unavailable." } as const;
const invalidCredential = { status: "unavailable", reason: "Invalid integration credential." } as const;

export interface IntegrationCredentialBackend {
	read(account: string, options?: IntegrationCredentialOperationOptions): Promise<IntegrationCredentialReadResult>;
	write(
		account: string,
		secret: string,
		options?: IntegrationCredentialOperationOptions,
	): Promise<IntegrationCredentialWriteResult>;
	delete(account: string, options?: IntegrationCredentialOperationOptions): Promise<IntegrationCredentialWriteResult>;
}

export interface AbortableIntegrationCredentialStore extends IntegrationCredentialStore {
	read(
		key: IntegrationCredentialKey,
		options?: IntegrationCredentialOperationOptions,
	): Promise<IntegrationCredentialReadResult>;
	write(
		key: IntegrationCredentialKey,
		secret: string,
		options?: IntegrationCredentialOperationOptions,
	): Promise<IntegrationCredentialWriteResult>;
	delete(
		key: IntegrationCredentialKey,
		options?: IntegrationCredentialOperationOptions,
	): Promise<IntegrationCredentialWriteResult>;
}

export const CREDENTIAL_OPERATION_ABORTED = { status: "unavailable", reason: "aborted" } as const;

export async function waitForCredentialOperation<T>(
	pending: Promise<T>,
	signal: AbortSignal | undefined,
	aborted: T,
): Promise<T> {
	if (!signal) return await pending;
	let cancel: () => void = () => {};
	const cancellation = new Promise<T>((resolve) => {
		cancel = () => resolve(aborted);
		if (signal.aborted) cancel();
		else signal.addEventListener("abort", cancel, { once: true });
	});
	try {
		return await Promise.race([cancellation, pending]);
	} finally {
		signal.removeEventListener("abort", cancel);
	}
}

export type IntegrationCommandSpawner = (
	executable: string,
	args: readonly string[],
	options: SpawnOptionsWithStdioTuple<"pipe", "pipe", "ignore">,
) => {
	pid?: number;
	stdin: Writable;
	stdout: Readable;
	on(event: "error", listener: (error: Error) => void): unknown;
	once(event: "close", listener: (exitCode: number | null) => void): unknown;
	kill(signal: NodeJS.Signals): boolean;
};

export type IntegrationCommandRunner = (command: {
	executable: string;
	args: readonly string[];
	input?: string;
	readStdout?: boolean;
	timeoutMs?: number;
	/** Keep the mutation queue occupied until a killed writer/deleter stops. */
	waitForTermination?: boolean;
	signal?: AbortSignal;
	env: NodeJS.ProcessEnv;
}) => Promise<{ exitCode: number; stdout: string } | null>;

/** Use an allowlist, not the inherited environment (which can contain tokens and shell hooks). */
export function integrationCommandEnvironment(
	env: NodeJS.ProcessEnv,
	platform: NodeJS.Platform,
	additionalKeys: readonly string[] = [],
): NodeJS.ProcessEnv {
	const keys =
		platform === "win32"
			? ["SystemRoot", "WINDIR", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "TEMP", "TMP"]
			: ["HOME", "TMPDIR"];
	const result: NodeJS.ProcessEnv = {};
	for (const key of [...keys, ...additionalKeys]) {
		const value = platform === "win32" ? getWindowsEnvironmentValue(env, key) : env[key];
		if (value !== undefined) result[key] = value;
	}
	return result;
}

export function isIsolatedIntegrationRuntime(env: NodeJS.ProcessEnv): boolean {
	return (
		env.NODE_ENV === "test" ||
		env.VITEST === "true" ||
		env.QUARTERDECK_AGENT_LAB === "1" ||
		Boolean(env.QUARTERDECK_DESKTOP_LAB_CONFIG)
	);
}

/** Direct launches only. Never forward the child error or capture stderr. */
export function createIntegrationCommandRunner(
	spawnCommand: IntegrationCommandSpawner = spawn,
	{
		platform = process.platform,
		killProcessTree = terminateProcessTree,
	}: { platform?: NodeJS.Platform; killProcessTree?: KillProcessTree } = {},
): IntegrationCommandRunner {
	return ({ executable, args, env, input, readStdout, timeoutMs = COMMAND_TIMEOUT_MS, waitForTermination, signal }) =>
		new Promise((resolve) => {
			try {
				if (signal?.aborted) {
					resolve(null);
					return;
				}
				assertRuntimeProcessLaunchAdmission();
				const child = spawnCommand(executable, args, {
					env,
					detached: platform !== "win32",
					shell: false,
					stdio: ["pipe", "pipe", "ignore"],
					windowsHide: true,
				});
				let stdout = "";
				let settled = false;
				let terminating = false;
				const finish = (result: { exitCode: number; stdout: string } | null) => {
					if (settled) return;
					settled = true;
					clearTimeout(timer);
					signal?.removeEventListener("abort", abort);
					stdout = "";
					resolve(result);
				};
				const abort = () => {
					if (settled || terminating) return;
					terminating = true;
					if (!waitForTermination) finish(null);
					const killRoot = () => {
						try {
							child.kill("SIGKILL");
						} catch {
							/* A concurrent exit can win the kill race. */
						}
					};
					const terminated = (error?: Error) => {
						if (error) killRoot();
						finish(null);
					};
					try {
						if (child.pid) killProcessTree(child.pid, "SIGKILL", terminated);
						else terminated(new Error("Child has no PID."));
					} catch {
						killRoot();
						finish(null);
					}
					child.stdin.destroy();
					child.stdout.destroy();
				};
				const timer = setTimeout(abort, timeoutMs);
				child.on("error", abort);
				child.once("close", (exitCode) => {
					if (!terminating) finish(typeof exitCode === "number" ? { exitCode, stdout } : null);
				});
				child.stdin.on("error", abort);
				child.stdout.on("error", abort);
				child.stdout.setEncoding("utf8");
				child.stdout.on("data", (chunk: string) => {
					if (settled || terminating || !readStdout) return;
					if (stdout.length + chunk.length > MAX_COMMAND_OUTPUT_LENGTH) abort();
					else stdout += chunk;
				});
				signal?.addEventListener("abort", abort, { once: true });
				if (signal?.aborted) abort();
				else child.stdin.end(input);
			} catch {
				resolve(null);
			}
		});
}

export function isIntegrationToken(value: string): boolean {
	return value.length > 0 && value.length <= 4_096 && !/[^\x21-\x7e]/.test(value);
}

function credentialAccount(key: IntegrationCredentialKey): string | null {
	if (!/^[a-z0-9._-]+$/i.test(key.projectId) || !isIntegrationHostKey(key.host)) return null;
	return `${key.projectId}:${key.target}:${key.host.toLowerCase()}`;
}

function bindCredentialBackend(backend: IntegrationCredentialBackend): AbortableIntegrationCredentialStore {
	return {
		available: true,
		async read(key, options) {
			if (options?.signal?.aborted) return CREDENTIAL_OPERATION_ABORTED;
			const account = credentialAccount(key);
			if (!account) return invalidCredential;
			const result = await backend.read(account, options);
			if (options?.signal?.aborted) return CREDENTIAL_OPERATION_ABORTED;
			return result.status === "found" && !isIntegrationToken(result.secret) ? invalidCredential : result;
		},
		async write(key, secret, options) {
			if (options?.signal?.aborted) return CREDENTIAL_OPERATION_ABORTED;
			const account = credentialAccount(key);
			const result =
				account && isIntegrationToken(secret) ? await backend.write(account, secret, options) : invalidCredential;
			return options?.signal?.aborted ? CREDENTIAL_OPERATION_ABORTED : result;
		},
		async delete(key, options) {
			if (options?.signal?.aborted) return CREDENTIAL_OPERATION_ABORTED;
			const account = credentialAccount(key);
			const result = account ? await backend.delete(account, options) : invalidCredential;
			return options?.signal?.aborted ? CREDENTIAL_OPERATION_ABORTED : result;
		},
	};
}

export function createUnavailableIntegrationCredentialStore(): AbortableIntegrationCredentialStore {
	return {
		available: false,
		read: async () => unavailable,
		write: async () => unavailable,
		delete: async () => unavailable,
	};
}

/** Explicit test/fixture injection only; never a production persistence fallback. */
export function createInMemoryIntegrationCredentialStore(): AbortableIntegrationCredentialStore {
	const secrets = new Map<string, string>();
	return bindCredentialBackend({
		async read(account) {
			const secret = secrets.get(account);
			return secret === undefined ? { status: "missing" } : { status: "found", secret };
		},
		async write(account, secret) {
			secrets.set(account, secret);
			return { status: "ok" };
		},
		async delete(account) {
			secrets.delete(account);
			return { status: "ok" };
		},
	});
}

export function createIntegrationCredentialStore(
	options: {
		platform?: NodeJS.Platform;
		env?: NodeJS.ProcessEnv;
		spawn?: IntegrationCommandSpawner;
		killProcessTree?: KillProcessTree;
		override?: AbortableIntegrationCredentialStore;
	} = {},
): AbortableIntegrationCredentialStore {
	if (options.override) return options.override;
	const platform = options.platform ?? process.platform;
	const env = options.env ?? process.env;
	if (isIsolatedIntegrationRuntime(env)) return createUnavailableIntegrationCredentialStore();
	const run = createIntegrationCommandRunner(options.spawn, { platform, killProcessTree: options.killProcessTree });
	const nativeEnv = integrationCommandEnvironment(env, platform);
	if (platform === "darwin") {
		return bindCredentialBackend(createMacOSCredentialBackend(run, nativeEnv, INTEGRATION_CREDENTIAL_RESOURCE));
	}
	if (platform === "win32") {
		return bindCredentialBackend(createWindowsCredentialBackend(run, nativeEnv, INTEGRATION_CREDENTIAL_RESOURCE));
	}
	return createUnavailableIntegrationCredentialStore();
}
