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
import { useClassicStyle } from "@/theme/classic-style";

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
	showLabel,
	panel = false,
}: {
	onClick: () => void;
	active: boolean;
	icon: ReactElement;
	label: string;
	badgeColor?: BadgeColor;
	badgeDescription?: string;
	disabled?: boolean;
	showLabel: boolean;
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
						"relative shrink-0 rounded-[7px] focus-visible:outline-2 focus-visible:outline-border-focus",
						showLabel
							? "flex h-11 w-full flex-col items-center justify-center gap-0.5 focus-visible:-outline-offset-2"
							: "grid size-8 place-items-center focus-visible:outline-offset-2",
						panel && "kb-sidebar-rail-panel",
						disabled && "cursor-default text-text-tertiary opacity-35",
						!disabled &&
							(isActive
								? cn(
										"cursor-pointer text-accent before:absolute before:w-0.5 before:rounded-full before:bg-accent",
										showLabel ? "before:inset-y-[3px] before:left-px" : "before:inset-y-1.5 before:left-0",
									)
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
								"absolute size-1.5 rounded-full ring-1 ring-surface-1",
								showLabel ? "top-[3px] left-[calc(50%+5px)]" : "top-[5px] right-[5px]",
								BADGE_COLOR_CLASS[badgeColor],
							)}
						/>
					)}
					{showLabel && (
						<span
							aria-hidden="true"
							className={cn("text-[11px] leading-[14px]", isActive ? "text-accent-hover" : "kb-meta-text")}
						>
							{label}
						</span>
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
	const classic = useClassicStyle();
	const { showNewResultNotifications, showNavigationLabels } = useCardListDisplay();
	const showLabels = !classic && showNavigationLabels;
	const groupClass = cn("flex w-full shrink-0 flex-col items-center", showLabels ? "gap-px" : "gap-1");
	const visibleAttentionCount = allTasksAttentionCount - (showNewResultNotifications ? 0 : allTasksUnreadReviewCount);
	const allTasksBadgeColor = visibleAttentionCount > 0 ? (allTasksHasUrgent ? "orange" : "blue") : undefined;

	return (
		<nav
			aria-label="Views"
			data-labels={showLabels}
			className="kb-sidebar-rail flex w-(--workspace-rail-width) shrink-0 flex-col border-r border-divider bg-chrome py-2"
		>
			<div className="flex min-h-0 flex-col items-center overflow-y-auto overscroll-contain [scrollbar-width:none]">
				<div role="group" aria-label="Panels" className={groupClass}>
					{!classic && (
						<span aria-hidden="true" className="kb-meta-text mb-1 text-xs font-semibold">
							Panels
						</span>
					)}
					<RailButton
						onClick={() => onSidebarChange("all_tasks")}
						showLabel={showLabels}
						active={activeSidebar === "all_tasks"}
						icon={<Layers size={18} aria-hidden="true" />}
						label="Activity"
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
						showLabel={showLabels}
						active={activeSidebar === "projects"}
						icon={<FolderKanban size={18} aria-hidden="true" />}
						label="Projects"
						panel
						badgeColor={projectsBadgeColor}
						badgeDescription={projectsBadgeColor ? "Other projects need input" : undefined}
					/>
					<RailButton
						onClick={() => onSidebarChange("task_column")}
						showLabel={showLabels}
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
						showLabel={showLabels}
						active={activeSidebar === "commit"}
						icon={<GitCommitHorizontal size={18} aria-hidden="true" />}
						label="Commit"
						panel
						disabled={repoUnavailable}
					/>
				</div>
				<hr className={cn("my-2.5 shrink-0", classic ? "w-5 border-border" : "w-7 border-border-bright")} />
				<div role="group" aria-label="Views" className={groupClass}>
					{!classic && (
						<span aria-hidden="true" className="kb-meta-text mb-1 text-xs font-semibold">
							Views
						</span>
					)}
					<RailButton
						onClick={() => onMainViewChange("board")}
						showLabel={showLabels}
						active={activeMainView === "board"}
						icon={<LayoutGrid size={18} aria-hidden="true" />}
						label="Board"
					/>
					<RailButton
						onClick={() => onMainViewChange("terminal")}
						showLabel={showLabels}
						active={activeMainView === "terminal"}
						icon={<SquareTerminal size={18} aria-hidden="true" />}
						label="Terminal"
						disabled={taskUnavailable}
					/>
					<RailButton
						onClick={() => onMainViewChange("files")}
						showLabel={showLabels}
						active={activeMainView === "files"}
						icon={<Folder size={18} aria-hidden="true" />}
						label="Files"
						disabled={projectUnavailable}
						badgeColor={hasSelectedTask && isBehindBase ? "blue" : undefined}
						badgeDescription={hasSelectedTask && isBehindBase ? "Task branch is behind its base" : undefined}
					/>
					<RailButton
						onClick={() => onMainViewChange("git")}
						showLabel={showLabels}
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
							showLabel={showLabels}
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
				</div>
			</div>
		</nav>
	);
}
