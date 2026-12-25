import { useDraggable, useDroppable } from "@dnd-kit/core";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { ChevronRight, Ellipsis, GripVertical } from "lucide-react";
import { type ReactNode, useId } from "react";
import { ProjectNavigationActivity } from "@/components/app/project-navigation-activity";
import { resolveProjectNavigationTaskCounts } from "@/components/app/project-navigation-counts";
import { cn } from "@/components/ui/cn";
import { type ProjectSection, UNGROUPED } from "@/hooks/project/project-groups";
import { useCardListDisplay } from "@/theme/card-list-display";
import { useClassicStyle } from "@/theme/classic-style";

export const projectMenuItemClass =
	"rounded-sm px-2 py-1.5 text-[13px] cursor-pointer outline-none data-[highlighted]:bg-surface-3 data-[disabled]:opacity-40 data-[disabled]:pointer-events-none";
export const projectMenuClass = "z-50 min-w-40 rounded-md border border-border-bright bg-surface-1 p-1 shadow-lg";

export function ProjectNavigationGroup({
	section,
	collapsed,
	currentProjectId,
	needsInputByProject,
	errorByProject,
	unreadReviewCount = 0,
	disabled,
	dragging,
	onToggle,
	actions,
	children,
}: {
	section: ProjectSection;
	collapsed: boolean;
	currentProjectId: string | null;
	needsInputByProject: Record<string, number>;
	errorByProject: Record<string, number>;
	unreadReviewCount?: number;
	disabled: boolean;
	dragging: boolean;
	onToggle: () => void;
	actions: ReactNode;
	children: ReactNode;
}) {
	const activityId = useId();
	const { projectActivityPlacement } = useCardListDisplay();
	const classic = useClassicStyle();
	const activityBelow = collapsed && (classic || projectActivityPlacement === "below");
	const ungrouped = section.id === UNGROUPED;
	const drag = useDraggable({ id: `group:${section.id}`, disabled: disabled || ungrouped });
	const drop = useDroppable({ id: `section:${section.id}` });
	const current = collapsed && section.projects.some((project) => project.id === currentProjectId);
	const counts = section.projects.reduce(
		(sum, project) => {
			const counts = resolveProjectNavigationTaskCounts(
				project.taskCounts,
				needsInputByProject[project.id] ?? 0,
				errorByProject[project.id] ?? 0,
			);
			return {
				inProgress: sum.inProgress + counts.inProgress,
				review: sum.review + counts.review,
				needsInput: sum.needsInput + counts.needsInput,
				error: sum.error + counts.error,
			};
		},
		{ inProgress: 0, review: 0, needsInput: 0, error: 0 },
	);
	return (
		<section
			ref={drag.setNodeRef}
			aria-label={section.name}
			className={cn("mt-1", !classic && "[&+&]:mt-2.5", drag.isDragging && "opacity-35")}
		>
			<div
				ref={drop.setNodeRef}
				className={cn(
					"kb-project-section relative flex min-h-[30px] rounded-md hover:bg-surface-3 focus-within:bg-surface-3",
					activityBelow ? "flex-col items-stretch" : "items-center gap-1.5",
					ungrouped || activityBelow ? "pr-1" : classic ? "pr-[52px]" : "kb-project-section-compact",
					drag.isDragging && "kb-project-section-dragging",
					drop.isOver && dragging && "bg-accent/10 ring-1 ring-accent",
					current &&
						"before:absolute before:top-2 before:bottom-2 before:left-0.5 before:w-[3px] before:rounded-sm before:bg-accent",
				)}
			>
				<button
					type="button"
					aria-expanded={!collapsed}
					aria-controls={`project-group-${section.id}`}
					aria-label={`${collapsed ? "Expand" : "Collapse"} ${section.name}${current ? ", contains current project" : ""}`}
					aria-describedby={collapsed ? activityId : undefined}
					onClick={onToggle}
					className={cn(
						"kb-project-section-disclosure flex min-h-[30px] min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-md pl-1.5 text-left focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-border-focus",
						// Reserve the actions on the header line, not around below-name activity.
						!ungrouped && activityBelow && "pr-12",
					)}
				>
					<ChevronRight
						size={16}
						aria-hidden="true"
						className={cn(
							"shrink-0 text-text-secondary transition-transform duration-100 motion-reduce:transition-none",
							!collapsed && "rotate-90",
						)}
					/>
					<span title={section.name} className="kb-meta-text truncate text-[12.5px] font-semibold">
						{section.name}
					</span>
					<span
						className="kb-meta-text shrink-0 font-mono text-[11.5px] tabular-nums"
						title={`${section.projects.length} projects`}
					>
						{section.projects.length}
					</span>
				</button>
				{collapsed ? (
					<ProjectNavigationActivity
						counts={counts}
						unreadReviewCount={unreadReviewCount}
						id={activityId}
						below={activityBelow}
						className={activityBelow ? "mb-1 ml-7" : "kb-project-section-activity-beside"}
					/>
				) : null}
				{!ungrouped ? (
					<div className="kb-project-section-actions absolute top-[3px] right-1 z-10 flex">
						<button
							type="button"
							{...drag.attributes}
							{...drag.listeners}
							aria-label={`Drag group ${section.name}`}
							title={`Drag group ${section.name}`}
							disabled={disabled}
							className="kb-project-section-grip grid size-6 shrink-0 cursor-grab touch-none place-items-center rounded-md text-text-secondary hover:bg-surface-4 hover:text-text-primary focus-visible:outline-2 focus-visible:outline-border-focus disabled:cursor-default"
						>
							<GripVertical size={14} aria-hidden="true" />
						</button>
						<DropdownMenu.Root>
							<DropdownMenu.Trigger asChild>
								<button
									type="button"
									aria-label={`Actions for group ${section.name}`}
									title={`Actions for group ${section.name}`}
									disabled={disabled}
									className="grid size-6 shrink-0 place-items-center rounded-md text-text-secondary hover:bg-surface-4 hover:text-text-primary focus-visible:outline-2 focus-visible:outline-border-focus"
								>
									<Ellipsis size={14} aria-hidden="true" />
								</button>
							</DropdownMenu.Trigger>
							<DropdownMenu.Portal>
								<DropdownMenu.Content align="end" sideOffset={4} className={projectMenuClass}>
									{actions}
								</DropdownMenu.Content>
							</DropdownMenu.Portal>
						</DropdownMenu.Root>
					</div>
				) : null}
			</div>
			<div id={`project-group-${section.id}`} hidden={collapsed} className={classic ? undefined : "pt-1"}>
				{children}
			</div>
		</section>
	);
}

export function ProjectDropEnd({ sectionId, visible }: { sectionId: string; visible: boolean }) {
	const drop = useDroppable({ id: `end:${sectionId}`, disabled: !visible });
	return visible ? (
		<div
			ref={drop.setNodeRef}
			className={cn(
				"h-7 rounded-md border border-dashed border-border text-center text-xs leading-6 text-text-secondary",
				drop.isOver && "border-accent bg-accent/10 text-accent",
			)}
		>
			Drop project here
		</div>
	) : null;
}
