import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { UNCONFIRMED_SUGGESTION_STOP } from "./custody.js";
import { type HeadlessBinary, type LocateHeadlessBinary, locateHeadlessBinary } from "./headless-binary.js";
import { type RunWorkProcess, type WorkProcessResult, workChildEnv } from "./process.js";
import type { ConfirmWorkProcessStopped } from "./process-stop.js";

const PROBE_TIMEOUT_MS = 5000;
const DISPLAY_FRESH_MS = 60_000;
const pending = "Codex's read-only features have not yet been verified.";
const missing = "Codex was not found on PATH.";
const incompatible =
	"Could not read the installed Codex feature list. Update Codex and retry; Work will not start Codex without a verified feature list.";
// No optional feature flag is needed to produce a Work suggestion.
const FEATURE_ALLOWLIST = new Set<string>();
const CONTROLLED_FEATURES = new Set([
	"shell_tool",
	"unified_exec",
	"shell_snapshot",
	"hooks",
	"plugins",
	"apps",
	"multi_agent",
	"multi_agent_v2",
]);

interface CodexFeature {
	removed: boolean;
	enabled: boolean;
}

function parseCodexWorkFeatures(output: string): Map<string, CodexFeature> | null {
	if (!output.trim()) return null;
	const features = new Map<string, CodexFeature>();
	for (const line of output.trim().split(/\r?\n/)) {
		// Stages include multiword values such as "under development". Validate every row
		// and the whole toggle name before using it in argv; never ignore unrecognized rows.
		const row =
			/^([a-z][a-z0-9_.-]{0,127})\s+(stable|experimental|under\s+development|deprecated|removed)\s+(true|false)$/.exec(
				line.trim(),
			);
		if (!row || features.has(row[1])) return null;
		const [, name, stage, enabled] = row;
		features.set(name, { removed: stage === "removed", enabled: enabled === "true" });
	}
	return features.has("shell_tool") ? features : null;
}

export function codexDisableArgs(features: readonly string[]): string[] {
	return features.flatMap((name) => ["--disable", name]);
}

type CodexCapabilities = { ok: true; agentId: "codex"; binary: string; disable: readonly string[] };
type CodexUnavailable = { ok: false; reason: string; retryable?: true; retryCleanup?: ConfirmWorkProcessStopped };
type CodexAvailability = CodexCapabilities | CodexUnavailable;

export class CodexHeadlessAvailability {
	private checkedFeatures: { binary: HeadlessBinary; version: string; result: CodexAvailability } | undefined;
	private observed: { identity: string; at: number; result: CodexAvailability } | undefined;
	private probeInFlight: Promise<CodexAvailability> | undefined;
	private unconfirmed: CodexUnavailable | undefined;
	private readonly locate: LocateHeadlessBinary;

	constructor(
		private readonly runProcess: RunWorkProcess,
		private readonly sourceEnv?: NodeJS.ProcessEnv,
		locate?: LocateHeadlessBinary,
	) {
		this.locate = locate ?? (() => locateHeadlessBinary("codex", workChildEnv("codex", sourceEnv)));
	}

	snapshot(): CodexAvailability {
		if (this.unconfirmed) return this.unconfirmed;
		const binary = this.locate();
		if (!binary) return { ok: false, reason: missing };
		return this.freshObservation(binary) ?? { ok: false, reason: pending };
	}

	async check(signal?: AbortSignal): Promise<CodexAvailability> {
		if (this.unconfirmed) {
			const old = this.unconfirmed;
			if (!(await old.retryCleanup?.())) return old;
		}
		const binary = this.locate();
		if (!binary) return { ok: false, reason: missing };
		const observed = this.freshObservation(binary);
		if (!signal && observed && (observed.ok || !observed.retryable)) return observed;
		this.probeInFlight ??= this.probe(binary, signal)
			.then((result): CodexAvailability => {
				if (!result.ok && result.retryCleanup) return result;
				if (this.locate()?.identity !== binary.identity || signal?.aborted) return { ok: false, reason: pending };
				this.observed = { identity: binary.identity, at: Date.now(), result };
				return result;
			})
			.finally(() => {
				this.probeInFlight = undefined;
			});
		return this.probeInFlight;
	}

	private freshObservation(binary: HeadlessBinary): CodexAvailability | undefined {
		const observed = this.observed;
		return observed?.identity === binary.identity && Date.now() - observed.at < DISPLAY_FRESH_MS
			? observed.result
			: undefined;
	}

