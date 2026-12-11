import type { RuntimeCheckItem } from "@runtime-contract";
import { Link2, RefreshCw } from "lucide-react";
import { type Dispatch, type SetStateAction, useId, useState } from "react";
import { IntegrationExternalLink } from "@/components/integrations/integration-external-link";
import { LinkTaskDialog } from "@/components/integrations/link-task-dialog";
import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";
import { applyLinkChange } from "@/hooks/integrations/task-integration-links";
import { useTaskIntegrationStatus } from "@/hooks/integrations/task-integration-status-provider";
import type { IntegrationLinkKind, TaskLinkChange } from "@/hooks/integrations/use-link-task-dialog";
import type { BoardCard, BoardData, ReviewTaskWorktreeSnapshot } from "@/types";
import { checkItemLabels, presentJiraIssue, presentPullRequest } from "@/utils/integration-status-presentation";

function CheckList({ items, truncated }: { items: RuntimeCheckItem[]; truncated: boolean }) {
	if (items.length === 0) return null;
	return (
		<>
			<ul aria-label="Checks" className="m-0 list-none divide-y divide-border p-0 text-[13px]">
				{items.map((item, index) => (
					<li
						key={`${item.name}:${item.url}:${index}`}
						className="flex min-w-0 items-baseline justify-between gap-3 py-1.5"
					>
						<IntegrationExternalLink url={item.url} className="min-w-0">
							{item.name || "Unnamed check"}
						</IntegrationExternalLink>
						<span className={cn("shrink-0", item.state === "failed" ? "text-status-red" : "text-text-secondary")}>
							{checkItemLabels[item.state]}
						</span>
					</li>
				))}
			</ul>
			{truncated && (
				<p className="m-0 text-xs text-text-secondary">More checks are available on the pull request.</p>
			)}
		</>
	);
}

function StatusMeta({
	problem,
	stale,
	lastChecked,
}: {
	problem?: string | null;
	stale: boolean;
	lastChecked?: string | null;
}) {
	const text = [problem, stale ? "Stale — last reported status" : null, lastChecked].filter(Boolean).join(" · ");
	return text ? <p className="m-0 text-xs leading-5 text-text-secondary">{text}</p> : null;
}

function LinkControls({
	kind,
	linked,
	onLink,
	onUnlink,
}: {
	kind: IntegrationLinkKind;
	linked: boolean;
	onLink: (kind: IntegrationLinkKind) => void;
	onUnlink: (kind: IntegrationLinkKind) => void;
}) {
	const name = kind === "pull_request" ? "PR" : "Jira";
	return (
		<div className="flex flex-wrap gap-1">
			<Button size="sm" variant="ghost" onClick={() => onLink(kind)}>
				{linked ? `Replace ${name}` : `Link ${name}`}
			</Button>
			{linked && (
				<Button size="sm" variant="ghost" onClick={() => onUnlink(kind)}>
					Unlink {name}
				</Button>
			)}
		</div>
	);
}

