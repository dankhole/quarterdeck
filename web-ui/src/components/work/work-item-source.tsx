import type { WorkItem, WorkItemDetailResponse, WorkItemState, WorkProfileResponse } from "@runtime-contract";
import type { ReactNode, RefObject } from "react";
import { IntegrationExternalLink } from "@/components/integrations/integration-external-link";
import { Button } from "@/components/ui/button";
import { workSourceRequiresHttps } from "@/hooks/work/safe-work-url";
import { WorkHttpsLink } from "./work-https-link";
import { WorkProviderFacts } from "./work-provider-facts";
import {
	getWorkPullRequestDecision,
	hasOwnPullRequestBlocker,
	isClosedPullRequest,
	pullRequestReference,
} from "./work-pull-request";
import { formatWorkDateTime } from "./work-suggestions";

export const WORK_SOURCE_LABEL = {
	slack: "Slack",
	jira: "Jira",
	pull_request: "Pull request",
	jenkins: "Jenkins",
	pagerduty: "PagerDuty",
	datadog: "Datadog",
	outlook: "Outlook",
	waiting: "Waiting",
	manual: "Manual",
} as const;
const STATE_LABEL: Record<WorkItemState, string> = {
	needs_you: "Needs you",
	for_review: "For review",
	watching: "Watching",
	waiting: "Waiting",
	snoozed: "Snoozed",
	done: "Done",
	hidden: "Hidden",
};
const TEXT_CLASS = "whitespace-pre-wrap wrap-anywhere text-sm leading-relaxed";

export function sourceLinkLabel(item: WorkItem) {
	if (item.facet.source === "pull_request")
		return item.facet.provider === "github" ? "Open in GitHub" : "Open in Bitbucket";
	if (item.source === "waiting" || item.source === "manual") return "Open source";
	return `Open in ${WORK_SOURCE_LABEL[item.source]}`;
}

export function WorkItemSourceLink({ item }: { item: WorkItem }) {
	if (!item.url) return null;
	const label = sourceLinkLabel(item);
	if (workSourceRequiresHttps(item.source)) return <WorkHttpsLink url={item.url}>{label}</WorkHttpsLink>;
	return <IntegrationExternalLink url={item.url}>{label}</IntegrationExternalLink>;
}

/** Text from outside Quarterdeck is rendered literally in both detail and approval. */
export function WorkSourceText({ item, showHeadings = false }: { item: WorkItem; showHeadings?: boolean }) {
	return (
		<>
			{showHeadings && item.body && <h3 className="font-semibold">Description</h3>}
			{item.body &&
				(item.source === "jenkins" ? (
					<details className="min-w-0 space-y-2">
						<summary className="cursor-pointer font-medium">Console tail</summary>
						<div
							role="region"
							className="max-h-80 overflow-auto rounded-md border border-border bg-editor p-3 focus-visible:outline-2 focus-visible:outline-border-focus"
							tabIndex={0}
							aria-label="Jenkins console tail"
						>
							<pre className="font-mono text-xs leading-relaxed whitespace-pre-wrap text-text-primary wrap-anywhere">
								{item.body}
							</pre>
						</div>
					</details>
				) : (
					<p className={TEXT_CLASS}>{item.body}</p>
				))}
			{showHeadings && item.messages.length > 0 && <h3 className="font-semibold">Discussion</h3>}
			{item.messages.map((message) => (
				<div className="space-y-1 border-l border-border pl-3" key={message.id}>
					<p className="text-xs text-text-secondary">
						{message.fromMe ? "You" : (message.author ?? "Unknown author")} · {formatWorkDateTime(message.at)}
					</p>
					<p className={TEXT_CLASS}>{message.text}</p>
				</div>
			))}
		</>
	);
}

