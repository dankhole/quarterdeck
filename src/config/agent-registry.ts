import type { ExecFileException } from "node:child_process";
import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { CODEX_HOOKS_FEATURE_NAME } from "../codex-hooks";
import type { RuntimeAgentDefinition, RuntimeAgentId, RuntimeCapabilities, RuntimeConfigResponse } from "../core";
import {
	armChildProcessTimeout,
	type ChildProcessTimeoutGuard,
	createTaggedLogger,
	findWindowsDisplayCommand,
	getRuntimeLaunchSupportedAgentCatalog,
	isBinaryAvailableOnPath,
	isSupportedPiVersion,
	RECOMMENDED_PI_VERSION,
	RUNTIME_AGENT_CATALOG,
	resolveWindowsBinaryPath,
	resolveWindowsCompatibleCommand,
	SUPPORTED_PI_VERSIONS,
} from "../core";
import { assertRuntimeProcessLaunchAdmission } from "../core/runtime-process-launch-admission.js";
import { isGenerationHelperAvailable, isLlmConfigured } from "../title";
import { extractGlobalConfigFields } from "./global-config-fields";
import type { RuntimeConfigState } from "./runtime-config";

export interface ResolvedAgentCommand {
	agentId: RuntimeAgentId;
	label: string;
	command: string;
	binary: string;
	args: string[];
}

interface AgentAvailability {
	installed: boolean;
	status: RuntimeAgentDefinition["status"];
	statusMessage: string | null;
	reason: AgentAvailabilityReason;
	transient: boolean;
	detectedVersion?: string | null;
	requiredVersion?: string | null;
}

export type AgentAvailabilityReason =
	| "installed"
	| "missing"
	| "unsupported_version"
	| "feature_missing"
	| "probe_timeout"
	| "probe_failed";

export type AgentAvailabilityProbeKind = "version" | "features";

export type AgentAvailabilityDiagnosticEvent =
	| {
			name: "agent.availability_probe_completed";
			payload: {
				agentId: RuntimeAgentId;
				probeKind: AgentAvailabilityProbeKind;
				durationMs: number;
				outcome: "succeeded" | "probe_timeout" | "probe_failed";
			};
			level: "info" | "warn";
	  }
	| {
			name: "agent.availability_resolved";
			payload: {
				agentId: RuntimeAgentId;
				reason: AgentAvailabilityReason;
				installed: boolean;
				transient: boolean;
				detectedVersion?: string | null;
				requiredVersion?: string | null;
			};
			level: "info" | "warn";
	  };

export type AgentAvailabilityDiagnosticSink = (event: AgentAvailabilityDiagnosticEvent) => void;

const MINIMUM_CODEX_VERSION = "0.157.0";
const MINIMUM_CLAUDE_VERSION = "2.1.198";
const PROBE_OUTPUT_SNIPPET_MAX_LENGTH = 500;
/**
 * Applies to every agent's `--version` probe and Codex's `features list` probe
 * for display/config reads (Settings agent list, getConfig/saveConfig): these
 * never retry (see `resolveAgentAvailability`'s never-cache-timeouts policy),
 * so keep the per-probe wait short enough that a hung CLI doesn't stall the
 * UI; a transient result still re-probes on the next read instead of sticking.
 */
const DISPLAY_AGENT_PROBE_TIMEOUT_MS = 5_000;
/**
 * Task launches (`resolveAgentCommandForLaunch`) get one bounded retry, so
 * this can afford to be longer than the display budget while the worst case
 * (probe + retry, with Codex's version/features probes run concurrently)
 * stays well under a minute.
 */
const LAUNCH_AGENT_PROBE_TIMEOUT_MS = 10_000;
/** Test-only seam: real production code never calls this. */
let agentProbeTimeoutMsOverrideForTests: number | null = null;
const log = createTaggedLogger("agent-registry");
let availabilityDiagnosticSink: AgentAvailabilityDiagnosticSink | null = null;

export function setAgentAvailabilityDiagnosticSink(sink: AgentAvailabilityDiagnosticSink | null): void {
	availabilityDiagnosticSink = sink;
}

/**
 * Test-only seam so agent-availability tests are deterministic under machine
 * load instead of depending on a real probe timeout's duration. Overrides
 * every probe timeout, display or launch alike. Pass `null` to restore the
 * production defaults.
 */
export function setAgentProbeTimeoutMsForTests(timeoutMs: number | null): void {
	agentProbeTimeoutMsOverrideForTests = timeoutMs;
}

/** `explicitTimeoutMs` lets a caller request the launch budget; omitted, this is the display budget. */
function resolveAgentProbeTimeoutMs(explicitTimeoutMs?: number): number {
	return agentProbeTimeoutMsOverrideForTests ?? explicitTimeoutMs ?? DISPLAY_AGENT_PROBE_TIMEOUT_MS;
}

function recordAvailabilityDiagnostic(event: AgentAvailabilityDiagnosticEvent): void {
	try {
		availabilityDiagnosticSink?.(event);
	} catch {
		// Diagnostics must never affect agent discovery or task launch.
	}
}

/** Return the catalog-defined `baseArgs` that Quarterdeck always passes when launching an agent. */
function getDefaultArgs(agentId: RuntimeAgentId): string[] {
	const entry = RUNTIME_AGENT_CATALOG.find((candidate) => candidate.id === agentId);
	if (!entry) {
		return [];
	}
	return [...entry.baseArgs];
}

