import type { WorkGitHostConnection, WorkReviewPolicy, WorkWatch } from "@runtime-contract";
import { useState } from "react";
import { setReviewPolicy, validateReviewPolicyDraft } from "@/hooks/work-settings/review-policy-form";
import { gitHostSettingsLabel } from "@/hooks/work-settings/work-profile-form";
import { CheckField, helpText, SelectField, WorkError, WorkGroup } from "./fields";
import { ReviewPolicyImport } from "./review-policy-import";
import { ReviewPolicyRules } from "./review-policy-rules";

type PullRequestWatch = WorkWatch["pullRequests"];

const modeChoices = [
	{ value: "eligible", label: "My approval could help" },
	{ value: "assigned", label: "Assigned to me" },
] as const;

const exclusions = [
	{ key: "excludeOwn", label: "Pull requests I opened (still visible in My pull requests)" },
	{ key: "excludeDrafts", label: "Draft pull requests" },
	{ key: "excludeApproved", label: "Pull requests I’ve already approved at this revision" },
	{ key: "excludeSatisfied", label: "Pull requests whose required approvals are already satisfied" },
	{ key: "excludeDoNotMerge", label: "Pull requests marked Do not merge" },
] as const;

export function ReviewPolicyEditor({
	value,
	hosts,
	onChange,
	onPolicyEnabledChange,
	onShowProfileSave,
}: {
	value: PullRequestWatch;
	hosts: readonly WorkGitHostConnection[];
	onChange: (value: PullRequestWatch) => void;
	onPolicyEnabledChange: (hostId: string, enabled: boolean) => void;
	onShowProfileSave: () => void;
}) {
	const [selection, setSelection] = useState<{ id: string; row: number } | null>(null);
	const choices = hosts.flatMap((host, row) =>
		host.provider === "bitbucket_server"
			? [
					{
						host,
						row,
						value: host.id,
						label: `${gitHostSettingsLabel(host, row)}${value.reviewPolicies?.some((policy) => policy.hostId === host.id) ? " · Policy on" : ""}`,
					},
				]
			: [],
	);
	// Saving assigns runtime IDs to new connections. Keep the same row selected if its draft ID changes.
	const selected =
		choices.find(({ value }) => value === selection?.id) ??
		choices.find(({ row }) => row === selection?.row) ??
		choices[0];
	if (!selected) return null;
	const { host } = selected;
	const policy = value.reviewPolicies?.find(({ hostId }) => hostId === host.id);
	const update = (patch: Partial<WorkReviewPolicy>) => {
		if (policy) onChange(setReviewPolicy(value, host.id, { ...policy, ...patch }));
	};
	const validation = policy ? validateReviewPolicyDraft(policy) : null;
	return (
		<WorkGroup title="Bitbucket review policy">
			<SelectField
				label="Bitbucket host"
				choices={choices}
				value={host.id}
				onChange={(id) => {
					const choice = choices.find(({ value }) => value === id);
					if (choice) setSelection({ id, row: choice.row });
				}}
			/>
			<div key={host.id} className="space-y-3">
				<CheckField
					label="Use a review policy for this host"
					checked={!!policy}
					description={
						policy
							? "Turning this off removes this host’s policy when you save and restores the standard filters."
							: "Sorts pull requests from this host without granting permissions or approving anything."
					}
					onChange={(enabled) => onPolicyEnabledChange(host.id, enabled)}
				/>
				{policy ? (
					<>
						<SelectField
							label="Find pull requests to review"
							choices={modeChoices}
							value={policy.mode}
							onChange={(mode) => update({ mode })}
						/>
						<fieldset className="m-0 min-w-0 space-y-1.5 border-0 p-0">
							<legend className="mb-1.5 text-[13px] font-medium text-text-primary">Exclude from review</legend>
							{exclusions.map(({ key, label }) => (
								<CheckField
									key={key}
									label={label}
									checked={policy[key]}
									onChange={(checked) => update({ [key]: checked })}
								/>
							))}
						</fieldset>
						{validation && "error" in validation ? <WorkError>{validation.error}</WorkError> : null}
						<ReviewPolicyRules policy={policy} onChange={update} />
					</>
				) : (
					<p className={helpText}>Work uses its standard pull request filters for this host.</p>
				)}
				<ReviewPolicyImport host={host} value={value} onChange={onChange} onShowProfileSave={onShowProfileSave} />
			</div>
		</WorkGroup>
	);
}
