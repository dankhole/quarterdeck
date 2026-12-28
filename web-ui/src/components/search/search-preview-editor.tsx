import { SearchQuery } from "@codemirror/search";
import { type ReactElement, useMemo } from "react";
import { SourceEditor, type SourceEditorRange } from "@/components/editor/source-editor";

export type PreviewSearchOptions = Pick<SearchQuery, "search" | "caseSensitive" | "regexp">;

const ignoreChange = () => {};

export function SearchPreviewEditor({
	path,
	value,
	wrap,
	line,
	range,
	previewSearch,
}: {
	path: string;
	value: string;
	wrap: boolean;
	line?: number;
	range?: SourceEditorRange;
	previewSearch?: PreviewSearchOptions;
}): ReactElement {
	const { search, caseSensitive, regexp } = previewSearch ?? {};
	const query = useMemo(
		() => (search === undefined ? undefined : new SearchQuery({ search, caseSensitive, regexp, literal: true })),
		[search, caseSensitive, regexp],
	);
	return (
		<SourceEditor
			path={path}
			ariaLabel="Read-only search preview"
			language=""
			value={value}
			readOnly
			wordWrap={wrap}
			scrollToLine={range ? undefined : (line ?? 1)}
			scrollToRange={range}
			previewSearch={query}
			centerRangeHorizontally={!wrap}
			focusOnScrollToRange={false}
			onChange={ignoreChange}
		/>
	);
}
