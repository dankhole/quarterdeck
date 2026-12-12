import type { WorkConnections, WorkJenkinsJob, WorkWatch } from "@runtime-contract";
import type { SettingsProject } from "@/components/settings/settings-navigation";
import { Button } from "@/components/ui/button";
import { removeRow, updateRow } from "@/hooks/work-settings/work-profile-form";
import {
	CheckField,
	CommaListField,
	fieldGrid,
	helpText,
	ProjectPicker,
	SelectField,
	TextField,
	WorkGroup,
} from "./fields";

const scopes = [
	{ value: "all", label: "All failing builds" },
	{ value: "mine", label: "Builds I started or caused" },
	{ value: "pull_requests", label: "Pull request builds" },
] as const;

function hostChoices(
	hosts: WorkConnections["jenkins"] | WorkConnections["gitHosts"],
	selected: string,
	fallback: string,
) {
	const choices = hosts.map((host, index) => ({ value: host.id, label: host.baseUrl || `${fallback} ${index + 1}` }));
	if (!hosts.some((host) => host.id === selected))
		choices.unshift({ value: selected, label: `Choose a configured ${fallback.toLowerCase()}` });
	return choices;
}

function JenkinsJobFields({
	job,
	connections,
	projects,
	update,
}: {
	job: WorkJenkinsJob;
	connections: WorkConnections;
	projects: readonly SettingsProject[];
	update: (patch: Partial<WorkJenkinsJob>) => void;
}) {
	const { repository } = job;
	const firstGitHost = connections.gitHosts[0]?.id;
	return (
		<>
			<div className={fieldGrid}>
				<SelectField
					label="Jenkins controller"
					value={job.hostId}
					choices={hostChoices(connections.jenkins, job.hostId, "Jenkins controller")}
					onChange={(hostId) => update({ hostId })}
				/>
				<TextField
					label="Full job path"
					description="Include folders, for example team/service."
					value={job.jobPath}
					maxLength={1000}
					onChange={(jobPath) => update({ jobPath })}
				/>
				<SelectField
					label="Build scope"
					value={job.scope}
					choices={scopes}
					onChange={(scope) => update({ scope })}
				/>
				<CommaListField
					label="Branches to always watch (comma-separated)"
					value={job.branches}
					placeholder="main"
					onChange={(branches) => update({ branches })}
				/>
				<ProjectPicker
					projects={projects}
					value={job.projectId}
					emptyLabel="Ask when starting a task"
					onChange={(projectId) => update({ projectId })}
				/>
			</div>
			<CheckField
				label="Group builds under their pull request"
				disabled={!firstGitHost && !repository}
				checked={!!repository}
				description={
					firstGitHost || repository ? undefined : "Add a Git host under Connections to link a repository."
				}
				onChange={(linked) =>
					update({ repository: linked && firstGitHost ? { hostId: firstGitHost, namespace: "", repo: "" } : null })
				}
			/>
			{repository && (
				<div className={fieldGrid}>
					<SelectField
						label="Git host"
						value={repository.hostId}
						choices={hostChoices(connections.gitHosts, repository.hostId, "Git host")}
						onChange={(hostId) => update({ repository: { ...repository, hostId } })}
					/>
					<TextField
						label="Owner or project key"
						value={repository.namespace}
						maxLength={255}
						onChange={(namespace) => update({ repository: { ...repository, namespace } })}
					/>
					<TextField
						label="Repository name"
						value={repository.repo}
						maxLength={255}
						onChange={(repo) => update({ repository: { ...repository, repo } })}
					/>
				</div>
			)}
		</>
	);
}

export function JenkinsWatch({
	value,
	connections,
	projects,
	onChange,
}: {
	value: WorkWatch["jenkins"];
	connections: WorkConnections;
	projects: readonly SettingsProject[];
	onChange: (value: WorkWatch["jenkins"]) => void;
}) {
	const first = connections.jenkins[0];
	return (
		<WorkGroup title="Jenkins builds">
			<CheckField
				label="Include unstable builds"
				checked={value.includeUnstable}
				onChange={(includeUnstable) => onChange({ ...value, includeUnstable })}
			/>
			{value.jobs.map((job, index) => (
				<WorkGroup
					key={job.id}
					title={`Jenkins job ${index + 1}`}
					removeLabel="Remove job"
					onRemove={() => onChange({ ...value, jobs: removeRow(value.jobs, index) })}
				>
					<JenkinsJobFields
						job={job}
						connections={connections}
						projects={projects}
						update={(patch) => onChange({ ...value, jobs: updateRow(value.jobs, index, { ...job, ...patch }) })}
					/>
				</WorkGroup>
			))}
			{!first && <p className={helpText}>Add a Jenkins controller under Connections or remove its jobs.</p>}
			<Button
				size="dialog"
				disabled={!first || value.jobs.length >= 200}
				onClick={() => {
					if (!first) return;
					onChange({
						...value,
						jobs: [
							...value.jobs,
							{
								id: crypto.randomUUID(),
								hostId: first.id,
								jobPath: "",
								scope: "all",
								branches: [],
								repository: null,
								projectId: null,
							},
						],
					});
				}}
			>
				Track Jenkins job
			</Button>
		</WorkGroup>
	);
}
