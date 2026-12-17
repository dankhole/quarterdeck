import type { WorkConnections, WorkCredentialSlot, WorkProfileResponse } from "@runtime-contract";
import { Button } from "@/components/ui/button";
import type { RunWorkOperation } from "@/hooks/work-settings/use-work-operation";
import {
	getConnectionKey,
	getCredentialScope,
	removeRow,
	updateRow,
	workConnectionLabel,
} from "@/hooks/work-settings/work-profile-form";
import { CredentialControls } from "./credential-controls";
import { fieldGrid, helpText, rowActions, SelectField, TextField, WorkGroup } from "./fields";
import { type CredentialOptions, ProviderConnectionButtons, ProviderConnections } from "./provider-connections";

const gitProviders = [
	{ value: "github", label: "GitHub" },
	{ value: "bitbucket_server", label: "Bitbucket Server / Data Center" },
] as const;
const jiraAuthKinds = [
	{ value: "cloud_basic", label: "Jira Cloud · email and API token" },
	{ value: "bearer", label: "Jira Server / Data Center · personal access token" },
] as const;

interface ConnectionsEditorProps {
	value: WorkConnections;
	onChange: (next: WorkConnections) => void;
	saved: WorkProfileResponse;
	dirty: boolean;
	run: RunWorkOperation;
	onCredentialUpdated: (response: WorkProfileResponse) => void;
}

