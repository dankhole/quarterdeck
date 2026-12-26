import { type WorkNotificationKind, type WorkProfileSettings, workNotificationKindSchema } from "@runtime-contract";
import { CheckField } from "./fields";

type NotificationSettings = WorkProfileSettings["notifications"];

const kindLabels: Record<WorkNotificationKind, string> = {
	pr_blocked: "My pull request needs attention",
	direct_ask: "Someone asks for my input",
	review_requested: "Someone requests my review",
	review_ready: "A review suggestion is ready",
	incident_assigned: "A PagerDuty incident is assigned to me",
	monitor_alert: "A Datadog monitor needs attention",
	build_failed: "A Jenkins build needs attention",
	meeting_soon: "It’s time to prepare for a meeting",
};

export function WorkNotificationSettings({
	value,
	onChange,
}: {
	value: NotificationSettings;
	onChange: (value: NotificationSettings) => void;
}) {
	return (
		<>
			<CheckField
				label="Show desktop notifications for Work"
				checked={value.desktop}
				description="Notifications respect this profile’s quiet hours and your system notification settings."
				onChange={(desktop) => onChange({ ...value, desktop })}
			/>
			{value.desktop && (
				<fieldset className="min-w-0 space-y-2 pl-6">
					<legend className="mb-2 text-sm font-ui text-muted-label">Notify me when</legend>
					{workNotificationKindSchema.options.map((kind) => (
						<CheckField
							key={kind}
							label={kindLabels[kind]}
							checked={value.kinds.includes(kind)}
							onChange={(checked) =>
								onChange({
									...value,
									kinds: checked ? [...value.kinds, kind] : value.kinds.filter((entry) => entry !== kind),
								})
							}
						/>
					))}
				</fieldset>
			)}
		</>
	);
}
