import type { WorkItemKind } from "@runtime-contract";
import { CheckField, fieldGrid } from "./fields";

const itemKindLabels = {
	pr_review_requested: "Pull request review requested",
	pr_tracked: "Tracked pull request",
	pr_mine: "My pull request",
	pr_reply_needed: "Pull request reply needed",
	pr_waiting_for_replies: "Pull request waiting for replies",
	pr_needs_verification: "Pull request needs verification",
	jira_assigned: "Jira issue assigned to me",
	jira_board: "Jira board issue",
	slack_dm: "Slack direct message",
	slack_mention: "Slack mention",
	slack_group_mention: "Slack group mention",
	slack_thread: "Slack thread",
	slack_channel: "Watched Slack channel",
	build_failed: "Failed Jenkins build",
	build_mine: "My Jenkins build",
	incident_assigned: "PagerDuty incident assigned to me",
	incident_watching: "Watched PagerDuty incident",
	oncall_shift: "PagerDuty on-call shift",
	monitor_alert: "Datadog monitor alert",
	mail: "Outlook mail",
	meeting: "Outlook meeting",
	waiting: "Waiting for a reply",
	manual: "Manual item",
} satisfies Record<WorkItemKind, string>;

function KindFields<T extends string>({
	options,
	value,
	onChange,
}: {
	options: Record<T, string>;
	value: readonly string[];
	onChange: (kind: T, checked: boolean) => void;
}) {
	return (
		<div className={fieldGrid}>
			{(Object.keys(options) as T[]).map((kind) => (
				<CheckField
					key={kind}
					label={options[kind]}
					checked={value.includes(kind)}
					onChange={(checked) => onChange(kind, checked)}
				/>
			))}
		</div>
	);
}

export function ItemKindFields({ value, onChange }: { value: string[]; onChange: (value: string[]) => void }) {
	return (
		<KindFields
			options={itemKindLabels}
			value={value}
			onChange={(kind, checked) => onChange(checked ? [...value, kind] : value.filter((entry) => entry !== kind))}
		/>
	);
}
