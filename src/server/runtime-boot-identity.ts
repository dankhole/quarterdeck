import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { mergeProcessEnvironment } from "../core/process-environment.js";
import { WINDOWS_COLD_SNAPSHOT_MS } from "../core/windows-process-timing.js";
import { resolveWindowsPowerShellPath } from "../core/windows-system-paths.js";
import { parseBootEvidence } from "./runtime-boot-evidence.js";

export interface RuntimeBootIdentityOptions {
	platform?: NodeJS.Platform;
	readLinuxBootId?: () => Promise<string>;
	query?: (binary: string, args: readonly string[]) => Promise<string>;
}

// The loader's BootIdentifier can survive a cold boot. Pair it with the immutable
// creation FILETIME of the kernel System process, not a wall-clock/uptime estimate.
// Keep the native query in sync with desktop/native/windows-launch-custody.c.
const WINDOWS_BOOT_IDENTITY_SCRIPT = [
	"$ErrorActionPreference = 'Stop'",
	"Import-Module ([IO.Path]::Combine($PSHOME,'Modules','Microsoft.PowerShell.Utility','Microsoft.PowerShell.Utility.psd1')) -ErrorAction Stop",
	"$source = @'",
	"using System;",
	"using System.Runtime.InteropServices;",
	"public static class QuarterdeckBootIdentity {",
	'  [DllImport("ntdll.dll")] private static extern int NtQuerySystemInformation(int infoClass, IntPtr buffer, int length, out int returned);',
	"  private static long SystemBirth() {",
	"    if (IntPtr.Size != 8) throw new PlatformNotSupportedException();",
	"    for (int size = 1024 * 1024; size <= 64 * 1024 * 1024; size *= 2) {",
	"      IntPtr data = Marshal.AllocHGlobal(size);",
	"      try {",
	"        int length;",
	"        int status = NtQuerySystemInformation(5, data, size, out length);",
	"        if (status == unchecked((int)0xc0000004)) continue;", // STATUS_INFO_LENGTH_MISMATCH
	"        if (status != 0 || length > size) break;",
	// SYSTEM_PROCESS_INFORMATION on x64/ARM64: CreateTime, UniqueProcessId, parent, SessionId.
	"        for (int offset = 0; offset <= length - 104;) {",
	"          IntPtr row = IntPtr.Add(data, offset);",
	"          int next = Marshal.ReadInt32(row);",
	"          if (next != 0 && (next < 104 || next > length - offset || next % 8 != 0)) break;",
	"          if (Marshal.ReadInt64(row, 80) == 4) {",
	"            long birth = Marshal.ReadInt64(row, 32);",
	"            if (birth <= 0 || Marshal.ReadInt64(row, 88) != 0 || Marshal.ReadInt32(row, 100) != 0) break;",
	"            return birth;",
	"          }",
	"          if (next == 0) break;",
	"          offset += next;",
	"        }",
	"        break;",
	"      } finally { Marshal.FreeHGlobal(data); }",
	"    }",
	'    throw new InvalidOperationException("System process birth unavailable");',
	"  }",
	"  public static string Read() {",
	"    IntPtr buffer = Marshal.AllocHGlobal(64);",
	"    try {",
	"      int returned;",
	"      int status = NtQuerySystemInformation(90, buffer, 64, out returned);",
	'      if (status != 0 || returned != 32) throw new InvalidOperationException("Boot identity unavailable");',
	"      Guid identity = (Guid)Marshal.PtrToStructure(buffer, typeof(Guid));",
	'      if (identity == Guid.Empty) throw new InvalidOperationException("Empty boot identity");',
	'      return identity.ToString("D") + ":" + SystemBirth().ToString("x16");',
	"    } finally { Marshal.FreeHGlobal(buffer); }",
	"  }",
	"}",
	"'@",
	"Add-Type -TypeDefinition $source",
	"[QuarterdeckBootIdentity]::Read()",
].join("\n");

function readUuid(value: string): string | null {
	const normalized = value.trim().toLowerCase();
	return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u.test(normalized) &&
		normalized !== "00000000-0000-0000-0000-000000000000"
		? normalized
		: null;
}

function queryBootIdentity(binary: string, args: readonly string[]): Promise<string> {
	return new Promise((resolve, reject) => {
		execFile(
			binary,
			[...args],
			{
				encoding: "utf8",
				timeout: process.platform === "win32" ? WINDOWS_COLD_SNAPSHOT_MS : 1_500,
				maxBuffer: 4_096,
				windowsHide: true,
				env: mergeProcessEnvironment(process.env, { LC_ALL: "C" }),
			},
			(error, stdout) => {
				if (error) reject(new Error("System boot identity query unavailable."));
				else resolve(stdout.trim());
			},
		);
	});
}

/** Boot-session evidence; null is unknown and never proves old descendants have exited. */
export async function readRuntimeBootIdentity(options: RuntimeBootIdentityOptions = {}): Promise<string | null> {
	const platform = options.platform ?? process.platform;
	const query = options.query ?? queryBootIdentity;
	try {
		if (platform === "linux" || platform === "darwin") {
			const identity = (
				platform === "linux"
					? await (options.readLinuxBootId ?? (() => readFile("/proc/sys/kernel/random/boot_id", "utf8")))()
					: await query("/usr/sbin/sysctl", ["-n", "kern.bootsessionuuid"])
			).trim();
			const uuid = readUuid(identity);
			return uuid ? `${platform}:${uuid}` : null;
		}
		if (platform === "win32") {
			const identity = (
				await query(resolveWindowsPowerShellPath(), [
					"-NoLogo",
					"-NoProfile",
					"-NonInteractive",
					"-ExecutionPolicy",
					"Bypass",
					"-EncodedCommand",
					Buffer.from(WINDOWS_BOOT_IDENTITY_SCRIPT, "utf16le").toString("base64"),
				])
			).trim();
			const boot = `windows:${identity.toLowerCase()}`;
			return parseBootEvidence(boot)?.systemBirth ? boot : null;
		}
		return null;
	} catch {
		return null;
	}
}
