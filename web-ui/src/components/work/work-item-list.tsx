import type { WorkItemSummary, WorkListTab, WorkSourceHealth, WorkSourceKind } from "@runtime-contract";
import {
	BellDot,
	CircleCheck,
	ClipboardCheck,
	Clock3,
	ListTodo,
	type LucideIcon,
	MessageCircle,
	MessageCircleReply,
	Play,
} from "lucide-react";
import { useId } from "react";
import { Button } from "@/components/ui/button";
import { Tooltip } from "@/components/ui/tooltip";
import { WORK_SOURCE_LABEL } from "./work-item-source";
import {
	getWorkPullRequestDecision,
	hasOwnPullRequestBlocker,
	isClosedPullRequest,
	pullRequestReference,
	workPullRequestReplyLabels,
} from "./work-pull-request";
import { formatWorkDateTime } from "./work-suggestions";

export const TAB_LABEL: Record<WorkListTab, string> = {
	needs_you: "Needs you",
	messages: "Messages",
	pull_requests: "Pull requests",
	jira: "Jira",
	builds: "Builds",
	alerts: "Alerts",
	calendar: "Calendar",
	waiting: "Waiting",
	hidden: "Hidden",
	done: "Done",
};
const HEALTH_STATUS: Record<WorkSourceHealth["status"], string> = {
	ok: "Up to date",
	checking: "Checking…",
	incomplete: "Results incomplete",
	stale: "May be out of date",
	error: "Check failed",
	unreachable: "Unreachable",
	auth_required: "Sign-in required",
	rate_limited: "Rate limited",
	not_configured: "Not configured",
	paused: "Paused",
};

export function sourceHealthMayHaveGaps({ status, prCoverage }: WorkSourceHealth) {
	return !["ok", "paused"].includes(status) || (prCoverage !== undefined && prCoverage.checked < prCoverage.total);
}

export function WorkSourceHealthList({
	health,
	sources,
	showPrCoverage,
}: {
	health: WorkSourceHealth[];
	sources: ReadonlySet<WorkSourceKind>;
	showPrCoverage?: boolean;
}) {
	const visible = health.filter((entry) => sources.has(entry.source));
	if (!visible.length) return null;
	const warning = visible.some((entry) => entry.status !== "checking" && sourceHealthMayHaveGaps(entry));
	const coverage = showPrCoverage ? visible.find(({ source }) => source === "pull_request")?.prCoverage : null;
	return (
		<details className="mx-4 my-2 text-xs text-text-secondary" open={warning || undefined}>
			<summary className="cursor-pointer">
				Source health{warning ? " · Some results may be missing" : ""}
				{coverage && (
					<span className="mt-0.5 block tabular-nums">
						{coverage.checked} of {coverage.total} {coverage.total === 1 ? "repository" : "repositories"} covered
						· {coverage.open} open {coverage.open === 1 ? "PR" : "PRs"} seen this check
					</span>
				)}
			</summary>
			<ul className="mt-2 space-y-2 border-l border-border pl-3">
				{visible.map((entry) => (
					<li key={entry.source}>
						<p className={entry.status === "ok" ? "text-text-primary" : "text-readable-status-orange"}>
							{WORK_SOURCE_LABEL[entry.source]} · {HEALTH_STATUS[entry.status]}
						</p>
						<p>
							Last successful check:{" "}
							{entry.lastSuccessAt === null ? "Never" : formatWorkDateTime(entry.lastSuccessAt)}
						</p>
						{entry.message && <p className="wrap-anywhere">{entry.message}</p>}
					</li>
				))}
			</ul>
		</details>
	);
}

function WorkStatusIcon({ Icon, label, tone }: { Icon: LucideIcon; label: string; tone: string }) {
	return (
		<Tooltip content={label}>
			<span role="img" aria-label={label} className={tone}>
				<Icon size={14} aria-hidden="true" />
			</span>
		</Tooltip>
	);
}

