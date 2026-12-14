import type { ProjectNavigationTaskCounts } from "@/components/app/project-navigation-counts";
import { TaskStatusIcon } from "@/components/shared/task-status-icon";
import { cn } from "@/components/ui/cn";
import { useCardListDisplay } from "@/theme/card-list-display";
import type { TaskStatusVisual } from "@/utils/task-status-presentation";

// In progress is a board-column total, not a count of exact session states.
const indicators = [
	{ key: "inProgress", visual: "running", description: "in progress", tone: "text-readable-status-blue" },
	{ key: "needsInput", visual: "needs_input", description: "need input", tone: "text-readable-status-orange" },
	{ key: "error", visual: "failed", description: "failed", tone: "text-readable-status-red" },
] as const satisfies readonly {
	key: keyof ProjectNavigationTaskCounts;
	visual: TaskStatusVisual;
	description: string;
	tone: string;
}[];

export function ProjectNavigationActivity({
	counts,
	unreadReviewCount = 0,
	id,
	below = false,
	className,
}: {
	counts: ProjectNavigationTaskCounts;
	unreadReviewCount?: number;
	id: string;
	below?: boolean;
	className?: string;
}) {
	const { showStatusIcons, showNewResultNotifications, keepSeenReviewIcon } = useCardListDisplay();
	const activity = indicators.flatMap(({ key, visual, description, tone }) => {
		const count = counts[key];
		if (count <= 0) return [];
		const label = key === "needsInput" && count === 1 ? "1 needs input" : `${count} ${description}`;
		return [{ visual, count, label, tone }];
	});
	const unseen =
		showNewResultNotifications && unreadReviewCount > 0
			? {
					visual: "review" as const,
					count: unreadReviewCount,
					label: `${unreadReviewCount} new ${unreadReviewCount === 1 ? "result" : "results"} to review`,
					tone: "text-readable-status-green",
				}
			: keepSeenReviewIcon && counts.review > 0
				? {
						visual: "review" as const,
						count: counts.review,
						label: `${counts.review} ready for review, already viewed`,
						tone: "text-text-secondary",
					}
				: null;
	const items = unseen ? [...activity, unseen] : activity;
	return (
		<span
			id={id}
			role="group"
			aria-label={items.map(({ label }) => label).join(", ") || undefined}
			className={cn(
				"flex flex-wrap items-center gap-x-[7px] gap-y-0.5 font-mono text-[11.5px] tabular-nums",
				below ? "mt-0.5" : "max-w-[48%] shrink-0 justify-end",
				!showStatusIcons && "sr-only",
				className,
			)}
			hidden={items.length === 0}
		>
			{showStatusIcons &&
				items.map(({ visual, count, label, tone }) => (
					<span
						key={visual}
						role="img"
						aria-label={label}
						title={label}
						className={cn(
							"inline-flex items-center gap-[3px]",
							tone,
							tone === "text-text-secondary" && "kb-project-activity-seen",
						)}
					>
						<span aria-hidden="true" className="inline-flex">
							<TaskStatusIcon
								visual={visual}
								label={label}
								size={12}
								tooltip={false}
								toneClassName={tone === "text-text-secondary" ? tone : undefined}
							/>
						</span>
						{count}
					</span>
				))}
		</span>
	);
}
