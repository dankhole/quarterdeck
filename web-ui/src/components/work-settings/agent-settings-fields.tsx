import type { WorkAgentSettings } from "@runtime-contract";
import { runtimeClaudeOptionsSchema } from "@runtime-contract";
import { useId } from "react";
import { TaskAgentSelector } from "@/components/task/task-agent-selector";
import { TaskClaudeOptions } from "@/components/task/task-claude-options";
import { TaskCodexOptions } from "@/components/task/task-codex-options";
import { TaskPiOptions } from "@/components/task/task-pi-options";
import { DIALOG_FIELD_LABEL_CLASS } from "@/components/ui/dialog-form-styles";
import { useClassicStyle } from "@/theme/classic-style";
import { getTaskAgentDisplayLabel, TASK_AGENT_ORDER, type TaskAgentDisplayOption } from "@/utils/task-agent-display";
import { helpText } from "./fields";

export interface AgentPickerContext {
	agents: readonly TaskAgentDisplayOption[];
	projectId: string | null;
}

export function AgentSettingsFields({
	context,
	value,
	onChange,
}: {
	context: AgentPickerContext;
	value: WorkAgentSettings;
	onChange: (value: WorkAgentSettings) => void;
}) {
	const classic = useClassicStyle();
	const labelId = useId();
	const agents = TASK_AGENT_ORDER.map(
		(id) => context.agents.find((agent) => agent.id === id) ?? { id, label: getTaskAgentDisplayLabel(id) },
	);
	const persistedEffort = value.claudeOptions?.effort;
	const knownEffort = runtimeClaudeOptionsSchema.shape.effort.safeParse(persistedEffort);
	return (
		<div className="space-y-3">
			<div className={classic ? "min-w-0 space-y-1" : "kb-floating-field kb-floating-picker"}>
				<span id={labelId} className={classic ? DIALOG_FIELD_LABEL_CLASS : "kb-floating-label"}>
					Agent
				</span>
				<TaskAgentSelector
					aria-labelledby={labelId}
					agents={agents}
					value={value.agentId}
					onValueChange={(agentId) => onChange({ agentId })}
				/>
			</div>
			{value.agentId === "claude" && (
				<>
					<TaskClaudeOptions
						value={value.claudeOptions && { model: value.claudeOptions.model, effort: knownEffort.data }}
						onValueChange={(claudeOptions) => onChange({ agentId: "claude", claudeOptions })}
					/>
					{persistedEffort && !knownEffort.success ? (
						<p className={helpText}>
							The saved effort level isn't supported by this version. It stays saved until you change the agent
							options.
						</p>
					) : null}
				</>
			)}
			{value.agentId === "codex" && (
				<TaskCodexOptions
					projectId={context.projectId}
					value={value.codexOptions}
					onValueChange={(codexOptions) => onChange({ agentId: "codex", codexOptions })}
				/>
			)}
			{value.agentId === "pi" && (
				<>
					<TaskPiOptions
						projectId={context.projectId}
						value={value.piOptions}
						onValueChange={(piOptions) => onChange({ agentId: "pi", piOptions })}
					/>
					{!context.projectId ? (
						<p className={helpText}>Register a Quarterdeck project to discover Pi models.</p>
					) : null}
				</>
			)}
		</div>
	);
}
