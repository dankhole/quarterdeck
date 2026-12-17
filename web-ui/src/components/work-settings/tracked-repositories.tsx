import type { WorkGitHostConnection, WorkWatch } from "@runtime-contract";
import { useState } from "react";
import type { SettingsProject } from "@/components/settings/settings-navigation";
import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";
import { gitHostSettingsLabel, removeRow, updateRow } from "@/hooks/work-settings/work-profile-form";
import {
	CheckField,
	fieldGrid,
	helpText,
	ProjectPicker,
	rowActions,
	SelectField,
	TextField,
	WorkGroup,
} from "./fields";

type TrackedRepository = WorkWatch["pullRequests"]["repositories"][number];

export function TrackedRepositories({
	repositories,
	hosts,
	projects,
	onChange,
}: {
	repositories: TrackedRepository[];
	hosts: readonly WorkGitHostConnection[];
	projects: readonly SettingsProject[];
	onChange: (value: TrackedRepository[]) => void;
}) {
	const [filter, setFilter] = useState("");
	const [editing, setEditing] = useState<TrackedRepository | null>(null);
	const editingIndex = editing ? repositories.indexOf(editing) : -1;
	const choices = hosts.map((host, index) => ({ value: host.id, label: gitHostSettingsLabel(host, index) }));
	const hostLabel = new Map(choices.map(({ value, label }) => [value, label]));
	const needle = filter.trim().toLowerCase();
	const rows = repositories.flatMap((repository, index) => {
		const name = [repository.namespace, repository.repo].filter(Boolean).join("/") || "New repository";
		const host = hostLabel.get(repository.hostId) ?? "Unconfigured host";
		return `${name} ${host}`.toLowerCase().includes(needle) ? [{ repository, index, name, host }] : [];
	});
	const update = (patch: Partial<TrackedRepository>) => {
		if (!editing || editingIndex < 0) return;
		const next = { ...editing, ...patch };
		setEditing(next);
		onChange(updateRow(repositories, editingIndex, next));
	};
	return (
		<WorkGroup title={`Tracked repositories (${repositories.length})`}>
			<div className={rowActions}>
				<Button
					size="dialog"
					disabled={!hosts.length || repositories.length >= 200}
					onClick={() => {
						const first = hosts[0];
						if (!first) return;
						const next = { hostId: first.id, namespace: "", repo: "", projectId: null, autoReview: false };
						setFilter("");
						setEditing(next);
						onChange([...repositories, next]);
					}}
				>
					Track repository
				</Button>
			</div>
			{!hosts.length ? (
				<p className={helpText}>Add a Git host under Connections before tracking a repository.</p>
			) : null}
			{repositories.length > 0 ? (
				<TextField type="search" label="Find a tracked repository" value={filter} onChange={setFilter} />
			) : null}
			{rows.length > 0 ? (
				<ul
					aria-label="Tracked repositories"
					className="m-0 max-h-64 list-none divide-y divide-border overflow-y-auto p-0"
				>
					{rows.map(({ repository, index, name, host }) => {
						const selected = index === editingIndex;
						return (
							<li key={index}>
								<Button
									variant="ghost"
									aria-pressed={selected}
									className={cn(
										"h-auto w-full min-w-0 flex-col items-start gap-0 px-2 py-1.5 text-left",
										selected && "bg-surface-2",
									)}
									onClick={() => setEditing(selected ? null : repository)}
								>
									<span className="text-text-primary wrap-anywhere">{name}</span>
									<span className="text-[12px] text-text-secondary wrap-anywhere">
										{host}
										{repository.autoReview ? " · Auto-review on" : ""}
									</span>
								</Button>
							</li>
						);
					})}
				</ul>
			) : repositories.length > 0 ? (
				<p role="status" className={helpText}>
					No tracked repositories match this search.
				</p>
			) : null}
			{editing && editingIndex >= 0 ? (
				<WorkGroup
					title="Edit tracked repository"
					removeLabel="Remove repository"
					onRemove={() => {
						setEditing(null);
						onChange(removeRow(repositories, editingIndex));
					}}
				>
					<div className={fieldGrid}>
						<SelectField
							label="Git host"
							value={editing.hostId}
							choices={
								hostLabel.has(editing.hostId)
									? choices
									: [{ value: editing.hostId, label: "Choose a configured host" }, ...choices]
							}
							onChange={(hostId) => update({ hostId })}
						/>
						<TextField
							label="Owner or project key"
							value={editing.namespace}
							maxLength={255}
							onChange={(namespace) => update({ namespace })}
						/>
						<TextField
							label="Repository name"
							value={editing.repo}
							maxLength={255}
							onChange={(repo) => update({ repo })}
						/>
						<ProjectPicker
							projects={projects}
							value={editing.projectId}
							emptyLabel="Ask when starting a task"
							onChange={(projectId) => update({ projectId })}
						/>
					</div>
					<CheckField
						label="Prepare automatic reviews for this repository"
						description="The AI first-pass review feature must also be set to Prepare automatically."
						checked={editing.autoReview}
						onChange={(autoReview) => update({ autoReview })}
					/>
				</WorkGroup>
			) : null}
		</WorkGroup>
	);
}
