import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import type { RuntimeCheckItem } from "@runtime-contract";
import { Check, ChevronRight, CircleX, Link2, MoreHorizontal, RefreshCw, TriangleAlert } from "lucide-react";
import { type Dispatch, type ReactNode, type SetStateAction, useId, useRef, useState } from "react";
import { REPOSITORY_ICON_BUTTON_CLASS, REPOSITORY_MENU_CLASS } from "@/components/git/repository-toolbar-styles";
import { IntegrationExternalLink } from "@/components/integrations/integration-external-link";
import { LinkTaskDialog } from "@/components/integrations/link-task-dialog";
import { TaskLinkMenuItems } from "@/components/integrations/task-links-menu";
import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";
import { Tooltip } from "@/components/ui/tooltip";
import { applyLinkChange } from "@/hooks/integrations/task-integration-links";
import { useTaskIntegrationStatus } from "@/hooks/integrations/task-integration-status-provider";
import type { IntegrationLinkKind, TaskLinkChange } from "@/hooks/integrations/use-link-task-dialog";
import type { BoardCard, BoardData, ReviewTaskWorktreeSnapshot } from "@/types";
import { checkItemLabels, presentJiraIssue, presentPullRequest } from "@/utils/integration-status-presentation";

const OPEN_LINK_CLASS = "shrink-0 text-[12.5px] font-normal! text-accent-hover! [&>svg]:-order-1 [&>svg]:text-current";
const LINK_ACTION_CLASS = "h-[26px]! border-0! text-[12.5px]! font-normal!";

