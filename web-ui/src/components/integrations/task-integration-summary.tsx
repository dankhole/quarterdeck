import { CircleX } from "lucide-react";
import { Fragment } from "react";
import { IntegrationExternalLink } from "@/components/integrations/integration-external-link";
import { cn } from "@/components/ui/cn";
import { useTaskIntegrationStatus } from "@/hooks/integrations/task-integration-status-provider";
import type { TaskIntegrationLinks } from "@/hooks/integrations/task-integration-statuses";
import {
	integrationOutcomeLabels,
	presentJiraIssue,
	presentPullRequest,
} from "@/utils/integration-status-presentation";

const linkClass = "kb-task-link-key max-w-full shrink-0 truncate font-semibold [&>span]:truncate [&>svg]:hidden";

function SummaryStatuses({
	parts,
	showFailedChecks = false,
}: {
	parts: readonly (string | null | undefined)[];
	showFailedChecks?: boolean;
}) {
	return (
		<span className="min-w-0 truncate">
			{parts.filter(Boolean).map((part) => (
				<Fragment key={part}>
					<span className="mx-0.5" aria-hidden="true">
						{" "}
						·{" "}
					</span>
					{showFailedChecks && part === "Checks failed" ? (
						<span className="kb-task-failure-text">
							<CircleX size={12} aria-hidden="true" className="mr-1 inline align-[-2px]" />
							{part}
						</span>
					) : part === integrationOutcomeLabels.credential_store_unavailable ? (
						"Credential error"
					) : (
						part
					)}
				</Fragment>
			))}
		</span>
	);
}

export function TaskIntegrationSummary({
	card,
	linkOnly = false,
	compact = false,
}: {
	card: TaskIntegrationLinks;
	linkOnly?: boolean;
	compact?: boolean;
}): React.ReactElement | null {
	const statuses = useTaskIntegrationStatus(card, undefined, linkOnly);
	const { pullRequestLink, jiraLink } = card;
	if (!pullRequestLink && !jiraLink) return null;
	const prEntry = statuses.pullRequest;
	const jiraEntry = statuses.jira;
	const checking = !!statuses.projectId;
	const pr = pullRequestLink
		? presentPullRequest({
				...prEntry,
				entry: prEntry?.entry,
				linkId: pullRequestLink.linkId,
				now: prEntry?.now ?? Date.now(),
				checking,
			})
		: null;
	const jira = jiraLink
		? presentJiraIssue({
				...jiraEntry,
				entry: jiraEntry?.entry,
				linkId: jiraLink.linkId,
				now: jiraEntry?.now ?? Date.now(),
				checking,
			})
		: null;
	const title = [
		pullRequestLink &&
			pr &&
			[`PR #${pullRequestLink.number}`, ...pr.summary, pr.lastChecked].filter(Boolean).join(" · "),
		jiraLink && jira && [jiraLink.key, ...jira.summary, jira.lastChecked].filter(Boolean).join(" · "),
	]
		.filter(Boolean)
		.join(" | ");

	return (
		<div
			className={cn(
				"kb-task-integration-summary kb-meta-text flex min-w-0 items-baseline gap-y-0.5",
				compact ? "gap-x-2 text-[11.5px]" : "mt-2 flex-wrap gap-x-3.5 text-xs",
			)}
			title={title}
		>
			{pullRequestLink && pr ? (
				<span className="flex min-w-0 items-baseline whitespace-nowrap">
					<IntegrationExternalLink
						url={pullRequestLink.url}
						label={`Open pull request #${pullRequestLink.number}`}
						className={linkClass}
					>
						PR #{pullRequestLink.number}
					</IntegrationExternalLink>
					<SummaryStatuses parts={pr.summary} showFailedChecks={pr.checks === "Checks failed"} />
				</span>
			) : null}
			{jiraLink && jira ? (
				<span className="flex min-w-0 items-baseline whitespace-nowrap">
					<IntegrationExternalLink
						url={jiraLink.url}
						label={`Open Jira issue ${jiraLink.key}`}
						className={linkClass}
					>
						{jiraLink.key}
					</IntegrationExternalLink>
					<SummaryStatuses parts={jira.summary} />
				</span>
			) : null}
		</div>
	);
}
