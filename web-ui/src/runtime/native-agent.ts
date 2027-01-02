import { isRuntimeAgentLaunchSupported } from "@runtime-agent-catalog";
import type { RuntimeAgentId } from "@/runtime/types";
import { getTaskAgentShortLabel, resolveTaskAgentChoice, type TaskAgentConfig } from "@/utils/task-agent-display";
import type { DesktopEnvironmentSnapshot } from "../../../src/shared/desktop-environment-contract";

export function getTaskAgentNavbarHint(
	config: TaskAgentConfig | null | undefined,
	options?: {
		shouldUseNavigationPath?: boolean;
		rememberedAgentId?: RuntimeAgentId | null;
		environment?: Pick<DesktopEnvironmentSnapshot, "ownership" | "source" | "failureReason"> | null;
	},
): string | undefined {
	const environment = options?.environment;
	if (environment?.ownership === "owned" && environment.source === "fallback") {
		return environment.failureReason === "capture_timeout" ? "Shell import timed out" : "Shell import failed";
	}
	if (!config || options?.shouldUseNavigationPath) return undefined;
	const { preferred: selected } = resolveTaskAgentChoice(config, options?.rememberedAgentId);
	if (selected && !selected.installed) {
		const label = getTaskAgentShortLabel(selected.id);
		if (selected.availabilityReason === "feature_missing") return `${label} needs an update`;
		return selected.status === "upgrade_required" ? `${label} version unsupported` : `${label} unavailable`;
	}
	return config.agents.some((agent) => isRuntimeAgentLaunchSupported(agent.id) && agent.installed)
		? undefined
		: "No agents available";
}
