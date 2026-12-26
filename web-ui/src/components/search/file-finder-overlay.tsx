import { FileText } from "lucide-react";
import type { ReactElement } from "react";
import { useEffect, useId, useRef } from "react";
import {
	SEARCH_COLUMNS_CLASS,
	SEARCH_INPUT_CLASS,
	SEARCH_RESULT_CLASS,
	SEARCH_RESULTS_CLASS,
	SearchOverlayShell,
} from "@/components/search/search-overlay-shell";
import { SearchResultPreview } from "@/components/search/search-result-preview";
import { cn } from "@/components/ui/cn";
import type { WorkdirSearchScope } from "@/hooks/search/search-scope";
import { useFileFinder } from "@/hooks/search/use-file-finder";

export interface FileFinderOverlayProps {
	projectId: string | null;
	searchScope: WorkdirSearchScope;
	workspaceLabel: string;
	initialQuery?: string;
	opener?: HTMLButtonElement;
	onSelect: (filePath: string) => void;
	onDismiss: () => void;
}

export function FileFinderOverlay(props: FileFinderOverlayProps): ReactElement {
	return (
		<FileFinderOverlayContent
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

function FileFinderOverlayContent({
	projectId,
	searchScope,
	workspaceLabel,
	initialQuery,
	opener,
	onSelect,
	onDismiss,
}: FileFinderOverlayProps): ReactElement {
	const {
		query,
		setQuery,
		results,
		isLoading,
		truncated,
		error,
		selectedIndex,
		isHoverSelection,
		hoverIndex,
		handleKeyDown,
	} = useFileFinder({ projectId, searchScope, initialQuery, onSelect });
	const resultsId = useId();
	const selectedRowRef = useRef<HTMLButtonElement>(null);

	useEffect(() => {
		selectedRowRef.current?.scrollIntoView({ block: "nearest" });
	}, [results, selectedIndex]);

	const showEmptyState = query.trim().length > 0 && results.length === 0 && !isLoading && !error;

	return (
		<SearchOverlayShell
			title="Find files by name"
			workspaceLabel={workspaceLabel}
			opener={opener}
			onDismiss={onDismiss}
			summary={results.length > 0 ? `${results.length} ${results.length === 1 ? "file" : "files"}` : null}
			query={
				<input
					name="file-finder-query"
					type="text"
					role="combobox"
					aria-label="Search files by name"
					aria-autocomplete="list"
					aria-expanded={results.length > 0}
					aria-controls={resultsId}
					aria-activedescendant={results[selectedIndex] ? `${resultsId}-${selectedIndex}` : undefined}
					value={query}
					onChange={(e) => setQuery(e.target.value)}
					onKeyDown={handleKeyDown}
					placeholder="Search files by name..."
					className={SEARCH_INPUT_CLASS}
				/>
			}
		>
			{truncated ? (
				<div role="status" className="px-4 py-2 text-xs text-status-orange">
					Partial results: search reached its scan or result limit. Refine your query. Generated worktrees are
					excluded.
				</div>
			) : null}
			{error ? (
				<div role="alert" className="px-4 py-2 text-sm text-readable-status-red">
					Unable to search files: {error}
				</div>
			) : null}
			<div className={SEARCH_COLUMNS_CLASS}>
				<div className={SEARCH_RESULTS_CLASS}>
					<div id={resultsId} role="listbox" aria-label="Matching files" hidden={results.length === 0}>
						{results.map((file, index) => {
							const selected = index === selectedIndex;
							return (
								<button
									type="button"
									role="option"
									id={`${resultsId}-${index}`}
									aria-selected={selected}
									aria-label={file.changed ? `${file.path}, modified` : file.path}
									title={file.path}
									tabIndex={-1}
									key={file.path}
									ref={selected ? selectedRowRef : undefined}
									className={cn(
										SEARCH_RESULT_CLASS,
										"group text-search-text-secondary",
										selected && "kb-search-result-selected",
									)}
									onClick={() => onSelect(file.path)}
									onMouseEnter={() => hoverIndex(index)}
								>
									<FileText aria-hidden size={14} className="shrink-0" />
									<span className="flex min-w-0 flex-1 flex-col">
										<span className="truncate text-[13px] font-medium text-search-text group-aria-selected:text-search-selected-text">
											{file.name}
										</span>
										{file.path.includes("/") ? (
											<span className="truncate font-mono text-xs">
												{file.path.slice(0, file.path.lastIndexOf("/") + 1)}
											</span>
										) : null}
									</span>
									{file.changed ? <span className="shrink-0 text-xs">Modified</span> : null}
								</button>
							);
						})}
					</div>
					{showEmptyState ? (
						<div className="px-4 py-6 text-center text-sm text-search-text-secondary">
							{truncated ? "No matches in the scanned files" : "No files found"}
						</div>
					) : null}
					{isLoading ? (
						<div role="status" className="px-4 py-6 text-center text-sm text-search-text-secondary">
							Searching...
						</div>
					) : null}
				</div>
				<SearchResultPreview
					projectId={projectId}
					searchScope={searchScope}
					path={results[selectedIndex]?.path ?? null}
					defer={isHoverSelection}
				/>
			</div>
		</SearchOverlayShell>
	);
}
