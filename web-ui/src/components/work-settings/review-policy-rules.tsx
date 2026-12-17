import type { WorkReviewPolicy } from "@runtime-contract";
import { Button } from "@/components/ui/button";
import { canTrustCodeOwnersFallback } from "@/hooks/work-settings/review-policy-form";
import { removeRow, updateRow } from "@/hooks/work-settings/work-profile-form";
import {
	CheckField,
	fieldGrid,
	helpText,
	SelectField,
	SettingsDisclosure,
	TextArea,
	TextField,
	WorkGroup,
} from "./fields";

type RuleEditorProps = {
	policy: WorkReviewPolicy;
	onChange: (patch: Partial<WorkReviewPolicy>) => void;
};

const matchChoices = [
	{ value: "substring", label: "Anywhere in the text" },
	{ value: "word", label: "Whole word or phrase" },
] as const;

function ExcludedTerms({ policy: { terms }, onChange }: RuleEditorProps) {
	return (
		<SettingsDisclosure title={`Excluded terms (${terms.length})`}>
			<p className={helpText}>
				A match in the title or repository excludes the pull request. A match only in the description sends it to
				Needs verification. Repository exceptions skip that term for those repositories.
			</p>
			{terms.map((term, index) => {
				const update = (patch: Partial<typeof term>) =>
					onChange({ terms: updateRow(terms, index, { ...term, ...patch }) });
				return (
					<WorkGroup
						key={index}
						title={`Term ${index + 1}`}
						removeLabel="Remove term"
						onRemove={() => onChange({ terms: removeRow(terms, index) })}
					>
						<div className={fieldGrid}>
							<TextField label="Term" value={term.term} maxLength={100} onChange={(term) => update({ term })} />
							<SelectField
								label="Match"
								value={term.match}
								choices={matchChoices}
								onChange={(match) => update({ match })}
							/>
						</div>
						<TextArea
							label="Repository exceptions"
							description="Optional. Enter one project/repository per line."
							value={term.exceptRepositories.join("\n")}
							onChange={(value) => update({ exceptRepositories: value.split("\n") })}
						/>
					</WorkGroup>
				);
			})}
			<Button
				size="dialog"
				disabled={terms.length >= 100}
				onClick={() => onChange({ terms: [...terms, { term: "", match: "substring", exceptRepositories: [] }] })}
			>
				Add excluded term
			</Button>
		</SettingsDisclosure>
	);
}

function DeploymentRules({ policy: { deploymentAuthors, deploymentRepositories }, onChange }: RuleEditorProps) {
	return (
		<SettingsDisclosure title={`Deployment repositories (${deploymentRepositories.length})`}>
			<p className={helpText}>
				Pull requests in these repositories go to Needs verification unless the author is listed and every changed
				path is allowed.
			</p>
			<TextArea
				label="Allowed deployment authors"
				description="Enter one Bitbucket username per line."
				value={deploymentAuthors.join("\n")}
				onChange={(value) => onChange({ deploymentAuthors: value.split("\n") })}
			/>
			{deploymentRepositories.map((repo, index) => {
				const update = (patch: Partial<typeof repo>) =>
					onChange({ deploymentRepositories: updateRow(deploymentRepositories, index, { ...repo, ...patch }) });
				return (
					<WorkGroup
						key={index}
						title={`Deployment repository ${index + 1}`}
						removeLabel="Remove deployment repository"
						onRemove={() => onChange({ deploymentRepositories: removeRow(deploymentRepositories, index) })}
					>
						<TextField
							label="Deployment repository"
							placeholder="project/repository"
							value={repo.repository}
							onChange={(repository) => update({ repository })}
						/>
						<TextArea
							label="Allowed paths"
							description="Enter one case-sensitive path per line, relative to the repository root. Directories include their contents; wildcards are not supported."
							value={repo.paths.join("\n")}
							onChange={(value) => update({ paths: value.split("\n") })}
						/>
					</WorkGroup>
				);
			})}
			<Button
				size="dialog"
				disabled={deploymentRepositories.length >= 200}
				onClick={() =>
					onChange({ deploymentRepositories: [...deploymentRepositories, { repository: "", paths: [] }] })
				}
			>
				Add deployment repository
			</Button>
		</SettingsDisclosure>
	);
}

export function ReviewPolicyRules({ policy, onChange }: RuleEditorProps) {
	const fallbackConfigured = canTrustCodeOwnersFallback(policy);
	return (
		<>
			<ExcludedTerms policy={policy} onChange={onChange} />
			<DeploymentRules policy={policy} onChange={onChange} />
			<SettingsDisclosure title="CODEOWNERS fallback">
				<p className={helpText}>
					If a merge conflict prevents Bitbucket from reporting approval requirements, Work can check the target
					branch’s CODEOWNERS file and a report from a trusted bot for these repositories.
				</p>
				<TextArea
					label="CODEOWNERS repositories"
					description="Enter one project/repository per line."
					value={policy.codeOwnersRepositories.join("\n")}
					onChange={(value) =>
						onChange({ codeOwnersRepositories: value.split("\n"), trustCodeOwnersFallback: false })
					}
				/>
				<TextField
					label="CODEOWNERS bot username"
					description="Leave blank to disable this fallback."
					maxLength={100}
					value={policy.codeOwnersBot}
					onChange={(codeOwnersBot) => onChange({ codeOwnersBot, trustCodeOwnersFallback: false })}
				/>
				<CheckField
					label="Use Code Owners counts to decide review eligibility"
					checked={fallbackConfigured && policy.trustCodeOwnersFallback === true}
					disabled={!fallbackConfigured}
					description="Set a repository list and trusted bot first. Only turn this on if your approval counts in every listed repository and the global Code Owners minimum covers every required approval. Otherwise, Work sends these pull requests to Needs verification."
					onChange={(trustCodeOwnersFallback) => onChange({ trustCodeOwnersFallback })}
				/>
			</SettingsDisclosure>
		</>
	);
}
