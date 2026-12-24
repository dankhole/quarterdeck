import { splitFileNameForTruncation } from "@/utils/file-name-display";

/** Truncate the head to fit the row without changing the name read by assistive technology. */
export function FileRowName({ name, path = name }: { name: string; path?: string }): React.ReactElement {
	const { head, tail } = splitFileNameForTruncation(name);
	if (!tail)
		return (
			<span className="min-w-0 truncate" title={path}>
				{name}
			</span>
		);
	return (
		<span className="inline-flex min-w-0 max-w-full items-baseline" title={path}>
			<span className="sr-only">{name}</span>
			<span className="min-w-0 truncate" aria-hidden="true">
				{head}
			</span>
			<span className="shrink-0 whitespace-nowrap" aria-hidden="true">
				{tail}
			</span>
		</span>
	);
}
