import {
	FolderKanban,
	FolderOpen,
	GitCommitHorizontal,
	GitCompareArrows,
	Inbox,
	LayoutGrid,
	ListTodo,
	SquareTerminal,
} from "lucide-react";
import { cn } from "@/components/ui/cn";
import { Tooltip } from "@/components/ui/tooltip";
import type { MainViewId, SidebarId } from "@/resize/use-card-detail-layout";

const TOOLBAR_WIDTH = 40;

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
	inboxAttentionCount: number;
	inboxHasUrgent: boolean;
}

function Badge({ color }: { color: "red" | "blue" | "orange" }): React.ReactElement {
	return (
		<span
			className={cn(
				"absolute top-1 right-1 w-2 h-2 rounded-full",
				color === "red" ? "bg-status-red" : color === "orange" ? "bg-status-orange" : "bg-status-blue",
			)}
		/>
	);
}

/** Main view button — left border accent when active */
function MainViewButton({
	viewId,
	activeMainView,
	onMainViewChange,
	icon,
	label,
	badgeColor,
	accessibleLabel,
	disabled,
}: {
	viewId: MainViewId;
	accessibleLabel?: string;
	activeMainView: MainViewId;
	onMainViewChange: (view: MainViewId) => void;
	icon: React.ReactElement;
	label: string;
	badgeColor?: "red" | "blue" | "orange";
	disabled?: boolean;
}): React.ReactElement {
	const isActive = !disabled && activeMainView === viewId;
	return (
		<Tooltip content={label} side="right">
			<button
				type="button"
				onClick={() => onMainViewChange(viewId)}
				disabled={disabled}
				className={cn(
					"relative flex items-center justify-center w-8 h-8 rounded-md cursor-pointer border-0",
					disabled
						? "opacity-35 pointer-events-none cursor-default text-text-tertiary"
						: isActive
							? "bg-transparent text-accent border-l-2 border-accent"
							: "bg-transparent text-text-tertiary hover:text-text-secondary hover:bg-surface-2",
				)}
				aria-label={accessibleLabel ?? label}
				aria-pressed={isActive}
			>
				{icon}
				{badgeColor ? <Badge color={badgeColor} /> : null}
			</button>
		</Tooltip>
	);
}

/** Sidebar button — filled background when active */
function SidebarButton({
	sidebarId,
	activeSidebar,
	onSidebarChange,
	icon,
	label,
	badgeColor,
	disabled,
}: {
	sidebarId: SidebarId;
	activeSidebar: SidebarId | null;
	onSidebarChange: (id: SidebarId) => void;
	icon: React.ReactElement;
	label: string;
	badgeColor?: "red" | "blue" | "orange";
	disabled?: boolean;
}): React.ReactElement {
	const isActive = !disabled && activeSidebar === sidebarId;
	return (
		<Tooltip content={label} side="right">
			<button
				type="button"
				onClick={() => onSidebarChange(sidebarId)}
				disabled={disabled}
				className={cn(
					"relative flex items-center justify-center w-8 h-8 rounded-md cursor-pointer border-0",
					disabled
						? "opacity-35 pointer-events-none cursor-default text-text-tertiary"
						: isActive
							? "bg-surface-3 text-text-primary"
							: "bg-transparent text-text-tertiary hover:text-text-secondary hover:bg-surface-2",
				)}
				aria-label={label}
				aria-pressed={isActive}
			>
				{icon}
				{badgeColor ? <Badge color={badgeColor} /> : null}
			</button>
		</Tooltip>
	);
}

export { TOOLBAR_WIDTH };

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
	inboxAttentionCount,
	inboxHasUrgent,
}: DetailToolbarProps): React.ReactElement {
	const filesBadgeColor: "blue" | undefined = hasSelectedTask && isBehindBase ? "blue" : undefined;

	return (
		<aside
			className="flex flex-col items-center shrink-0 py-2 gap-1"
			style={{
				width: TOOLBAR_WIDTH,
				minWidth: TOOLBAR_WIDTH,
				background: "var(--color-surface-1)",
				borderRight: "1px solid var(--color-divider)",
			}}
		>
			{/* Main view buttons — above divider */}
			<MainViewButton
				viewId="inbox"
				activeMainView={activeMainView}
				onMainViewChange={onMainViewChange}
				icon={<Inbox size={18} />}
				label="Inbox"
				accessibleLabel={inboxAttentionCount > 0 ? `Inbox (${inboxAttentionCount} needing attention)` : undefined}
				badgeColor={inboxAttentionCount > 0 ? (inboxHasUrgent ? "orange" : "blue") : undefined}
			/>
			<MainViewButton
				viewId="board"
				activeMainView={activeMainView}
				onMainViewChange={onMainViewChange}
				icon={<LayoutGrid size={18} />}
				label="Board"
			/>
			<MainViewButton
				viewId="terminal"
				activeMainView={activeMainView}
				onMainViewChange={onMainViewChange}
				icon={<SquareTerminal size={18} />}
				label="Terminal"
				disabled={!hasSelectedTask || projectUnavailable}
			/>
			<MainViewButton
				viewId="files"
				activeMainView={activeMainView}
				onMainViewChange={onMainViewChange}
				icon={<FolderOpen size={18} />}
				label="Files"
				disabled={projectUnavailable}
				badgeColor={filesBadgeColor}
			/>
			<MainViewButton
				viewId="git"
				activeMainView={activeMainView}
				onMainViewChange={onMainViewChange}
				icon={<GitCompareArrows size={18} />}
				label="Git"
				disabled={folderOnly || projectUnavailable}
				badgeColor={gitBadgeColor}
			/>

			{/* Divider between main view and sidebar buttons */}
			<div className="w-5 my-1" style={{ height: 1, background: "var(--color-divider)" }} />

			{/* Sidebar buttons — below divider */}
			<SidebarButton
				sidebarId="projects"
				activeSidebar={activeSidebar}
				onSidebarChange={onSidebarChange}
				icon={<FolderKanban size={18} />}
				label="Projects"
				badgeColor={projectsBadgeColor}
			/>
			<SidebarButton
				sidebarId="task_column"
				activeSidebar={activeSidebar}
				onSidebarChange={onSidebarChange}
				icon={<ListTodo size={18} />}
				label="Tasks"
				badgeColor={tasksBadgeColor}
				disabled={!hasSelectedTask || projectUnavailable}
			/>
			<SidebarButton
				sidebarId="commit"
				activeSidebar={activeSidebar}
				onSidebarChange={onSidebarChange}
				icon={<GitCommitHorizontal size={18} />}
				label="Commit"
				disabled={folderOnly || projectUnavailable}
			/>
		</aside>
	);
}
