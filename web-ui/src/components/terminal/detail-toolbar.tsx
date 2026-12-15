import {
	BriefcaseBusiness,
	Folder,
	FolderKanban,
	GitCommitHorizontal,
	GitCompareArrows,
	Layers,
	LayoutGrid,
	PanelLeft,
	SquareTerminal,
} from "lucide-react";
import { type ReactElement, useId } from "react";
import { cn } from "@/components/ui/cn";
import { Tooltip } from "@/components/ui/tooltip";
import type { MainViewId, SidebarId } from "@/resize/use-card-detail-layout";
import { useCardListDisplay } from "@/theme/card-list-display";

export const TOOLBAR_WIDTH = 40;

type BadgeColor = "red" | "blue" | "orange";
const BADGE_COLOR_CLASS: Record<BadgeColor, string> = {
	red: "bg-status-red",
	blue: "bg-status-blue",
	orange: "bg-status-orange",
};

interface DetailToolbarProps {
	activeMainView: MainViewId;
	activeSidebar: SidebarId | null;
	onMainViewChange: (view: MainViewId) => void;
	onSidebarChange: (id: SidebarId) => void;
	hasSelectedTask: boolean;
	folderOnly?: boolean;
	projectUnavailable?: boolean;
	gitBadgeColor?: "red" | "blue";
	isBehindBase?: boolean;
	projectsBadgeColor?: "orange";
	tasksBadgeColor?: "orange";
	allTasksAttentionCount: number;
	allTasksUnreadReviewCount: number;
	allTasksHasUrgent: boolean;
	/** Undefined until Work is enabled and the runtime has confirmed support. */
	workNeedsYouCount?: number;
}

function RailButton({
	onClick,
	active,
	icon,
	label,
	badgeColor,
	badgeDescription,
	disabled,
	panel = false,
}: {
	onClick: () => void;
	active: boolean;
	icon: ReactElement;
	label: string;
	badgeColor?: BadgeColor;
	badgeDescription?: string;
	disabled?: boolean;
	panel?: boolean;
}): ReactElement {
	const isActive = !disabled && active;
	const descriptionId = useId();
	return (
		<>
			<Tooltip content={badgeDescription ? `${label} · ${badgeDescription}` : label} side="right">
				<button
					type="button"
					onClick={onClick}
					disabled={disabled}
					className={cn(
						"relative grid size-8 shrink-0 place-items-center rounded-[7px] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-border-focus",
						panel && "kb-sidebar-rail-panel",
						disabled && "cursor-default text-text-tertiary opacity-35",
						!disabled &&
							(isActive
								? "cursor-pointer text-accent before:absolute before:inset-y-1.5 before:left-0 before:w-0.5 before:rounded-full before:bg-accent"
								: "cursor-pointer text-text-secondary hover:bg-surface-3 hover:text-text-primary"),
					)}
					aria-label={label}
					aria-pressed={isActive}
					aria-describedby={badgeDescription ? descriptionId : undefined}
				>
					{icon}
					{badgeColor && (
						<span
							aria-hidden="true"
							className={cn(
								"absolute top-[5px] right-[5px] size-1.5 rounded-full ring-1 ring-surface-1",
								BADGE_COLOR_CLASS[badgeColor],
							)}
						/>
					)}
				</button>
			</Tooltip>
			{badgeDescription && (
				<span className="sr-only" id={descriptionId}>
					{badgeDescription}
				</span>
			)}
		</>
	);
}

