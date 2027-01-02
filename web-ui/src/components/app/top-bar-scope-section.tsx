import { ArrowLeft } from "lucide-react";
import { topBarIconClass } from "@/components/app/top-bar-control-styles";
import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";

export function TopBarScopeSection({
	onBack,
	scopeType,
	taskTitle,
	projectHint,
	runtimeHint,
	onOpenSettings,
	repositorySlot,
}: {
	onBack?: () => void;
	scopeType: "home" | "task" | "branch_view";
	taskTitle?: string | null;
	projectHint?: string;
	runtimeHint?: string;
	onOpenSettings?: () => void;
	repositorySlot?: React.ReactNode;
}): React.ReactElement {
	return (
		<div
			className={cn(
				"relative mr-auto flex min-w-0 items-center gap-1.5 @max-[62.5rem]/top-bar:gap-0.5",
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
			{scopeType === "task" && taskTitle ? (
				<span
					className="min-w-0 truncate text-[13.5px] font-ui text-accent-hover"
					data-window-no-drag
					title={taskTitle}
				>
					{taskTitle}
				</span>
			) : null}
			{projectHint ? (
				<span
					className="max-w-48 min-w-0 shrink-[12] truncate rounded-md border border-border px-1.5 py-0.5 text-xs text-text-primary"
					title={projectHint}
				>
					{projectHint}
				</span>
			) : null}
			{runtimeHint ? (
				onOpenSettings ? (
					<button
						type="button"
						onClick={onOpenSettings}
						className="h-7 min-w-7 max-w-48 shrink-[12] truncate rounded-md border border-status-orange/30 px-1.5 text-xs text-status-orange hover:bg-surface-2 focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-accent"
						title={`${runtimeHint} — Open Runtime environment`}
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