/**
 * Shell-quote a command arg for display in the Settings UI. Args containing only
 * safe characters (alphanumeric, dots, slashes, etc.) are left bare; everything
 * else is JSON-quoted. Not used for actual shell execution.
 */
function quoteForDisplay(part: string): string {
	if (/^[A-Za-z0-9_./:@%+=,-]+$/.test(part)) {
		return part;
	}
	return JSON.stringify(part);
}

/**
 * Join a binary name and its args into a human-readable command string
 * (e.g. `claude --flag "value with spaces"`). Used for the effective command
 * display in Settings, not for spawning processes.
 */
function joinCommand(binary: string, args: string[]): string {
	if (args.length === 0) {
		return binary;
	}
	return [binary, ...args.map(quoteForDisplay)].join(" ");
}

/** Parse a truthy env var string ("1", "true", "yes", "on") into a boolean. */
function parseBooleanEnvValue(value: string | undefined): boolean {
	const normalized = value?.trim().toLowerCase();
	return normalized === "1" || normalized === "true" || normalized === "yes" || normalized === "on";
}

/** Check QUARTERDECK_DEBUG_MODE / DEBUG_MODE env vars. */
function isRuntimeDebugModeEnabled(): boolean {
	const debugModeValue = process.env.QUARTERDECK_DEBUG_MODE ?? process.env.DEBUG_MODE ?? process.env.debug_mode;
	return parseBooleanEnvValue(debugModeValue);
}

function isAgentAllowedByAgentLabPolicy(agentId: RuntimeAgentId): boolean {
	if (process.env.QUARTERDECK_AGENT_LAB !== "1") {
		return true;
	}
	const allowedAgentIds = new Set(
		(process.env.QUARTERDECK_AGENT_LAB_ALLOWED_AGENT_IDS ?? "")
			.split(",")
			.map((candidate) => candidate.trim())
			.filter(Boolean),
	);
	return allowedAgentIds.has(agentId);
}

/** Check PATH for each known agent binary (plus npx) and return which are available. */
export function detectInstalledCommands(displayPaths?: ReadonlyMap<string, string | null>): string[] {
	const available = (binary: string) =>
		displayPaths ? Boolean(displayPaths.get(binary)) : isBinaryAvailableOnPath(binary);
	const detected: string[] = [];

	for (const entry of RUNTIME_AGENT_CATALOG) {
		if (isAgentAllowedByAgentLabPolicy(entry.id) && available(entry.binary)) {
			detected.push(entry.binary);
		}
	}
	if (available("npx")) {
		detected.push("npx");
	}

	return detected;
}

function extractVersion(text: string): string | null {
	const match = text.match(/\b(\d+)\.(\d+)\.(\d+)\b/);
	return match?.[0] ?? null;
}

function summarizeProbeOutput(value: string | null | undefined): string | null {
	if (!value) {
		return null;
	}
	const trimmed = value.trim();
	if (trimmed.length <= PROBE_OUTPUT_SNIPPET_MAX_LENGTH) {
		return trimmed;
	}
	return `${trimmed.slice(0, PROBE_OUTPUT_SNIPPET_MAX_LENGTH)}...`;
}

function compareSemver(left: string, right: string): number {
	const leftParts = left.split(".").map((part) => Number.parseInt(part, 10));
	const rightParts = right.split(".").map((part) => Number.parseInt(part, 10));
	for (let index = 0; index < 3; index += 1) {
		const leftPart = leftParts[index] ?? 0;
		const rightPart = rightParts[index] ?? 0;
		if (leftPart !== rightPart) {
			return leftPart - rightPart;
		}
	}
	return 0;
}

interface ProbeCommandResult {
	stdout: string;
	stderr: string;
	durationMs: number;
}

type TransientProbeFailureReason = "probe_timeout" | "probe_failed";

class AgentProbeExecutionError extends Error {
	constructor(
		readonly reason: TransientProbeFailureReason,
		readonly durationMs: number,
	) {
		super(reason === "probe_timeout" ? "Agent availability probe timed out." : "Agent availability probe failed.");
		this.name = "AgentProbeExecutionError";
	}
}

function isProbeTimeout(error: ExecFileException): boolean {
	// Node's execFile timeout terminates the process and reports `killed: true`
	// (normally with SIGTERM). A process that exits from an unrelated signal is
	// an execution failure, not evidence that the timeout elapsed. Windows tree
	// termination and an unreapable process are both handled upstream by
	// `armChildProcessTimeout`: `timedOut` is set synchronously when its timer
	// fires, before termination even starts, and `onAbandoned` guarantees
	// `finish` eventually runs even if the real process never reports exit.
	// `guard.isTimedOut()` (checked first in `finish`) is therefore already
	// authoritative for every genuine timeout on every platform; a duration
	// heuristic here would risk misclassifying a slow-but-genuine failure.
	return error.killed === true || error.code === "ETIMEDOUT";
}

/**
 * Exported for direct real-process timeout tests; otherwise only called
 * internally. `explicitTimeoutMs` lets a caller request the launch budget
 * instead of the display default; `setAgentProbeTimeoutMsForTests` overrides
 * either.
 */