function CheckList({ items, truncated }: { items: RuntimeCheckItem[]; truncated: boolean }) {
	if (items.length === 0) return null;
	return (
		<>
			<ul aria-label="Checks" className="mt-2 max-w-[380px] list-none p-0 font-mono text-xs">
				{items.map((item, index) => (
					<li key={`${item.name}:${item.url}:${index}`} className="flex min-w-0 items-center gap-2 py-0.5">
						<span className="flex size-[13px] shrink-0 items-center justify-center" aria-hidden>
							{item.state === "failed" && <CircleX size={13} className="text-status-red" />}
							{item.state === "passed" && <Check size={13} className="text-status-green" />}
						</span>
						<IntegrationExternalLink url={item.url} className="truncate font-normal! [&>span]:truncate">
							{item.name || "Unnamed check"}
						</IntegrationExternalLink>
						<span className="ml-auto shrink-0 text-[11.5px] text-text-secondary">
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

function StatusMeta({ problem, stale }: { problem?: string | null; stale: boolean }) {
	const text = [problem, stale ? "Stale — last reported status" : null].filter(Boolean).join(" · ");
	return text ? <p className="m-0 text-xs leading-5 text-text-secondary">{text}</p> : null;
}

function LinkHeading({
	id,
	title,
	url,
	openLabel,
	state,
	inline,
}: {
	id: string;
	title: string;
	url: string | undefined;
	openLabel: string;
	state?: string | null;
	inline: boolean;
}) {
	return (
		<>
			<h3 id={id} className="m-0 min-w-0 wrap-anywhere text-[13.5px] font-semibold">
				{inline && url ? (
					<IntegrationExternalLink
						url={url}
						className="min-h-6 items-center font-semibold hover:text-accent-hover"
					>
						{title}
					</IntegrationExternalLink>
				) : (
					title
				)}
				{state && <span className="ml-2 font-mono text-[11.5px] font-normal text-text-secondary">{state}</span>}
			</h3>
			{!inline && url && (
				<IntegrationExternalLink url={url} className={OPEN_LINK_CLASS}>
					{openLabel}
				</IntegrationExternalLink>
			)}
		</>
	);
}

function LinkControls({
	kind,
	linkLabel,
	onLink,
	onUnlink,
}: {
	kind: IntegrationLinkKind;
	linkLabel?: string;
	onLink: (kind: IntegrationLinkKind, trigger: HTMLButtonElement | null) => void;
	onUnlink: (kind: IntegrationLinkKind) => void;
}) {
	const trigger = useRef<HTMLButtonElement>(null);
	const openingDialog = useRef(false);
	const name = kind === "pull_request" ? "PR" : "Jira";
	if (!linkLabel)
		return (
			<Button
				ref={trigger}
				size="sm"
				variant="ghost"
				className={LINK_ACTION_CLASS}
				onClick={() => onLink(kind, trigger.current)}
			>
				Link {name}
			</Button>
		);
	const label = `More actions for ${linkLabel}`;
	return (
		<DropdownMenu.Root modal={false}>
			<Tooltip content={label}>
				<DropdownMenu.Trigger asChild>
					<Button
						ref={trigger}
						size="sm"
						variant="ghost"
						className="size-6! shrink-0 px-0! text-card-icon! [&>svg]:shrink-0"
						aria-label={label}
						title={label}
						icon={<MoreHorizontal size={16} aria-hidden="true" />}
					/>
				</DropdownMenu.Trigger>
			</Tooltip>
			<DropdownMenu.Portal>
				<DropdownMenu.Content
					align="end"
					sideOffset={4}
					className={REPOSITORY_MENU_CLASS}
					onCloseAutoFocus={(event) => {
						if (openingDialog.current) event.preventDefault();
						openingDialog.current = false;
					}}
				>
					<TaskLinkMenuItems
						name={kind === "pull_request" ? "pull request" : "Jira issue"}
						linked
						onLink={() => {
							openingDialog.current = true;
							onLink(kind, trigger.current);
						}}
						onUnlink={() => onUnlink(kind)}
					/>
				</DropdownMenu.Content>
			</DropdownMenu.Portal>
		</DropdownMenu.Root>
	);
}

export type TaskLinksLayout = (trigger: ReactNode, details: ReactNode) => React.ReactElement;

export function TaskIntegrationPanel({
	projectId,
	card,
	localWorktree,
	setBoard,
	renderLayout,
}: {
	projectId: string;
	card: BoardCard;
	localWorktree: Pick<ReviewTaskWorktreeSnapshot, "headCommit" | "changedFiles"> | null;
	setBoard: Dispatch<SetStateAction<BoardData>>;
	/** Place the trigger in the Git toolbar and its disclosure below the toolbar. */
	renderLayout?: TaskLinksLayout;
}): React.ReactElement {
	const id = useId();
	const [expanded, setExpanded] = useState(false);
	const statuses = useTaskIntegrationStatus(card, projectId);
	const [linkKind, setLinkKind] = useState<IntegrationLinkKind | null>(null);
	const linkTrigger = useRef<HTMLButtonElement | null>(null);
	const openLink = (kind: IntegrationLinkKind, trigger: HTMLButtonElement | null) => {
		linkTrigger.current = trigger;
		setLinkKind(kind);
	};
	const [refreshing, setRefreshing] = useState(false);
	const { pullRequestLink, jiraLink } = card;
	const linkCount = Number(Boolean(pullRequestLink)) + Number(Boolean(jiraLink));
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
	const linkLabels = [pullRequestLink && `PR #${pullRequestLink.number}`, jiraLink?.key].filter(Boolean).join(" · ");
	const lastChecked =
		!pr || !jira || pr.lastChecked === jira.lastChecked
			? (pr?.lastChecked ?? jira?.lastChecked)
			: [pr.lastChecked && `PR: ${pr.lastChecked}`, jira.lastChecked && `Jira: ${jira.lastChecked}`]
					.filter(Boolean)
					.join(" · ");
	const failedChecks = pr?.checks === "Checks failed";
	const inline = !!renderLayout;
	const compact =
		inline &&
		!(
			lastChecked ||
			pr?.state ||
			pr?.title ||
			pr?.checks ||
			pr?.review ||
			pr?.reviewerCounts ||
			pr?.checkItems.length ||
			pr?.divergence ||
			pr?.problem ||
			pr?.stale ||
			jira?.title ||
			jira?.status ||
			jira?.problem ||
			jira?.stale
		);

	const panelClass = "@container/task-links shrink-0 border-b border-border bg-surface-1";
	const linkRowClass = cn("flex flex-wrap items-center gap-y-1", inline ? "gap-x-1" : "gap-x-2.5");
	const legacySummary = (
		<summary className="group/links-summary flex h-9 min-w-0 cursor-pointer list-none items-center gap-2 px-3.5 text-[12.5px] text-text-primary hover:bg-surface-3 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-border-focus [&::-webkit-details-marker]:hidden">
			<ChevronRight
				size={13}
				className="shrink-0 text-text-tertiary transition-transform motion-reduce:transition-none group-open/task-links:rotate-90"
				aria-hidden
			/>
			<Link2 size={14} className="shrink-0 text-text-secondary" aria-hidden />
			<span className="shrink-0 font-semibold">Task links</span>
			{linkCount > 0 && (
				<span
					className="truncate font-mono text-[11.5px] text-text-secondary group-hover/links-summary:text-text-primary"
					title={linkLabels}
				>
					{linkLabels}
				</span>
			)}
			{failedChecks && (
				<span className="ml-auto inline-flex shrink-0 items-center gap-1 text-xs text-readable-status-red group-open/task-links:hidden">
					<CircleX size={13} aria-hidden />
					{pr.stale ? "Checks failed (stale)" : "Checks failed"}
				</span>
			)}
		</summary>
	);
	const details = (
		<>
			<div
				className={cn(
					"max-h-[min(45dvh,280px)] overflow-y-auto",
					compact
						? "flex flex-wrap items-center gap-x-4 gap-y-1 px-3.5 py-1.5"
						: "pt-1 pr-3.5 pb-3 pl-9 @max-[956px]/task-links:pl-3.5",
				)}
			>
				<div
					className={
						compact
							? "flex min-w-0 flex-wrap items-center gap-x-4 gap-y-1"
							: "grid grid-cols-2 gap-x-7 @max-[956px]/task-links:grid-cols-1"
					}
				>
					<section aria-labelledby={`${id}-pr`} className="min-w-0">
						<div className={linkRowClass}>
							<LinkHeading
								id={`${id}-pr`}
								title={pullRequestLink ? `PR #${pullRequestLink.number}` : "Pull request"}
								url={pullRequestLink?.url}
								openLabel="Open PR"
								state={pr?.state}
								inline={inline}
							/>
							<LinkControls
								kind="pull_request"
								linkLabel={pullRequestLink ? `PR #${pullRequestLink.number}` : undefined}
								onLink={openLink}
								onUnlink={unlink}
							/>
						</div>
						{pr && pullRequestLink ? (
							<>
								{pr.title && <p className="mt-0.5 mb-1.5 wrap-anywhere text-[13px]">{pr.title}</p>}
								<div className="flex flex-wrap items-center gap-x-3.5 gap-y-1 text-[12.5px] text-text-secondary">
									{pr.checks &&
										(failedChecks ? (
											<span className="inline-flex items-center gap-1 text-readable-status-red">
												<CircleX size={13} aria-hidden />
												{pr.checks}
											</span>
										) : (
											<span>{pr.checks}</span>
										))}
									{pr.review && <span>{pr.review}</span>}
									{pr.reviewerCounts && <span className="font-mono text-[11.5px]">{pr.reviewerCounts}</span>}
								</div>
								<CheckList items={pr.checkItems} truncated={pr.checksTruncated} />
								{pr.divergence && (
									<p className="mt-2 flex items-center gap-1.5 text-xs text-readable-status-orange">
										<TriangleAlert size={13} className="shrink-0" aria-hidden />
										{pr.divergence}
									</p>
								)}
								<StatusMeta {...pr} />
							</>
						) : null}
					</section>
					<section
						aria-labelledby={`${id}-jira`}
						className={cn(
							"min-w-0",
							!compact &&
								"@max-[956px]/task-links:mt-3 @max-[956px]/task-links:border-t @max-[956px]/task-links:border-border @max-[956px]/task-links:pt-2.5",
						)}
					>
						<div className={linkRowClass}>
							<LinkHeading
								id={`${id}-jira`}
								title={jiraLink?.key ?? "Jira issue"}
								url={jiraLink?.url}
								openLabel="Open Jira issue"
								inline={inline}
							/>
							<LinkControls kind="jira" linkLabel={jiraLink?.key} onLink={openLink} onUnlink={unlink} />
						</div>
						{jira && jiraLink ? (
							<>
								{jira.title && <p className="mt-0.5 mb-1.5 wrap-anywhere text-[13px]">{jira.title}</p>}
								{jira.status && (
									<p className="m-0 wrap-anywhere text-[12.5px] text-text-secondary">{jira.status}</p>
								)}
								<StatusMeta {...jira} />
							</>
						) : null}
					</section>
				</div>
				{(lastChecked || mayRefresh) && (
					<div
						className={cn(
							"flex flex-wrap items-center gap-x-2.5",
							compact ? "ml-auto shrink-0" : "mt-2.5 border-t border-border pt-2",
						)}
					>
						{lastChecked && <span className="font-mono text-[11.5px] text-text-secondary">{lastChecked}</span>}
						{mayRefresh && (
							<Button
								size="sm"
								variant="ghost"
								className={cn(
									LINK_ACTION_CLASS,
									inline && "whitespace-nowrap",
									inline && !compact && "ml-auto",
								)}
								icon={<RefreshCw size={13} aria-hidden />}
								disabled={refreshing}
								onClick={() => void refresh()}
							>
								{refreshing ? "Refreshing…" : "Refresh statuses"}
							</Button>
						)}
					</div>
				)}
			</div>
			{linkKind && (
				<LinkTaskDialog
					key={JSON.stringify([linkKind, prior?.linkId])}
					projectId={projectId}
					kind={linkKind}
					replacing={!!prior}
					returnFocusTo={() => linkTrigger.current}
					onConfirm={changeLink}
					onClose={() => setLinkKind(null)}
				/>
			)}
		</>
	);
	if (!renderLayout) {
		return (
			<details className={cn("group/task-links", panelClass)}>
				{legacySummary}
				{details}
			</details>
		);
	}

	const failedChecksLabel = failedChecks ? (pr.stale ? "Checks failed (stale)" : "Checks failed") : null;
	const triggerDescription = [!expanded && linkLabels, failedChecksLabel].filter(Boolean).join(" — ");
	return renderLayout(
		<Tooltip content={triggerDescription ? `Task links — ${triggerDescription}` : "Task links"}>
			<button
				type="button"
				aria-label="Task links"
				aria-description={triggerDescription || undefined}
				aria-controls={`${id}-details`}
				aria-expanded={expanded}
				onClick={() => setExpanded((previous) => !previous)}
				className={cn(
					REPOSITORY_ICON_BUTTON_CLASS,
					"w-auto max-w-64 gap-1.5 px-1.5 aria-expanded:bg-surface-3 @max-[650px]/git-view:size-7 @max-[650px]/git-view:px-0",
				)}
			>
				<ChevronRight
					size={12}
					className={cn("shrink-0 @max-[650px]/git-view:hidden", expanded && "rotate-90")}
					aria-hidden
				/>
				<Link2 size={14} className="shrink-0" aria-hidden />
				<span className="shrink-0 text-xs font-semibold text-text-primary @max-[650px]/git-view:hidden" aria-hidden>
					Task links
				</span>
				{linkCount > 0 && (
					<>
						{!expanded && (
							<span className="kb-meta-text min-w-0 truncate text-xs @max-[1020px]/git-view:hidden" aria-hidden>
								{linkLabels}
							</span>
						)}
						<span
							className="kb-meta-text hidden text-xs @min-[651px]/git-view:@max-[1020px]/git-view:inline"
							aria-hidden
						>
							{linkCount}
						</span>
					</>
				)}
				{failedChecks && (
					<CircleX
						size={13}
						className="shrink-0 text-readable-status-red @max-[650px]/git-view:hidden"
						aria-hidden
					/>
				)}
			</button>
		</Tooltip>,
		<div id={`${id}-details`} role="region" aria-label="Task link details" hidden={!expanded} className={panelClass}>
			{details}
		</div>,
	);
}
