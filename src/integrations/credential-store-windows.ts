import { fileURLToPath } from "node:url";
import { resolveWindowsPowerShellPath } from "../core/windows-system-paths.js";
import type { IntegrationCommandRunner, IntegrationCredentialBackend } from "./credential-store.js";

const ITEM_NOT_FOUND = 44;
const WINDOWS_VAULT_TIMEOUT_MS = 15_000;
const unavailable = {
	status: "unavailable",
	reason: "Windows Credential Manager could not complete the request.",
} as const;

// The package ships the same script beside the bundled CLI, and development uses the source copy.
const VAULT_SCRIPT_PATH = fileURLToPath(new URL("./credential-store-windows.ps1", import.meta.url));

export function createWindowsCredentialBackend(
	run: IntegrationCommandRunner,
	env: NodeJS.ProcessEnv,
	resource: string,
): IntegrationCredentialBackend {
	// Windows PowerShell 5.1 supports the Windows Runtime projection; pwsh does not.
	const executable = resolveWindowsPowerShellPath(env);
	const invoke = (account: string, operation: "read" | "write" | "delete", signal?: AbortSignal, input?: string) =>
		run({
			executable,
			// Enable this local package script without overriding higher-priority Group Policy or language restrictions.
			args: [
				"-NoLogo",
				"-NoProfile",
				"-NonInteractive",
				"-ExecutionPolicy",
				"RemoteSigned",
				"-File",
				VAULT_SCRIPT_PATH,
				operation,
			],
			env: { ...env, QUARTERDECK_INTEGRATION_ACCOUNT: account, QUARTERDECK_INTEGRATION_RESOURCE: resource },
			input,
			readStdout: operation === "read",
			timeoutMs: WINDOWS_VAULT_TIMEOUT_MS,
			waitForTermination: operation !== "read",
			signal,
		});
	return {
		async read(account, options) {
			const result = await invoke(account, "read", options?.signal);
			if (result?.exitCode === ITEM_NOT_FOUND) return { status: "missing" };
			if (result?.exitCode !== 0) return unavailable;
			return { status: "found", secret: result.stdout };
		},
		async write(account, secret, options) {
			const result = await invoke(account, "write", options?.signal, secret);
			return result?.exitCode === 0 ? { status: "ok" } : unavailable;
		},
		async delete(account, options) {
			const result = await invoke(account, "delete", options?.signal);
			return result?.exitCode === 0 || result?.exitCode === ITEM_NOT_FOUND ? { status: "ok" } : unavailable;
		},
	};
}