export function runProbeCommand(
	agentId: RuntimeAgentId,
	probeKind: AgentAvailabilityProbeKind,
	binary: string,
	args: string[],
	explicitTimeoutMs?: number,
): Promise<ProbeCommandResult> {
	return new Promise((resolve, reject) => {
		const timeoutMs = resolveAgentProbeTimeoutMs(explicitTimeoutMs);
		const startedAt = Date.now();
		const command = resolveWindowsCompatibleCommand(binary, args);
		assertRuntimeProcessLaunchAdmission();
		// `guard` is assigned after `execFile` returns; a mocked callback that fires
		// synchronously sees it as null and `settled` prevents arming it at all.
		let settled = false;
		let guard: ChildProcessTimeoutGuard | null = null;
		const finish = (error: ExecFileException | null, stdout: string | Buffer, stderr: string | Buffer): void => {
			if (settled) return;
			settled = true;
			guard?.settle();
			const durationMs = Math.max(0, Date.now() - startedAt);
			// A timer fire is itself the timeout, regardless of exit status: a child
			// killed for timing out can still report a clean exit with partial or
			// empty output (Codex's npm shim traps the signal and exits 0), which
			// must never read as a successful probe and then `unsupported_version`.
			if (guard?.isTimedOut()) {
				recordAvailabilityDiagnostic({
					name: "agent.availability_probe_completed",
					payload: { agentId, probeKind, durationMs, outcome: "probe_timeout" },
					level: "warn",
				});
				reject(new AgentProbeExecutionError("probe_timeout", durationMs));
				return;
			}
			if (error) {
				const reason = isProbeTimeout(error) ? "probe_timeout" : "probe_failed";
				recordAvailabilityDiagnostic({
					name: "agent.availability_probe_completed",
					payload: { agentId, probeKind, durationMs, outcome: reason },
					level: "warn",
				});
				reject(new AgentProbeExecutionError(reason, durationMs));
				return;
			}
			recordAvailabilityDiagnostic({
				name: "agent.availability_probe_completed",
				payload: { agentId, probeKind, durationMs, outcome: "succeeded" },
				level: "info",
			});
			resolve({
				stdout: String(stdout ?? ""),
				stderr: String(stderr ?? ""),
				durationMs,
			});
		};
		const child = execFile(
			command.binary,
			command.args,
			{
				encoding: "utf8",
				windowsHide: true,
			},
			(error: ExecFileException | null, stdout: string | Buffer, stderr: string | Buffer) =>
				finish(error, stdout, stderr),
		);
		// npm's PowerShell shims can wait for pipeline input before forwarding the
		// probe. These commands take no input, so send EOF immediately.
		child.stdin?.end();
		if (!settled) {
			// Even an unreapable launcher settles, as a transient timeout.
			guard = armChildProcessTimeout(child, timeoutMs, { onAbandoned: () => finish(null, "", "") });
		}
	});
}

type VersionProbeResult =
	| { ok: true; version: string }
	| { ok: false; reason: TransientProbeFailureReason | "unsupported_version" };

async function detectAgentVersion(
	agentId: RuntimeAgentId,
	agentName: string,
	binary: string,
	timeoutMs?: number,
): Promise<VersionProbeResult> {
	try {
		const result = await runProbeCommand(agentId, "version", binary, ["--version"], timeoutMs);
		const output = [result.stdout, result.stderr].filter(Boolean).join("\n");
		// Pi prints its complete version on stdout. Do not strip a prerelease suffix
		// or mistake a version mentioned by a diagnostic for the installed release.
		const version =
			agentId === "pi"
				? (result.stdout.trim().match(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/)?.[0] ?? null)
				: extractVersion(output);
		log.debug(`${agentName} version probe completed`, {
			binary,
			version,
			durationMs: result.durationMs,
			stderrSnippet: summarizeProbeOutput(result.stderr),
		});
		return version ? { ok: true, version } : { ok: false, reason: "unsupported_version" };
	} catch (error) {
		log.debug(`${agentName} version probe failed`, {
			binary,
			error: error instanceof Error ? error.message : String(error),
		});
		return {
			ok: false,
			reason: error instanceof AgentProbeExecutionError ? error.reason : "probe_failed",
		};
	}
}

export function parseCodexFeaturesListOutput(output: string): boolean {
	const line = output
		.split(/\r?\n/)
		.map((candidate) => candidate.trim())
		.find((candidate) => {
			const first = candidate.split(/\s/, 1)[0];
			return first === CODEX_HOOKS_FEATURE_NAME;
		});
	if (!line) {
		return false;
	}
	const tokens = line.split(/\s+/).filter(Boolean);
	const enabledToken = tokens.at(-1)?.toLowerCase();
	const normalizedLine = line.toLowerCase();
	// Any "removed" token anywhere on the line disqualifies the feature, no matter
	// whether Codex's column layout ends up being tabs, single spaces, or aligned
	// runs of spaces. Also require the final enabled column to be true when Codex
	// reports it; older or disabled local feature entries are not enough.
	if (/\bremoved\b/.test(normalizedLine)) {
		return false;
	}
	return enabledToken !== "false";
}

type FeatureProbeResult = { ok: true; supported: boolean } | { ok: false; reason: TransientProbeFailureReason };

