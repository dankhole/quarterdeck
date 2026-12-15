import type { ExecFileException } from "node:child_process";
import { execFile } from "node:child_process";
import { chmod, mkdir } from "node:fs/promises";
import { win32 } from "node:path";
import { mergeProcessEnvironment } from "./process-environment.js";
import { terminateProcessForTimeout } from "./process-termination.js";
import { resolveWindowsPowerShellPath } from "./windows-system-paths.js";

const PRIVATE_PATH_PREFIX = "QUARTERDECK_PRIVATE_PATH_";
const WINDOWS_ACL_TIMEOUT_MS = 10_000;
const WINDOWS_ACL_FAILURE_PREFIX = "QUARTERDECK_ACL_FAILURE|";

// Mutate access rules through SID-based APIs so .NET Framework retains owner/group metadata without
// translating inherited identities or depending on PowerShell module autoloading.
const WINDOWS_PRIVATE_DIRECTORY_ACL_SCRIPT = [
	"$ErrorActionPreference = 'Stop'",
	"$stage = 'setup'",
	`trap { $failure = $_.Exception; while ($failure.InnerException) { $failure = $failure.InnerException }; [Console]::Error.WriteLine('${WINDOWS_ACL_FAILURE_PREFIX}' + $stage + '|' + $failure.GetType().FullName + '|' + $_.FullyQualifiedErrorId); exit 1 }`,
	// Avoid loading PowerShell.Utility for JSON parsing on a cold, isolated Windows host.
	// Read only the requested indexes, never unrelated inherited environment entries.
	`$count = [int][Environment]::GetEnvironmentVariable('${PRIVATE_PATH_PREFIX}COUNT', 'Process')`,
	"if ($count -lt 1) { throw 'Missing private paths.' }",
	`$paths = @(for ($i = 0; $i -lt $count; $i++) { $value = [Environment]::GetEnvironmentVariable('${PRIVATE_PATH_PREFIX}' + $i, 'Process'); if ([string]::IsNullOrWhiteSpace($value)) { throw 'Missing private path.' }; $value })`,
	"$owner = [System.Security.Principal.WindowsIdentity]::GetCurrent().User",
	"$system = [System.Security.Principal.SecurityIdentifier]::new('S-1-5-18')",
	"$rights = [System.Security.AccessControl.FileSystemRights]::FullControl",
	"$inheritance = [System.Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [System.Security.AccessControl.InheritanceFlags]::ObjectInherit",
	"$propagation = [System.Security.AccessControl.PropagationFlags]::None",
	"$allow = [System.Security.AccessControl.AccessControlType]::Allow",
	"foreach ($serializedPath in $paths) { [string]$path = $serializedPath; $stage = 'read'; $acl = [System.IO.Directory]::GetAccessControl($path); $stage = 'protect'; $acl.SetAccessRuleProtection($true, $false); $stage = 'enumerate'; $rules = @($acl.GetAccessRules($true, $false, [System.Security.Principal.SecurityIdentifier])); $stage = 'remove'; foreach ($rule in $rules) { $acl.RemoveAccessRuleSpecific($rule) }; $stage = 'add'; $acl.AddAccessRule([System.Security.AccessControl.FileSystemAccessRule]::new($owner, $rights, $inheritance, $propagation, $allow)); $acl.AddAccessRule([System.Security.AccessControl.FileSystemAccessRule]::new($system, $rights, $inheritance, $propagation, $allow)); $stage = 'apply'; [System.IO.Directory]::SetAccessControl($path, $acl) }",
].join("; ");
const WINDOWS_PRIVATE_DIRECTORY_ACL_ENCODED_SCRIPT = Buffer.from(
	WINDOWS_PRIVATE_DIRECTORY_ACL_SCRIPT,
	"utf16le",
).toString("base64");

export interface WindowsPrivateAclCommandResult {
	ok: boolean;
	failureCode?: string;
}

export type WindowsPrivateAclCommandRunner = (paths: readonly string[]) => Promise<WindowsPrivateAclCommandResult>;

export interface EnsurePrivateDirectoryOptions {
	platform?: NodeJS.Platform;
	runWindowsAclCommand?: WindowsPrivateAclCommandRunner;
}

export class PrivateDirectoryAclError extends Error {
	readonly code = "PrivateDirectoryAclError";
	readonly failureCode?: string;

	constructor(failureCode?: string) {
		super(formatPrivateDirectoryAclErrorMessage(failureCode));
		this.name = "PrivateDirectoryAclError";
		this.failureCode = normalizeWindowsAclFailureCode(failureCode);
	}
}

