import { getRuntimeAgentCatalogEntry } from "@runtime-agent-catalog";
import type { RuntimeAgentDefinition, RuntimeAgentId, RuntimeConfigResponse } from "@/runtime/types";

export interface TaskAgentDisplayOption {
	id: RuntimeAgentId;
	label: string;
	binary?: string;
	command?: string;
	status?: RuntimeAgentDefinition["status"];
	statusMessage?: string | null;
	installed?: boolean | null;
}

export const TASK_AGENT_ORDER: readonly RuntimeAgentId[] = ["claude", "codex", "pi"];

const TASK_AGENT_ORDER_INDEX = new Map(TASK_AGENT_ORDER.map((agentId, index) => [agentId, index] as const));

export function sortTaskAgentOptions<T extends { id: RuntimeAgentId }>(agents: readonly T[]): T[] {
	return [...agents].sort((left, right) => {
		const leftOrderIndex = TASK_AGENT_ORDER_INDEX.get(left.id) ?? Number.MAX_SAFE_INTEGER;
		const rightOrderIndex = TASK_AGENT_ORDER_INDEX.get(right.id) ?? Number.MAX_SAFE_INTEGER;
		return leftOrderIndex - rightOrderIndex;
	});
}

export function getTaskAgentDisplayLabel(agentId: RuntimeAgentId, options?: readonly TaskAgentDisplayOption[]): string {
	return (
		options?.find((agent) => agent.id === agentId)?.label ?? getRuntimeAgentCatalogEntry(agentId)?.label ?? agentId
	);
}

export function getTaskAgentShortLabel(agentId: RuntimeAgentId): string {
	if (agentId === "claude") {
		return "Claude";
	}
	if (agentId === "codex") {
		return "Codex";
	}
	if (agentId === "pi") {
		return "Pi";
	}
	return agentId;
}

export function normalizeTaskAgentId(value: string): RuntimeAgentId | null {
	return TASK_AGENT_ORDER.includes(value as RuntimeAgentId) ? (value as RuntimeAgentId) : null;
}

export function taskAgentAvailabilityLabel(
	agent: Pick<RuntimeAgentDefinition, "status" | "installed" | "availabilityReason">,
): string {
	if (agent.installed) return "Ready";
	switch (agent.availabilityReason) {
		case "probe_timeout":
			return "Check timed out";
		case "probe_failed":
			return "Check failed";
		case "feature_missing":
			return "Update required";
		case "unsupported_version":
			return "Unsupported version";
		case "missing":
			return "Not found";
		default:
			return agent.status === "upgrade_required" ? "Upgrade required" : "Unavailable";
	}
}

export type TaskAgentConfig = Pick<RuntimeConfigResponse, "selectedAgentId" | "agents">;

/** A display fallback is not a preference write or permission to launch. */
export function resolveTaskAgentChoice(
	config: TaskAgentConfig | null | undefined,
	rememberedId?: RuntimeAgentId | null,
) {
	const preferredId = rememberedId ?? config?.selectedAgentId ?? "claude";
	const agents = config?.agents ?? [];
	const preferred = agents.find((agent) => agent.id === preferredId);
	const selected = agents.find((agent) => agent.id === config?.selectedAgentId && agent.installed);
	const effectiveId = preferred?.installed
		? preferredId
		: (selected?.id ?? sortTaskAgentOptions(agents).find((agent) => agent.installed)?.id ?? preferredId);
	return { preferred, effectiveId };
}