async function codexSupportsNativeHooks(binary: string, timeoutMs?: number): Promise<FeatureProbeResult> {
	try {
		const result = await runProbeCommand("codex", "features", binary, ["features", "list"], timeoutMs);
		const output = [result.stdout, result.stderr].filter(Boolean).join("\n");
		const supported = parseCodexFeaturesListOutput(output);
		log.debug("Codex native hook feature probe completed", {
			binary,
			supported,
			durationMs: result.durationMs,
			stdoutSnippet: summarizeProbeOutput(result.stdout),
			stderrSnippet: summarizeProbeOutput(result.stderr),
		});
		return { ok: true, supported };
	} catch (error) {
		log.debug("Codex native hook feature probe failed", {
			binary,
			error: error instanceof Error ? error.message : String(error),
		});
		return {
			ok: false,
			reason: error instanceof AgentProbeExecutionError ? error.reason : "probe_failed",
		};
	}
}

/** Pure evaluation of an already-fetched version probe, so a caller that needs
 *  to run it alongside another probe (see Codex below) can do so concurrently
 *  instead of waiting on this function to both probe and evaluate serially. */
function evaluateVersionProbeResult(
	versionResult: VersionProbeResult,
	agentName: string,
	minimumVersion: string,
): AgentAvailability {
	if (!versionResult.ok) {
		log.debug(`${agentName} availability rejected: version probe failed`, {
			minimumVersion,
			reason: versionResult.reason,
		});
		if (versionResult.reason === "unsupported_version") {
			return {
				installed: false,
				status: "upgrade_required",
				statusMessage: `Detected on PATH, but Quarterdeck could not determine the ${agentName} version. Upgrade to ${minimumVersion} or newer.`,
				reason: "unsupported_version",
				transient: false,
			};
		}
		return {
			installed: false,
			status: "missing",
			statusMessage:
				versionResult.reason === "probe_timeout"
					? `${agentName} availability check timed out. Retry the task.`
					: `Quarterdeck could not run the ${agentName} version check. Retry the task or verify the CLI runs from this shell.`,
			reason: versionResult.reason,
			transient: true,
		};
	}
	const { version } = versionResult;
	if (compareSemver(version, minimumVersion) < 0) {
		log.debug(`${agentName} availability rejected: version below minimum`, {
			version,
			minimumVersion,
		});
		return {
			installed: false,
			status: "upgrade_required",
			statusMessage: `Detected ${agentName} ${version}, but Quarterdeck currently requires ${minimumVersion} or newer.`,
			reason: "unsupported_version",
			transient: false,
		};
	}
	log.debug(`${agentName} availability confirmed`, {
		version,
		minimumVersion,
	});
	return {
		installed: true,
		status: "installed",
		statusMessage: null,
		reason: "installed",
		transient: false,
	};
}

async function resolveMinimumVersionAvailability(
	agentId: RuntimeAgentId,
	agentName: string,
	binary: string,
	minimumVersion: string,
	timeoutMs?: number,
): Promise<AgentAvailability> {
	const versionResult = await detectAgentVersion(agentId, agentName, binary, timeoutMs);
	return evaluateVersionProbeResult(versionResult, agentName, minimumVersion);
}

async function resolveClaudeAvailability(binary: string, timeoutMs?: number): Promise<AgentAvailability> {
	return resolveMinimumVersionAvailability("claude", "Claude Code", binary, MINIMUM_CLAUDE_VERSION, timeoutMs);
}

async function resolvePiAvailability(binary: string, timeoutMs?: number): Promise<AgentAvailability> {
	const installHint = `Use Pi ${RECOMMENDED_PI_VERSION} or check for a Quarterdeck update.\nSupported Pi releases: ${SUPPORTED_PI_VERSIONS.join(", ")}. Install @earendil-works/pi-coding-agent@${RECOMMENDED_PI_VERSION}.`;
	const versionResult = await detectAgentVersion("pi", "Pi", binary, timeoutMs);
	if (!versionResult.ok) {
		if (versionResult.reason === "unsupported_version") {
			return {
				installed: false,
				status: "upgrade_required",
				statusMessage: `Quarterdeck could not determine the installed Pi version. ${installHint}`,
				reason: "unsupported_version",
				transient: false,
				detectedVersion: null,
				requiredVersion: RECOMMENDED_PI_VERSION,
			};
		}
		return {
			installed: false,
			status: "missing",
			statusMessage:
				versionResult.reason === "probe_timeout"
					? "Pi availability check timed out. Retry the task."
					: "Quarterdeck could not run the Pi version check. Retry the task or verify Pi runs from this shell.",
			reason: versionResult.reason,
			transient: true,
		};
	}
	if (!isSupportedPiVersion(versionResult.version)) {
		return {
			installed: false,
			status: "upgrade_required",
			statusMessage: `Detected Pi ${versionResult.version}, which this Quarterdeck release does not support. ${installHint}`,
			reason: "unsupported_version",
			transient: false,
			detectedVersion: versionResult.version,
			requiredVersion: RECOMMENDED_PI_VERSION,
		};
	}
	return {
		installed: true,
		status: "installed",
		statusMessage: null,
		reason: "installed",
		transient: false,
		detectedVersion: versionResult.version,
		requiredVersion: RECOMMENDED_PI_VERSION,
	};
}

