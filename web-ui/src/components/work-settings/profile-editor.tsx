import {
	createWorkReviewPolicy,
	type WorkConnections,
	type WorkProfileResponse,
	type WorkProfileSettings,
	type WorkReviewPolicy,
} from "@runtime-contract";
import { useCallback, useLayoutEffect, useRef, useState } from "react";
import type { SettingsProject } from "@/components/settings/settings-navigation";
import { Button } from "@/components/ui/button";
import { pruneReviewPolicies, setReviewPolicy } from "@/hooks/work-settings/review-policy-form";
import type { RunWorkOperation } from "@/hooks/work-settings/use-work-operation";
import { validateWorkProfile } from "@/hooks/work-settings/work-profile-form";
import { workSettingsErrorCode, workSettingsQueries } from "@/hooks/work-settings/work-settings-queries";
import { useTrpcQuery } from "@/runtime/use-trpc-query";
import type { AgentPickerContext } from "./agent-settings-fields";
import { AiEditor } from "./ai-editor";
import { DatadogWatch, PagerDutyWatch } from "./alert-watch";
import { ConnectionsEditor } from "./connections-editor";
import { helpText, NumberField, rowActions, SettingsDisclosure, TextField, WorkError } from "./fields";
import { JenkinsWatch } from "./jenkins-watch";
import { JiraWatch } from "./jira-watch";
import { NoiseRulesEditor } from "./noise-rules-editor";
import { WorkNotificationSettings } from "./notification-settings";
import { OutlookWatch } from "./outlook-watch";
import { PullRequestWatch } from "./pull-request-watch";
import { ScheduleEditor } from "./schedule-editor";
import { SlackWatch } from "./slack-watch";
import { TemplatesEditor } from "./templates-editor";

interface ProfileEditorProps {
	profileId: string;
	projects: readonly SettingsProject[];
	agentContext: AgentPickerContext;
	disabled: boolean;
	active: boolean;
	run: RunWorkOperation;
	onDirtyChange: (dirty: boolean) => void;
	onSetActive: () => Promise<void>;
	onExport: () => Promise<void>;
	onDelete: (profile: WorkProfileSettings) => void;
}

interface ProfileDraft {
	profile: WorkProfileSettings;
	/** Restore these on opt-in within this edit, but never send them to the runtime. */
	disabledReviewPolicies: ReadonlyMap<string, WorkReviewPolicy>;
}

