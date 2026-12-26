import type { WorkGitHostConnection, WorkWatch } from "@runtime-contract";
import type { SettingsProject } from "@/components/settings/settings-navigation";
import { CheckField, CommaListField, fieldGrid, NumberField, SettingsDisclosure, WorkGroup } from "./fields";
import { ReviewPolicyEditor } from "./review-policy-editor";
import { TrackedRepositories } from "./tracked-repositories";

export function PullRequestWatch({
	value,
	hosts,
	projects,
	onChange,
	onPolicyEnabledChange,
	onShowProfileSave,
}: {
	value: WorkWatch["pullRequests"];
	hosts: readonly WorkGitHostConnection[];
	projects: readonly SettingsProject[];
	onChange: (value: WorkWatch["pullRequests"]) => void;
	onPolicyEnabledChange: (hostId: string, enabled: boolean) => void;
	onShowProfileSave: () => void;
}) {
	return (
		<WorkGroup title="Pull requests">
			<ReviewPolicyEditor
				value={value}
				hosts={hosts}
				onChange={onChange}
				onPolicyEnabledChange={onPolicyEnabledChange}
				onShowProfileSave={onShowProfileSave}
			/>
			<TrackedRepositories
				repositories={value.repositories}
				hosts={hosts}
				projects={projects}
				onChange={(repositories) => onChange({ ...value, repositories })}
			/>
			<CheckField
				label="Include drafts"
				description="Includes drafts in the review queue for hosts without a review policy and is required for automatic draft reviews. For hosts with a policy, use its Draft pull requests exclusion to set what appears in the queue."
				checked={value.includeDrafts}
				onChange={(includeDrafts) => onChange({ ...value, includeDrafts })}
			/>
			<SettingsDisclosure title="Automatic review defaults">
				<CheckField
					label="Skip my pull requests for automatic review"
					checked={value.skipOwnForReview}
					onChange={(skipOwnForReview) => onChange({ ...value, skipOwnForReview })}
				/>
				<div className={fieldGrid}>
					<CommaListField
						label="Authors to auto-review"
						value={value.autoReviewAuthors}
						placeholder="Any author"
						onChange={(authors) => onChange({ ...value, autoReviewAuthors: authors })}
					/>
					<NumberField
						label="Auto-review line limit"
						description="Maximum changed lines for automatic review."
						min={1}
						max={Number.MAX_SAFE_INTEGER}
						placeholder="No limit"
						value={value.autoReviewMaxChangedLines}
						onChange={(autoReviewMaxChangedLines) => onChange({ ...value, autoReviewMaxChangedLines })}
					/>
				</div>
			</SettingsDisclosure>
		</WorkGroup>
	);
}