/**
 * Display/config reads (Settings agent list, `getConfig`/`saveConfig`) serve a
 * cached result instantly and only kick a background refresh once it's this
 * old (see `resolveAgentAvailability`'s stale-while-revalidate branch below).
 * A cached entry is also invalidated sooner than this, on every read, by
 * `resolveBinaryIdentity` noticing a PATH or binary-mtime change.
 *
 * 10 minutes: the browser runtime stream reconnects on every project switch
 * (observed 42 times in 2h). At the previous 30s TTL nearly every reconnect
 * fell outside the window and re-spawned `--version` (and Codex's
 * `features list`) for every catalog agent — 80 probe completions in 2h for
 * reconnects alone. Ten minutes keeps that down to a handful of probes per
 * agent per session while still self-healing promptly on a real PATH edit,
 * install, or upgrade via the identity check, and without ever serving a
 * launch a cache entry older than `LAUNCH_AGENT_AVAILABILITY_FRESH_MS` below.
 */
export const AGENT_AVAILABILITY_DISPLAY_TTL_MS = 10 * 60 * 1000;
/**
 * Task launches (`resolveAgentCommandForLaunch`) must not reuse a cached
 * result as "fresh" for longer than this, even though display reads above
 * use a much longer TTL: this preserves the launch freshness window
 * documented in docs/conventions/session-lifecycle.md unchanged. Launch
 * calls still benefit from the longer-lived cache indirectly, because a
 * display read refreshes the shared cache entry that a launch later reuses
 * if it happens to land inside this window.
 */
export const LAUNCH_AGENT_AVAILABILITY_FRESH_MS = 30_000;

interface BinaryIdentity {
	path: string | null;
	mtimeMs: number | null;
}

async function resolvePosixBinaryPath(binary: string): Promise<string | null> {
	const trimmed = binary.trim();
	if (!trimmed) {
		return null;
	}
	if (trimmed.includes("/")) {
		return trimmed;
	}
	const pathValue = process.env.PATH ?? "";
	for (const entry of pathValue.split(delimiter).filter(Boolean)) {
		const candidate = join(entry, trimmed);
		try {
			await access(candidate, constants.X_OK);
			return candidate;
		} catch {
			// Not on this PATH entry; keep scanning the rest of PATH.
		}
	}
	return null;
}

/**
 * Resolve the exact file the current PATH would launch for `binary`, plus its
 * mtime, so the display availability cache can invalidate itself on a PATH
 * change or an in-place binary replacement (upgrade/downgrade) without
 * spawning a probe: either changes which file this resolves to, or that
 * file's mtime, even within the TTL window above. Never throws; an
 * unresolvable binary reports a null identity, which itself differs from any
 * previously resolved identity and so also forces a refresh.
 */
async function resolveBinaryIdentityFromFileSystem(
	binary: string,
	displayPath?: string | null,
): Promise<BinaryIdentity> {
	try {
		const resolvedPath =
			displayPath !== undefined
				? displayPath
				: process.platform === "win32"
					? (resolveWindowsBinaryPath(binary)?.path ?? null)
					: await resolvePosixBinaryPath(binary);
		if (!resolvedPath) {
			return { path: null, mtimeMs: null };
		}
		return { path: resolvedPath, mtimeMs: (await stat(resolvedPath)).mtimeMs };
	} catch {
		return { path: null, mtimeMs: null };
	}
}

let binaryIdentityResolverOverrideForTests: ((binary: string) => BinaryIdentity) | null = null;

/**
 * Test-only seam so cache-invalidation tests can simulate a PATH or
 * binary-mtime change deterministically instead of depending on real PATH or
 * filesystem state. Pass `null` to restore production resolution.
 */
export function setBinaryIdentityResolverForTests(resolver: ((binary: string) => BinaryIdentity) | null): void {
	binaryIdentityResolverOverrideForTests = resolver;
}

async function resolveBinaryIdentity(binary: string, displayPath?: string | null): Promise<BinaryIdentity> {
	return binaryIdentityResolverOverrideForTests
		? binaryIdentityResolverOverrideForTests(binary)
		: await resolveBinaryIdentityFromFileSystem(binary, displayPath);
}

function isSameBinaryIdentity(left: BinaryIdentity, right: BinaryIdentity): boolean {
	return left.path === right.path && left.mtimeMs === right.mtimeMs;
}

interface AvailabilityCacheEntry {
	result: AgentAvailability;
	checkedAt: number;
	identity: BinaryIdentity;
}

interface ResolveAgentAvailabilityOptions {
	allowStale?: boolean;
	forceRefresh?: boolean;
	reuseCachedFailure?: boolean;
	/** Omit for the display/config budget; pass `LAUNCH_AGENT_PROBE_TIMEOUT_MS` for a task launch. */
	probeTimeoutMs?: number;
	/**
	 * How old a cache entry may be and still count as "fresh" (served without
	 * a probe). Omit for the display budget (`AGENT_AVAILABILITY_DISPLAY_TTL_MS`);
	 * pass `LAUNCH_AGENT_AVAILABILITY_FRESH_MS` for a task launch.
	 */
	freshnessMs?: number;
}

const agentAvailabilityCache = new Map<string, AvailabilityCacheEntry>();
const inFlightAgentAvailabilityProbes = new Map<string, Promise<AvailabilityCacheEntry>>();
let agentAvailabilityCacheGeneration = 0;

/** Includes detached Settings refreshes and their version-to-feature probe sequence. */
export async function waitForPendingAgentAvailabilityProbes(): Promise<void> {
	while (inFlightAgentAvailabilityProbes.size > 0) {
		await Promise.allSettled(Array.from(inFlightAgentAvailabilityProbes.values()));
	}
}