export function ProfileEditor(props: ProfileEditorProps) {
	const { profileId, projects, agentContext, active, run, onDirtyChange, onSetActive, onExport, onDelete } = props;
	const queryFn = useCallback(() => workSettingsQueries.profile(profileId), [profileId]);
	const query = useTrpcQuery({ enabled: true, queryFn, retainDataOnError: true });
	const [edit, setEdit] = useState<ProfileDraft | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [conflict, setConflict] = useState(false);
	const [deleted, setDeleted] = useState(false);
	const [announcement, setAnnouncement] = useState<string | null>(null);
	const [aiOpen, setAiOpen] = useState(false);
	const [editorRevision, setEditorRevision] = useState(0);
	const saveButton = useRef<HTMLButtonElement>(null);
	const saved = query.data;
	const draft = edit?.profile;
	const profile = draft ?? saved?.profile;
	const dirty = !!draft;
	const profileMissing = deleted || workSettingsErrorCode(query.error) === "NOT_FOUND";
	const disabled = props.disabled || profileMissing;
	const discardRequiresReload = conflict && !profileMissing;
	useLayoutEffect(() => {
		onDirtyChange(dirty);
	}, [dirty, onDirtyChange]);

	const update = (
		patch: Partial<WorkProfileSettings>,
		disabledReviewPolicies = edit?.disabledReviewPolicies ?? new Map<string, WorkReviewPolicy>(),
	) => {
		if (!profile || disabled) return;
		const next = { ...profile, ...patch };
		// Returning to the saved review policy shouldn't prompt a save. Keep any disabled
		// draft available for restoration, and never clear unrelated or conflicting edits.
		const revertedPolicy =
			!conflict &&
			disabledReviewPolicies.size === 0 &&
			patch.watch &&
			patch.watch.pullRequests.reviewPolicies !== profile.watch.pullRequests.reviewPolicies &&
			JSON.stringify(next, (_, value: unknown) => (Number.isNaN(value) ? "invalid number" : value)) ===
				JSON.stringify(saved?.profile);
		setEdit(revertedPolicy ? null : { profile: next, disabledReviewPolicies });
		if (!conflict) setError(null);
		setAnnouncement(null);
	};
	const changeReviewPolicyEnabled = (hostId: string, enabled: boolean) => {
		if (!profile) return;
		const { watch } = profile;
		const disabledPolicies = new Map(edit?.disabledReviewPolicies);
		const current = watch.pullRequests.reviewPolicies?.find((policy) => policy.hostId === hostId);
		const restored = enabled ? (disabledPolicies.get(hostId) ?? createWorkReviewPolicy(hostId)) : undefined;
		if (enabled) disabledPolicies.delete(hostId);
		else if (current) disabledPolicies.set(hostId, current);
		update(
			{ watch: { ...watch, pullRequests: setReviewPolicy(watch.pullRequests, hostId, restored) } },
			disabledPolicies,
		);
	};
	const updateConnections = (connections: WorkConnections) => {
		if (!profile) return;
		const bitbucketIds = new Set(
			connections.gitHosts.filter((host) => host.provider === "bitbucket_server").map((host) => host.id),
		);
		const disabledPolicies = new Map(edit?.disabledReviewPolicies);
		for (const id of disabledPolicies.keys()) if (!bitbucketIds.has(id)) disabledPolicies.delete(id);
		update(
			{
				connections,
				watch: {
					...profile.watch,
					pullRequests: pruneReviewPolicies(profile.watch.pullRequests, connections.gitHosts),
				},
			},
			disabledPolicies,
		);
	};
	const accept = (response: WorkProfileResponse) => {
		query.setData(response);
	};
	const clearDraft = () => {
		setEdit(null);
		setConflict(false);
		setError(null);
		setEditorRevision((value) => value + 1);
		setAiOpen(false);
	};
	const reload = () =>
		void run(async () => {
			const response = await query.refetch();
			if (!response) {
				setError("Could not reload this Work profile. Your edits are unchanged.");
				return;
			}
			clearDraft();
		});
	const saveProfile = () => {
		if (!draft || conflict || profileMissing) return;
		const validated = validateWorkProfile(draft);
		if ("error" in validated) {
			setError(validated.error);
			return;
		}
		void run(async () => {
			try {
				accept(await workSettingsQueries.save(validated.profile, draft.updatedAt));
				setEdit(null);
				setError(null);
				setAnnouncement("Work profile saved.");
			} catch (error) {
				const code = workSettingsErrorCode(error);
				if (code === "CONFLICT") {
					setConflict(true);
					setError(
						"This Work profile changed elsewhere. Your edits weren’t saved. Reload to discard them and use the latest profile.",
					);
				} else if (code === "NOT_FOUND") {
					setDeleted(true);
					setError("This Work profile no longer exists. Your edits weren’t saved.");
				} else if (code === "PRECONDITION_FAILED") {
					setError(
						"Could not save the profile because a saved token couldn’t be removed. Unlock your system credential store and try again.",
					);
					await query.refetch();
				} else {
					setError("Could not save this Work profile. Check the settings and try again.");
				}
			}
		});
	};

	if (profileMissing && !dirty) return <WorkError>This Work profile no longer exists.</WorkError>;
	if (!saved || !profile) {
		return query.isError ? (
			<div className="space-y-2">
				<WorkError>Could not load this Work profile.</WorkError>
				<Button size="dialog" onClick={() => void query.refetch()}>
					Retry loading profile
				</Button>
			</div>
		) : (
			<p role="status" className={helpText}>
				Loading profile…
			</p>
		);
	}

	const togglePaused = () =>
		void run(async () => {
			setError(null);
			try {
				accept(await workSettingsQueries.setPaused(profileId, !saved.profile.paused));
				setAnnouncement(saved.profile.paused ? "Work profile resumed." : "Work profile paused.");
			} catch {
				setError("Could not change whether this profile checks sources. Try again.");
			}
		});
	return (
		<div className="space-y-4">
			<div className="space-y-2">
				<TextField
					label="Profile name"
					value={profile.name}
					maxLength={80}
					disabled={disabled}
					onChange={(name) => update({ name })}
				/>
				<p className={helpText}>
					{saved.profile.paused ? "Paused · no background checks" : "Not paused"}
					{active ? " · Active in Work" : ""}
				</p>
				{!dirty && (
					<div className={rowActions}>
						{!active ? (
							<Button size="dialog" disabled={disabled} onClick={() => void onSetActive()}>
								Set active in Work
							</Button>
						) : null}
						<Button size="dialog" disabled={disabled} onClick={togglePaused}>
							{saved.profile.paused ? "Resume profile" : "Pause profile"}
						</Button>
						<Button size="dialog" disabled={disabled} onClick={() => void onExport()}>
							Export template
						</Button>
						<Button size="dialog" variant="ghost" disabled={disabled} onClick={() => onDelete(saved.profile)}>
							Delete profile…
						</Button>
					</div>
				)}
				{!dirty && error ? <WorkError>{error}</WorkError> : null}
				{announcement ? (
					<p role="status" className={helpText}>
						{announcement}
					</p>
				) : null}
			</div>
			<fieldset key={editorRevision} className="m-0 min-w-0 border-0 p-0" disabled={disabled}>
				<SettingsDisclosure title="Connections">
					<ConnectionsEditor
						value={profile.connections}
						onChange={updateConnections}
						saved={saved}
						dirty={dirty}
						run={run}
						onCredentialUpdated={accept}
					/>
				</SettingsDisclosure>
				<SettingsDisclosure title="What to watch">
					<PullRequestWatch
						value={profile.watch.pullRequests}
						hosts={profile.connections.gitHosts}
						projects={projects}
						onChange={(pullRequests) => update({ watch: { ...profile.watch, pullRequests } })}
						onPolicyEnabledChange={changeReviewPolicyEnabled}
						onShowProfileSave={() => {
							saveButton.current?.scrollIntoView?.({ block: "center" });
							saveButton.current?.focus({ preventScroll: true });
						}}
					/>
					<JiraWatch
						value={profile.watch.jira}
						projects={projects}
						templates={profile.templates}
						onChange={(jira) => update({ watch: { ...profile.watch, jira } })}
					/>
					<SlackWatch
						value={profile.watch.slack}
						onChange={(slack) => update({ watch: { ...profile.watch, slack } })}
					/>
					{(profile.connections.jenkins.length > 0 || profile.watch.jenkins.jobs.length > 0) && (
						<JenkinsWatch
							value={profile.watch.jenkins}
							connections={profile.connections}
							projects={projects}
							onChange={(jenkins) => update({ watch: { ...profile.watch, jenkins } })}
						/>
					)}
					{profile.connections.pagerduty && (
						<PagerDutyWatch
							value={profile.watch.pagerduty}
							onChange={(pagerduty) => update({ watch: { ...profile.watch, pagerduty } })}
						/>
					)}
					{profile.connections.datadog && (
						<DatadogWatch
							value={profile.watch.datadog}
							onChange={(datadog) => update({ watch: { ...profile.watch, datadog } })}
						/>
					)}
					{profile.connections.outlook && (
						<OutlookWatch
							value={profile.watch.outlook}
							onChange={(outlook) => update({ watch: { ...profile.watch, outlook } })}
						/>
					)}
				</SettingsDisclosure>
				<SettingsDisclosure title="AI" onOpenChange={setAiOpen}>
					{aiOpen ? (
						<AiEditor value={profile.ai} agentContext={agentContext} onChange={(ai) => update({ ai })} />
					) : null}
				</SettingsDisclosure>
				<SettingsDisclosure title="Start task templates">
					<TemplatesEditor
						value={profile.templates}
						projects={projects}
						agentContext={agentContext}
						onChange={(templates) => update({ templates })}
					/>
				</SettingsDisclosure>
				<SettingsDisclosure title="Schedule & limits">
					<ScheduleEditor
						schedule={profile.schedule}
						limits={profile.limits}
						practiceMode={profile.practiceMode}
						onScheduleChange={(schedule) => update({ schedule })}
						onLimitsChange={(limits) => update({ limits })}
						onPracticeChange={(practiceMode) => update({ practiceMode })}
					/>
				</SettingsDisclosure>
				<SettingsDisclosure title="Notifications">
					<WorkNotificationSettings
						value={profile.notifications}
						onChange={(notifications) => update({ notifications })}
					/>
				</SettingsDisclosure>
				<SettingsDisclosure title="Noise rules">
					<NoiseRulesEditor rules={profile.rules} onChange={(rules) => update({ rules })} />
				</SettingsDisclosure>
				<SettingsDisclosure title="Item retention">
					<NumberField
						label="Keep done and hidden items (days)"
						value={profile.limits.closedRetentionDays}
						min={1}
						max={365}
						onChange={(days) =>
							update({ limits: { ...profile.limits, closedRetentionDays: days ?? Number.NaN } })
						}
					/>
				</SettingsDisclosure>
			</fieldset>
			{dirty && (
				<section aria-label="Unsaved profile changes" className="space-y-2 border-t border-border pt-3">
					<p className={helpText}>These edits apply only to this Work profile.</p>
					{error ? <WorkError>{error}</WorkError> : null}
					<div className={rowActions}>
						<Button
							ref={saveButton}
							size="dialog"
							variant="primary"
							disabled={disabled || conflict}
							onClick={saveProfile}
						>
							Save profile
						</Button>
						<Button size="dialog" disabled={props.disabled} onClick={discardRequiresReload ? reload : clearDraft}>
							{discardRequiresReload ? "Discard edits and reload profile" : "Discard profile edits"}
						</Button>
					</div>
				</section>
			)}
		</div>
	);
}