export function DetailToolbar({
	activeMainView,
	activeSidebar,
	onMainViewChange,
	onSidebarChange,
	hasSelectedTask,
	folderOnly = false,
	projectUnavailable = false,
	gitBadgeColor,
	isBehindBase,
	projectsBadgeColor,
	tasksBadgeColor,
	allTasksAttentionCount,
	allTasksUnreadReviewCount,
	allTasksHasUrgent,
	workNeedsYouCount,
}: DetailToolbarProps): ReactElement {
	const taskUnavailable = !hasSelectedTask || projectUnavailable;
	const repoUnavailable = folderOnly || projectUnavailable;
	const { showNewResultNotifications } = useCardListDisplay();
	const visibleAttentionCount = allTasksAttentionCount - (showNewResultNotifications ? 0 : allTasksUnreadReviewCount);
	const allTasksBadgeColor = visibleAttentionCount > 0 ? (allTasksHasUrgent ? "orange" : "blue") : undefined;

	return (
		<nav
			aria-label="Views"
			className="kb-sidebar-rail flex shrink-0 flex-col items-center gap-1 border-r border-divider bg-chrome py-2"
			style={{ width: TOOLBAR_WIDTH }}
		>
			<RailButton
				onClick={() => onSidebarChange("all_tasks")}
				active={activeSidebar === "all_tasks"}
				icon={<Layers size={18} aria-hidden="true" />}
				label="All tasks"
				panel
				badgeColor={allTasksBadgeColor}
				badgeDescription={
					allTasksBadgeColor
						? `${visibleAttentionCount} needing attention${allTasksHasUrgent ? ", including input requests or failures" : ""}`
						: undefined
				}
			/>
			<RailButton
				onClick={() => onSidebarChange("projects")}
				active={activeSidebar === "projects"}
				icon={<FolderKanban size={18} aria-hidden="true" />}
				label="Projects"
				panel
				badgeColor={projectsBadgeColor}
				badgeDescription={projectsBadgeColor ? "Other projects need input" : undefined}
			/>
			<RailButton
				onClick={() => onSidebarChange("task_column")}
				active={activeSidebar === "task_column"}
				icon={<PanelLeft size={18} aria-hidden="true" />}
				label="Tasks"
				panel
				badgeColor={tasksBadgeColor}
				badgeDescription={tasksBadgeColor ? "This project needs input" : undefined}
				disabled={taskUnavailable}
			/>
			<RailButton
				onClick={() => onSidebarChange("commit")}
				active={activeSidebar === "commit"}
				icon={<GitCommitHorizontal size={18} aria-hidden="true" />}
				label="Commit"
				panel
				disabled={repoUnavailable}
			/>
			<hr className="my-1.5 w-5 shrink-0 border-border" />
			<RailButton
				onClick={() => onMainViewChange("board")}
				active={activeMainView === "board"}
				icon={<LayoutGrid size={18} aria-hidden="true" />}
				label="Board"
			/>
			<RailButton
				onClick={() => onMainViewChange("terminal")}
				active={activeMainView === "terminal"}
				icon={<SquareTerminal size={18} aria-hidden="true" />}
				label="Terminal"
				disabled={taskUnavailable}
			/>
			<RailButton
				onClick={() => onMainViewChange("files")}
				active={activeMainView === "files"}
				icon={<Folder size={18} aria-hidden="true" />}
				label="Files"
				disabled={projectUnavailable}
				badgeColor={hasSelectedTask && isBehindBase ? "blue" : undefined}
				badgeDescription={hasSelectedTask && isBehindBase ? "Task branch is behind its base" : undefined}
			/>
			<RailButton
				onClick={() => onMainViewChange("git")}
				active={activeMainView === "git"}
				icon={<GitCompareArrows size={18} aria-hidden="true" />}
				label="Git"
				disabled={repoUnavailable}
				badgeColor={gitBadgeColor}
				badgeDescription={
					gitBadgeColor === "red"
						? "Uncommitted changes"
						: gitBadgeColor === "blue"
							? "Unmerged changes"
							: undefined
				}
			/>
			{workNeedsYouCount !== undefined && (
				<RailButton
					onClick={() => onMainViewChange("work")}
					active={activeMainView === "work"}
					icon={<BriefcaseBusiness size={18} aria-hidden="true" />}
					label="Work"
					badgeColor={workNeedsYouCount > 0 ? "orange" : undefined}
					badgeDescription={
						workNeedsYouCount > 0
							? `${workNeedsYouCount} work ${workNeedsYouCount === 1 ? "item needs" : "items need"} you`
							: undefined
					}
				/>
			)}
		</nav>
	);
}