/** Clear the agent-availability cache. Exported for tests; also useful if a future
 *  Settings re-check button needs to force a fresh probe. */
export function resetAgentAvailabilityCache(): void {
	agentAvailabilityCacheGeneration += 1;
	agentAvailabilityCache.clear();
	inFlightAgentAvailabilityProbes.clear();
}

async function computeAgentAvailability(
	agentId: RuntimeAgentId,
	binary: string,
	timeoutMs?: number,
): Promise<AgentAvailability> {
	if (!isAgentAllowedByAgentLabPolicy(agentId)) {
		const agentLabel =
			getRuntimeLaunchSupportedAgentCatalog().find((entry) => entry.id === agentId)?.label ?? agentId;
		const result: AgentAvailability = {
			installed: false,
			status: "missing",
			statusMessage: `${agentLabel} is not enabled in this Agent Lab provider mode.`,
			reason: "missing",
			transient: false,
		};
		recordAvailabilityDiagnostic({
			name: "agent.availability_resolved",
			payload: { agentId, reason: result.reason, installed: result.installed, transient: result.transient },
			level: "warn",
		});
		return result;
	}
	const detected = isBinaryAvailableOnPath(binary);
	if (!detected) {
		if (agentId === "codex") {
			log.debug("Codex availability rejected: binary not detected on PATH", { binary });
		}
		const result: AgentAvailability = {
			installed: false,
			status: "missing",
			statusMessage: `${getRuntimeLaunchSupportedAgentCatalog().find((entry) => entry.id === agentId)?.label ?? agentId} was not found on Quarterdeck's PATH. Install the CLI or choose another agent.`,
			reason: "missing",
			transient: false,
		};
		recordAvailabilityDiagnostic({
			name: "agent.availability_resolved",
			payload: { agentId, reason: result.reason, installed: result.installed, transient: result.transient },
			level: "warn",
		});
		return result;
	}
	let result: AgentAvailability;
	if (agentId === "pi") {
		result = await resolvePiAvailability(binary, timeoutMs);
	} else if (agentId === "claude") {
		result = await resolveClaudeAvailability(binary, timeoutMs);
	} else if (agentId !== "codex") {
		result = {
			installed: true,
			status: "installed",
			statusMessage: null,
			reason: "installed",
			transient: false,
		};
	} else {
		// Run concurrently rather than version-then-features: both are independent
		// spawns, and waiting on them serially doubles the worst-case latency for
		// no benefit (the feature result is simply discarded below when the
		// version check itself fails or is too old).
		const [versionResult, featureResult] = await Promise.all([
			detectAgentVersion("codex", "Codex", binary, timeoutMs),
			codexSupportsNativeHooks(binary, timeoutMs),
		]);
		result = evaluateVersionProbeResult(versionResult, "Codex", MINIMUM_CODEX_VERSION);
		if (result.installed) {
			if (!featureResult.ok) {
				result = {
					installed: false,
					status: "missing",
					statusMessage:
						featureResult.reason === "probe_timeout"
							? "Codex native-hook availability check timed out. Retry the task."
							: "Quarterdeck could not run the Codex native-hook check. Retry the task or verify Codex runs from this shell.",
					reason: featureResult.reason,
					transient: true,
				};
			} else if (!featureResult.supported) {
				log.debug("Codex availability rejected: native hook feature unavailable", {
					binary,
					featureName: CODEX_HOOKS_FEATURE_NAME,
				});
				result = {
					installed: false,
					status: "upgrade_required",
					statusMessage:
						"Detected Codex, but native hook support is unavailable. Enable the hooks feature or upgrade Codex.",
					reason: "feature_missing",
					transient: false,
				};
			} else {
				log.debug("Codex availability confirmed", {
					binary,
					minimumVersion: MINIMUM_CODEX_VERSION,
					featureName: CODEX_HOOKS_FEATURE_NAME,
				});
				result = {
					installed: true,
					status: "installed",
					statusMessage: null,
					reason: "installed",
					transient: false,
				};
			}
		}
	}
	recordAvailabilityDiagnostic({
		name: "agent.availability_resolved",
		payload: {
			agentId,
			reason: result.reason,
			installed: result.installed,
			transient: result.transient,
			...(result.detectedVersion !== undefined ? { detectedVersion: result.detectedVersion } : {}),
			...(result.requiredVersion !== undefined ? { requiredVersion: result.requiredVersion } : {}),
		},
		level: result.installed ? "info" : "warn",
	});
	return result;
}

function startAvailabilityProbe(
	cacheKey: string,
	agentId: RuntimeAgentId,
	binary: string,
	probeTimeoutMs: number | undefined,
	identity: BinaryIdentity,
): Promise<AvailabilityCacheEntry> {
	const existing = inFlightAgentAvailabilityProbes.get(cacheKey);
	if (existing) {
		return existing;
	}
	const generation = agentAvailabilityCacheGeneration;
	const probe = computeAgentAvailability(agentId, binary, probeTimeoutMs)
		.then((result) => {
			const entry = { result, checkedAt: Date.now(), identity };
			// A timeout or launcher failure says nothing durable about whether the
			// agent is runnable. Keep an older display value if one exists, but never
			// let a transient negative become launch-authoritative cache state.
			if (generation === agentAvailabilityCacheGeneration && !result.transient) {
				agentAvailabilityCache.set(cacheKey, entry);
			}
			return entry;
		})
		.finally(() => {
			if (generation === agentAvailabilityCacheGeneration) {
				inFlightAgentAvailabilityProbes.delete(cacheKey);
			}
		});
	inFlightAgentAvailabilityProbes.set(cacheKey, probe);
	return probe;
}

