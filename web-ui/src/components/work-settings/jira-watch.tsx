import type { WorkTaskTemplate, WorkWatch } from "@runtime-contract";
import type { SettingsProject } from "@/components/settings/settings-navigation";
import { Button } from "@/components/ui/button";
import { removeRow, updateRow } from "@/hooks/work-settings/work-profile-form";
import { fieldGrid, NumberField, ProjectPicker, SelectField, TextArea, TextField, WorkGroup } from "./fields";

const kinds = [
	{ value: "board", label: "Agile board" },
	{ value: "filter", label: "JQL filter" },
] as const;

export function JiraWatch({
	value,
	projects,
	templates,
	onChange,
}: {
	value: WorkWatch["jira"];
	projects: readonly SettingsProject[];
	templates: readonly WorkTaskTemplate[];
	onChange: (value: WorkWatch["jira"]) => void;
}) {
	const { boards, routes } = value;
	return (
		<WorkGroup title="Jira">
			{boards.map((board, index) => {
				const update = (patch: Partial<typeof board>) =>
					onChange({ ...value, boards: updateRow(boards, index, { ...board, ...patch }) });
				return (
					<WorkGroup
						key={board.id}
						title={`Board or filter ${index + 1}`}
						removeLabel="Remove board or filter"
						onRemove={() => onChange({ ...value, boards: removeRow(boards, index) })}
					>
						<div className={fieldGrid}>
							<TextField label="Name" value={board.name} maxLength={120} onChange={(name) => update({ name })} />
							<SelectField
								label="Watch by"
								choices={kinds}
								value={board.kind}
								onChange={(kind) => update({ kind })}
							/>
						</div>
						{board.kind === "board" ? (
							<NumberField
								label="Board ID"
								min={1}
								max={Number.MAX_SAFE_INTEGER}
								value={board.boardId}
								onChange={(boardId) => update({ boardId })}
							/>
						) : (
							<TextArea
								label="JQL query"
								value={board.jql ?? ""}
								maxLength={4000}
								onChange={(jql) => update({ jql: jql || null })}
							/>
						)}
					</WorkGroup>
				);
			})}
			<Button
				size="dialog"
				disabled={boards.length >= 20}
				onClick={() =>
					onChange({
						...value,
						boards: [...boards, { id: crypto.randomUUID(), name: "", kind: "board", boardId: null, jql: null }],
					})
				}
			>
				Add Jira board or filter
			</Button>
			{routes.map((route, index) => {
				const update = (patch: Partial<typeof route>) =>
					onChange({ ...value, routes: updateRow(routes, index, { ...route, ...patch }) });
				const choices = [
					{ value: "", label: "No default template" },
					...templates.map((template) => ({ value: template.id, label: template.name || "Unnamed template" })),
				];
				if (route.templateId && !templates.some((template) => template.id === route.templateId))
					choices.push({ value: route.templateId, label: "Template no longer available" });
				return (
					// Routes have no row ID; their editable keys must not remount controlled inputs.
					<WorkGroup
						key={index}
						title={`Project route ${index + 1}`}
						removeLabel="Remove project route"
						onRemove={() => onChange({ ...value, routes: removeRow(routes, index) })}
					>
						<div className={fieldGrid}>
							<TextField
								label="Jira project key"
								value={route.jiraProjectKey}
								placeholder="ACME"
								maxLength={32}
								onChange={(jiraProjectKey) => update({ jiraProjectKey })}
							/>
							<ProjectPicker
								projects={projects}
								value={route.projectId || null}
								emptyLabel="Choose a project"
								onChange={(projectId) => update({ projectId: projectId ?? "" })}
							/>
							<SelectField
								label="Default Start task template"
								value={route.templateId ?? ""}
								choices={choices}
								onChange={(templateId) => update({ templateId: templateId || null })}
							/>
						</div>
					</WorkGroup>
				);
			})}
			<Button
				size="dialog"
				disabled={routes.length >= 100}
				onClick={() =>
					onChange({ ...value, routes: [...routes, { jiraProjectKey: "", projectId: "", templateId: null }] })
				}
			>
				Add Jira project route
			</Button>
		</WorkGroup>
	);
}
