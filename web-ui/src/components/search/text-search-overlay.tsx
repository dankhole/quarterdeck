import { SearchQuery } from "@codemirror/search";
import { FileText } from "lucide-react";
import type React from "react";
import { Fragment, useEffect, useId, useMemo, useRef } from "react";

import {
	SEARCH_COLUMNS_CLASS,
	SEARCH_INPUT_CLASS,
	SEARCH_RESULT_CLASS,
	SEARCH_RESULTS_CLASS,
	SearchOverlayShell,
} from "@/components/search/search-overlay-shell";
import { SearchResultPreview } from "@/components/search/search-result-preview";
import { textMatchRanges, textMatchSnippet } from "@/components/search/text-search-match";
import { cn } from "@/components/ui/cn";
import type { WorkdirSearchScope } from "@/hooks/search/search-scope";
import { useTextSearch } from "@/hooks/search/use-text-search.js";
import type { RuntimeWorkdirTextSearchFile } from "@/runtime/types";
import { useMeasure } from "@/utils/react-use";

export interface TextSearchOverlayProps {
	projectId: string | null;
	searchScope: WorkdirSearchScope;
	workspaceLabel: string;
	onSelect: (filePath: string, lineNumber?: number) => void;
	onDismiss: () => void;
}

const MATCH_CLASS = "kb-search-match rounded-[2px] px-px text-search-match-foreground";

function highlightSnippet({
	content,
	ranges,
	omittedStart,
	omittedEnd,
}: ReturnType<typeof textMatchSnippet>): React.ReactNode {
	let offset = 0;
	return (
		<>
			{omittedStart ? "…" : null}
			{ranges.map(({ start, end }) => {
				const before = content.slice(offset, start);
				offset = end;
				return (
					<Fragment key={start}>
						{before}
						<mark className={MATCH_CLASS}>{content.slice(start, end)}</mark>
					</Fragment>
				);
			})}
			{content.slice(offset)}
			{omittedEnd ? "…" : null}
		</>
	);
}

export function TextSearchOverlay(props: TextSearchOverlayProps): React.ReactElement {
	return (
		<TextSearchOverlayContent
			key={JSON.stringify([
				props.projectId,
				props.searchScope.taskId,
				props.searchScope.baseRef,
				props.searchScope.ref,
			])}
			{...props}
		/>
	);
}

function TextSearchOverlayContent({
	projectId,
	searchScope,
	workspaceLabel,
	onSelect,
	onDismiss,
}: TextSearchOverlayProps): React.ReactElement {
	const search = useTextSearch({ projectId, searchScope, onSelect });
	const resultsId = useId();
	const selectedRowRef = useRef<HTMLButtonElement>(null);
	const selected = search.flatMatches[search.selectedIndex];
	const firstRange = selected && textMatchRanges(selected, search.query, search.isRegex, search.caseSensitive)[0];
	const previewSearch = useMemo(
		() =>
			new SearchQuery({
				search: search.query,
				caseSensitive: search.caseSensitive,
				regexp: search.isRegex,
				literal: true,
			}),
		[search.query, search.isRegex, search.caseSensitive],
	);
	const [resultsRef, { width }] = useMeasure<HTMLDivElement>();
	// Subtract the result padding, line number and gap. Monospace text averages ~7.5px per character.
	const snippetColumns = width > 0 ? Math.max(12, Math.floor((width - 56) / 7.5)) : 40;
	const showResults = search.flatMatches.length > 0 && !search.isLoading;

	useEffect(() => {
		selectedRowRef.current?.scrollIntoView({ block: "nearest" });
	}, [search.results, search.selectedIndex]);

	const flatIndexStarts = useMemo(() => {
		const starts: number[] = [];
		let offset = 0;
		for (const file of search.results) {
			starts.push(offset);
			offset += file.matches.length;
		}
		return starts;
	}, [search.results]);

	return (
		<SearchOverlayShell
			title="Search text in files"
			workspaceLabel={workspaceLabel}
			onDismiss={onDismiss}
			query={
				<input
					name="text-search-query"
					type="text"
					role="combobox"
					aria-label="Search text in files"
					aria-autocomplete="list"
					aria-expanded={showResults}
					aria-controls={resultsId}
					aria-activedescendant={showResults && selected ? `${resultsId}-${search.selectedIndex}` : undefined}
					value={search.query}
					onChange={(e) => search.setQuery(e.target.value)}
					onKeyDown={search.handleKeyDown}
					placeholder="Search text in files..."
					className={SEARCH_INPUT_CLASS}
				/>
			}
			filters={
				<>
					<SearchFilter label="Match case" pressed={search.caseSensitive} onClick={search.toggleCaseSensitive}>
						<span className="font-mono">Aa</span>
					</SearchFilter>
					<SearchFilter label="Use regular expression" pressed={search.isRegex} onClick={search.toggleIsRegex}>
						<span className="font-mono">.*</span>
					</SearchFilter>
					<SearchFilter
						label="Ignore comments"
						description="Ignore matches in recognized comment syntax. Unknown languages are retained."
						pressed={search.ignoreComments}
						onClick={search.toggleIgnoreComments}
					>
						Ignore comments
					</SearchFilter>
				</>
			}
			summary={
				search.totalMatches > 0 && (
					<>
						{search.totalMatches} match{search.totalMatches !== 1 ? "es" : ""} in {search.results.length} file
						{search.results.length !== 1 ? "s" : ""}
						{search.truncated ? " (results truncated)" : ""}
					</>
				)
			}
		>
			<div className={SEARCH_COLUMNS_CLASS}>
				<div className={SEARCH_RESULTS_CLASS} ref={resultsRef}>
					{search.isLoading ? (
						<p role="status" className="p-4 text-sm text-search-text-secondary">
							Searching...
						</p>
					) : search.error ? (
						<p role="alert" className="p-4 text-sm text-readable-status-orange">
							{search.error}
						</p>
					) : !showResults ? (
						<p className="p-4 text-sm text-search-text-secondary">
							{search.hasSearched
								? "No results found"
								: "Enter at least two characters, then press Enter to search."}
						</p>
					) : null}
					<div id={resultsId} role="listbox" aria-label="Text matches by file" hidden={!showResults}>
						{search.results.map((file, fileIdx) => (
							<FileGroup
								key={file.path}
								file={file}
								resultsId={resultsId}
								query={search.query}
								snippetColumns={snippetColumns}
								isRegex={search.isRegex}
								caseSensitive={search.caseSensitive}
								selectedIndex={search.selectedIndex}
								flatIndexStart={flatIndexStarts[fileIdx] ?? 0}
								selectedRowRef={selectedRowRef}
								onClickMatch={onSelect}
								onHoverMatch={search.hoverIndex}
							/>
						))}
					</div>
				</div>
				<SearchResultPreview
					projectId={projectId}
					searchScope={searchScope}
					path={selected?.path ?? null}
					defer={search.isHoverSelection}
					line={selected?.line}
					previewSearch={previewSearch}
					match={selected && firstRange ? { lineText: selected.content, range: firstRange } : undefined}
				/>
			</div>
		</SearchOverlayShell>
	);
}

