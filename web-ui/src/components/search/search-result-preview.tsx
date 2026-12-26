import type { SearchQuery } from "@codemirror/search";
import { type ReactElement, useMemo } from "react";
import { SourceEditor, type SourceEditorRange } from "@/components/editor/source-editor";
import type { TextMatchRange } from "@/components/search/text-search-match";
import type { WorkdirSearchScope } from "@/hooks/search/search-scope";
import { useSearchPreview } from "@/hooks/search/use-search-preview";
import { useMeasure } from "@/utils/react-use";

const ignoreChange = () => {};

export function SearchResultPreview({
	projectId,
	searchScope,
	path,
	defer = false,
	line,
	match,
	previewSearch,
}: {
	projectId: string | null;
	searchScope: WorkdirSearchScope;
	path: string | null;
	defer?: boolean;
	line?: number;
	previewSearch?: SearchQuery;
	match?: { lineText: string; range: TextMatchRange };
}): ReactElement {
	const [paneRef, { width }] = useMeasure<HTMLElement>();
	const wrap = previewSearch !== undefined && width > 0 && width < 720;
	// The CSS-hidden preview has no measured width. Let layout decide eligibility at the shared pane.
	const { content, isLoading, isError } = useSearchPreview(projectId, searchScope, width > 0 ? path : null, defer);
	const lineText = match?.lineText;
	const matchStart = match?.range.start;
	const matchEnd = match?.range.end;
	const previewText = content?.content;
	const range = useMemo<SourceEditorRange | undefined>(() => {
		if (!line || previewText == null || lineText == null || matchStart == null || matchEnd == null) return;
		// Search and preview are separate reads. Do not highlight a stale column after a file changes.
		const sourceLine = previewText.split(/\r?\n/u)[line - 1];
		if (sourceLine !== lineText.replace(/\r$/u, "") || matchStart >= matchEnd || matchEnd > sourceLine.length) return;
		return {
			start: { line: line - 1, character: matchStart },
			end: { line: line - 1, character: matchEnd },
		};
	}, [line, lineText, matchEnd, matchStart, previewText]);
	const message = !path
		? "Highlight a result to preview"
		: isLoading
			? "Loading preview..."
			: isError
				? "Unable to load preview"
				: content?.binary
					? "Binary file — preview unavailable"
					: null;
	return (
		<section
			ref={paneRef}
			aria-label="Search result preview"
			data-match-line={line}
			data-match-range={range ? "" : undefined}
			data-preview-search={previewSearch ? "" : undefined}
			className="kb-search-preview hidden min-h-0 min-w-0 flex-col border-l border-search-border bg-search-preview min-[720px]:flex"
		>
			<div className="flex h-9 shrink-0 items-center gap-1.5 border-b border-search-border bg-panel pr-2 pl-3.5 text-xs text-search-text-secondary">
				<span className="min-w-0 flex-1 truncate font-mono" title={path ?? undefined}>
					{path ?? "Preview"}
					{line ? `:${line}` : ""}
				</span>
				<span className="shrink-0 rounded-sm border border-search-border px-1.5 py-px text-[11.5px] font-medium leading-4">
					Read-only
				</span>
			</div>
			{message ? (
				<div
					role="status"
					className="flex flex-1 items-center justify-center p-4 text-sm text-search-text-secondary"
				>
					{message}
				</div>
			) : content && path ? (
				<>
					{content.truncated ? (
						<div className="px-3 py-1 text-xs text-readable-status-orange">
							Preview truncated; matches beyond the loaded content cannot be shown.
						</div>
					) : null}
					<SourceEditor
						key={path}
						path={path}
						ariaLabel="Read-only search preview"
						language=""
						value={content.content}
						readOnly
						wordWrap={wrap}
						scrollToLine={range ? undefined : (line ?? 1)}
						scrollToRange={range}
						previewSearch={previewSearch}
						centerRangeHorizontally={!wrap}
						focusOnScrollToRange={false}
						onChange={ignoreChange}
					/>
				</>
			) : null}
		</section>
	);
}
