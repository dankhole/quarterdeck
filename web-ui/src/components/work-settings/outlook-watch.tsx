import type { WorkOutlookMailRule, WorkWatch } from "@runtime-contract";
import { Button } from "@/components/ui/button";
import { removeRow, updateRow } from "@/hooks/work-settings/work-profile-form";
import {
	CheckField,
	CommaListField,
	fieldGrid,
	helpText,
	NumberField,
	SelectField,
	TextField,
	WorkGroup,
} from "./fields";

const states = [
	{ value: "needs_you", label: "Needs you" },
	{ value: "for_review", label: "For review" },
	{ value: "watching", label: "Watching" },
] as const;

function OutlookMailRules({
	rules,
	onChange,
}: {
	rules: WorkOutlookMailRule[];
	onChange: (rules: WorkOutlookMailRule[]) => void;
}) {
	return (
		<>
			<p className={helpText}>A rule matches any listed From address or subject phrase.</p>
			{rules.map((rule, index) => {
				const update = (patch: Partial<WorkOutlookMailRule>) =>
					onChange(updateRow(rules, index, { ...rule, ...patch }));
				return (
					<WorkGroup
						key={rule.id}
						title={`Mail rule ${index + 1}`}
						removeLabel="Remove mail rule"
						onRemove={() => onChange(removeRow(rules, index))}
					>
						<div className={fieldGrid}>
							<TextField
								label="Rule name"
								value={rule.name}
								maxLength={120}
								onChange={(name) => update({ name })}
							/>
							<SelectField
								label="Item state"
								value={rule.state}
								choices={states}
								onChange={(state) => update({ state })}
							/>
							<CommaListField
								label="From"
								description="Exact address, or @domain. Separate entries with commas."
								value={rule.fromContains}
								onChange={(fromContains) => update({ fromContains })}
							/>
							<CommaListField
								label="Subject contains"
								value={rule.subjectContains}
								onChange={(subjectContains) => update({ subjectContains })}
							/>
						</div>
					</WorkGroup>
				);
			})}
			<Button
				size="dialog"
				disabled={rules.length >= 50}
				onClick={() =>
					onChange([
						...rules,
						{ id: crypto.randomUUID(), name: "", state: "for_review", fromContains: [], subjectContains: [] },
					])
				}
			>
				Add mail rule
			</Button>
		</>
	);
}

export function OutlookWatch({
	value,
	onChange,
}: {
	value: WorkWatch["outlook"];
	onChange: (value: WorkWatch["outlook"]) => void;
}) {
	return (
		<>
			<WorkGroup title="Outlook mail">
				<CheckField
					label="Watch Outlook mail in Messages"
					checked={value.mail}
					onChange={(mail) => onChange({ ...value, mail })}
				/>
				<CheckField
					label="Include flagged mail even without a rule match"
					checked={value.flagged}
					onChange={(flagged) => onChange({ ...value, flagged })}
				/>
				<OutlookMailRules rules={value.mailRules} onChange={(mailRules) => onChange({ ...value, mailRules })} />
			</WorkGroup>
			<WorkGroup title="Outlook calendar">
				<CheckField
					label="Watch Outlook meetings in Calendar"
					checked={value.calendar}
					onChange={(calendar) => onChange({ ...value, calendar })}
				/>
				<div className={fieldGrid}>
					<NumberField
						label="Show meetings within (hours)"
						value={value.calendarLookaheadHours}
						min={1}
						max={168}
						onChange={(hours) => onChange({ ...value, calendarLookaheadHours: hours ?? Number.NaN })}
					/>
					<NumberField
						label="Meeting lead time (minutes)"
						description="Move meetings to Needs you this many minutes before they start."
						value={value.prepMinutesBefore}
						min={0}
						max={1440}
						onChange={(minutes) => onChange({ ...value, prepMinutesBefore: minutes ?? Number.NaN })}
					/>
				</div>
				<CheckField
					label="Skip solo meetings"
					description="Declined invitations are always skipped."
					checked={value.skipSolo}
					onChange={(skipSolo) => onChange({ ...value, skipSolo })}
				/>
				<CheckField
					label="Skip all-day events"
					checked={value.skipAllDay}
					onChange={(skipAllDay) => onChange({ ...value, skipAllDay })}
				/>
				<CheckField
					label="Skip events shown as free"
					checked={value.skipShowAsFree}
					onChange={(skipShowAsFree) => onChange({ ...value, skipShowAsFree })}
				/>
			</WorkGroup>
		</>
	);
}
