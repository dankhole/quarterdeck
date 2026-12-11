import { Fragment } from "react";
import { IntegrationExternalLink } from "@/components/integrations/integration-external-link";
import { useTaskIntegrationStatus } from "@/hooks/integrations/task-integration-status-provider";
import type { TaskIntegrationLinks } from "@/hooks/integrations/task-integration-statuses";
import {
	integrationOutcomeLabels,
	presentJiraIssue,
	presentPullRequest,
} from "@/utils/integration-status-presentation";

function SummaryStatuses({ parts }: { parts: readonly (string | null | undefined)[] }) {
	return parts.filter(Boolean).map((part) => (
		<Fragment key={part}>
			<span aria-hidden="true"> · </span>
			{part === integrationOutcomeLabels.credential_store_unavailable ? "Credential error" : part}
		</Fragment>
	));
}

export function TaskIntegrationSummary({
	card,
	linkOnly = false,
}: {
	card: TaskIntegrationLinks;
	linkOnly?: boolean;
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
		<div className="mt-1.5 flex min-w-0 items-baseline gap-2 text-xs leading-5 text-text-secondary" title={title}>
			{pullRequestLink && pr ? (
				<span className="min-w-0 truncate">
					<IntegrationExternalLink
						url={pullRequestLink.url}
						label={`Open pull request #${pullRequestLink.number}`}
						className="align-bottom"
					>
						PR #{pullRequestLink.number}
					</IntegrationExternalLink>
					<SummaryStatuses parts={pr.summary} />
				</span>
			) : null}
			{jiraLink && jira ? (
				<span className="min-w-0 truncate">
					<IntegrationExternalLink
						url={jiraLink.url}
						label={`Open Jira issue ${jiraLink.key}`}
						className="align-bottom"
					>
						{jiraLink.key}
					</IntegrationExternalLink>
					<SummaryStatuses parts={jira.summary} />
				</span>
			) : null}
		</div>
	);
}
