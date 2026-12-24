import type { WorkWatch } from "@runtime-contract";
import { Button } from "@/components/ui/button";
import { removeRow, updateRow } from "@/hooks/work-settings/work-profile-form";
import { CheckField, fieldGrid, NumberField, SelectField, TextField, WorkGroup } from "./fields";

const rules = [
	{ value: "all", label: "All messages" },
	{ value: "questions", label: "Questions only" },
	{ value: "mentions", label: "Mentions only" },
] as const;
const toggles = [
	["directMessages", "Direct and group messages"],
	["mentions", "Mentions of me"],
	["groupMentions", "Mentions of my user groups"],
	["threads", "Threads I participate in"],
] as const;

export function SlackWatch({
	value,
	onChange,
}: {
	value: WorkWatch["slack"];
	onChange: (value: WorkWatch["slack"]) => void;
}) {
	const { channelGroups } = value;
	return (
		<WorkGroup title="Slack">
			<div className={fieldGrid}>
				{toggles.map(([key, label]) => (
					<CheckField
						key={key}
						label={label}
						checked={value[key]}
						onChange={(checked) => onChange({ ...value, [key]: checked })}
					/>
				))}
			</div>
			{channelGroups.map((group, index) => {
				const update = (patch: Partial<typeof group>) =>
					onChange({ ...value, channelGroups: updateRow(channelGroups, index, { ...group, ...patch }) });
				return (
					<WorkGroup
						key={group.id}
						title={`Channel group ${index + 1}`}
						removeLabel="Remove channel group"
						onRemove={() => onChange({ ...value, channelGroups: removeRow(channelGroups, index) })}
					>
						<div className={fieldGrid}>
							<TextField
								label="Group name"
								value={group.name}
								maxLength={120}
								onChange={(name) => update({ name })}
							/>
							<TextField
								label="Channel IDs (comma-separated)"
								value={group.channelIds.join(",")}
								onChange={(ids) => update({ channelIds: ids.split(",") })}
							/>
							<NumberField
								label="Check interval (minutes)"
								value={group.intervalMinutes}
								min={1}
								max={1440}
								onChange={(interval) => update({ intervalMinutes: interval ?? Number.NaN })}
							/>
							<SelectField
								label="Show"
								choices={rules}
								value={group.rule}
								onChange={(rule) => update({ rule })}
							/>
						</div>
					</WorkGroup>
				);
			})}
			<Button
				size="dialog"
				disabled={channelGroups.length >= 50}
				onClick={() =>
					onChange({
						...value,
						channelGroups: [
							...channelGroups,
							{ id: crypto.randomUUID(), name: "", channelIds: [], intervalMinutes: 5, rule: "all" },
						],
					})
				}
			>
				Add Slack channel group
			</Button>
		</WorkGroup>
	);
}
