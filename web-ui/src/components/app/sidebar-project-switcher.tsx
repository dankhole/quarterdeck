import { Folder } from "lucide-react";
import { useMemo } from "react";
import { SearchSelectDropdown } from "@/components/search-select-dropdown";
import type { RuntimeProjectSummary } from "@/runtime/types";
import { formatPathForDisplay } from "@/utils/path-display";

type Project = Pick<RuntimeProjectSummary, "id" | "name" | "displayName" | "path" | "availability">;

function projectName(project: Project): string {
	return project.displayName ?? project.name;
}

function projectOptions(projects: readonly Project[]) {
	// Project names are not identities. Disambiguate collisions without making every row show a path.
	const names = new Set<string>();
	const duplicates = new Set<string>();
	for (const project of projects) {
		const name = projectName(project);
		if (names.has(name)) duplicates.add(name);
		names.add(name);
	}
	return projects.map((project) => {
		const name = projectName(project);
		const path = duplicates.has(name) ? ` — ${formatPathForDisplay(project.path)}` : "";
		const unavailable = project.availability?.status === "unavailable" ? " (folder unavailable)" : "";
		return { value: project.id, label: `${name}${path}${unavailable}` };
	});
}

export function SidebarProjectSwitcher({
	projects,
	currentProjectId,
	onSelectProject,
	loading,
}: {
	projects: readonly Project[];
	currentProjectId: string | null;
	onSelectProject: (id: string) => void;
	loading: boolean;
}) {
	const options = useMemo(() => projectOptions(projects), [projects]);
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
				icon={<Folder size={15} aria-hidden />}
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
