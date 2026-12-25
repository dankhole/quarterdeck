import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { resolveTaskCardColor } from "@runtime-contract";
import { Ellipsis, GripVertical } from "lucide-react";
import type { ButtonHTMLAttributes, CSSProperties, ReactNode, Ref } from "react";
import { useEffect, useId, useRef, useState } from "react";
import { ProjectModeDialog } from "@/components/app/project-mode-dialog";
import { ProjectNavigationActivity } from "@/components/app/project-navigation-activity";
import { resolveProjectNavigationTaskCounts } from "@/components/app/project-navigation-counts";
import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";
import { Spinner } from "@/components/ui/spinner";
import type { ProjectManagementMenuActions } from "@/hooks/project/use-project-management";
import { useProjectMode } from "@/hooks/project/use-project-mode";
import type { RuntimeProjectSummary } from "@/runtime/types";
import { useCardListDisplay } from "@/theme/card-list-display";
import { useClassicStyle } from "@/theme/classic-style";
import { formatPathForDisplay } from "@/utils/path-display";

const PRELOAD_HOVER_DELAY_MS = 150;
const PROJECT_ACTION_REVEAL =
	"pointer-events-none opacity-0 group-hover/project-row:pointer-events-auto group-hover/project-row:opacity-100 group-focus-within/project-row:pointer-events-auto group-focus-within/project-row:opacity-100 [@media(hover:none)]:pointer-events-auto [@media(hover:none)]:opacity-100";

