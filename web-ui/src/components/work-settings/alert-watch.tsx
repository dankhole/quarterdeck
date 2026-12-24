import type { WorkWatch } from "@runtime-contract";
import { CheckField, CommaListField, fieldGrid, NumberField, SelectField, TextField, WorkGroup } from "./fields";

const urgencyChoices = [
	{ value: "all", label: "All urgencies" },
	{ value: "high", label: "High only" },
] as const;
const noPriority = [
	{ value: "needs_you", label: "Needs you" },
	{ value: "watching", label: "Watching" },
] as const;
const monitorStates = ["Alert", "Warn", "No Data"] as const;

export function PagerDutyWatch({
	value,
	onChange,
}: {
	value: WorkWatch["pagerduty"];
	onChange: (value: WorkWatch["pagerduty"]) => void;
}) {
	return (
		<WorkGroup title="PagerDuty incidents and shifts">
			<CheckField
				label="Show incidents assigned to me in Needs you"
				checked={value.assignedToMe}
				onChange={(assignedToMe) => onChange({ ...value, assignedToMe })}
			/>
			<CheckField
				label="Show my on-call shifts"
				checked={value.onCallShifts}
				onChange={(onCallShifts) => onChange({ ...value, onCallShifts })}
			/>
			<div className={fieldGrid}>
				<CommaListField
					label="Team IDs (comma-separated)"
					value={value.teamIds}
					onChange={(teamIds) => onChange({ ...value, teamIds })}
				/>
				<CommaListField
					label="Service IDs (comma-separated)"
					value={value.serviceIds}
					onChange={(serviceIds) => onChange({ ...value, serviceIds })}
				/>
				<SelectField
					label="Incident urgency"
					choices={urgencyChoices}
					value={value.urgency}
					onChange={(urgency) => onChange({ ...value, urgency })}
				/>
			</div>
		</WorkGroup>
	);
}

export function DatadogWatch({
	value,
	onChange,
}: {
	value: WorkWatch["datadog"];
	onChange: (value: WorkWatch["datadog"]) => void;
}) {
	return (
		<WorkGroup title="Datadog monitors">
			<div className={fieldGrid}>
				<CommaListField
					label="Monitor tags (comma-separated)"
					value={value.monitorTags}
					placeholder="team:platform"
					onChange={(monitorTags) => onChange({ ...value, monitorTags })}
				/>
				<TextField
					label="Monitor search query (optional)"
					value={value.query ?? ""}
					maxLength={2000}
					onChange={(query) => onChange({ ...value, query: query || null })}
				/>
				<NumberField
					label="Lowest priority in Needs you (1–5)"
					value={value.needsYouMaxPriority}
					min={1}
					max={5}
					placeholder="Any priority"
					onChange={(needsYouMaxPriority) => onChange({ ...value, needsYouMaxPriority })}
				/>
				<SelectField
					label="Alerts with no priority"
					choices={noPriority}
					value={value.unprioritized}
					onChange={(unprioritized) => onChange({ ...value, unprioritized })}
				/>
			</div>
			<fieldset className="min-w-0">
				<legend className="mb-1 text-sm text-text-secondary">Monitor states to watch</legend>
				<div className="flex flex-wrap gap-x-4 gap-y-2">
					{monitorStates.map((state) => (
						<CheckField
							key={state}
							label={state}
							checked={value.states.includes(state)}
							onChange={(checked) =>
								onChange({
									...value,
									states: checked ? [...value.states, state] : value.states.filter((entry) => entry !== state),
								})
							}
						/>
					))}
				</div>
			</fieldset>
			<CheckField
				label="Include muted monitors"
				checked={value.includeMuted}
				onChange={(includeMuted) => onChange({ ...value, includeMuted })}
			/>
		</WorkGroup>
	);
}
