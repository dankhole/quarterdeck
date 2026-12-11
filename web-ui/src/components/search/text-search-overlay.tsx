import type React from "react";
import { useEffect, useMemo, useRef } from "react";

import { SearchOverlayShell } from "@/components/search/search-overlay-shell.js";
import { SearchResultPreview } from "@/components/search/search-result-preview";
import type { WorkdirSearchScope } from "@/hooks/search/search-scope";
import { useTextSearch } from "@/hooks/search/use-text-search.js";
import type { RuntimeWorkdirTextSearchFile, RuntimeWorkdirTextSearchMatch } from "@/runtime/types";

export interface TextSearchOverlayProps {
	projectId: string | null;
	searchScope: WorkdirSearchScope;
	onSelect: (filePath: string, lineNumber?: number) => void;
	onDismiss: () => void;
}

function escapeRegex(s: string): string {
	return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function highlightMatches(
	content: string,
	query: string,
	isRegex: boolean,
	caseSensitive: boolean,
	ranges?: RuntimeWorkdirTextSearchMatch["ranges"],
): React.ReactNode {
	if (ranges) {
		let offset = 0;
		const parts: React.ReactNode[] = [];
		for (const [index, range] of ranges.entries()) {
			parts.push(<span key={`p${index}`}>{content.slice(offset, range.start)}</span>);
			parts.push(
				<mark key={`m${index}`} className="bg-search-match text-search-match-foreground">
					{content.slice(range.start, range.end)}
				</mark>,
			);
			offset = range.end;
		}
		parts.push(<span key="tail">{content.slice(offset)}</span>);
		return parts;
	}
	if (!query) return content;
	try {
		const flags = caseSensitive ? "g" : "gi";
		const pattern = isRegex ? new RegExp(query, flags) : new RegExp(escapeRegex(query), flags);
		const parts = content.split(pattern);
		const matches = content.match(pattern);
		if (!matches) return content;
		return parts.reduce<React.ReactNode[]>((acc, part, i) => {
			acc.push(<span key={`p${String(i)}`}>{part}</span>);
			if (i < matches.length) {
				acc.push(
					<mark key={`m${String(i)}`} className="bg-search-match text-search-match-foreground">
						{matches[i]}
					</mark>,
				);
			}
			return acc;
		}, []);
	} catch {
		return content;
	}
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
	onSelect,
	onDismiss,
}: TextSearchOverlayProps): React.ReactElement {
	const search = useTextSearch({ projectId, searchScope, onSelect });
	const inputRef = useRef<HTMLInputElement>(null);
	const selectedRowRef = useRef<HTMLDivElement>(null);

	// Auto-focus input on mount
	useEffect(() => {
		inputRef.current?.focus();
	}, []);

	// Scroll selected row into view
	useEffect(() => {
		selectedRowRef.current?.scrollIntoView({ block: "nearest" });
	}, [search.selectedIndex]);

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
		<SearchOverlayShell onDismiss={onDismiss}>
			<div className="flex items-center gap-1 border-b border-search-border bg-search-input px-1 focus-within:border-search-border-focus">
				<input
					ref={inputRef}
					name="text-search-query"
					type="text"
					value={search.query}
					onChange={(e) => search.setQuery(e.target.value)}
					onKeyDown={search.handleKeyDown}
					placeholder="Search text in files..."
					className="flex-1 bg-transparent px-4 py-3 text-sm text-search-text placeholder:text-search-text-muted outline-none"
				/>
				<button
					type="button"
					onClick={search.toggleCaseSensitive}
					className={`px-2 py-1 text-xs font-mono rounded ${
						search.caseSensitive
							? "bg-search-filter-active text-search-text"
							: "text-search-text-secondary hover:text-search-text-hover"
					}`}
					title="Case sensitive"
				>
					Aa
				</button>
				<button
					type="button"
					onClick={search.toggleIsRegex}
					className={`px-2 py-1 text-xs font-mono rounded ${
						search.isRegex
							? "bg-search-filter-active text-search-text"
							: "text-search-text-secondary hover:text-search-text-hover"
					}`}
					title="Use regular expression"
				>
					.*
				</button>
				<button
					type="button"
					aria-pressed={search.ignoreComments}
					onClick={search.toggleIgnoreComments}
					className={`rounded px-2 py-1 text-xs ${search.ignoreComments ? "bg-search-filter-active text-search-text" : "text-search-text-secondary hover:text-search-text-hover"}`}
					title="Ignore matches in recognized comment syntax. Unknown languages are retained."
				>
					Ignore comments
				</button>
			</div>

			{search.totalMatches > 0 && (
				<div className="text-xs text-search-text-secondary px-4 py-1">
					{search.totalMatches} match{search.totalMatches !== 1 ? "es" : ""} in {search.results.length} file
					{search.results.length !== 1 ? "s" : ""}
					{search.truncated ? " (results truncated)" : ""}
				</div>
			)}

			{search.isLoading && (
				<div className="flex items-center justify-center py-8 text-sm text-search-text-muted">Searching...</div>
			)}

			{search.error && (
				<p role="alert" className="px-4 py-3 text-sm text-status-orange">
					{search.error}
				</p>
			)}

			{!search.isLoading && !search.error && search.hasSearched && search.results.length === 0 && (
				<div className="flex items-center justify-center py-8 text-sm text-search-text-muted">No results found</div>
			)}

			{!search.isLoading && search.results.length > 0 && (
				<div className="flex min-h-0 flex-col md:flex-row">
					<div className="min-w-0 overflow-y-auto max-h-[30vh] md:max-h-[60vh] md:w-2/5 shrink-0">
						{search.results.map((file: RuntimeWorkdirTextSearchFile, fileIdx: number) => (
							<FileGroup
								key={file.path}
								file={file}
								query={search.query}
								isRegex={search.isRegex}
								caseSensitive={search.caseSensitive}
								selectedIndex={search.selectedIndex}
								flatIndexStart={flatIndexStarts[fileIdx] ?? 0}
								selectedRowRef={selectedRowRef}
								onClickMatch={(path: string, lineNumber: number) => onSelect(path, lineNumber)}
								onHoverMatch={search.setSelectedIndex}
							/>
						))}
					</div>
					<SearchResultPreview
						projectId={projectId}
						searchScope={searchScope}
						path={search.flatMatches[search.selectedIndex]?.path ?? null}
						line={search.flatMatches[search.selectedIndex]?.line}
					/>
				</div>
			)}
		</SearchOverlayShell>
	);
}

