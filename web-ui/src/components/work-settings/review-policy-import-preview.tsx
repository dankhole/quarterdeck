import type { WorkTrackedRepository } from "@runtime-contract";
import type { ReviewPolicyImportPreview } from "@/hooks/work-settings/review-policy-import";
import { CheckField, helpText, SettingsDisclosure } from "./fields";

function RepositoryList({ rows }: { rows: WorkTrackedRepository[] }) {
	return (
		<ul className="m-0 list-disc space-y-1 pl-5 text-[13px] leading-5 text-text-primary wrap-anywhere">
			{rows.map((row, index) => (
				<li key={`${row.namespace}/${row.repo}:${index}`}>
					{row.namespace || "(no project key)"}/{row.repo || "(no repository name)"}
					{row.projectId || row.autoReview ? (
						<span className="text-text-secondary">
							{" — "}
							{[row.projectId ? "Project linked" : null, row.autoReview ? "Automatic review on" : null]
								.filter(Boolean)
								.join(" · ")}
						</span>
					) : null}
				</li>
			))}
		</ul>
	);
}

export function ReviewPolicyImportDetails({
	preview,
	onSubstringChange,
}: {
	preview: ReviewPolicyImportPreview;
	onSubstringChange: (term: string, enabled: boolean) => void;
}) {
	const { added, kept, removed, policy, policyChange, warnings, legacySinglesRepositories } = preview;
	const codeOwnersConfigured = policy.codeOwnersBot && policy.codeOwnersRepositories.length > 0;
	const count = added.length + kept.length;
	const exclusions = [
		policy.excludeOwn && "your PRs",
		policy.excludeDrafts && "drafts",
		policy.excludeApproved && "PRs you approved",
		policy.excludeSatisfied && "PRs with approvals satisfied",
		policy.excludeDoNotMerge && "do-not-merge PRs",
	].filter(Boolean);
	return (
		<div className="min-w-0 space-y-3">
			<p role="status" className="m-0 text-sm font-semibold text-text-primary">
				{count
					? `${count} ${count === 1 ? "repository" : "repositories"} to watch`
					: "No repositories will be watched on this host"}
				<span className="font-normal text-text-secondary">
					{" · "}
					{added.length} new · {kept.length} kept · {removed.length} removed
				</span>
			</p>
			<p className={helpText}>
				{policyChange === "replace" && "Replaces the current review policy with an eligibility policy. "}
				{policyChange === "add" && "Adds an eligibility policy for this host. "}
				New repositories start with automatic review off.
			</p>
			{warnings.map((warning) => (
				<p className={helpText} key={warning}>
					{warning}
				</p>
			))}
			{codeOwnersConfigured && !policy.trustCodeOwnersFallback ? (
				<p className={helpText}>
					Code Owners report evidence is advisory until you confirm the fallback separately in the policy editor
					after applying.
				</p>
			) : null}
			{legacySinglesRepositories !== null ? (
				<fieldset className="m-0 min-w-0 space-y-2 border-0 p-0">
					<legend className="text-[13px] font-medium text-text-primary">Match inside words</legend>
					<p className={helpText}>
						Check a term to match it anywhere, including inside a longer word. Unchecked terms match only whole
						words.{" "}
						{legacySinglesRepositories.length
							? `Only checked terms skip these repositories: ${legacySinglesRepositories.join(", ")}.`
							: "There are no repository exceptions in this file."}
					</p>
					<div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,12rem),1fr))] gap-x-3 gap-y-1">
						{policy.terms.map(({ term, match }) => (
							<div key={term} className="min-w-0 wrap-anywhere">
								<CheckField
									label={term}
									checked={match === "substring"}
									onChange={(enabled) => onSubstringChange(term, enabled)}
								/>
							</div>
						))}
					</div>
				</fieldset>
			) : null}
			<SettingsDisclosure title="Repositories in this preview">
				{[
					{ title: "Keep", rows: kept },
					{ title: "Add", rows: added },
					{ title: "Remove", rows: removed },
				].map(({ title, rows }) =>
					rows.length ? (
						<div key={title} className="min-w-0 space-y-1">
							<p className={helpText}>{title}</p>
							<RepositoryList rows={rows} />
						</div>
					) : null,
				)}
				{count === 0 && removed.length === 0 ? <p className={helpText}>No repositories to add or remove.</p> : null}
			</SettingsDisclosure>
			<SettingsDisclosure title="Filters and ownership in this preview">
				<p className={helpText}>
					{exclusions.length ? `Exclude ${exclusions.join(", ")}.` : "No standard exclusions enabled."}
				</p>
				{policy.terms.length ? (
					<div className="space-y-1">
						<p className={helpText}>Excluded terms</p>
						<ul className="m-0 list-disc pl-5 text-[13px] leading-5 text-text-primary wrap-anywhere">
							{policy.terms.map(({ term, match, exceptRepositories }) => (
								<li key={term}>
									{term} ({match === "word" ? "whole word" : "substring"})
									{exceptRepositories.length ? ` — except ${exceptRepositories.join(", ")}` : ""}
								</li>
							))}
						</ul>
					</div>
				) : (
					<p className={helpText}>No term filters.</p>
				)}
				{policy.deploymentRepositories.length ? (
					<div className="space-y-1">
						<p className={helpText}>
							Deployment repositories:{" "}
							{policy.deploymentRepositories
								.map(({ repository, paths }) => `${repository} (${paths.length} paths)`)
								.join(", ")}
						</p>
						<p className={helpText}>Deployment authors: {policy.deploymentAuthors.join(", ") || "None"}</p>
					</div>
				) : (
					<p className={helpText}>No deployment repositories.</p>
				)}
				<p className={helpText}>
					{codeOwnersConfigured
						? `Code Owners fallback (${policy.trustCodeOwnersFallback ? "confirmed" : "advisory"}): ${policy.codeOwnersBot} on ${policy.codeOwnersRepositories.join(", ")}`
						: "Code Owners fallback is off. It requires both a repository list and a bot username."}
				</p>
			</SettingsDisclosure>
		</div>
	);
}