async function resolveAgentAvailability(
	agentId: RuntimeAgentId,
	binary: string,
	options: ResolveAgentAvailabilityOptions = {},
	displayPath?: string | null,
): Promise<AgentAvailability> {
	// Cheap (no spawn): catches a PATH edit or an in-place binary
	// replacement even while the cached entry is still inside its TTL.
	// Resolved before reading the cache so the snapshot below is current.
	const currentIdentity = await resolveBinaryIdentity(binary, displayPath);
	const cacheKey = `${agentId}::${binary}`;
	const cached = agentAvailabilityCache.get(cacheKey);
	const now = Date.now();
	const freshnessMs = options.freshnessMs ?? AGENT_AVAILABILITY_DISPLAY_TTL_MS;
	const cachedIdentityStillValid = cached ? isSameBinaryIdentity(cached.identity, currentIdentity) : false;
	if (
		!options.forceRefresh &&
		cached &&
		cachedIdentityStillValid &&
		now - cached.checkedAt < freshnessMs &&
		(cached.result.installed || options.reuseCachedFailure !== false)
	) {
		return cached.result;
	}
	if (!options.forceRefresh && cached && cachedIdentityStillValid && options.allowStale !== false) {
		void startAvailabilityProbe(cacheKey, agentId, binary, options.probeTimeoutMs, currentIdentity).catch((error) => {
			log.debug("Agent availability stale refresh failed", {
				agentId,
				binary,
				error: error instanceof Error ? error.message : String(error),
			});
		});
		return cached.result;
	}
	const entry = await startAvailabilityProbe(cacheKey, agentId, binary, options.probeTimeoutMs, currentIdentity);
	return entry.result;
}

export async function getAgentAvailability(
	agentId: RuntimeAgentId,
	options: ResolveAgentAvailabilityOptions = {},
): Promise<AgentAvailability> {
	const entry = getRuntimeLaunchSupportedAgentCatalog().find((candidate) => candidate.id === agentId);
	if (!entry) {
		return {
			installed: false,
			status: "missing",
			statusMessage: `Selected agent "${agentId}" is not supported by this Quarterdeck build.`,
			reason: "missing",
			transient: false,
		};
	}
	return resolveAgentAvailability(entry.id, entry.binary, options);
}

export async function detectRunnableAgentIds(): Promise<RuntimeAgentId[]> {
	const entries = await Promise.all(
		getRuntimeLaunchSupportedAgentCatalog().map(async (entry) => ({
			entry,
			availability: await resolveAgentAvailability(entry.id, entry.binary),
		})),
	);
	return entries.filter(({ availability }) => availability.installed).map(({ entry }) => entry.id);
}

/** Build the full agent definition list for the frontend (install status, configured flag, display command). */
async function getCuratedDefinitions(
	runtimeConfig: RuntimeConfigState,
	displayPaths?: ReadonlyMap<string, string | null>,
): Promise<RuntimeAgentDefinition[]> {
	return await Promise.all(
		getRuntimeLaunchSupportedAgentCatalog().map(async (entry) => {
			const defaultArgs = getDefaultArgs(entry.id);
			const command = joinCommand(entry.binary, defaultArgs);
			const availability = await resolveAgentAvailability(
				entry.id,
				entry.binary,
				{},
				displayPaths?.get(entry.binary),
			);
			return {
				id: entry.id,
				label: entry.label,
				binary: entry.binary,
				command,
				defaultArgs,
				status: availability.status,
				statusMessage: availability.statusMessage,
				detectedVersion: availability.detectedVersion ?? null,
				requiredVersion: availability.requiredVersion ?? null,
				installed: availability.installed,
				configured: runtimeConfig.selectedAgentId === entry.id,
			};
		}),
	);
}

/** Resolve the user's selected agent into a launchable binary + args. Returns null if not installed. */
export async function resolveAgentCommand(runtimeConfig: RuntimeConfigState): Promise<ResolvedAgentCommand | null> {
	const selected = getRuntimeLaunchSupportedAgentCatalog().find((entry) => entry.id === runtimeConfig.selectedAgentId);
	if (!selected) {
		return null;
	}
	const defaultArgs = getDefaultArgs(selected.id);
	const binary = selected.binary;
	const command = joinCommand(binary, defaultArgs);
	if ((await resolveAgentAvailability(selected.id, selected.binary)).installed) {
		return {
			agentId: selected.id,
			label: selected.label,
			command,
			binary,
			args: defaultArgs,
		};
	}
	return null;
}

export class AgentCommandUnavailableError extends Error {
	constructor(
		readonly agentId: RuntimeAgentId,
		readonly reason: AgentAvailabilityReason,
		readonly transient: boolean,
		message: string,
	) {
		super(message);
		this.name = "AgentCommandUnavailableError";
	}
}

export interface ResolveAgentCommandForLaunchOptions {
	/** Every task launch sets this for one bounded retry of a timeout or launcher failure. */
	retryTransient?: boolean;
}

