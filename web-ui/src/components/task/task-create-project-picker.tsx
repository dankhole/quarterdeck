import { FolderKanban } from "lucide-react";
import { useId, useMemo } from "react";
import { SearchSelectDropdown } from "@/components/search-select-dropdown";
import { projectName, projectSelectOptions } from "@/components/shared/project-select-options";
import { cn } from "@/components/ui/cn";
import { DIALOG_FIELD_LABEL_CLASS, DIALOG_SELECT_BUTTON_CLASS } from "@/components/ui/dialog-form-styles";
import type { RuntimeProjectSummary } from "@/runtime/types";
import { formatPathForDisplay } from "@/utils/path-display";

export interface TaskCreateProjectPickerProps {
	projects: readonly RuntimeProjectSummary[];
	onSelect: (projectId: string) => void;
	disabled?: boolean;
	status?: string;
	error?: string;
}

export function TaskCreateProjectPicker({
	projects,
	projectId,
	onSelect,
	disabled,
	portalContainer,
}: Pick<TaskCreateProjectPickerProps, "projects" | "onSelect" | "disabled"> & {
	projectId: string | null;
	portalContainer: HTMLElement | null;
}) {
	const id = useId();
	const options = useMemo(
		() => projectSelectOptions(projects.filter((project) => project.availability?.status !== "unavailable")),
		[projects],
	);
	const selected = projects.find((project) => project.id === projectId);
	const label =
		options.find((option) => option.value === projectId)?.label ??
		(selected
			? `${projectName(selected)} (folder unavailable)`
			: options.length
				? "Select project"
				: "No available projects");
	const pickerDisabled = disabled || options.length === 0;

	return (
		<div className="flex w-60 max-w-[55%] min-w-0 items-center gap-2">
			<label htmlFor={id} className={cn(DIALOG_FIELD_LABEL_CLASS, "shrink-0 font-medium")}>
				Project
			</label>
			<SearchSelectDropdown
				// Close an open popover when the picker becomes disabled.
				key={pickerDisabled ? "disabled" : "enabled"}
				id={id}
				ariaLabel={`Project: ${label}`}
				options={options}
				selectedValue={projectId}
				onSelect={(id) => {
					if (!pickerDisabled) onSelect(id);
				}}
				buttonText={label}
				buttonTooltip={selected ? `${projectName(selected)} — ${formatPathForDisplay(selected.path)}` : label}
				buttonClassName={cn(DIALOG_SELECT_BUTTON_CLASS, "h-6 min-w-0 gap-1.5 text-xs [&>svg]:shrink-0")}
				icon={<FolderKanban size={14} aria-hidden />}
				iconSize={12}
				placeholder="Search projects…"
				noResultsText="No matching projects"
				disabled={pickerDisabled}
				size="sm"
				fill
				showSelectedIndicator
				matchTargetWidth={false}
				dropdownClassName="w-80 max-w-(--radix-popover-content-available-width)"
				portalContainer={portalContainer}
			/>
		</div>
	);
}