function formatPrivateDirectoryAclErrorMessage(failureCode: string | undefined): string {
	const normalizedFailureCode = normalizeWindowsAclFailureCode(failureCode);
	return normalizedFailureCode
		? `Could not apply a private Windows ACL to protected storage (${normalizedFailureCode}).`
		: "Could not apply a private Windows ACL to protected storage.";
}

function normalizeWindowsAclFailureCode(candidate: string | undefined): string | undefined {
	const normalized = candidate?.trim();
	return normalized &&
		/^(?:setup|read|protect|enumerate|remove|add|apply)\|[a-z0-9_.+`-]+\|[a-z0-9_.+,`-]+$/iu.test(normalized)
		? normalized.slice(0, 240)
		: undefined;
}

function parseWindowsAclFailureCode(stderr: string): string | undefined {
	const markerIndex = stderr.indexOf(WINDOWS_ACL_FAILURE_PREFIX);
	if (markerIndex < 0) return undefined;
	const candidate = stderr
		.slice(markerIndex + WINDOWS_ACL_FAILURE_PREFIX.length)
		.split(/\r?\n/u, 1)[0]
		?.trim();
	return normalizeWindowsAclFailureCode(candidate);
}

function runPowerShellAclCommand(command: string, paths: readonly string[]): Promise<WindowsPrivateAclCommandResult> {
	return new Promise((resolve) => {
		let timeout: NodeJS.Timeout | null = null;
		const child = execFile(
			command,
			[
				"-NoLogo",
				"-NoProfile",
				"-NonInteractive",
				"-ExecutionPolicy",
				"Bypass",
				"-EncodedCommand",
				WINDOWS_PRIVATE_DIRECTORY_ACL_ENCODED_SCRIPT,
			],
			{
				encoding: "utf8",
				env: mergeProcessEnvironment(process.env, {
					[`${PRIVATE_PATH_PREFIX}COUNT`]: String(paths.length),
					...Object.fromEntries(paths.map((path, index) => [`${PRIVATE_PATH_PREFIX}${index}`, path])),
				}),
				windowsHide: true,
			},
			(error: ExecFileException | null, _stdout: string, stderr: string) => {
				if (timeout) clearTimeout(timeout);
				resolve({ ok: error === null, failureCode: error ? parseWindowsAclFailureCode(stderr) : undefined });
			},
		);
		timeout = setTimeout(() => terminateProcessForTimeout(child), WINDOWS_ACL_TIMEOUT_MS);
		timeout.unref();
	});
}

async function defaultRunWindowsAclCommand(paths: readonly string[]): Promise<WindowsPrivateAclCommandResult> {
	// Windows PowerShell 5.1's Directory ACL methods need the Win32 namespace
	// prefix for long paths. Node's mkdir already handles those paths.
	return await runPowerShellAclCommand(
		resolveWindowsPowerShellPath(),
		paths.map((path) => win32.toNamespacedPath(path)),
	);
}

/** Creates protected directories before sensitive or integrity-critical content is written. */
export async function ensurePrivateDirectory(path: string, options: EnsurePrivateDirectoryOptions = {}): Promise<void> {
	await ensurePrivateDirectories([path], options);
}

async function completeDirectoryOperations(operations: Promise<unknown>[]): Promise<void> {
	const results = await Promise.allSettled(operations);
	for (const result of results) {
		if (result.status === "rejected") throw result.reason;
	}
}

/**
 * Installs one exact protected DACL for all requested Windows directories.
 * POSIX platforms retain an owner-only mode contract.
 */
export async function ensurePrivateDirectories(
	paths: readonly string[],
	options: EnsurePrivateDirectoryOptions = {},
): Promise<void> {
	const uniquePaths = [...new Set(paths)];
	if (uniquePaths.length === 0) return;
	// Callers can recover or remove failed storage as soon as this returns.
	// A rejected sibling must not leave recursive creation or chmod in flight.
	await completeDirectoryOperations(
		uniquePaths.map(async (path) => await mkdir(path, { recursive: true, mode: 0o700 })),
	);
	if ((options.platform ?? process.platform) !== "win32") {
		await completeDirectoryOperations(uniquePaths.map(async (path) => await chmod(path, 0o700)));
		return;
	}

	const result = await (options.runWindowsAclCommand ?? defaultRunWindowsAclCommand)(uniquePaths);
	if (!result.ok) throw new PrivateDirectoryAclError(result.failureCode);
}
