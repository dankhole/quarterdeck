import type { IntegrationCommandRunner, IntegrationCredentialBackend } from "./credential-store.js";

const SECURITY_EXECUTABLE = "/usr/bin/security";
// errSecItemNotFound (-25300), reduced to the low byte of the POSIX exit status.
const ITEM_NOT_FOUND = 44;
const unavailable = { status: "unavailable", reason: "macOS Keychain could not complete the request." } as const;

export function createMacOSCredentialBackend(
	run: IntegrationCommandRunner,
	env: NodeJS.ProcessEnv,
	resource: string,
): IntegrationCredentialBackend {
	return {
		async read(account, options) {
			const result = await run({
				executable: SECURITY_EXECUTABLE,
				args: ["find-generic-password", "-s", resource, "-a", account, "-w"],
				env,
				readStdout: true,
				signal: options?.signal,
			});
			if (result?.exitCode === ITEM_NOT_FOUND) return { status: "missing" };
			if (result?.exitCode !== 0) return unavailable;
			return { status: "found", secret: result.stdout.trim() };
		},
		async write(account, secret, options) {
			// The interactive security parser reads a single command from stdin;
			// reject its quoting characters and any input that would be split into lines.
			if (/["'\\]/.test(secret)) {
				return { status: "unavailable", reason: "macOS Keychain tokens cannot contain quotes or backslashes." };
			}
			const input = `add-generic-password -U -s "${resource}" -a "${account}" -w "${secret}"\n`;
			// security -i reads a maximum of 4095 bytes per command line.
			if (Buffer.byteLength(input) > 4_095) {
				return { status: "unavailable", reason: "Token is too long for macOS Keychain." };
			}
			const result = await run({
				executable: SECURITY_EXECUTABLE,
				args: ["-i"],
				env,
				input,
				waitForTermination: true,
				signal: options?.signal,
			});
			return result?.exitCode === 0 ? { status: "ok" } : unavailable;
		},
		async delete(account, options) {
			const result = await run({
				executable: SECURITY_EXECUTABLE,
				args: ["delete-generic-password", "-s", resource, "-a", account],
				env,
				waitForTermination: true,
				signal: options?.signal,
			});
			return result?.exitCode === 0 || result?.exitCode === ITEM_NOT_FOUND ? { status: "ok" } : unavailable;
		},
	};
}
