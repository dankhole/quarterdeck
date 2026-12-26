import { spawnSync } from "node:child_process";
import { readFile, readdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { join, posix, resolve, win32 } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { resolveNpmCommand } from "./npm-command.mjs";
import { mergeProcessEnvironment } from "./process-environment.mjs";

function removeWindowsNamespacePrefix(path) {
	const normalizedSeparators = path.replaceAll("/", "\\");
	if (/^\\\\\?\\unc\\/iu.test(normalizedSeparators)) return `\\\\${normalizedSeparators.slice(8)}`;
	if (/^\\\\\?\\[A-Za-z]:\\/u.test(normalizedSeparators)) return normalizedSeparators.slice(4);
	return path;
}

export function normalizeCheckoutPathForComparison(path, platform = process.platform) {
	if (platform === "win32") {
		return win32.resolve(removeWindowsNamespacePrefix(path)).toLowerCase();
	}
	return posix.resolve(path);
}

function isProcessAlive(pid) {
	if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fff_ffff) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return error?.code !== "ESRCH";
	}
}

// This preflight runs before dependencies or dist exist. Match the CIM UTC tick
// strings in src/core/windows-process-snapshot.ts, not Date or process uptime.
const windowsBirthScript = [
	"$ErrorActionPreference = 'Stop'",
	"Import-Module ([IO.Path]::Combine($PSHOME,'Modules','Microsoft.PowerShell.Utility','Microsoft.PowerShell.Utility.psd1')) -ErrorAction Stop",
	"Import-Module ([IO.Path]::Combine($PSHOME,'Modules','CimCmdlets','CimCmdlets.psd1')) -ErrorAction Stop",
	"$processes = Get-CimInstance Win32_Process -Property ProcessId,CreationDate -Filter $env:QUARTERDECK_BIRTH_FILTER",
	"$rows = @(foreach ($p in $processes) { if ($null -ne $p.CreationDate) { [pscustomobject]@{ pid = [int]$p.ProcessId; ticks = ([datetime]$p.CreationDate).ToUniversalTime().Ticks.ToString([Globalization.CultureInfo]::InvariantCulture) } } })",
	"ConvertTo-Json -InputObject $rows -Compress",
].join("; ");

function windowsBirths(pids, probe = spawnSync) {
	if (!pids.size) return new Map();
	const root = process.env.SystemRoot || process.env.WINDIR || "C:\\Windows";
	if (!win32.isAbsolute(root)) return new Map();
	const powershell = win32.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
	try {
		const result = probe(powershell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", windowsBirthScript], {
			encoding: "utf8",
			windowsHide: true,
			timeout: 5_000,
			maxBuffer: 64 * 1024,
			env: mergeProcessEnvironment(process.env, {
				QUARTERDECK_BIRTH_FILTER: [...pids].map((pid) => `ProcessId = ${pid}`).join(" OR "),
			}, "win32"),
		});
		if (result.error || result.status !== 0) return new Map();
		const rows = JSON.parse(result.stdout);
		if (!Array.isArray(rows)) return new Map();
		const births = new Map();
		for (const { pid, ticks } of rows) {
			if (!pids.has(pid) || births.has(pid) || typeof ticks !== "string" || !/^[1-9]\d{17}$/u.test(ticks)) {
				return new Map();
			}
			births.set(pid, `windows:${ticks}`);
		}
		return births;
	} catch {
		return new Map();
	}
}

export async function findActiveRuntimePids(stateHome, options = {}) {
	const windows = (options.platform ?? process.platform) === "win32";
	const instancesRoot = join(stateHome, "diagnostics", "instances");
	const entries = await readdir(instancesRoot, { withFileTypes: true }).catch(() => []);
	const candidates = [];
	const verify = new Set();
	for (const entry of entries) {
		if (!entry.isDirectory()) continue;
		try {
			const descriptor = JSON.parse(await readFile(join(instancesRoot, entry.name, "runtime.json"), "utf8"));
			const { status, pid, platform, creationIdentity } = descriptor;
			if (status !== "starting" && status !== "ready" && !(windows && status === "stopping")) continue;
			if (!isProcessAlive(pid)) continue;
			const exact = windows && platform === "windows" && typeof creationIdentity === "string" && /^windows:[1-9]\d{17}$/u.test(creationIdentity);
			if (exact) verify.add(pid);
			candidates.push({ pid, birth: exact ? creationIdentity : null });
		} catch {}
	}
	const births = windowsBirths(verify, options.probeWindowsBirths);
	const active = new Set();
	for (const { pid, birth } of candidates) {
		// Every descriptor for a PID needs its own proof of reuse. An old claim
		// sharing that PID cannot disprove a live descriptor without a birth.
		if (!birth || !births.has(pid) || births.get(pid) === birth) active.add(pid);
	}
	return [...active].sort((left, right) => left - right);
}

export async function resolveGlobalLinkedCheckout(command) {
	const invocation = command
		? { command, args: ["root", "-g"] }
		: resolveNpmCommand(["root", "-g"]);
	const result = spawnSync(invocation.command, invocation.args, {
		encoding: "utf8",
		stdio: ["ignore", "pipe", "ignore"],
		windowsHide: true,
	});
	if (result.status !== 0) return null;
	const packagePath = join(String(result.stdout).trim(), "quarterdeck");
	try {
		return await realpath(packagePath);
	} catch {
		return null;
	}
}

export async function assertLinkedRuntimeIsStopped(
	checkoutRoot,
	options = {},
) {
	const stateHome = options.stateHome ?? process.env.QUARTERDECK_STATE_HOME ?? join(homedir(), ".quarterdeck");
	const [initialPids, resolvedCheckout] = await Promise.all([
		options.activeRuntimePids ?? findActiveRuntimePids(stateHome, options),
		realpath(checkoutRoot),
	]);
	// Recheck live state at every boundary, but only spawn npm to identify
	// the owning checkout if there is a running instance to protect.
	if (initialPids.length === 0) return;
	const linkedCheckout = options.linkedCheckout === undefined ? await resolveGlobalLinkedCheckout() : options.linkedCheckout;
	if (!linkedCheckout) return;
	const resolvedLinkedCheckout = await realpath(linkedCheckout).catch(() => resolve(linkedCheckout));
	if (normalizeCheckoutPathForComparison(resolvedLinkedCheckout) !== normalizeCheckoutPathForComparison(resolvedCheckout)) {
		return;
	}
	// Quit can still show ready before the Windows admission retry is reached.
	// Only a fresh check can clear this guard; the deadline never does.
	let activeRuntimePids = initialPids;
	if ((options.platform ?? process.platform) === "win32" && options.activeRuntimePids === undefined) {
		const deadline = performance.now() + 5_000;
		for (let retry = 0; retry < 4 && performance.now() < deadline; retry++) {
			await (options.wait ?? delay)(500);
			activeRuntimePids = await findActiveRuntimePids(stateHome, options);
			if (!activeRuntimePids.length) return;
		}
	}
	throw new Error(
		`Quarterdeck may still be running or quitting from this linked checkout (PID${activeRuntimePids.length === 1 ? "" : "s"} ${activeRuntimePids.join(", ")}). Stop Quarterdeck before reinstalling dependencies, rebuilding, or relinking this checkout, then retry.`,
	);
}

