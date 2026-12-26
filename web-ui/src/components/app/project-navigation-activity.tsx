import type { ProjectNavigationTaskCounts } from "@/components/app/project-navigation-counts";
import { TaskStatusIcon } from "@/components/shared/task-status-icon";
import { cn } from "@/components/ui/cn";
import { useCardListDisplay } from "@/theme/card-list-display";
import { useClassicStyle } from "@/theme/classic-style";
import type { TaskStatusVisual } from "@/utils/task-status-presentation";

// In progress is a board-column total, not a count of exact session states.
const indicators = [
	{
		key: "inProgress",
		visual: "running",
		description: "in progress",
		tone: "text-readable-status-blue",
		chip: "IP",
		color: "blue",
	},
	{
		key: "needsInput",
		visual: "needs_input",
		description: "need input",
		tone: "text-readable-status-orange",
		chip: "NI",
		color: "orange",
	},
	{
		key: "error",
		visual: "failed",
		description: "failed",
		tone: "text-readable-status-red",
		chip: "Error",
		color: "red",
	},
] as const satisfies readonly {
	key: keyof ProjectNavigationTaskCounts;
	visual: TaskStatusVisual;
	description: string;
	tone: string;
	chip: string;
	color: string;
}[];

interface ActivityItem {
	visual: TaskStatusVisual;
	count: number;
	label: string;
	tone: string;
	chip?: string;
	color?: string;
}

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
	const { showStatusIcons, showNewResultNotifications, keepSeenProjectReviewIcon } = useCardListDisplay();
	const classic = useClassicStyle();
	const activity: ActivityItem[] = indicators.flatMap(({ key, visual, description, tone, chip, color }) => {
		const count = counts[key];
		if (count <= 0) return [];
		const label = key === "needsInput" && count === 1 ? "1 needs input" : `${count} ${description}`;
		return [{ visual, count, label, tone, chip, color }];
	});
	// Notification attention can arrive before the matching project-list board count.
	// Use it as a temporary floor only when the board has no review-ready tasks yet.
	const reviewTotal = counts.review > 0 ? counts.review : Math.max(0, unreadReviewCount);
	const unread = Math.min(Math.max(0, unreadReviewCount), reviewTotal);
	const modernReview: ActivityItem | null =
		showNewResultNotifications && reviewTotal > 0 && (unread > 0 || keepSeenProjectReviewIcon)
			? {
					visual: "review",
					count: reviewTotal,
					label: `${unread} unread of ${reviewTotal} ready for review`,
					tone: unread > 0 ? "text-readable-status-green" : "text-text-secondary",
				}
			: null;
	const classicReview: ActivityItem | null =
		counts.review > 0
			? {
					visual: "review",
					count: counts.review,
					label: `${counts.review} ready for review`,
					tone: "text-readable-status-green",
					chip: "R",
					color: "green",
				}
			: null;
	const review = classic ? classicReview : modernReview;
	const items = review ? [...activity, review] : activity;
	if (classic) {
		const order = { running: 0, review: 1, failed: 2, needs_input: 3, idle: 4, not_started: 5 };
		items.sort((left, right) => order[left.visual] - order[right.visual]);
	}
	return (
		<span
			id={id}
			role="group"
			aria-label={items.map(({ label }) => label).join(", ") || undefined}
			className={cn(
				"flex flex-wrap items-center gap-y-0.5 font-mono text-[11.5px] tabular-nums",
				below ? "mt-0.5 gap-x-[7px]" : "max-w-[54%] shrink-0 justify-end gap-x-1",
				classic && "kb-classic-project-activity",
				!showStatusIcons && "sr-only",
				className,
			)}
			hidden={items.length === 0}
		>
			{showStatusIcons &&
				items.map(({ visual, count, label, tone, chip, color }) => (
					<span
						key={visual}
						role="img"
						aria-label={label}
						title={label}
						data-tone={classic ? color : undefined}
						data-task-status={classic ? visual : undefined}
						className={cn(
							"inline-flex items-center gap-[3px]",
							classic ? "kb-classic-project-badge" : tone,
							!classic && tone === "text-text-secondary" && "kb-project-activity-seen",
						)}
					>
						{classic ? (
							<span aria-hidden="true">
								{chip}
								<span className="mx-0.5">|</span>
							</span>
						) : (
							<span aria-hidden="true" className="inline-flex">
								<TaskStatusIcon
									visual={visual}
									label={label}
									size={12}
									tooltip={false}
									toneClassName={tone === "text-text-secondary" ? tone : undefined}
								/>
							</span>
						)}
						{count}
					</span>
				))}
		</span>
	);
}
