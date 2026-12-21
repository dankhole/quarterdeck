import type { SearchSelectOption } from "@/components/search-select-dropdown";
import type { RuntimeProjectSummary } from "@/runtime/types";
import { formatPathForDisplay } from "@/utils/path-display";

export type SelectableProjectSummary = Pick<
	RuntimeProjectSummary,
	"id" | "name" | "displayName" | "path" | "availability"
>;

export function projectName(project: SelectableProjectSummary): string {
	return project.displayName ?? project.name;
}

export function projectSelectOptions(projects: readonly SelectableProjectSummary[]): SearchSelectOption[] {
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
