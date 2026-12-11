import * as Collapsible from "@radix-ui/react-collapsible";
import { ChevronRight, CircleAlert, Eye, Inbox, MessageCircleQuestion } from "lucide-react";
import { type KeyboardEvent, type ReactElement, useRef, useState } from "react";
import { InboxTaskPreview } from "@/components/inbox/inbox-task-preview";
import { cn } from "@/components/ui/cn";
import type { InboxEntry, InboxGroupId } from "@/hooks/inbox/inbox-types";
import { useBoardContext } from "@/providers/board-provider";
import { useInboxContext } from "@/providers/inbox-provider";
import { useProjectNavigationContext } from "@/providers/project-provider";
import { useInterval } from "@/utils/react-use";
import { formatRelativeTime } from "@/utils/relative-time";
import { getTaskAgentDisplayLabel } from "@/utils/task-agent-display";

export interface InboxViewProps {
	/** Requests navigation to entry.destination. Returns true if accepted; only then does the view mark the review Seen. */
	onOpenEntry: (entry: InboxEntry) => boolean;
}

const GROUP_STYLE = {
	needs_input: { Icon: MessageCircleQuestion, colors: "bg-status-orange/10 text-status-orange" },
	failed: { Icon: CircleAlert, colors: "bg-status-red/10 text-status-red" },
	ready_for_review: { Icon: Eye, colors: "bg-status-blue/10 text-status-blue" },
};

const FOCUS = "focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-accent";

function rowIdentity(entry: InboxEntry): string {
	return JSON.stringify([entry.key, entry.taskCreatedAt]);
}

function formatEntryAge(entry: InboxEntry, now: number): string {
	if (entry.group === "needs_input")
		return `waiting ${formatRelativeTime(entry.waitingSince, { now, style: "duration" })}`;
	const age = formatRelativeTime(entry.waitingSince, { now });
	return `${entry.group === "failed" ? "failed" : "ready"} ${age}`;
}

