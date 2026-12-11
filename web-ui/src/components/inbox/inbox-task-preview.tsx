import { Check, FileDiff, SquareTerminal } from "lucide-react";
import type { ReactElement } from "react";
import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";
import { Kbd } from "@/components/ui/kbd";
import type { InboxEntry, InboxOpenDestination } from "@/hooks/inbox/inbox-types";
import { getTaskAgentDisplayLabel } from "@/utils/task-agent-display";

interface InboxTaskPreviewProps {
	entry: InboxEntry;
	groupLabel: string;
	onOpen: (entry: InboxEntry, destination: InboxOpenDestination) => void;
	onMarkSeen: (entry: InboxEntry) => void;
}

export function InboxTaskPreview({ entry, groupLabel, onOpen, onMarkSeen }: InboxTaskPreviewProps): ReactElement {
	const { excerpt } = entry;
	const warning = entry.reasonTone === "warning";
	const review = entry.group === "ready_for_review";
	return (
		<aside
			aria-label="Task preview"
			className="flex max-h-64 min-h-0 min-w-0 flex-col border-t border-border bg-surface-1 @min-[42rem]:max-h-none @min-[42rem]:border-t-0 @min-[42rem]:border-l"
		>
			<div className="min-h-0 flex-1 overflow-y-auto px-4 pt-4 pb-3 @min-[42rem]:px-5 @min-[42rem]:pt-5">
				<p className="flex flex-wrap items-center gap-2 text-xs font-semibold text-text-secondary">
					{groupLabel}
					{review && !entry.unread && (
						<span className="inline-flex items-center gap-1 font-normal">
							<Check size={13} aria-hidden="true" /> Seen
						</span>
					)}
				</p>
				<h2 className="mt-1 text-lg leading-snug font-semibold break-words">{entry.title}</h2>
				<p className="mt-1 text-xs break-words text-text-secondary">
					{entry.projectName}
					{entry.agentId && ` · ${getTaskAgentDisplayLabel(entry.agentId)}`}
				</p>
				<p className={cn("mt-4 text-sm break-words", warning && "text-status-red")}>
					{warning && <span className="sr-only">Warning: </span>}
					{entry.reason}
				</p>
				{excerpt && (
					<div className="mt-3 max-w-prose rounded-lg border border-border bg-surface-0 px-3 py-2.5">
						<h3 className="text-xs font-semibold text-text-secondary">{excerpt.label}</h3>
						<p className="mt-1.5 text-sm break-words whitespace-pre-wrap">{excerpt.text}</p>
					</div>
				)}
			</div>
			<div className="shrink-0 px-4 pt-1 pb-4 @min-[42rem]:px-5">
				<div className="flex flex-wrap gap-2">
					{review && (
						<Button
							size="sm"
							variant="primary"
							icon={<FileDiff size={14} aria-hidden="true" />}
							onClick={() => onOpen(entry, "review")}
						>
							Review changes
						</Button>
					)}
					<Button
						size="sm"
						variant={review ? "default" : "primary"}
						icon={<SquareTerminal size={14} aria-hidden="true" />}
						onClick={() => onOpen(entry, "terminal")}
					>
						Open terminal
					</Button>
					{review && entry.unread && (
						<Button
							size="sm"
							variant="ghost"
							icon={<Check size={14} aria-hidden="true" />}
							onClick={() => onMarkSeen(entry)}
						>
							Mark seen
						</Button>
					)}
				</div>
				<p className="mt-2 text-xs text-text-secondary">The Inbox doesn't approve or send anything.</p>
				<p className="mt-1 text-xs text-text-secondary">
					With a row focused, press <Kbd>Enter</Kbd> to open it.
				</p>
			</div>
		</aside>
	);
}
