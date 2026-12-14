import { ArrowLeft } from "lucide-react";
import { topBarIconClass } from "@/components/app/top-bar-control-styles";
import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";
import { useCardListDisplay } from "@/theme/card-list-display";
import { formatPathForDisplay } from "@/utils/path-display";

function getProjectPathLabel(path: string): string {
	return (
		path
			.replaceAll("\\", "/")
			.split("/")
			.filter((segment) => segment.length > 0)
			.at(-1) ?? path
	);
}

export function TopBarScopeSection({
	onBack,
	scopeType,
	taskTitle,
	projectName,
	projectPath,
	isProjectPathLoading,
	projectHint,
	runtimeHint,
	onOpenSettings,
	hideProjectDependentActions,
	repositorySlot,
	condenseContext,
	minimal,
	baseRefDescription,
}: {
	onBack?: () => void;
	scopeType: "home" | "task" | "branch_view";
	taskTitle?: string | null;
	projectName?: string;
	projectPath?: string;
	isProjectPathLoading: boolean;
	projectHint?: string;
	runtimeHint?: string;
	onOpenSettings?: () => void;
	hideProjectDependentActions: boolean;
	repositorySlot?: React.ReactNode;
	condenseContext: boolean;
	minimal: boolean;
	baseRefDescription?: string;
}): React.ReactElement {
	const { codeFontForNames } = useCardListDisplay();
	const displayProjectPath = projectPath ? formatPathForDisplay(projectPath) : null;
	const projectLabel = projectName ?? (displayProjectPath ? getProjectPathLabel(displayProjectPath) : null);
	const hasTaskTitle = scopeType === "task" && Boolean(taskTitle);
	const hideProjectLabel = condenseContext && hasTaskTitle;
	const taskTooltip = hideProjectLabel
		? [taskTitle, projectLabel, baseRefDescription].filter(Boolean).join(" — ")
		: taskTitle;

	return (
		<div
			className={cn(
				"relative flex min-w-0 flex-1 items-center gap-1.5 @max-[62.5rem]/top-bar:gap-0.5",
				scopeType !== "home" &&
					"before:pointer-events-none before:absolute before:inset-y-1 before:-left-1.5 before:w-0.5 before:rounded-full",
				scopeType === "task" && "before:bg-accent",
				scopeType === "branch_view" && "before:bg-status-purple",
			)}
		>
			{onBack ? (
				<Button
					variant="ghost"
					size="sm"
					icon={<ArrowLeft size={16} />}
					onClick={onBack}
					aria-label="Back to board"
					title="Back to board"
					className={topBarIconClass}
				/>
			) : null}
			{hasTaskTitle ? (
				<span
					className={cn(
						"min-w-0 max-w-[300px] truncate text-[13.5px] font-medium text-accent-hover @min-[1100px]/top-bar:shrink-[0.03]",
						!minimal && "min-w-[72px]",
					)}
					data-window-no-drag
					title={taskTooltip ?? undefined}
				>
					{taskTitle}
				</span>
			) : null}
			{hideProjectLabel ? null : isProjectPathLoading ? (
				<span
					className="kb-skeleton inline-block"
					style={{ height: 14, width: 320, borderRadius: 3 }}
					aria-hidden
				/>
			) : projectLabel ? (
				<span
					className={cn(
						"min-w-0 shrink-[4] truncate",
						scopeType === "task" && "min-w-10",
						codeFontForNames
							? "font-mono text-xs text-text-secondary"
							: scopeType === "task"
								? "text-[13px] text-text-secondary"
								: "text-sm font-medium text-text-primary",
					)}
					data-window-no-drag
					title={projectPath && projectPath !== projectLabel ? `${projectLabel} — ${projectPath}` : projectLabel}
					data-testid="project-path"
				>
					{projectLabel}
				</span>
			) : null}
			{!hideProjectDependentActions && projectHint ? (
				<span
					className="max-w-48 min-w-0 shrink-[12] truncate rounded-md border border-border px-1.5 py-0.5 text-xs text-text-secondary"
					title={projectHint}
				>
					{projectHint}
				</span>
			) : null}
			{!hideProjectDependentActions && runtimeHint ? (
				onOpenSettings ? (
					<button
						type="button"
						onClick={onOpenSettings}
						className="h-7 min-w-7 max-w-48 shrink-[12] truncate rounded-md border border-status-orange/30 px-1.5 text-xs text-status-orange hover:bg-surface-2 focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-accent"
						title={runtimeHint}
					>
						{runtimeHint}
					</button>
				) : (
					<span
						className="max-w-48 min-w-0 shrink-[12] truncate rounded-md border border-status-orange/30 px-1.5 py-0.5 text-xs text-status-orange"
						title={runtimeHint}
					>
						{runtimeHint}
					</span>
				)
			) : null}
			{repositorySlot}
		</div>
	);
}