export function InboxView({ onOpenEntry }: InboxViewProps): ReactElement {
	const { groups, markSeen } = useInboxContext();
	const { projects } = useProjectNavigationContext();
	const { isInitialRuntimeLoad } = useBoardContext();
	const [filter, setFilter] = useState<InboxGroupId | "all">("all");
	const [projectFilter, setProjectFilter] = useState("");
	const [selectedIdentity, setSelectedIdentity] = useState<string | null>(null);
	const [seenExpanded, setSeenExpanded] = useState(false);
	const [now, setNow] = useState(Date.now);
	const rowButtons = useRef(new Map<string, HTMLButtonElement>());
	const seenTriggerRef = useRef<HTMLButtonElement>(null);
	const projectOptions = projects
		.map((project) => ({ value: project.id, label: project.displayName ?? project.name }))
		.sort((a, b) => a.label.localeCompare(b.label));
	const activeProject = projectOptions.some((option) => option.value === projectFilter) ? projectFilter : "";
	const projectGroups = groups.map((group) => ({
		...group,
		entries: group.entries.filter((entry) => !activeProject || entry.projectId === activeProject),
	}));
	const total = projectGroups.reduce((count, group) => count + group.entries.length, 0);
	const listedGroups = projectGroups
		.filter((group) => filter === "all" || group.id === filter)
		.map((group) => ({
			...group,
			active: group.entries.filter((entry) => entry.unread),
			seen: group.entries.filter((entry) => !entry.unread),
		}));
	const listedCount = listedGroups.reduce((count, group) => count + group.entries.length, 0);
	const selectable = listedGroups
		.flatMap((group) => (seenExpanded ? [...group.active, ...group.seen] : group.active))
		.filter((entry) => !entry.projectUnavailable);
	const selected = selectable.find((entry) => rowIdentity(entry) === selectedIdentity) ?? selectable[0];
	useInterval(() => setNow(Date.now()), 30_000);

	function openEntry(entry: InboxEntry, destination = entry.destination): void {
		if (entry.projectUnavailable) return;
		const accepted = onOpenEntry({ ...entry, destination });
		if (accepted && entry.group === "ready_for_review" && entry.unread) markSeen(entry);
	}

	function handleRowKey(event: KeyboardEvent<HTMLButtonElement>, entry: InboxEntry): void {
		if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
		if (event.key === "Enter") {
			event.preventDefault();
			if (!event.repeat) openEntry(entry);
			return;
		}
		if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
		event.preventDefault();
		const index = selectable.indexOf(entry);
		const next = selectable[index + (event.key === "ArrowUp" ? -1 : 1)];
		if (next) {
			const id = rowIdentity(next);
			setSelectedIdentity(id);
			rowButtons.current.get(id)?.focus();
		}
	}

	function handleMarkSeen(entry: InboxEntry): void {
		// Marking a row can move it under a closed disclosure; don't strand focus
		// on an action that just disappeared from the preview.
		const next = seenExpanded ? entry : selectable.find((candidate) => candidate !== entry);
		markSeen(entry);
		requestAnimationFrame(() => {
			const target = next ? rowButtons.current.get(rowIdentity(next)) : seenTriggerRef.current;
			target?.focus();
		});
	}

	function renderRow(entry: InboxEntry): ReactElement {
		const { Icon, colors } = GROUP_STYLE[entry.group];
		const id = rowIdentity(entry);
		const active = selected === entry;
		const warning = entry.reasonTone === "warning";
		return (
			<li key={id} className="border-b border-border last:border-b-0">
				<button
					type="button"
					aria-pressed={active}
					aria-keyshortcuts={entry.projectUnavailable ? undefined : "Enter"}
					disabled={entry.projectUnavailable}
					tabIndex={active ? 0 : -1}
					ref={(node) => {
						if (node) rowButtons.current.set(id, node);
						else rowButtons.current.delete(id);
					}}
					onClick={() => setSelectedIdentity(id)}
					onDoubleClick={() => openEntry(entry)}
					onKeyDown={(event) => handleRowKey(event, entry)}
					className={cn(
						"grid w-full grid-cols-[auto_minmax(0,1fr)_auto] items-start gap-2.5 rounded-md border border-transparent px-2.5 py-2.5 text-left enabled:cursor-pointer enabled:hover:bg-surface-2",
						FOCUS,
						active && "border-status-blue/30 bg-status-blue/10 enabled:hover:bg-status-blue/10",
						entry.projectUnavailable && "text-text-secondary",
					)}
				>
					<span className={cn("mt-0.5 grid size-6 place-items-center rounded-md", colors)}>
						<Icon size={14} aria-hidden="true" />
					</span>
					<span className="min-w-0">
						<span className="block truncate text-sm leading-5 font-semibold" title={entry.title}>
							{entry.title}
						</span>
						<span className="block truncate text-xs text-text-secondary" title={entry.projectName}>
							{entry.projectName}
							{entry.agentId && ` · ${getTaskAgentDisplayLabel(entry.agentId)}`}
						</span>
						<span
							className={cn("block text-xs break-words", warning ? "text-status-red" : "text-text-secondary")}
						>
							{warning && <span className="sr-only">Warning: </span>}
							{entry.reason}
						</span>
						{entry.projectUnavailable && (
							<span className="block text-xs text-status-orange">Project folder unavailable</span>
						)}
					</span>
					<span className="pt-0.5 text-xs whitespace-nowrap text-text-secondary tabular-nums">
						{formatEntryAge(entry, now)}
					</span>
				</button>
			</li>
		);
	}

	return (
		<section
			aria-label="Inbox"
			className="@container flex min-h-0 min-w-0 flex-1 flex-col bg-surface-0 text-text-primary"
		>
			<header className="border-b border-border px-4 py-3 @min-[42rem]:px-5 @min-[42rem]:py-4">
				<h1 className="text-xl font-semibold tracking-tight">Inbox</h1>
				<p className="mt-0.5 text-sm text-text-secondary">Tasks that need your attention across projects.</p>
				<div className="mt-3 flex flex-wrap items-center justify-between gap-2">
					<div role="group" aria-label="Task status filters" className="flex flex-wrap gap-1">
						{[
							{ id: "all" as const, label: "All", count: total },
							...projectGroups.map(({ id, label, entries }) => ({ id, label, count: entries.length })),
						].map(({ id, label, count }) => (
							<button
								key={id}
								type="button"
								aria-pressed={id === filter}
								onClick={() => setFilter(id)}
								className={cn(
									"flex cursor-pointer items-center gap-1.5 rounded-md border border-transparent px-2 py-1 text-xs text-text-secondary hover:bg-surface-2 hover:text-text-primary aria-pressed:border-border-bright aria-pressed:bg-surface-2 aria-pressed:text-text-primary",
									FOCUS,
								)}
							>
								{label} <span className="tabular-nums">{count}</span>
							</button>
						))}
					</div>
					<select
						aria-label="Filter Inbox by project"
						value={activeProject}
						onChange={(event) => setProjectFilter(event.target.value)}
						className={cn(
							"max-w-full cursor-pointer rounded-md border border-border-bright bg-surface-2 px-2 py-1 text-xs",
							FOCUS,
						)}
					>
						<option value="">All projects</option>
						{projectOptions.map(({ value, label }) => (
							<option key={value} value={value}>
								{label}
							</option>
						))}
					</select>
				</div>
			</header>
			<div
				className={cn(
					"grid min-h-0 flex-1 grid-rows-[minmax(0,1fr)_auto]",
					selected &&
						"@min-[42rem]:grid-cols-[minmax(0,1.15fr)_minmax(17rem,1fr)] @min-[42rem]:grid-rows-[minmax(0,1fr)]",
				)}
			>
				<section aria-label="Inbox tasks" className="min-w-0 overflow-y-auto px-3 py-3 @min-[42rem]:px-4">
					<p
						role="status"
						aria-live="polite"
						aria-atomic="true"
						className="px-2.5 pb-3 text-xs text-text-secondary tabular-nums"
					>
						{isInitialRuntimeLoad
							? "Loading Inbox…"
							: `${listedCount} matching ${listedCount === 1 ? "task" : "tasks"}`}
					</p>
					{listedCount === 0 && !isInitialRuntimeLoad && (
						<div className="px-2 py-6 text-sm text-text-secondary">
							<Inbox size={22} aria-hidden="true" />
							<p className="mt-2 font-semibold text-text-primary">
								{filter !== "all" || activeProject ? "No tasks match these filters" : "You’re all caught up"}
							</p>
							{(filter !== "all" || activeProject) && <p className="mt-1">Try another status or project.</p>}
						</div>
					)}
					{listedGroups
						.filter((group) => group.entries.length > 0)
						.map((group) => (
							<section key={group.id} aria-label={group.label} className="mb-4 last:mb-0">
								<h2 className="flex items-baseline gap-1.5 px-2.5 pb-1.5 text-xs font-semibold text-text-secondary">
									{group.label} <span className="font-normal tabular-nums">{group.entries.length}</span>
								</h2>
								{group.active.length > 0 && <ul>{group.active.map(renderRow)}</ul>}
								{group.seen.length > 0 && (
									<Collapsible.Root open={seenExpanded} onOpenChange={setSeenExpanded} className="mt-1">
										<Collapsible.Trigger
											ref={seenTriggerRef}
											className={cn(
												"group flex w-full cursor-pointer items-center gap-1.5 rounded-md px-2.5 py-2 text-xs font-semibold text-text-secondary hover:bg-surface-2 hover:text-text-primary",
												FOCUS,
											)}
										>
											<ChevronRight
												size={14}
												aria-hidden="true"
												className="group-data-[state=open]:rotate-90"
											/>{" "}
											Seen ({group.seen.length})
										</Collapsible.Trigger>
										<Collapsible.Content>
											<ul>{group.seen.map(renderRow)}</ul>
										</Collapsible.Content>
									</Collapsible.Root>
								)}
							</section>
						))}
				</section>
				{selected && (
					<InboxTaskPreview
						entry={selected}
						groupLabel={groups.find((group) => group.id === selected.group)?.label ?? ""}
						onOpen={openEntry}
						onMarkSeen={handleMarkSeen}
					/>
				)}
			</div>
		</section>
	);
}
