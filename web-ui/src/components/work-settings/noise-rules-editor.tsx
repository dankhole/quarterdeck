import type { WorkNoiseRule } from "@runtime-contract";
import { Button } from "@/components/ui/button";
import { removeRow, updateRow } from "@/hooks/work-settings/work-profile-form";
import { fieldGrid, helpText, SelectField, TextField, WorkGroup } from "./fields";

const kinds = [
	{ value: "mute_person", label: "Mute person", subject: "Person ID" },
	{ value: "mute_channel", label: "Mute channel", subject: "Channel ID" },
	{ value: "mute_bot", label: "Mute bot", subject: "Bot ID" },
	{ value: "keyword", label: "Hide by keyword or pattern", subject: "Keyword or pattern" },
	{ value: "repository", label: "Hide a repository", subject: "Owner or project key / repository" },
	{ value: "author", label: "Hide an author", subject: "Author username" },
	{ value: "sender", label: "Hide mail from a sender", subject: "Sender email or domain" },
	{
		value: "service",
		label: "Hide a build, incident service, or monitor",
		subject: "Service key (e.g. jenkins:team/service)",
	},
] as const;

export function NoiseRulesEditor({
	rules,
	onChange,
}: {
	rules: WorkNoiseRule[];
	onChange: (rules: WorkNoiseRule[]) => void;
}) {
	return (
		<>
			<p className={helpText}>
				{rules.length === 0
					? "No noise rules. Add a rule to hide matching items without deleting them."
					: "Items that match a rule remain available under Hidden in Work."}
			</p>
			{rules.map((rule, index) => {
				const update = (patch: Partial<WorkNoiseRule>) => onChange(updateRow(rules, index, { ...rule, ...patch }));
				return (
					<WorkGroup
						key={rule.id}
						title={`Rule ${index + 1}`}
						removeLabel="Remove rule"
						onRemove={() => onChange(removeRow(rules, index))}
					>
						<div className={fieldGrid}>
							<SelectField
								label="Match by"
								choices={kinds}
								value={rule.kind}
								onChange={(kind) => update({ kind })}
							/>
							<TextField
								label={kinds.find((kind) => kind.value === rule.kind)?.subject ?? "Match value"}
								value={rule.value}
								maxLength={500}
								onChange={(value) => update({ value })}
							/>
						</div>
						<TextField
							label="Why this is hidden (optional)"
							value={rule.note ?? ""}
							maxLength={500}
							onChange={(note) => update({ note: note || null })}
						/>
					</WorkGroup>
				);
			})}
			<Button
				size="dialog"
				disabled={rules.length >= 500}
				onClick={() =>
					onChange([
						...rules,
						{ id: crypto.randomUUID(), kind: "keyword", value: "", note: null, createdAt: Date.now() },
					])
				}
			>
				Add noise rule
			</Button>
		</>
	);
}
