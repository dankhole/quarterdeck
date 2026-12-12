import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getRuntimeAgentCatalogEntry } from "../../core/agent-catalog.js";
import type { WorkAgentSettings } from "../../core/api/work.js";
import { isBinaryAvailableOnPath } from "../../core/index.js";
import type { WorkSuggestionRunner, WorkSuggestionRunResult } from "../types.js";
import { CodexHeadlessAvailability } from "./codex-availability.js";
import { holdSuggestionCustody, pendingSuggestionCleanup, UNCONFIRMED_SUGGESTION_STOP } from "./custody.js";
import type { LocateHeadlessBinary } from "./headless-binary.js";
import { PiHeadlessAvailability } from "./pi-availability.js";
import { type RunWorkProcess, runWorkProcess, workChildEnv } from "./process.js";
import type { ConfirmWorkProcessStopped } from "./process-stop.js";
import { buildWorkSuggestionPrompt, parseWorkSuggestion } from "./prompts/index.js";
import { addSuggestionCost, readSuggestionOutput, suggestionArgs } from "./providers.js";

const MAX_RUN_TIMEOUT_MS = 300_000;

export function createSuggestionRunner(
	deps: {
		runProcess?: RunWorkProcess;
		isBinaryAvailable?: (binary: string) => boolean;
		locatePi?: LocateHeadlessBinary;
		locateCodex?: LocateHeadlessBinary;
		sourceEnv?: NodeJS.ProcessEnv;
	} = {},
): WorkSuggestionRunner {
	const runProcess = deps.runProcess ?? runWorkProcess;
	const available = deps.isBinaryAvailable ?? ((binary: string) => isBinaryAvailableOnPath(binary));
	const headless = {
		pi: new PiHeadlessAvailability(runProcess, deps.locatePi, deps.sourceEnv),
		codex: new CodexHeadlessAvailability(runProcess, deps.sourceEnv, deps.locateCodex),
	};
	const unavailableReason = (agent: WorkAgentSettings): string | null => {
		if (agent.agentId !== "claude") {
			const result = headless[agent.agentId].snapshot();
			return result.ok ? null : result.reason;
		}
		const entry = getRuntimeAgentCatalogEntry(agent.agentId);
		return entry && available(entry.binary) ? null : `${entry?.label ?? "Selected agent"} was not found on PATH.`;
	};
	return {
		isAvailable: (agent) => {
			const reason = unavailableReason(agent);
			if (agent.agentId !== "claude" && reason) void headless[agent.agentId].check().catch(() => undefined);
			return reason === null;
		},
		checkAvailability: async (agent) =>
			agent.agentId === "claude" ? unavailableReason(agent) === null : (await headless[agent.agentId].check()).ok,
		unavailableReason,
		async run(request) {
			let costUsd: number | null = null;
			const fail = (error: string): WorkSuggestionRunResult => ({ ok: false, error, costUsd });
			const unconfirmed = (retry: ConfirmWorkProcessStopped): WorkSuggestionRunResult => ({
				ok: false,
				error: UNCONFIRMED_SUGGESTION_STOP,
				costUsd,
				retryUnconfirmedCleanup: retry,
			});
			const pending = pendingSuggestionCleanup(request.profile.id);
			if (pending) return unconfirmed(pending);
			if (request.signal.aborted) return fail("Suggestion cancelled.");
			const timeoutMs = Math.min(request.timeoutMs, MAX_RUN_TIMEOUT_MS);
			if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return fail("Suggestion timed out.");
			const startedAt = performance.now();
			const timeLeft = () => Math.ceil(timeoutMs - (performance.now() - startedAt));
			const { agent, context } = request;
			const entry = getRuntimeAgentCatalogEntry(agent.agentId);
			if (!entry || (agent.agentId === "claude" && !available(entry.binary)))
				return fail(`${entry?.label ?? "Selected agent"} was not found on PATH.`);
			const reviewPath = request.feature === "pr_review" ? context.reviewWorktreePath : null;
			if (request.feature === "pr_review" && context.diff === null) {
				return fail("A pull request diff is required for this review.");
			}
			const canReadWorktree = agent.agentId === "claude" && reviewPath !== null;
			let privateDir: string | undefined;
			const retain = (confirm: ConfirmWorkProcessStopped): WorkSuggestionRunResult => {
				const retry = holdSuggestionCustody(
					request.profile.id,
					canReadWorktree ? reviewPath : null,
					privateDir,
					confirm,
				);
				privateDir = undefined;
				return unconfirmed(retry);
			};
			try {
				privateDir = await mkdtemp(join(tmpdir(), "quarterdeck-work-suggestion-"));
				const cwd = canReadWorktree && reviewPath ? reviewPath : privateDir;
				const env = workChildEnv(agent.agentId, deps.sourceEnv);
				let binary = entry.binary;
				let disableCodexFeatures: readonly string[] = [];
				if (agent.agentId !== "claude") {
					const probe = await headless[agent.agentId].check(
						AbortSignal.any([request.signal, AbortSignal.timeout(Math.max(1, timeLeft()))]),
					);
					if (!probe.ok && probe.retryCleanup) return retain(probe.retryCleanup);
					if (request.signal.aborted) return fail("Suggestion cancelled.");
					if (timeLeft() <= 0) return fail("Suggestion timed out.");
					if (!probe.ok) return fail(probe.reason);
					binary = probe.binary;
					if (probe.agentId === "codex") disableCodexFeatures = probe.disable;
				}
				const emptyMcpConfig = join(privateDir, "mcp.json");
				if (agent.agentId === "claude") {
					await writeFile(emptyMcpConfig, '{"mcpServers":{}}', { mode: 0o600 });
				}
				const args = suggestionArgs(agent, canReadWorktree, emptyMcpConfig, disableCodexFeatures);
				let repair: string | undefined;
				for (let attempt = 0; attempt < 2; attempt++) {
					if (request.signal.aborted) return fail("Suggestion cancelled.");
					if (timeLeft() <= 0) return fail("Suggestion timed out.");
					const prompt = buildWorkSuggestionPrompt(request, repair);
					const result = await runProcess({
						binary,
						cwd,
						env,
						signal: request.signal,
						args,
						stdin: prompt,
						timeoutMs: timeLeft(),
					});
					if (result.kind === "cleanup_unconfirmed") return retain(result.retryCleanup);
					if (result.kind === "timeout") return fail("Suggestion timed out.");
					if (result.kind === "cancelled") return fail("Suggestion cancelled.");
					if (result.kind === "output_limit") return fail("The suggestion exceeded the output limit.");
					if (result.kind !== "exited") return fail("Could not start the suggestion agent.");
					const response = readSuggestionOutput(agent.agentId, result.stdout);
					costUsd = addSuggestionCost(costUsd, response.costUsd);
					if (request.signal.aborted) return fail("Suggestion cancelled.");
					if (timeLeft() <= 0) return fail("Suggestion timed out.");
					if (result.code !== 0 || response.providerError) {
						if (/unknown option|unexpected argument|unrecognized option/i.test(result.stderr)) {
							return fail(
								"The installed agent does not support required read-only options. Update the agent and retry.",
							);
						}
						return fail("The suggestion agent failed. Check that the agent is signed in and retry.");
					}
					const output = response.text !== null ? parseWorkSuggestion(request, response.text) : null;
					if (output) return { ok: true, output, costUsd };
					repair = response.text ?? "";
				}
				return fail("The agent did not return a valid suggestion. Retry to start a new run.");
			} catch {
				return fail(
					request.signal.aborted ? "Suggestion cancelled." : "Could not prepare a read-only suggestion run.",
				);
			} finally {
				if (privateDir)
					await rm(privateDir, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
			}
		},
	};
}
