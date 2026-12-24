import type { WorkAgentSettings } from "../../core/api/work.js";
import { codexDisableArgs } from "./codex-availability.js";
import { workSuggestionInstructions } from "./prompts/index.js";

export const PI_HEADLESS_SAFETY_ARGS = [
	"--offline",
	"--no-approve",
	"--no-session",
	"--no-extensions",
	"--no-mcp",
	"--no-skills",
	"--no-prompt-templates",
	"--no-themes",
	"--no-context-files",
	"--no-tools",
];

export function suggestionArgs(
	agent: WorkAgentSettings,
	canReadWorktree: boolean,
	emptyMcpConfig: string,
	disableCodexFeatures: readonly string[],
): string[] {
	const system = workSuggestionInstructions(canReadWorktree);
	switch (agent.agentId) {
		case "claude":
			return [
				"-p",
				"--output-format",
				"json",
				"--no-session-persistence",
				"--no-chrome",
				// --restricted ignores project/user settings and confines file tools to the cwd.
				// --safe-mode also disables instruction files, hooks, skills, and plugins.
				"--restricted",
				"--safe-mode",
				"--setting-sources",
				"user",
				"--strict-mcp-config",
				`--mcp-config=${emptyMcpConfig}`,
				"--disable-slash-commands",
				"--permission-mode",
				"dontAsk",
				"--permission-prompts",
				"none",
				canReadWorktree ? "--tools=Read,Grep,Glob" : "--tools=",
				"--disallowedTools=Bash,PowerShell,Edit,Write,NotebookEdit,WebFetch,WebSearch",
				"--system-prompt",
				system,
				...(agent.claudeOptions?.model ? ["--model", agent.claudeOptions.model] : []),
				...(agent.claudeOptions?.effort ? ["--effort", agent.claudeOptions.effort] : []),
			];
		case "codex":
			return [
				"--no-daemon",
				// Apply the same feature overrides as the read-only probe.
				...codexDisableArgs(disableCodexFeatures),
				"--ask-for-approval",
				"never",
				"exec",
				"--sandbox",
				"read-only",
				"--ephemeral",
				"--ignore-user-config",
				"--ignore-rules",
				"--skip-git-repo-check",
				"--json",
				"--color",
				"never",
				"-c",
				"mcp_servers={}",
				"-c",
				"project_doc_max_bytes=0",
				"-c",
				"shell_environment_policy.inherit=none",
				"-c",
				'web_search="disabled"',
				"-c",
				`developer_instructions=${JSON.stringify(system)}`,
				...(agent.codexOptions?.model ? ["--model", agent.codexOptions.model] : []),
				...(agent.codexOptions?.reasoningEffort
					? ["-c", `model_reasoning_effort=${JSON.stringify(agent.codexOptions.reasoningEffort)}`]
					: []),
				"--",
				"-",
			];
		case "pi": {
			const model = agent.piOptions?.model;
			return [
				"--print",
				"--mode",
				"json",
				...PI_HEADLESS_SAFETY_ARGS,
				"--system-prompt",
				system,
				...(model ? ["--provider", model.provider, "--model", model.id] : []),
				...(agent.piOptions?.thinkingLevel ? ["--thinking", agent.piOptions.thinkingLevel] : []),
			];
		}
	}
}

interface ProviderOutput {
	text: string | null;
	costUsd: number | null;
	providerError: boolean;
}

function record(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function readJson(content: string): Record<string, unknown> | undefined {
	try {
		return record(JSON.parse(content));
	} catch {
		return undefined;
	}
}

function cost(value: unknown): number | null {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

export function addSuggestionCost(current: number | null, next: number | null): number | null {
	if (current === null && next === null) return null;
	return cost((current ?? 0) + (next ?? 0));
}

export function readSuggestionOutput(agentId: WorkAgentSettings["agentId"], stdout: string): ProviderOutput {
	if (agentId === "claude") {
		const data = readJson(stdout);
		return {
			text: typeof data?.result === "string" ? data.result : null,
			costUsd: cost(data?.total_cost_usd),
			providerError: data?.is_error === true || (typeof data?.subtype === "string" && data.subtype !== "success"),
		};
	}
	let text: string | null = null;
	let costUsd: number | null = null;
	let completed = false;
	let failed = false;
	for (const line of stdout.split("\n")) {
		const event = readJson(line);
		if (!event) continue;
		if (agentId === "codex") {
			if (event.type === "turn.failed") failed = true;
			if (event.type === "turn.completed") {
				completed = true;
				costUsd = cost(event.total_cost_usd) ?? cost(record(event.usage)?.total_cost_usd);
			}
			const item = record(event.item);
			if (event.type === "item.completed" && item?.type === "agent_message" && typeof item.text === "string")
				text = item.text;
		} else {
			if (event.type === "agent_end") completed = true;
			const message = record(event.message);
			if (event.type !== "message_end" || message?.role !== "assistant") continue;
			costUsd = addSuggestionCost(costUsd, cost(record(record(message.usage)?.cost)?.total));
			if (message.stopReason === "aborted" || message.stopReason === "error") failed = true;
			text = Array.isArray(message.content)
				? message.content
						.flatMap((block: unknown) => {
							const part = record(block);
							return part?.type === "text" && typeof part.text === "string" ? [part.text] : [];
						})
						.join("\n")
				: null;
		}
	}
	return { text: completed ? text : null, costUsd, providerError: failed };
}