function SearchFilter({
	label,
	description,
	pressed,
	onClick,
	children,
}: {
	label: string;
	description?: string;
	pressed: boolean;
	onClick: () => void;
	children: React.ReactNode;
}): React.ReactElement {
	return (
		<button
			type="button"
			aria-label={label}
			aria-pressed={pressed}
			title={description ?? label}
			onClick={onClick}
			className={cn(
				"h-6 min-w-7 cursor-pointer rounded-[5px] px-1.5 text-xs focus-visible:outline-2 focus-visible:outline-border-focus",
				pressed
					? "border-search-border-focus! bg-transparent! font-medium text-search-text"
					: "text-search-text-secondary hover:bg-search-hover hover:text-search-text-hover",
			)}
		>
			{children}
		</button>
	);
}

interface FileGroupProps {
	file: RuntimeWorkdirTextSearchFile;
	resultsId: string;
	query: string;
	snippetColumns: number;
	isRegex: boolean;
	caseSensitive: boolean;
	selectedIndex: number;
	flatIndexStart: number;
	selectedRowRef: React.RefObject<HTMLButtonElement | null>;
	onClickMatch: (path: string, lineNumber: number) => void;
	onHoverMatch: (index: number) => void;
}

function FileGroup({
	file,
	resultsId,
	query,
	snippetColumns,
	isRegex,
	caseSensitive,
	selectedIndex,
	flatIndexStart,
	selectedRowRef,
	onClickMatch,
	onHoverMatch,
}: FileGroupProps): React.ReactElement {
	return (
		<div role="group" aria-label={file.path}>
			<div
				className="kb-search-group-heading sticky top-0 z-10 flex items-center gap-1.5 px-2 pt-2 pb-1 font-mono text-xs text-search-text-secondary"
				aria-hidden
			>
				<FileText size={14} className="shrink-0" />
				<span className="min-w-0 flex-1 truncate" title={file.path}>
					{file.path}
				</span>
				<span className="shrink-0 tabular-nums">{file.matches.length}</span>
			</div>
			{file.matches.map((match, matchIdx) => {
				const currentFlatIndex = flatIndexStart + matchIdx;
				const isSelected = currentFlatIndex === selectedIndex;
				const snippet = textMatchSnippet(
					match.content,
					textMatchRanges(match, query, isRegex, caseSensitive),
					snippetColumns,
				);
				return (
					<button
						type="button"
						role="option"
						id={`${resultsId}-${currentFlatIndex}`}
						tabIndex={-1}
						aria-selected={isSelected}
						key={`${String(match.line)}:${String(matchIdx)}`}
						ref={isSelected ? selectedRowRef : undefined}
						className={cn(
							SEARCH_RESULT_CLASS,
							"scroll-mt-8 font-mono text-[12.5px] leading-[1.5] text-search-text-secondary",
							isSelected && "kb-search-result-selected",
						)}
						onClick={() => onClickMatch(file.path, match.line)}
						onMouseEnter={() => onHoverMatch(currentFlatIndex)}
					>
						<span className="w-7 shrink-0 text-right tabular-nums">
							<span className="sr-only">Line </span>
							{match.line}
						</span>
						<span className="kb-search-code min-w-0 overflow-hidden text-ellipsis whitespace-pre text-search-text-detail text-inherit!">
							{highlightSnippet(snippet)}
						</span>
					</button>
				);
			})}
		</div>
	);
}
