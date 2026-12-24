import {
	WORK_DATADOG_SITE_HOSTS,
	type WorkConnections,
	type WorkCredentialSlot,
	type WorkProfileResponse,
	workDatadogSiteSchema,
} from "@runtime-contract";
import type { ComponentProps, ReactNode } from "react";
import { Button } from "@/components/ui/button";
import type { RunWorkOperation } from "@/hooks/work-settings/use-work-operation";
import { removeRow, updateRow } from "@/hooks/work-settings/work-profile-form";
import type { CredentialControls } from "./credential-controls";
import { CommaListField, fieldGrid, helpText, SelectField, TextField, WorkGroup } from "./fields";
import { OutlookSignIn } from "./outlook-sign-in";

const datadogSites = workDatadogSiteSchema.options.map((value) => ({ value, label: value }));

export type CredentialOptions = Pick<ComponentProps<typeof CredentialControls>, "secretName" | "test">;

export function ProviderConnections({
	value,
	onChange,
	credentials,
	saved,
	dirty,
	run,
	onCredentialUpdated,
}: {
	value: WorkConnections;
	onChange: (value: WorkConnections) => void;
	credentials: (slot: WorkCredentialSlot, label: string, options?: CredentialOptions) => ReactNode;
	saved: WorkProfileResponse;
	dirty: boolean;
	run: RunWorkOperation;
	onCredentialUpdated: (response: WorkProfileResponse) => void;
}) {
	const { jenkins, pagerduty, datadog, outlook } = value;
	const savedApiKey = saved.credentials.some(({ slot, status }) => slot === "datadog_api" && status === "saved");
	return (
		<>
			{jenkins.map((host, index) => {
				const update = (patch: Partial<typeof host>) =>
					onChange({ ...value, jenkins: updateRow(jenkins, index, { ...host, ...patch }) });
				return (
					<WorkGroup
						key={host.id}
						title={`Jenkins controller ${index + 1}`}
						disclosure={saved.profile.connections.jenkins.some(({ id }) => id === host.id) ? "closed" : "open"}
						removeLabel="Remove Jenkins controller"
						removeAfter
						onRemove={() => onChange({ ...value, jenkins: removeRow(jenkins, index) })}
					>
						<div className={fieldGrid}>
							<TextField
								label="Jenkins URL"
								value={host.baseUrl}
								placeholder="https://jenkins.example.com"
								maxLength={2048}
								onChange={(baseUrl) => update({ baseUrl })}
							/>
							<TextField
								label="Jenkins user ID"
								value={host.username}
								maxLength={255}
								onChange={(username) => update({ username })}
							/>
						</div>
						<CommaListField
							label="Commit authors that are you"
							description="Comma-separated emails or names. Used when Jenkins can’t match a commit to your user ID."
							value={host.commitAuthors}
							onChange={(commitAuthors) => update({ commitAuthors })}
						/>
						{credentials(`jenkins:${host.id}`, "Jenkins API token")}
					</WorkGroup>
				);
			})}
			{pagerduty && (
				<WorkGroup
					title="PagerDuty"
					disclosure={saved.profile.connections.pagerduty ? "closed" : "open"}
					removeLabel="Remove PagerDuty connection"
					removeAfter
					onRemove={() => onChange({ ...value, pagerduty: null })}
				>
					<div className={fieldGrid}>
						<TextField
							label="PagerDuty API URL"
							value={pagerduty.apiBaseUrl}
							maxLength={2048}
							onChange={(apiBaseUrl) => onChange({ ...value, pagerduty: { ...pagerduty, apiBaseUrl } })}
						/>
						<TextField
							label="PagerDuty web URL"
							value={pagerduty.webUrl}
							placeholder="https://example.pagerduty.com"
							maxLength={2048}
							onChange={(webUrl) => onChange({ ...value, pagerduty: { ...pagerduty, webUrl } })}
						/>
						<TextField
							label="PagerDuty login email"
							type="email"
							value={pagerduty.email}
							maxLength={320}
							onChange={(email) => onChange({ ...value, pagerduty: { ...pagerduty, email } })}
						/>
					</div>
					{credentials("pagerduty", "PagerDuty user API token")}
				</WorkGroup>
			)}
			{datadog && (
				<WorkGroup
					title="Datadog"
					disclosure={saved.profile.connections.datadog ? "closed" : "open"}
					removeLabel="Remove Datadog connection"
					removeAfter
					onRemove={() => onChange({ ...value, datadog: null })}
				>
					<SelectField
						label="Datadog site"
						choices={datadogSites}
						value={datadog.site}
						onChange={(site) => onChange({ ...value, datadog: { site } })}
					/>
					<p className={helpText}>
						Work uses {new URL(WORK_DATADOG_SITE_HOSTS[datadog.site].api).host} for this site.
					</p>
					{credentials("datadog_api", "Datadog API key", { secretName: "key", test: false })}
					{credentials("datadog_app", "Datadog application key", {
						secretName: "key",
						test: { disabled: !savedApiKey },
					})}
					{!savedApiKey && <p className={helpText}>Save both Datadog keys before testing this connection.</p>}
				</WorkGroup>
			)}
			{outlook && (
				<WorkGroup
					title="Outlook mail and calendar"
					disclosure={saved.profile.connections.outlook ? "closed" : "open"}
					removeLabel="Remove Outlook connection"
					removeAfter
					onRemove={() => onChange({ ...value, outlook: null })}
				>
					<p className={helpText}>Use a public-client app registration that your Microsoft tenant allows.</p>
					<div className={fieldGrid}>
						<TextField
							label="Directory (tenant) ID or domain"
							value={outlook.tenantId}
							maxLength={255}
							onChange={(tenantId) => onChange({ ...value, outlook: { ...outlook, tenantId } })}
						/>
						<TextField
							label="Application (client) ID"
							value={outlook.clientId}
							maxLength={64}
							onChange={(clientId) => onChange({ ...value, outlook: { ...outlook, clientId } })}
						/>
					</div>
					<OutlookSignIn saved={saved} waitingForSave={dirty} run={run} onUpdated={onCredentialUpdated} />
				</WorkGroup>
			)}
		</>
	);
}

export function ProviderConnectionButtons({
	value,
	onChange,
}: {
	value: WorkConnections;
	onChange: (value: WorkConnections) => void;
}) {
	const { jenkins, pagerduty, datadog, outlook } = value;
	return (
		<>
			<Button
				size="dialog"
				disabled={jenkins.length >= 10}
				onClick={() =>
					onChange({
						...value,
						jenkins: [...jenkins, { id: crypto.randomUUID(), baseUrl: "", username: "", commitAuthors: [] }],
					})
				}
			>
				Add Jenkins controller
			</Button>
			{!pagerduty && (
				<Button
					size="dialog"
					onClick={() =>
						onChange({
							...value,
							pagerduty: { apiBaseUrl: "https://api.pagerduty.com", webUrl: "", email: "" },
						})
					}
				>
					Add PagerDuty connection
				</Button>
			)}
			{!datadog && (
				<Button size="dialog" onClick={() => onChange({ ...value, datadog: { site: "datadoghq.com" } })}>
					Add Datadog connection
				</Button>
			)}
			{!outlook && (
				<Button
					size="dialog"
					onClick={() => onChange({ ...value, outlook: { tenantId: "", clientId: "", account: "" } })}
				>
					Add Outlook connection
				</Button>
			)}
		</>
	);
}