/**
 * Resolve an agent for a process launch. Unlike display reads, this path never
 * serves an expired cache entry. Successful fresh entries remain reusable, while
 * transient negatives are never cached and get one bounded retry (every task
 * launch requests it; see `task-session-start-service.ts`).
 */
export async function resolveAgentCommandForLaunch(
	runtimeConfig: RuntimeConfigState,
	options: ResolveAgentCommandForLaunchOptions = {},
): Promise<ResolvedAgentCommand> {
	const selected = getRuntimeLaunchSupportedAgentCatalog().find((entry) => entry.id === runtimeConfig.selectedAgentId);
	if (!selected) {
		throw new AgentCommandUnavailableError(
			runtimeConfig.selectedAgentId,
			"missing",
			false,
			`Selected agent "${runtimeConfig.selectedAgentId}" is not supported by this Quarterdeck build.`,
		);
	}

	let availability = await resolveAgentAvailability(selected.id, selected.binary, {
		allowStale: false,
		reuseCachedFailure: false,
		probeTimeoutMs: LAUNCH_AGENT_PROBE_TIMEOUT_MS,
		freshnessMs: LAUNCH_AGENT_AVAILABILITY_FRESH_MS,
	});
	if (!availability.installed && availability.transient && options.retryTransient) {
		availability = await resolveAgentAvailability(selected.id, selected.binary, {
			allowStale: false,
			forceRefresh: true,
			probeTimeoutMs: LAUNCH_AGENT_PROBE_TIMEOUT_MS,
			freshnessMs: LAUNCH_AGENT_AVAILABILITY_FRESH_MS,
		});
	}
	if (!availability.installed) {
		throw new AgentCommandUnavailableError(
			selected.id,
			availability.reason,
			availability.transient,
			availability.statusMessage ?? `${selected.label} is not runnable.`,
		);
	}

	const args = getDefaultArgs(selected.id);
	return {
		agentId: selected.id,
		label: selected.label,
		command: joinCommand(selected.binary, args),
		binary: selected.binary,
		args,
	};
}

function resolveRuntimeOpenTargetPlatform(platform: NodeJS.Platform): RuntimeConfigResponse["runtimePlatform"] {
	if (platform === "darwin") {
		return "mac";
	}
	if (platform === "win32") {
		return "windows";
	}
	if (platform === "linux") {
		return "linux";
	}
	return "other";
}

/** Assemble the complete RuntimeConfigResponse sent to the frontend. */
export async function buildRuntimeConfigResponse(
	runtimeConfig: RuntimeConfigState,
	runtimeCapabilities: RuntimeCapabilities,
): Promise<RuntimeConfigResponse> {
	// Windows PATH may have hundreds of misses per binary. Resolve each bare
	// command asynchronously once per response, never across requests or launches.
	const displayPaths =
		process.platform === "win32"
			? new Map(
					await Promise.all(
						[...RUNTIME_AGENT_CATALOG.map(({ binary }) => binary), "npx"].map(
							async (binary) => [binary, await findWindowsDisplayCommand(binary)] as const,
						),
					),
				)
			: undefined;
	const detectedCommands = detectInstalledCommands(displayPaths);
	const agents = await getCuratedDefinitions(runtimeConfig, displayPaths);
	const effectiveCommand = agents.find((agent) => agent.configured && agent.installed)?.command ?? null;

	return {
		// Registry fields (booleans, numbers) via generic spread
		...extractGlobalConfigFields(runtimeConfig),
		// Special fields
		selectedAgentId: runtimeConfig.selectedAgentId,
		runtimePlatform: resolveRuntimeOpenTargetPlatform(process.platform),
		runtimeCapabilities,
		selectedShortcutLabel: runtimeConfig.selectedShortcutLabel,
		debugModeEnabled: isRuntimeDebugModeEnabled(),
		effectiveCommand,
		globalConfigPath: runtimeConfig.globalConfigPath,
		projectConfigPath: runtimeConfig.projectConfigPath,
		llmConfigured: isLlmConfigured(),
		textGenerationAvailable: isGenerationHelperAvailable(displayPaths),
		audibleNotificationEvents: runtimeConfig.audibleNotificationEvents,
		audibleNotificationSuppressCurrentProject: runtimeConfig.audibleNotificationSuppressCurrentProject,
		commitPromptTemplate: runtimeConfig.commitPromptTemplate,
		openPrPromptTemplate: runtimeConfig.openPrPromptTemplate,
		worktreeSystemPromptTemplate: runtimeConfig.worktreeSystemPromptTemplate,
		commitPromptTemplateDefault: runtimeConfig.commitPromptTemplateDefault,
		openPrPromptTemplateDefault: runtimeConfig.openPrPromptTemplateDefault,
		worktreeSystemPromptTemplateDefault: runtimeConfig.worktreeSystemPromptTemplateDefault,
		detectedCommands,
		agents,
		shortcuts: runtimeConfig.shortcuts,
		pinnedBranches: runtimeConfig.pinnedBranches,
		defaultBaseRef: runtimeConfig.defaultBaseRef,
		defaultUseWorktree: runtimeConfig.defaultUseWorktree,
		worktreeSetupScript: runtimeConfig.worktreeSetupScript,
		promptShortcuts: runtimeConfig.promptShortcuts,
		hiddenDefaultPromptShortcuts: runtimeConfig.hiddenDefaultPromptShortcuts,
	};
}
