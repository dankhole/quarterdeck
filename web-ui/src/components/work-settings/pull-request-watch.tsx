import type { WorkGitHostConnection, WorkWatch } from "@runtime-contract";
import type { SettingsProject } from "@/components/settings/settings-navigation";
import { Button } from "@/components/ui/button";
import { removeRow, updateRow } from "@/hooks/work-settings/work-profile-form";
import {
	CheckField,
	fieldGrid,
	helpText,
	NumberField,
	ProjectPicker,
	SelectField,
	TextField,
	WorkGroup,
} from "./fields";

export function PullRequestWatch({
	value,
	hosts,
	projects,
	onChange,
}: {
	value: WorkWatch["pullRequests"];
	hosts: readonly WorkGitHostConnection[];
	projects: readonly SettingsProject[];
	onChange: (value: WorkWatch["pullRequests"]) => void;
}) {
	const { repositories } = value;
	return (
		<WorkGroup title="Pull requests">
			<CheckField
				label="Include drafts"
				checked={value.includeDrafts}
				onChange={(includeDrafts) => onChange({ ...value, includeDrafts })}
			/>
			<CheckField
				label="Skip my pull requests for automatic review"
				checked={value.skipOwnForReview}
				onChange={(skipOwnForReview) => onChange({ ...value, skipOwnForReview })}
			/>
			<div className={fieldGrid}>
				<TextField
					label="Authors to auto-review (comma-separated)"
					value={value.autoReviewAuthors.join(",")}
					placeholder="Any author"
					onChange={(authors) => onChange({ ...value, autoReviewAuthors: authors.split(",") })}
				/>
				<NumberField
					label="Maximum changed lines for automatic review"
					min={1}
					max={Number.MAX_SAFE_INTEGER}
					placeholder="No limit"
					value={value.autoReviewMaxChangedLines}
					onChange={(autoReviewMaxChangedLines) => onChange({ ...value, autoReviewMaxChangedLines })}
				/>
			</div>
			{repositories.map((repo, index) => {
				const choices = hosts.map((host, hostIndex) => ({
					value: host.id,
					label: host.baseUrl || `Git host ${hostIndex + 1}`,
				}));
				if (!hosts.some((host) => host.id === repo.hostId))
					choices.unshift({ value: repo.hostId, label: "Choose a configured host" });
				const update = (patch: Partial<typeof repo>) =>
					onChange({ ...value, repositories: updateRow(repositories, index, { ...repo, ...patch }) });
				return (
					// Repositories have no row ID; their editable keys must not remount controlled inputs.
					<WorkGroup
						key={index}
						title={`Tracked repository ${index + 1}`}
						removeLabel="Remove repository"
						onRemove={() => onChange({ ...value, repositories: removeRow(repositories, index) })}
					>
						<div className={fieldGrid}>
							<SelectField
								label="Git host"
								value={repo.hostId}
								choices={choices}
								onChange={(hostId) => update({ hostId })}
							/>
							<TextField
								label="Owner or project key"
								value={repo.namespace}
								maxLength={255}
								onChange={(namespace) => update({ namespace })}
							/>
							<TextField
								label="Repository name"
								value={repo.repo}
								maxLength={255}
								onChange={(name) => update({ repo: name })}
							/>
							<ProjectPicker
								projects={projects}
								value={repo.projectId}
								emptyLabel="Ask when starting a task"
								onChange={(projectId) => update({ projectId })}
							/>
						</div>
						<CheckField
							label="Prepare automatic reviews for this repository"
							description="The AI first-pass review feature must also be set to Prepare automatically."
							checked={repo.autoReview}
							onChange={(autoReview) => update({ autoReview })}
						/>
					</WorkGroup>
				);
			})}
			{!hosts.length ? (
				<p className={helpText}>Add a Git host under Connections before tracking a repository.</p>
			) : null}
			<Button
				size="dialog"
				disabled={!hosts.length || repositories.length >= 200}
				onClick={() => {
					const first = hosts[0];
					if (first)
						onChange({
							...value,
							repositories: [
								...repositories,
								{ hostId: first.id, namespace: "", repo: "", projectId: null, autoReview: false },
							],
						});
				}}
			>
				Track repository
			</Button>
		</WorkGroup>
	);
}