export function TaskIntegrationPanel({
	projectId,
	card,
	localWorktree,
	setBoard,
}: {
	projectId: string;
	card: BoardCard;
	localWorktree: Pick<ReviewTaskWorktreeSnapshot, "headCommit" | "changedFiles"> | null;
	setBoard: Dispatch<SetStateAction<BoardData>>;
}): React.ReactElement {
	const id = useId();
	const statuses = useTaskIntegrationStatus(card, projectId);
	const [linkKind, setLinkKind] = useState<IntegrationLinkKind | null>(null);
	const [refreshing, setRefreshing] = useState(false);
	const { pullRequestLink, jiraLink } = card;
	const hasLinks = !!(pullRequestLink || jiraLink);
	const prStatus = statuses.pullRequest;
	const jiraStatus = statuses.jira;
	const checking = !!statuses.projectId;
	const pr = pullRequestLink
		? presentPullRequest(
				{
					...prStatus,
					entry: prStatus?.entry,
					linkId: pullRequestLink.linkId,
					now: prStatus?.now ?? Date.now(),
					checking,
				},
				{ local: localWorktree, includeCheckItems: true },
			)
		: null;
	const jira = jiraLink
		? presentJiraIssue({
				...jiraStatus,
				entry: jiraStatus?.entry,
				linkId: jiraLink.linkId,
				now: jiraStatus?.now ?? Date.now(),
				checking,
			})
		: null;
	const mayRefresh =
		!!statuses.refreshTask && ((!!pr && pr.trackable !== false) || (!!jira && jira.trackable !== false));

	const changeLink = (change: TaskLinkChange) => {
		setBoard((current) => applyLinkChange(current, card, change));
		setLinkKind(null);
	};
	const unlink = (kind: IntegrationLinkKind) => changeLink({ kind, value: null });
	const refresh = async () => {
		if (!statuses.refreshTask || refreshing) return;
		setRefreshing(true);
		try {
			await statuses.refreshTask(card.id);
		} finally {
			setRefreshing(false);
		}
	};
	const prior = linkKind === "pull_request" ? pullRequestLink : jiraLink;

	return (
		<details className="shrink-0 border-b border-border bg-surface-1">
			<summary className="cursor-pointer px-3 py-2 text-xs font-semibold text-text-primary hover:bg-surface-2 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-border-focus">
				<span className="inline-flex min-w-0 flex-wrap items-center gap-x-2 align-middle">
					<Link2 size={14} aria-hidden="true" />
					Task links
					{hasLinks ? (
						<span className="font-normal text-text-secondary">
							{[pullRequestLink && `PR #${pullRequestLink.number}`, jiraLink?.key].filter(Boolean).join(" · ")}
						</span>
					) : null}
				</span>
			</summary>
			<div className="max-h-[min(45dvh,26rem)] overflow-y-auto px-3 pb-3">
				<div className="max-w-3xl space-y-4">
					{mayRefresh && (
						<Button
							size="sm"
							variant="ghost"
							icon={<RefreshCw size={14} />}
							disabled={refreshing}
							onClick={() => void refresh()}
						>
							{refreshing ? "Refreshing…" : "Refresh statuses"}
						</Button>
					)}
					<section aria-labelledby={`${id}-pr`} className="min-w-0 space-y-1.5">
						<div className="flex flex-wrap items-center gap-x-3 gap-y-1">
							<h3 id={`${id}-pr`} className="m-0 text-sm font-semibold">
								{pullRequestLink ? `PR #${pullRequestLink.number}` : "Pull request"}
								{pr?.state && <span className="ml-2 font-normal text-text-secondary">{pr.state}</span>}
							</h3>
							<LinkControls
								kind="pull_request"
								linked={!!pullRequestLink}
								onLink={setLinkKind}
								onUnlink={unlink}
							/>
						</div>
						{pr && pullRequestLink ? (
							<>
								{pr.title && <p className="m-0 text-sm wrap-anywhere">{pr.title}</p>}
								<div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-[13px] text-text-secondary">
									<IntegrationExternalLink url={pullRequestLink.url}>Open PR</IntegrationExternalLink>
									{pr.checks && <span>{pr.checks}</span>}
									{pr.review && <span>{pr.review}</span>}
								</div>
								{pr.reviewerCounts && <p className="m-0 text-xs text-text-secondary">{pr.reviewerCounts}</p>}
								<StatusMeta {...pr} />
								{pr.divergence && <p className="m-0 text-xs text-status-orange">{pr.divergence}</p>}
								<CheckList items={pr.checkItems} truncated={pr.checksTruncated} />
							</>
						) : null}
					</section>
					<section aria-labelledby={`${id}-jira`} className="min-w-0 space-y-1.5 border-t border-border pt-2">
						<div className="flex flex-wrap items-center gap-x-3 gap-y-1">
							<h3 id={`${id}-jira`} className="m-0 text-sm font-semibold">
								{jiraLink?.key ?? "Jira issue"}
							</h3>
							<LinkControls kind="jira" linked={!!jiraLink} onLink={setLinkKind} onUnlink={unlink} />
						</div>
						{jira && jiraLink ? (
							<>
								{jira.title && <p className="m-0 text-sm wrap-anywhere">{jira.title}</p>}
								<div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-[13px] text-text-secondary">
									<IntegrationExternalLink url={jiraLink.url}>Open Jira issue</IntegrationExternalLink>
									{jira.status && <span className="wrap-anywhere">{jira.status}</span>}
								</div>
								<StatusMeta {...jira} />
							</>
						) : null}
					</section>
				</div>
			</div>
			{linkKind && (
				<LinkTaskDialog
					key={JSON.stringify([linkKind, prior?.linkId])}
					projectId={projectId}
					kind={linkKind}
					replacing={!!prior}
					onConfirm={changeLink}
					onClose={() => setLinkKind(null)}
				/>
			)}
		</details>
	);
}
