import { FolderKanban } from "lucide-react";
import { useMemo } from "react";
import { SearchSelectDropdown } from "@/components/search-select-dropdown";
import {
	projectName,
	projectSelectOptions,
	type SelectableProjectSummary,
} from "@/components/shared/project-select-options";
import { formatPathForDisplay } from "@/utils/path-display";

export function SidebarProjectSwitcher({
	projects,
	currentProjectId,
	onSelectProject,
	loading,
}: {
	projects: readonly SelectableProjectSummary[];
	currentProjectId: string | null;
	onSelectProject: (id: string) => void;
	loading: boolean;
}) {
	const options = useMemo(() => projectSelectOptions(projects), [projects]);
	const current = projects.find(({ id }) => id === currentProjectId);
	const label = current
		? projectName(current)
		: loading
			? "Loading projects…"
			: projects.length
				? "Select project"
				: "No projects";
	return (
		<div className="kb-sidebar-header flex h-(--workspace-header-height) min-w-0 shrink-0 items-center border-b border-border bg-panel px-2">
			<SearchSelectDropdown
				options={options}
				selectedValue={currentProjectId}
				onSelect={onSelectProject}
				ariaLabel={`Switch project: ${label}`}
				buttonText={label}
				buttonTooltip={current ? `${label} — ${formatPathForDisplay(current.path)}` : label}
				buttonClassName="h-8 min-w-0 gap-2 border-0 px-1.5 text-[13.5px] font-semibold text-text-primary! aria-expanded:bg-surface-3 [&>svg]:shrink-0 [&>svg]:text-top-bar-icon"
				icon={<FolderKanban size={15} aria-hidden />}
				placeholder="Search projects…"
				noResultsText="No matching projects"
				disabled={!projects.length}
				ghostUntilOpen
				fill
				showSelectedIndicator
				matchTargetWidth={false}
				dropdownClassName="w-80 max-w-(--radix-popover-content-available-width)"
			/>
		</div>
	);
}