export function WorkItemSource({
	detail,
	profile,
	sourceAnchor,
	onOpenItem,
	controls,
	prioritizeOwnBlocker,
}: {
	detail: WorkItemDetailResponse;
	profile: WorkProfileResponse | null;
	sourceAnchor: RefObject<HTMLDivElement | null>;
	onOpenItem: (id: string) => void;
	controls?: ReactNode;
	prioritizeOwnBlocker?: boolean;
}) {
	const { item, children, why } = detail;
	const pr = item.facet.source === "pull_request" ? item.facet : null;
	const closedPr = isClosedPullRequest(item);
	const showBlocker = prioritizeOwnBlocker && hasOwnPullRequestBlocker(item);
	const decision = getWorkPullRequestDecision(item);
	const displayedReasons = new Set([item.reason, pr?.exclusionReason, pr?.verificationNote]);
	const additionalReasons = closedPr ? [] : why.filter((reason) => !displayedReasons.has(reason));
	return (
		<>
			<header className="space-y-2">
				<div className="flex flex-wrap items-center gap-x-3 text-xs text-text-secondary">
					<span>
						{WORK_SOURCE_LABEL[item.source]}
						{!closedPr && ` · ${STATE_LABEL[item.state]}`}
					</span>
					{item.sourceClosed && !closedPr && <span className="text-readable-status-orange">Closed at source</span>}
				</div>
				<h2 className="text-xl leading-snug font-semibold wrap-anywhere">{item.title}</h2>
				{pr && (
					<p className="text-xs text-text-secondary wrap-anywhere">
						{pullRequestReference(pr)} · {pr.authorDisplayName || pr.author || "Unknown author"}
						{pr.commentedByMe && " · You commented"}
					</p>
				)}
				{showBlocker ? (
					<p className="font-semibold text-readable-status-orange wrap-anywhere">{item.reason}</p>
				) : (
					decision && <p className="font-semibold">{decision}</p>
				)}
				{!closedPr && !showBlocker && item.reason !== decision && (
					<p className="text-text-secondary wrap-anywhere">{item.reason}</p>
				)}
				{!closedPr && pr?.exclusionReason && pr.exclusionReason !== item.reason && (
					<p className="text-text-secondary wrap-anywhere">
						{showBlocker && "Excluded from review · "}
						{pr.exclusionReason}
					</p>
				)}
				{!closedPr && pr?.verificationNote && pr.verificationNote !== item.reason && (
					<p className="text-readable-status-orange wrap-anywhere">{pr.verificationNote}</p>
				)}
				{item.changeNote && item.changeNote !== decision && (
					<p className="text-readable-status-orange wrap-anywhere">{item.changeNote}</p>
				)}
				{item.hiddenByRuleId && (
					<p className="text-text-secondary">
						Hidden by{" "}
						{profile?.profile.rules.find(({ id }) => id === item.hiddenByRuleId)?.note ??
							profile?.profile.rules.find(({ id }) => id === item.hiddenByRuleId)?.value ??
							"a profile rule"}
						.
					</p>
				)}
				{item.snoozedUntil !== null && item.state === "snoozed" && (
					<p className="text-text-secondary">Snoozed until {formatWorkDateTime(item.snoozedUntil)}</p>
				)}
				{additionalReasons.length > 0 && (
					<details className="text-text-secondary">
						<summary className="cursor-pointer">Why is this here?</summary>
						<ul className="list-disc pl-5">
							{additionalReasons.map((reason, index) => (
								<li key={`${index}:${reason}`}>{reason}</li>
							))}
						</ul>
					</details>
				)}
				{item.url && (
					<div ref={sourceAnchor}>
						<WorkItemSourceLink item={item} />
					</div>
				)}
			</header>
			{controls}
			<section aria-label="Source content" className="space-y-3">
				{pr && !closedPr && pr.blockers.length > 0 && (
					<div className="space-y-1.5">
						<h3 className="font-semibold">Blockers and discussion</h3>
						<ul className="list-disc space-y-1 pl-5 text-text-secondary wrap-anywhere">
							{pr.blockers.map((blocker, index) => (
								<li key={`${index}:${blocker.kind}`}>{blocker.summary}</li>
							))}
						</ul>
					</div>
				)}
				{item.facet.source === "jira" && (
					<p className="text-text-secondary">
						{item.facet.key} · {item.facet.status}
						{item.facet.assignee ? ` · ${item.facet.assignee}` : ""}
					</p>
				)}
				{item.facet.source === "waiting" && (
					<p className="text-text-secondary">
						{item.facet.askedOf ? `Waiting on ${item.facet.askedOf}. ` : ""}
						{item.facet.followUpAt !== null ? `Follow up ${formatWorkDateTime(item.facet.followUpAt)}.` : ""}
					</p>
				)}
				<WorkProviderFacts facet={item.facet} />
				<WorkSourceText item={item} showHeadings={pr !== null} />
				{children.length > 0 && (
					<div>
						<h3 className="font-semibold">Related items</h3>
						{children.map((child) => (
							<div key={child.id}>
								<Button size="sm" variant="ghost" onClick={() => onOpenItem(child.id)}>
									{child.title}
								</Button>
							</div>
						))}
					</div>
				)}
			</section>
		</>
	);
}
