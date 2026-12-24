import type { WorkTaskTemplate } from "@runtime-contract";
import { useState } from "react";
import type { SettingsProject } from "@/components/settings/settings-navigation";
import { Button } from "@/components/ui/button";
import { removeRow, updateRow } from "@/hooks/work-settings/work-profile-form";
import { type AgentPickerContext, AgentSettingsFields } from "./agent-settings-fields";
import { CheckField, fieldGrid, helpText, ProjectPicker, SettingsDisclosure, TextArea, TextField } from "./fields";
import { ItemKindFields } from "./item-kind-fields";

function TemplateEditor({
	value,
	onChange,
	onRemove,
	projects,
	agentContext,
}: {
	value: WorkTaskTemplate;
	onChange: (value: WorkTaskTemplate) => void;
	onRemove: () => void;
	projects: readonly SettingsProject[];
	agentContext: AgentPickerContext;
}) {
	const [open, setOpen] = useState(false);
	return (
		<SettingsDisclosure title={value.name || "Unnamed template"} onOpenChange={setOpen}>
			<div className={fieldGrid}>
				<TextField
					label="Template name"
					value={value.name}
					maxLength={120}
					onChange={(name) => onChange({ ...value, name })}
				/>
				<ProjectPicker
					projects={projects}
					value={value.projectId}
					emptyLabel="Use the item's routed project"
					onChange={(projectId) => onChange({ ...value, projectId })}
				/>
				<TextField
					label="Base branch"
					placeholder="Project default"
					value={value.baseRef ?? ""}
					maxLength={255}
					onChange={(baseRef) => onChange({ ...value, baseRef: baseRef || null })}
				/>
				<TextField
					label="New branch pattern"
					placeholder="No new branch"
					value={value.branchPattern ?? ""}
					maxLength={255}
					onChange={(branchPattern) => onChange({ ...value, branchPattern: branchPattern || null })}
				/>
			</div>
			<p className={helpText}>{"Branch fields: {issueKey}, {shortTitle}, {prNumber}, {sourceBranch}, {date}."}</p>
			<TextArea
				label="Starting prompt"
				value={value.promptTemplate}
				maxLength={50000}
				onChange={(promptTemplate) => onChange({ ...value, promptTemplate })}
			/>
			<p className={helpText}>
				{"Prompt fields: {title}, {url}, {body}, {summary}, {findings}, {key}, {author}, {notes}."}
			</p>
			<SettingsDisclosure title="Item kinds · no selection means all">
				<ItemKindFields value={value.appliesTo} onChange={(appliesTo) => onChange({ ...value, appliesTo })} />
			</SettingsDisclosure>
			<CheckField
				label="Use an isolated worktree"
				checked={value.useWorktree}
				onChange={(useWorktree) => onChange({ ...value, useWorktree })}
			/>
			<CheckField
				label="Open the prefilled task editor"
				checked={value.openEditor}
				onChange={(openEditor) => onChange({ ...value, openEditor })}
			/>
			<CheckField
				label="Start the agent when the task is created"
				checked={value.startAgent}
				onChange={(startAgent) => onChange({ ...value, startAgent })}
			/>
			<CheckField
				label="Choose a starting agent for this template"
				checked={!!value.agent}
				onChange={(enabled) => onChange({ ...value, agent: enabled ? { agentId: "claude" } : null })}
			/>
			{open && value.agent ? (
				<AgentSettingsFields
					context={{ ...agentContext, projectId: value.projectId ?? agentContext.projectId }}
					value={value.agent}
					onChange={(agent) => onChange({ ...value, agent })}
				/>
			) : null}
			<Button size="dialog" variant="ghost" onClick={onRemove}>
				Remove template
			</Button>
		</SettingsDisclosure>
	);
}

export function TemplatesEditor({
	value,
	onChange,
	projects,
	agentContext,
}: {
	value: WorkTaskTemplate[];
	onChange: (value: WorkTaskTemplate[]) => void;
	projects: readonly SettingsProject[];
	agentContext: AgentPickerContext;
}) {
	return (
		<div className="space-y-2">
			<p className={helpText}>
				Prefill the project, branch, and starting prompt when turning a work item into a task.
			</p>
			{value.map((template, index) => (
				<TemplateEditor
					key={template.id}
					value={template}
					projects={projects}
					agentContext={agentContext}
					onChange={(next) => onChange(updateRow(value, index, next))}
					onRemove={() => onChange(removeRow(value, index))}
				/>
			))}
			<Button
				size="dialog"
				disabled={value.length >= 50}
				onClick={() =>
					onChange([
						...value,
						{
							id: crypto.randomUUID(),
							name: "New template",
							appliesTo: [],
							projectId: null,
							baseRef: null,
							branchPattern: null,
							promptTemplate: "{title}\n{url}\n\n{body}",
							agent: null,
							useWorktree: true,
							startAgent: false,
							openEditor: true,
						},
					])
				}
			>
				Add task template
			</Button>
		</div>
	);
}
