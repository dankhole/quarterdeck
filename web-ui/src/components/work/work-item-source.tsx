import type { WorkItem, WorkItemDetailResponse, WorkItemState, WorkProfileResponse } from "@runtime-contract";
import type { ReactNode, RefObject } from "react";
import { IntegrationExternalLink } from "@/components/integrations/integration-external-link";
import { Button } from "@/components/ui/button";
import { workSourceRequiresHttps } from "@/hooks/work/safe-work-url";
import { WorkHttpsLink } from "./work-https-link";
import { WorkProviderFacts } from "./work-provider-facts";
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
export function WorkSourceText({ item }: { item: WorkItem }) {
	return (
		<>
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
}: {
	detail: WorkItemDetailResponse;
	profile: WorkProfileResponse | null;
	sourceAnchor: RefObject<HTMLDivElement | null>;
	onOpenItem: (id: string) => void;
	controls?: ReactNode;
}) {
	const { item, children, why } = detail;
	return (
		<>
			<header className="space-y-2">
				<div className="flex flex-wrap items-center gap-x-3 text-xs text-text-secondary">
					<span>
						{WORK_SOURCE_LABEL[item.source]} · {STATE_LABEL[item.state]}
					</span>
					{item.sourceClosed && <span className="text-readable-status-orange">Closed at source</span>}
				</div>
				<h2 className="text-xl leading-snug font-semibold wrap-anywhere">{item.title}</h2>
				<p className="text-text-secondary wrap-anywhere">{item.reason}</p>
				{item.changeNote && <p className="text-readable-status-orange wrap-anywhere">{item.changeNote}</p>}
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
				{why.some((reason) => reason !== item.reason) && (
					<details className="text-text-secondary">
						<summary className="cursor-pointer">Why is this here?</summary>
						<ul className="list-disc pl-5">
							{why.map((reason, index) => (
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
				{item.facet.source === "pull_request" && (
					<div className="space-y-1 text-text-secondary">
						<p className="wrap-anywhere">
							{item.facet.namespace}/{item.facet.repo} #{item.facet.number} ·{" "}
							{item.facet.authorDisplayName ?? item.facet.author}
						</p>
						{item.facet.blockers.length > 0 && (
							<ul className="list-disc pl-5 text-readable-status-orange">
								{item.facet.blockers.map((blocker, index) => (
									<li key={`${index}:${blocker.kind}`}>{blocker.summary}</li>
								))}
							</ul>
						)}
						{item.facet.verificationNote && (
							<p className="text-readable-status-orange">{item.facet.verificationNote}</p>
						)}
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
				<WorkSourceText item={item} />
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