export function ProjectRow({
	project,
	isCurrent,
	removingProjectId,
	needsInputCount = 0,
	errorCount = 0,
	unreadReviewCount = 0,
	dragDisabled = false,
	dragHandleProps,
	dragHandleRef,
	isDragging = false,
	onSelect,
	onPreload,
	onRemove,
	groupActions,
	management,
	actionsDisabled = false,
}: {
	project: RuntimeProjectSummary;
	isCurrent: boolean;
	removingProjectId: string | null;
	needsInputCount?: number;
	errorCount?: number;
	unreadReviewCount?: number;
	dragDisabled?: boolean;
	dragHandleProps?: ButtonHTMLAttributes<HTMLButtonElement> | null;
	dragHandleRef?: Ref<HTMLButtonElement>;
	groupActions?: ReactNode;
	management?: ProjectManagementMenuActions | null;
	actionsDisabled?: boolean;
	isDragging?: boolean;
	onSelect: (id: string) => void;
	onPreload?: (id: string) => void;
	onRemove: (id: string) => void;
}): React.ReactElement {
	const activityId = useId();
	const availabilityId = useId();
	const locationId = useId();
	const mode = useProjectMode(project);
	const { showProjectLocation, projectActivityPlacement, showStatusIcons } = useCardListDisplay();
	const classic = useClassicStyle();
	// Project identity uses the existing stable palette, independently of task-card tint preferences.
	const projectStyle: (CSSProperties & { "--project-row-color": string }) | undefined = classic
		? undefined
		: { "--project-row-color": resolveTaskCardColor(project.id) };
	const activityBelow = classic || projectActivityPlacement === "below";
	const hoverTimerRef = useRef<number | null>(null);
	const [isMenuOpen, setIsMenuOpen] = useState(false);
	const isRemovingProject = removingProjectId === project.id;
	const hasAnyProjectRemoval = removingProjectId !== null;
	const isUnavailable = project.availability?.status === "unavailable";
	const managementPending = management?.pendingProjectId != null;
	const areActionsDisabled = actionsDisabled || hasAnyProjectRemoval || managementPending;
	const displayCounts = resolveProjectNavigationTaskCounts(project.taskCounts, needsInputCount, errorCount);
	const activity = (
		<ProjectNavigationActivity
			counts={displayCounts}
			unreadReviewCount={unreadReviewCount}
			id={activityId}
			below={activityBelow}
		/>
	);

	useEffect(() => {
		return () => {
			if (hoverTimerRef.current !== null) {
				window.clearTimeout(hoverTimerRef.current);
			}
		};
	}, []);

	return (
		<>
			<div
				onMouseEnter={() => {
					if (isCurrent || isUnavailable || !onPreload) {
						return;
					}
					hoverTimerRef.current = window.setTimeout(() => {
						hoverTimerRef.current = null;
						onPreload(project.id);
					}, PRELOAD_HOVER_DELAY_MS);
				}}
				onMouseLeave={() => {
					if (hoverTimerRef.current !== null) {
						window.clearTimeout(hoverTimerRef.current);
						hoverTimerRef.current = null;
					}
				}}
				className={cn(
					"kb-project-row group/project-row relative flex items-center rounded-[7px]",
					!classic && "kb-project-row-cast",
					isCurrent && "kb-project-row-selected kb-selection-marker",
					isMenuOpen && "kb-project-row-menu-open",
					isDragging && "kb-project-row-dragging bg-surface-2! shadow-lg",
				)}
				style={projectStyle}
			>
				<button
					title={`${project.name} — ${project.path}`}
					type="button"
					onClick={() => onSelect(project.id)}
					aria-current={isCurrent ? "page" : undefined}
					data-project-id={project.id}
					aria-label={`Open ${project.name}`}
					aria-describedby={`${isUnavailable ? `${availabilityId} ` : ""}${activityId} ${locationId}`}
					className={cn(
						"flex min-h-9 min-w-0 flex-1 cursor-pointer items-center gap-1 rounded-[inherit] py-1.5 pl-2 text-left focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-(--project-row-focus)",
						// Classic pins the controls up top, so its lower badges can use the whole row.
						!classic && "pr-[51px]",
					)}
				>
					<span className="min-w-0 flex-1">
						<span
							className={cn(
								"kb-project-row-name block truncate text-[13.5px] leading-[20px] font-medium text-text-primary",
								classic && "mr-[45px]",
							)}
						>
							{classic && showStatusIcons && needsInputCount > 0 && (
								<span className="kb-classic-project-input-dot" aria-hidden="true" />
							)}
							{project.name}
							{project.folderOnly ? (
								<span className="kb-meta-text ml-1 text-[11px] font-medium">Folder</span>
							) : null}
						</span>
						{showProjectLocation && (
							<span
								className={cn(
									"kb-project-row-path kb-meta-text block truncate font-mono text-[11px] leading-[16px]",
									classic && "mr-[45px]",
								)}
							>
								{formatPathForDisplay(project.path)}
							</span>
						)}
						{activityBelow && activity}
						<span id={locationId} hidden>
							{project.path}
						</span>
						{isUnavailable ? (
							<span id={availabilityId} className="block text-xs text-readable-status-orange">
								Folder unavailable
							</span>
						) : null}
					</span>
					{!activityBelow && activity}
				</button>
				<button
					ref={dragHandleRef}
					type="button"
					aria-label={`Drag ${project.name}`}
					title={`Drag ${project.name}`}
					{...dragHandleProps}
					disabled={dragDisabled}
					className={cn(
						"kb-project-row-grip absolute top-1/2 right-[27px] z-10 grid size-6 -translate-y-1/2 cursor-grab touch-none place-items-center rounded-md text-text-secondary transition-opacity hover:text-text-primary focus-visible:outline-2 focus-visible:outline-current disabled:cursor-default motion-reduce:transition-none",
						isDragging ? "cursor-grabbing opacity-100" : PROJECT_ACTION_REVEAL,
					)}
					onClick={(event) => event.stopPropagation()}
				>
					<GripVertical size={14} aria-hidden="true" />
				</button>
				<div
					className={cn(
						"kb-project-row-menu absolute top-1/2 right-[3px] z-10 -translate-y-1/2",
						isMenuOpen ? "opacity-100" : PROJECT_ACTION_REVEAL,
					)}
				>
					<DropdownMenu.Root open={isMenuOpen} onOpenChange={setIsMenuOpen}>
						<DropdownMenu.Trigger asChild>
							<Button
								variant="ghost"
								size="sm"
								icon={isRemovingProject ? <Spinner size={12} /> : <Ellipsis size={14} />}
								disabled={actionsDisabled || managementPending || (hasAnyProjectRemoval && !isRemovingProject)}
								className={cn(
									"h-6! w-6 shrink-0 hover:text-text-primary",
									isCurrent && "focus-visible:outline-border-focus",
								)}
								title={`Actions for ${project.name}`}
								onClick={(event) => {
									event.stopPropagation();
								}}
								aria-label={`Actions for ${project.name}`}
							/>
						</DropdownMenu.Trigger>
						<DropdownMenu.Portal>
							<DropdownMenu.Content
								side="bottom"
								align="end"
								sideOffset={4}
								className="z-50 min-w-[140px] rounded-md border border-border-bright bg-surface-1 p-1 shadow-lg"
							>
								{groupActions}
								{management ? (
									<>
										<DropdownMenu.Item
											className="rounded-sm px-2 py-1.5 text-[13px] cursor-pointer outline-none data-[highlighted]:bg-surface-3 data-[disabled]:opacity-40"
											disabled={areActionsDisabled}
											onSelect={() => management.requestRename(project.id)}
										>
											Rename project…
										</DropdownMenu.Item>
										<DropdownMenu.Item
											className="rounded-sm px-2 py-1.5 text-[13px] cursor-pointer outline-none data-[highlighted]:bg-surface-3 data-[disabled]:opacity-40"
											disabled={areActionsDisabled}
											onSelect={() => management.requestLocate(project.id)}
										>
											Locate folder…
										</DropdownMenu.Item>
										<DropdownMenu.Item
											className="rounded-sm px-2 py-1.5 text-[13px] cursor-pointer outline-none data-[highlighted]:bg-surface-3 data-[disabled]:opacity-40"
											disabled={areActionsDisabled || isUnavailable}
											onSelect={() => management.requestRenameFolder(project.id)}
										>
											Rename folder on disk…
										</DropdownMenu.Item>
										<DropdownMenu.Separator className="my-1 h-px bg-border" />
									</>
								) : null}
								<DropdownMenu.Item
									className="rounded-sm px-2 py-1.5 text-[13px] cursor-pointer outline-none data-[highlighted]:bg-surface-3 data-[disabled]:opacity-40"
									disabled={areActionsDisabled || isUnavailable}
									onSelect={mode.request}
								>
									{project.folderOnly ? "Enable Git" : "Use as folder project"}
								</DropdownMenu.Item>
								<DropdownMenu.Item
									className="flex items-center gap-2 rounded-sm px-2 py-1.5 text-[13px] text-readable-status-red cursor-pointer outline-none data-[highlighted]:bg-surface-3"
									onSelect={() => onRemove(project.id)}
									disabled={areActionsDisabled}
								>
									Delete
								</DropdownMenu.Item>
							</DropdownMenu.Content>
						</DropdownMenu.Portal>
					</DropdownMenu.Root>
				</div>
			</div>
			<ProjectModeDialog mode={mode} folderOnly={Boolean(project.folderOnly)} />
		</>
	);
}

export function ProjectRowSkeleton(): React.ReactElement {
	return (
		<div className="flex items-center gap-1 py-1.5 pr-2 pl-3">
			<div className="flex-1 min-w-0">
				<div className="kb-skeleton" style={{ height: 14, width: "58%", borderRadius: 3, marginBottom: 6 }} />
				<div className="kb-skeleton" style={{ height: 12, width: "86%", borderRadius: 3 }} />
			</div>
		</div>
	);
}
