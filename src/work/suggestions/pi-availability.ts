import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isSupportedPiVersion, SUPPORTED_PI_VERSIONS } from "../../core/agent-catalog.js";
import { UNCONFIRMED_SUGGESTION_STOP } from "./custody.js";
import { type HeadlessBinary, type LocateHeadlessBinary, locateHeadlessBinary } from "./headless-binary.js";
import { type RunWorkProcess, workChildEnv } from "./process.js";
import type { ConfirmWorkProcessStopped } from "./process-stop.js";
import { PI_HEADLESS_SAFETY_ARGS } from "./providers.js";

const PROBE_TIMEOUT_MS = 5000;
const PROBE_FRESH_MS = 60_000;
const pendingReason = "Pi's read-only mode has not been verified yet. Retry after its local check completes.";
const missingReason = "Pi was not found on PATH.";
const incompatibleReason = `This Pi installation does not support read-only Work suggestions. Use a compatible release from ${SUPPORTED_PI_VERSIONS.join(", ")}.`;

type ProbeResult =
	| { ok: true; agentId: "pi"; binary: string }
	| { ok: false; reason: string; retryable?: true; retryCleanup?: ConfirmWorkProcessStopped };

export class PiHeadlessAvailability {
	private observed: { identity: string; at: number; result: ProbeResult } | undefined;
	private pending: Promise<ProbeResult> | undefined;
	private unconfirmed: Extract<ProbeResult, { ok: false }> | undefined;

	constructor(
		private readonly runProcess: RunWorkProcess,
		private readonly locate: LocateHeadlessBinary = () => locateHeadlessBinary("pi", workChildEnv("pi")),
		private readonly sourceEnv?: NodeJS.ProcessEnv,
	) {}

	snapshot(): ProbeResult {
		if (this.unconfirmed) return this.unconfirmed;
		const binary = this.locate();
		if (!binary) return { ok: false, reason: missingReason };
		return this.fresh(binary) ?? { ok: false, reason: pendingReason };
	}

	async check(signal?: AbortSignal): Promise<ProbeResult> {
		if (this.unconfirmed) {
			const unconfirmed = this.unconfirmed;
			if (!(await unconfirmed.retryCleanup?.())) return unconfirmed;
		}
		const binary = this.locate();
		if (!binary) return { ok: false, reason: missingReason };
		const cached = this.fresh(binary);
		if (cached && !signal && (cached.ok || !cached.retryable)) return cached;
		// Do not trust a cached version for launch: managed wrappers can switch releases
		// without changing on disk. An in-flight probe is safe to share and has its own deadline.
		this.pending ??= this.probe(binary, signal)
			.then((result): ProbeResult => {
				if (!result.ok && result.retryCleanup) return result;
				if (!signal?.aborted && this.locate()?.identity === binary.identity) {
					this.observed = { identity: binary.identity, result, at: Date.now() };
					return result;
				}
				return { ok: false, reason: pendingReason };
			})
			.finally(() => {
				this.pending = undefined;
			});
		return this.pending;
	}

	private fresh(binary: HeadlessBinary): ProbeResult | undefined {
		return this.observed?.identity === binary.identity && Date.now() - this.observed.at < PROBE_FRESH_MS
			? this.observed.result
			: undefined;
	}

	private async probe(binary: HeadlessBinary, outerSignal?: AbortSignal): Promise<ProbeResult> {
		let cwd: string | undefined;
		const retain = (retry: ConfirmWorkProcessStopped): ProbeResult => {
			const heldDir = cwd;
			cwd = undefined;
			const result = {
				ok: false as const,
				reason: UNCONFIRMED_SUGGESTION_STOP,
				retryCleanup: async () => {
					if (!(await retry())) return false;
					if (heldDir) await rm(heldDir, { recursive: true, force: true }).catch(() => undefined);
					if (this.unconfirmed === result) this.unconfirmed = undefined;
					return true;
				},
			};
			this.unconfirmed = result;
			return result;
		};
		try {
			cwd = await mkdtemp(join(tmpdir(), "quarterdeck-work-pi-probe-"));
			// Probe in a blank home, with no credentials, user settings or repository to discover.
			const env: NodeJS.ProcessEnv = {
				...workChildEnv("git", this.sourceEnv),
				HOME: cwd,
				USERPROFILE: cwd,
				PI_CODING_AGENT_DIR: cwd,
				XDG_CONFIG_HOME: cwd,
			};
			delete env.SSH_AUTH_SOCK;
			const timer = AbortSignal.timeout(PROBE_TIMEOUT_MS);
			const signal = outerSignal ? AbortSignal.any([outerSignal, timer]) : timer;
			const defaults = { binary: binary.path, env, cwd, signal, timeoutMs: PROBE_TIMEOUT_MS };
			const version = await this.runProcess({ ...defaults, args: ["--version"] });
			if (version.kind === "cleanup_unconfirmed") return retain(version.retryCleanup);
			if (version.kind !== "exited" || version.code !== 0)
				return {
					ok: false,
					reason: "Could not check the local Pi version. Retry the suggestion.",
					retryable: true,
				};
			if (!isSupportedPiVersion(version.stdout.trim())) return { ok: false, reason: incompatibleReason };
			const help = await this.runProcess({ ...defaults, args: [...PI_HEADLESS_SAFETY_ARGS, "--help"] });
			if (help.kind === "cleanup_unconfirmed") return retain(help.retryCleanup);
			if (help.kind !== "exited" || help.code !== 0)
				return {
					ok: false,
					reason: "Could not verify Pi's read-only flags. Retry with a supported Pi release.",
					retryable: true,
				};
			const flags = new Set([...help.stdout.matchAll(/^\s+((?:--)[a-z-]+)(?=\s|,|$)/gm)].map((match) => match[1]));
			if (![...PI_HEADLESS_SAFETY_ARGS, "--print", "--mode"].every((flag) => flags.has(flag)))
				return { ok: false, reason: incompatibleReason };
			return { ok: true, agentId: "pi", binary: binary.path };
		} catch {
			return { ok: false, reason: "Could not verify Pi's read-only mode. Retry the suggestion.", retryable: true };
		} finally {
			if (cwd) await rm(cwd, { recursive: true, force: true }).catch(() => undefined);
		}
	}
}