	private async probe(binary: HeadlessBinary, outerSignal?: AbortSignal): Promise<CodexAvailability> {
		let cwd: string | undefined;
		const failedProbe = (result: WorkProcessResult): CodexUnavailable => {
			if (result.kind !== "cleanup_unconfirmed") return { ok: false, reason: incompatible, retryable: true };
			const heldDir = cwd;
			cwd = undefined;
			const held = {
				ok: false as const,
				reason: UNCONFIRMED_SUGGESTION_STOP,
				retryCleanup: async () => {
					if (!(await result.retryCleanup())) return false;
					if (heldDir) await rm(heldDir, { recursive: true, force: true }).catch(() => undefined);
					if (this.unconfirmed === held) this.unconfirmed = undefined;
					return true;
				},
			};
			this.unconfirmed = held;
			return held;
		};
		try {
			cwd = await mkdtemp(join(tmpdir(), "quarterdeck-work-codex-probe-"));
			const env = workChildEnv("git", this.sourceEnv);
			for (const name of Object.keys(env)) {
				if (/^(?:https?_proxy|all_proxy|no_proxy|ssh_auth_sock)$/i.test(name)) delete env[name];
			}
			const timeout = AbortSignal.timeout(PROBE_TIMEOUT_MS);
			const signal = outerSignal ? AbortSignal.any([outerSignal, timeout]) : timeout;
			const command = {
				binary: binary.path,
				cwd,
				signal,
				timeoutMs: PROBE_TIMEOUT_MS,
				env: {
					...env,
					HOME: cwd,
					USERPROFILE: cwd,
					APPDATA: cwd,
					LOCALAPPDATA: cwd,
					CODEX_HOME: cwd,
					XDG_CONFIG_HOME: cwd,
				},
			};
			const versionOutput = await this.runProcess({ ...command, args: ["--version"] });
			if (versionOutput.kind !== "exited" || versionOutput.code !== 0) return failedProbe(versionOutput);
			const version = /^codex(?:-cli)?\s+(\d+\.\d+\.\d+(?:[-+][a-z0-9.+-]+)?)$/i.exec(
				versionOutput.stdout.trim(),
			)?.[1];
			if (!version)
				return { ok: false, reason: "Could not identify the installed Codex version. Update Codex and retry." };
			const checked = this.checkedFeatures;
			if (
				checked?.binary.path === binary.path &&
				checked.binary.identity === binary.identity &&
				checked.version === version
			)
				return checked.result;
			this.checkedFeatures = undefined;
			const remember = (result: CodexAvailability) => {
				this.checkedFeatures = { binary, version, result };
				return result;
			};
			const featureOutput = await this.runProcess({ ...command, args: ["--no-daemon", "features", "list"] });
			if (featureOutput.kind !== "exited" || featureOutput.code !== 0) return failedProbe(featureOutput);
			const features = parseCodexWorkFeatures(featureOutput.stdout);
			if (!features) return remember({ ok: false, reason: incompatible });
			const disable = [...features].flatMap(([name, feature]) =>
				!FEATURE_ALLOWLIST.has(name) && (feature.enabled || (!feature.removed && CONTROLLED_FEATURES.has(name)))
					? [name]
					: [],
			);
			const effectiveOutput = await this.runProcess({
				...command,
				args: ["--no-daemon", ...codexDisableArgs(disable), "features", "list"],
			});
			if (effectiveOutput.kind !== "exited" || effectiveOutput.code !== 0) return failedProbe(effectiveOutput);
			const effective = parseCodexWorkFeatures(effectiveOutput.stdout);
			if (
				!effective ||
				effective.size !== features.size ||
				[...features].some(([name, value]) => effective.get(name)?.removed !== value.removed)
			)
				return remember({ ok: false, reason: incompatible });
			// Removed rows describe historical switches, not available capabilities. Actual
			// flags must honor --disable; acceptance by the argument parser is not enough.
			const remaining = [...effective].find(
				([name, feature]) => !feature.removed && feature.enabled && !FEATURE_ALLOWLIST.has(name),
			);
			if (remaining)
				return remember({
					ok: false,
					reason: `Codex cannot run safely for Work: ${remaining[0]} remains enabled despite --disable. Update Codex and retry.`,
				});
			return remember({ ok: true, agentId: "codex", binary: binary.path, disable });
		} catch {
			return { ok: false, reason: incompatible, retryable: true };
		} finally {
			if (cwd) await rm(cwd, { recursive: true, force: true }).catch(() => undefined);
		}
	}
}