function ItemRow({
	item,
	selected,
	onSelect,
	onStart,
	wrapReason = false,
	prioritizeOwnBlocker,
}: {
	item: WorkItemSummary;
	selected: boolean;
	onSelect: () => void;
	onStart?: () => void;
	wrapReason?: boolean;
	prioritizeOwnBlocker?: boolean;
}) {
	const id = useId();
	const facet = item.facet;
	const pr = facet.source === "pull_request" ? facet : null;
	const closedPr = isClosedPullRequest(item);
	const showBlocker = prioritizeOwnBlocker && hasOwnPullRequestBlocker(item);
	const decision = getWorkPullRequestDecision(item);
	const reference = pr
		? pullRequestReference(pr)
		: facet.source === "jira"
			? facet.key
			: WORK_SOURCE_LABEL[item.source];
	const exclusionReason = closedPr ? undefined : pr?.exclusionReason;
	const approval = !closedPr && item.pendingActionCount > 0 ? `${item.pendingActionCount} to approve` : null;
	const indicators: { Icon: LucideIcon; label: string; tone: string }[] = [];
	if (item.unread) indicators.push({ Icon: BellDot, label: "Unread", tone: "text-status-blue" });
	if (approval) indicators.push({ Icon: ClipboardCheck, label: approval, tone: "text-status-orange" });
	if (item.sourceClosed || closedPr) {
		indicators.push({ Icon: CircleCheck, label: "Closed at source", tone: "kb-meta-text" });
	}
	if (pr && !closedPr) {
		const openTasks = pr.blockers.find(({ kind }) => kind === "open_tasks");
		const { awaitingYou, awaitingOthers } = workPullRequestReplyLabels(pr);
		if (openTasks) indicators.push({ Icon: ListTodo, label: openTasks.summary, tone: "text-readable-status-orange" });
		if (pr.commentedByMe) indicators.push({ Icon: MessageCircle, label: "You commented", tone: "kb-meta-text" });
		if (item.kind === "pr_reply_needed" && awaitingYou && !pr.queues.includes("excluded")) {
			indicators.push({ Icon: MessageCircleReply, label: awaitingYou, tone: "text-readable-status-orange" });
		}
		if (awaitingOthers && (item.kind === "pr_reply_needed" || pr.queues.includes("waiting_for_replies"))) {
			indicators.push({ Icon: Clock3, label: awaitingOthers, tone: "kb-meta-text" });
		}
	}
	const descriptions = [`${id}-meta`];
	if (indicators.length) descriptions.push(`${id}-status`);
	if (exclusionReason) descriptions.push(`${id}-exclusion`);
	return (
		<li
			className="kb-compact-task-card task-card-attention group/work-card relative flex min-w-0 items-center rounded-[7px] border border-border"
			data-selected={selected || undefined}
			data-attention={!closedPr && (item.state === "needs_you" || approval) ? "needs_input" : undefined}
		>
			<button
				type="button"
				aria-current={selected || undefined}
				aria-labelledby={`${id}-title`}
				aria-describedby={descriptions.join(" ")}
				data-work-item-row={item.id}
				onClick={onSelect}
				className="grid min-w-0 flex-1 cursor-pointer grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2 self-stretch rounded-[inherit] py-1.5 pr-2.5 pl-[11px] text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-border-focus"
			>
				<span id={`${id}-title`} className="col-span-2 truncate text-[13px] font-semibold" title={item.title}>
					{item.title}
				</span>
				<span
					id={`${id}-meta`}
					className="kb-meta-text min-w-0 text-xs"
					title={closedPr ? reference : `${reference} · ${item.reason}`}
				>
					{showBlocker && (
						<span className="line-clamp-2 font-medium text-readable-status-orange wrap-anywhere">
							{item.reason}
						</span>
					)}
					<span className="flex min-w-0 items-baseline gap-1">
						{decision && !showBlocker && <span className="shrink-0 font-medium">{decision} · </span>}
						<span className={wrapReason && !pr ? "line-clamp-2 wrap-anywhere" : "truncate"}>
							{pr ? reference : `${reference} · ${item.reason}`}
						</span>
						{pr && !closedPr && !showBlocker && item.reason !== exclusionReason && (
							<span className="sr-only"> · {item.reason}</span>
						)}
					</span>
				</span>
				{indicators.length > 0 && (
					<span className="flex items-center gap-1.5 self-start pt-px">
						<span id={`${id}-status`} className="sr-only">
							{indicators.map(({ label }) => label).join(" · ")}
						</span>
						{indicators.map(({ Icon, label, tone }) => (
							<WorkStatusIcon key={label} Icon={Icon} label={label} tone={tone} />
						))}
					</span>
				)}
				{exclusionReason && (
					<span
						id={`${id}-exclusion`}
						className="kb-meta-text col-span-2 truncate text-xs"
						title={exclusionReason}
					>
						{showBlocker && "Excluded from review · "}
						{exclusionReason}
					</span>
				)}
			</button>
			{onStart && (
				<Tooltip content="Start task">
					<Button
						size="sm"
						variant="ghost"
						className="mr-1 shrink-0 group-focus-within/work-card:inline-flex group-hover/work-card:inline-flex [@media(hover:hover)]:hidden"
						icon={<Play size={14} aria-hidden="true" />}
						aria-label={`Start task for ${item.title}`}
						onClick={onStart}
					/>
				</Tooltip>
			)}
		</li>
	);
}

export function WorkItemList({
	items,
	selectedId,
	onSelect,
	prioritizeOwnBlockers,
}: {
	items: WorkItemSummary[];
	selectedId: string | null;
	onSelect: (id: string) => void;
	prioritizeOwnBlockers?: boolean;
}) {
	return (
		<ul aria-label="Work items" className="space-y-1.5 px-2.5 py-2">
			{items.map((item) => (
				<ItemRow
					key={item.id}
					item={item}
					selected={selectedId === item.id}
					onSelect={() => onSelect(item.id)}
					wrapReason
					prioritizeOwnBlocker={prioritizeOwnBlockers}
				/>
			))}
		</ul>
	);
}

export function WorkJiraBoard({
	items,
	orderedColumns,
	selectedId,
	onSelect,
	onStart,
}: {
	items: WorkItemSummary[];
	orderedColumns: readonly string[];
	selectedId: string | null;
	onSelect: (id: string) => void;
	onStart?: (id: string) => void;
}) {
	const columns = new Map(orderedColumns.map((name) => [name, [] as WorkItemSummary[]]));
	for (const item of items) {
		if (item.facet.source !== "jira") continue;
		const name = item.facet.column ?? item.facet.status;
		const column = columns.get(name);
		if (column) column.push(item);
		else columns.set(name, [item]);
	}
	return (
		<div role="region" aria-label="Jira board" className="flex min-w-0 gap-4 overflow-x-auto p-3">
			{[...columns].map(([name, issues]) => (
				<section key={name} className="w-60 shrink-0">
					<h3 className="mb-2.5 flex items-baseline gap-2 text-sm font-semibold wrap-anywhere">
						{name}
						{issues.length > 0 && (
							<span className="kb-meta-text font-mono text-xs font-normal tabular-nums">{issues.length}</span>
						)}
					</h3>
					<ul className="space-y-1.5">
						{issues.map((item) => (
							<ItemRow
								key={item.id}
								item={item}
								selected={selectedId === item.id}
								onSelect={() => onSelect(item.id)}
								onStart={onStart ? () => onStart(item.id) : undefined}
							/>
						))}
					</ul>
				</section>
			))}
		</div>
	);
}
