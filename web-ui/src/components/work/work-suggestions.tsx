import {
	type WorkItem,
	type WorkReviewFinding,
	type WorkSuggestion,
	type WorkSuggestionFeature,
	type WorkSuggestionOutput,
	workSuggestionVersion,
} from "@runtime-contract";
import type { ReactNode } from "react";
import { MarkdownPreview } from "@/components/shared/markdown-preview";
import { Button } from "@/components/ui/button";

export const SUGGESTION_LABEL: Record<WorkSuggestionFeature, string> = {
	triage: "Triage",
	summary: "Summary",
	reply_draft: "Reply draft",
	pr_review: "First-pass review",
	suggested_task: "Suggested task",
	waiting_detection: "Waiting for replies",
	follow_up: "Follow-up",
	daily_summary: "Daily summary",
	meeting_prep: "Meeting prep",
};
export const SUGGESTION_STATUS: Record<WorkSuggestion["status"], string> = {
	queued: "Queued",
	running: "Preparing…",
	succeeded: "Ready",
	failed: "Failed",
	cancelled: "Cancelled",
	skipped_limit: "Automatic limit reached",
};
const workDateTime = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
export function formatWorkDateTime(timestamp: number): string {
	const date = new Date(timestamp);
	return Number.isFinite(date.getTime()) ? workDateTime.format(date) : "Time unavailable";
}

const PLAIN_TEXT = "whitespace-pre-wrap wrap-anywhere";

function SuggestionOutput({
	output,
	onProposeFinding,
}: {
	output: WorkSuggestionOutput;
	onProposeFinding?: (finding: WorkReviewFinding) => void;
}) {
	switch (output.feature) {
		case "triage":
			return <p className={PLAIN_TEXT}>{output.reason}</p>;
		case "summary":
			return <p className={PLAIN_TEXT}>{output.summary}</p>;
		case "reply_draft":
			return (
				<>
					<p className={PLAIN_TEXT}>{output.text}</p>
					<p className="text-text-secondary">{output.rationale}</p>
				</>
			);
		case "pr_review":
			return (
				<>
					<p className={PLAIN_TEXT}>{output.summary}</p>
					{output.risks.length > 0 && (
						<ul className="list-disc space-y-1 pl-5">
							{output.risks.map((risk, index) => (
								<li key={`${index}:${risk}`}>{risk}</li>
							))}
						</ul>
					)}
					{output.findings.map((finding, index) => (
						<div key={`${index}:${finding.title}`} className="space-y-1 border-l border-border pl-3">
							<p className="font-semibold wrap-anywhere">
								{finding.title} <span className="font-normal text-text-secondary">· {finding.severity}</span>
							</p>
							{finding.path && (
								<p className="font-mono text-xs wrap-anywhere text-text-secondary">
									{finding.path}
									{finding.line ? `:${finding.line}` : ""}
								</p>
							)}
							<p className={PLAIN_TEXT}>{finding.body}</p>
							{onProposeFinding && (
								<Button
									size="sm"
									variant="ghost"
									aria-label={`Propose comment: ${finding.title}`}
									onClick={() => onProposeFinding(finding)}
								>
									Propose comment
								</Button>
							)}
						</div>
					))}
				</>
			);
		case "suggested_task":
			return (
				<>
					<p className="font-semibold">{output.title}</p>
					<p className={PLAIN_TEXT}>{output.prompt}</p>
				</>
			);
		case "waiting_detection":
			return (
				<ul className="list-disc space-y-1 pl-5">
					{output.waits.map((wait, index) => (
						<li key={`${index}:${wait.messageId}`}>{wait.summary}</li>
					))}
				</ul>
			);
		case "follow_up":
			return (
				<>
					<p className="font-semibold wrap-anywhere">{output.question}</p>
					<p className={PLAIN_TEXT}>{output.answer}</p>
				</>
			);
		case "meeting_prep":
			return (
				<>
					<p className={PLAIN_TEXT}>{output.brief}</p>
					{output.questions.length > 0 && (
						<div className="space-y-1">
							<p className="font-semibold">Questions to bring</p>
							<ul className="list-disc space-y-1 pl-5 wrap-anywhere">
								{output.questions.map((question, index) => (
									<li key={`${index}:${question}`}>{question}</li>
								))}
							</ul>
						</div>
					)}
				</>
			);
		case "daily_summary":
			return (
				<div className="kb-markdown-rendered min-w-0 wrap-anywhere">
					<MarkdownPreview content={output.markdown} scope="standalone" />
				</div>
			);
	}
}

export function WorkSuggestionCard({
	suggestion,
	item,
	controls,
	controlResult,
	onDraftReply,
	onProposeFinding,
}: {
	suggestion: WorkSuggestion;
	/** The item the suggestion belongs to; omitted for item-less suggestions such as daily summaries. */
	item?: Pick<WorkItem, "facet" | "sourceVersion">;
	controls?: ReactNode;
	controlResult?: ReactNode;
	onDraftReply?: (text: string, suggestionId: string) => void;
	onProposeFinding?: (finding: WorkReviewFinding, suggestionId: string) => void;
}) {
	const currentVersion = item ? workSuggestionVersion(item, suggestion.feature) : undefined;
	const outdated = currentVersion !== undefined && suggestion.basedOnVersion !== currentVersion;
	const reply = suggestion.output?.feature === "reply_draft" ? suggestion.output : null;
	const agent = suggestion.agent;
	const model = agent.claudeOptions?.model ?? agent.codexOptions?.model ?? agent.piOptions?.model;
	return (
		<article className="space-y-2 border-b border-border py-3 text-sm last:border-b-0">
			<div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
				<h4 className="font-semibold">{SUGGESTION_LABEL[suggestion.feature]}</h4>
				{outdated ? (
					<span className="text-readable-status-orange">Out of date</span>
				) : (
					<span className="text-text-secondary">{SUGGESTION_STATUS[suggestion.status]}</span>
				)}
			</div>
			<p className="text-xs wrap-anywhere text-text-secondary">
				{formatWorkDateTime(suggestion.createdAt)} · {agent.agentId}
				{model ? ` · ${model}` : ""}
				{suggestion.costUsd === null ? "" : ` · $${suggestion.costUsd.toFixed(3)}`}
				{suggestion.basedOnVersion && currentVersion !== undefined
					? ` · Source version ${suggestion.basedOnVersion}`
					: ""}
			</p>
			{suggestion.error && <p className="text-readable-status-orange wrap-anywhere">{suggestion.error}</p>}
			{suggestion.output && (
				<SuggestionOutput
					output={suggestion.output}
					onProposeFinding={
						!outdated && onProposeFinding ? (finding) => onProposeFinding(finding, suggestion.id) : undefined
					}
				/>
			)}
			{((!outdated && reply && onDraftReply) || controls) && (
				<div className="flex flex-wrap gap-2">
					{!outdated && reply && onDraftReply && (
						<Button size="sm" onClick={() => onDraftReply(reply.text, suggestion.id)}>
							Propose reply
						</Button>
					)}
					{controls}
				</div>
			)}
			{controlResult}
		</article>
	);
}