interface FileGroupProps {
	file: RuntimeWorkdirTextSearchFile;
	query: string;
	isRegex: boolean;
	caseSensitive: boolean;
	selectedIndex: number;
	flatIndexStart: number;
	selectedRowRef: React.RefObject<HTMLDivElement | null>;
	onClickMatch: (path: string, lineNumber: number) => void;
	onHoverMatch: (index: number) => void;
}

function FileGroup({
	file,
	query,
	isRegex,
	caseSensitive,
	selectedIndex,
	flatIndexStart,
	selectedRowRef,
	onClickMatch,
	onHoverMatch,
}: FileGroupProps): React.ReactElement {
	return (
		<div>
			<div className="px-4 py-1.5 text-xs font-medium text-search-text-detail bg-search-heading sticky top-0">
				{file.path}
				<span className="ml-2 text-search-text-muted">({file.matches.length})</span>
			</div>
			{file.matches.map((match, matchIdx) => {
				const currentFlatIndex = flatIndexStart + matchIdx;
				const isSelected = currentFlatIndex === selectedIndex;
				return (
					<div
						key={`${String(match.line)}:${String(matchIdx)}`}
						ref={isSelected ? selectedRowRef : undefined}
						className={`flex items-center gap-3 px-4 py-1 cursor-pointer text-sm ${
							isSelected ? "kb-search-result-selected bg-search-selected" : "hover:bg-search-hover"
						}`}
						onClick={() => onClickMatch(file.path, match.line)}
						onMouseEnter={() => onHoverMatch(currentFlatIndex)}
						onKeyDown={undefined}
					>
						<span className="text-search-text-muted font-mono text-xs w-10 text-right shrink-0">
							{match.line}
						</span>
						<span className="text-search-text-detail truncate">
							{highlightMatches(match.content, query, isRegex, caseSensitive, match.ranges)}
						</span>
					</div>
				);
			})}
		</div>
	);
}