export function ConnectionsEditor({ value, onChange, saved, dirty, run, onCredentialUpdated }: ConnectionsEditorProps) {
	const { gitHosts, jira, slack } = value;
	const savedConnections = saved.profile.connections;
	const status = (slot: WorkCredentialSlot) => saved.credentials.find((entry) => entry.slot === slot);
	const connectionChanged = (slot: WorkCredentialSlot) =>
		getConnectionKey(savedConnections, slot) !== getConnectionKey(value, slot);
	const affected = saved.credentials.filter(
		({ slot, status }) =>
			status === "saved" && getCredentialScope(savedConnections, slot) !== getCredentialScope(value, slot),
	);
	const credentials = (slot: WorkCredentialSlot, label: string, options?: CredentialOptions) => (
		<CredentialControls
			key={JSON.stringify([slot, getConnectionKey(savedConnections, slot)])}
			profileId={saved.profile.id}
			profileUpdatedAt={saved.profile.updatedAt}
			slot={slot}
			label={label}
			{...options}
			status={status(slot)}
			waitingForSave={connectionChanged(slot)}
			run={run}
			onUpdated={onCredentialUpdated}
		/>
	);

	return (
		<div className="space-y-3">
			<p className={helpText}>
				Tokens are stored in the system credential store. Use only the permissions you need; Work never sends,
				comments, or changes an issue without your approval.
			</p>
			{affected.map(({ slot }) => (
				<p key={slot} role="status" className="m-0 text-[13px] text-readable-status-orange wrap-anywhere">
					{workConnectionLabel(savedConnections, slot)}:{" "}
					{slot === "outlook" ? "Saving will sign you out." : "Saving will remove the saved credential."}
				</p>
			))}
			{gitHosts.map((host, index) => {
				const slot = `git_host:${host.id}`;
				const update = (patch: Partial<typeof host>) =>
					onChange({ ...value, gitHosts: updateRow(gitHosts, index, { ...host, ...patch }) });
				return (
					<WorkGroup
						key={host.id}
						title={`Git host ${index + 1} · ${gitProviders.find(({ value }) => value === host.provider)?.label ?? "Git"}`}
						disclosure={savedConnections.gitHosts.some(({ id }) => id === host.id) ? "closed" : "open"}
						removeLabel="Remove Git host"
						removeAfter
						onRemove={() => onChange({ ...value, gitHosts: removeRow(gitHosts, index) })}
					>
						<div className={fieldGrid}>
							<SelectField
								label="Git provider"
								choices={gitProviders}
								value={host.provider}
								onChange={(provider) => update({ provider })}
							/>
							<TextField
								label="Git host URL"
								value={host.baseUrl}
								placeholder="https://example.com"
								maxLength={2048}
								onChange={(baseUrl) => update({ baseUrl })}
							/>
							<TextField
								label="Git username"
								value={host.username}
								maxLength={255}
								onChange={(username) => update({ username })}
							/>
						</div>
						{credentials(slot, "Git host token")}
						{host.provider === "bitbucket_server" && (
							<p className={helpText}>
								Removing this host or changing its provider also removes its Bitbucket review policy.
							</p>
						)}
					</WorkGroup>
				);
			})}
			{jira && (
				<WorkGroup
					title="Jira"
					disclosure={savedConnections.jira ? "closed" : "open"}
					removeLabel="Remove Jira connection"
					removeAfter
					onRemove={() => onChange({ ...value, jira: null })}
				>
					<div className={fieldGrid}>
						<TextField
							label="Jira URL"
							value={jira.baseUrl}
							placeholder="https://example.com"
							maxLength={2048}
							onChange={(baseUrl) => onChange({ ...value, jira: { ...jira, baseUrl } })}
						/>
						<SelectField
							label="Jira authentication"
							choices={jiraAuthKinds}
							value={jira.authKind}
							onChange={(authKind) => onChange({ ...value, jira: { ...jira, authKind } })}
						/>
						{jira.authKind === "cloud_basic" ? (
							<TextField
								label="Jira account email"
								value={jira.email}
								maxLength={320}
								onChange={(email) => onChange({ ...value, jira: { ...jira, email } })}
							/>
						) : (
							<TextField
								label="Jira username"
								description="Used to confirm the token belongs to you before posting."
								value={jira.username ?? ""}
								maxLength={255}
								onChange={(username) => onChange({ ...value, jira: { ...jira, username } })}
							/>
						)}
					</div>
					{credentials("jira", "Jira token")}
				</WorkGroup>
			)}
			{slack && (
				<WorkGroup
					title="Slack"
					disclosure={savedConnections.slack ? "closed" : "open"}
					removeLabel="Remove Slack connection"
					removeAfter
					onRemove={() => onChange({ ...value, slack: null })}
				>
					<div className={fieldGrid}>
						<TextField
							label="Slack workspace URL"
							value={slack.workspaceUrl}
							placeholder="https://example.slack.com"
							maxLength={2048}
							onChange={(workspaceUrl) => onChange({ ...value, slack: { ...slack, workspaceUrl } })}
						/>
						<TextField
							label="Your Slack user ID"
							value={slack.userId}
							maxLength={64}
							onChange={(userId) => onChange({ ...value, slack: { ...slack, userId } })}
						/>
						<TextField
							label="Your Slack user-group IDs (comma-separated)"
							value={slack.userGroupIds.join(",")}
							onChange={(ids) => onChange({ ...value, slack: { ...slack, userGroupIds: ids.split(",") } })}
						/>
					</div>
					{credentials("slack", "Slack user token")}
					<p className={helpText}>
						Use a user token from an app internal to your Slack workspace. Slack heavily rate-limits distributed
						apps that aren't listed in the Slack Marketplace.
					</p>
				</WorkGroup>
			)}
			<ProviderConnections
				value={value}
				onChange={onChange}
				credentials={credentials}
				saved={saved}
				dirty={dirty}
				run={run}
				onCredentialUpdated={onCredentialUpdated}
			/>
			<div className={rowActions}>
				<Button
					size="dialog"
					disabled={gitHosts.length >= 10}
					onClick={() =>
						onChange({
							...value,
							gitHosts: [
								...gitHosts,
								{ id: crypto.randomUUID(), provider: "github", baseUrl: "", username: "" },
							],
						})
					}
				>
					Add Git host
				</Button>
				{!jira && (
					<Button
						size="dialog"
						onClick={() => onChange({ ...value, jira: { baseUrl: "", authKind: "cloud_basic", email: "" } })}
					>
						Add Jira connection
					</Button>
				)}
				{!slack && (
					<Button
						size="dialog"
						onClick={() => onChange({ ...value, slack: { workspaceUrl: "", userId: "", userGroupIds: [] } })}
					>
						Add Slack connection
					</Button>
				)}
				<ProviderConnectionButtons value={value} onChange={onChange} />
			</div>
		</div>
	);
}
