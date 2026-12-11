import type { ReactElement } from "react";
import { useEffect, useRef } from "react";
import { SearchOverlayShell } from "@/components/search/search-overlay-shell";
import { SearchResultPreview } from "@/components/search/search-result-preview";
import type { WorkdirSearchScope } from "@/hooks/search/search-scope";
import { useFileFinder } from "@/hooks/search/use-file-finder";

export interface FileFinderOverlayProps {
	projectId: string | null;
	searchScope: WorkdirSearchScope;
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
	onSelect,
	onDismiss,
}: FileFinderOverlayProps): ReactElement {
	const { query, setQuery, results, isLoading, truncated, error, selectedIndex, setSelectedIndex, handleKeyDown } =
		useFileFinder({
			projectId,
			searchScope,
			onSelect,
		});

	const inputRef = useRef<HTMLInputElement>(null);
	const selectedRowRef = useRef<HTMLDivElement>(null);

	useEffect(() => {
		inputRef.current?.focus();
	}, []);

	useEffect(() => {
		selectedRowRef.current?.scrollIntoView({ block: "nearest" });
	}, [selectedIndex]);

	const showEmptyState = query.trim().length > 0 && results.length === 0 && !isLoading && !error;

	return (
		<SearchOverlayShell onDismiss={onDismiss}>
			<input
				ref={inputRef}
				name="file-finder-query"
				type="text"
				value={query}
				onChange={(e) => setQuery(e.target.value)}
				onKeyDown={handleKeyDown}
				placeholder="Search files by name..."
				className="w-full bg-search-input border-b border-search-border px-4 py-3 text-sm text-search-text placeholder:text-search-text-muted outline-none focus:border-search-border-focus"
			/>

			{truncated ? (
				<div role="status" className="px-4 py-2 text-xs text-status-orange">
					Partial results: search reached its scan or result limit. Refine your query. Generated worktrees are
					excluded.
				</div>
			) : null}
			{error ? (
				<div role="alert" className="px-4 py-2 text-sm text-status-red">
					Unable to search files: {error}
				</div>
			) : null}
			<div className="flex min-h-0 flex-col md:flex-row">
				<div className="min-w-0 overflow-y-auto max-h-[30vh] md:max-h-[65vh] md:w-2/5 shrink-0">
					{results.map((file, index) => (
						<div
							key={file.path}
							ref={index === selectedIndex ? selectedRowRef : undefined}
							className={`flex items-center gap-2 px-4 py-2 cursor-pointer ${
								index === selectedIndex
									? "kb-search-result-selected bg-search-selected hover:bg-search-selected-hover"
									: "hover:bg-search-hover"
							}`}
							onClick={() => {
								setSelectedIndex(index);
								onSelect(file.path);
							}}
							onMouseEnter={() => setSelectedIndex(index)}
						>
							<div className="flex flex-col min-w-0 flex-1">
								<span className="text-sm text-search-text font-medium">{file.name}</span>
								<span className="text-xs text-search-text-secondary truncate">{file.path}</span>
							</div>
							{file.changed ? <span className="w-1.5 h-1.5 rounded-full bg-search-changed shrink-0" /> : null}
						</div>
					))}

					{showEmptyState ? (
						<div className="px-4 py-6 text-sm text-search-text-muted text-center">
							{truncated ? "No matches in the scanned files" : "No files found"}
						</div>
					) : null}

					{isLoading ? (
						<div className="px-4 py-6 text-sm text-search-text-muted text-center">Searching...</div>
					) : null}
				</div>
				<SearchResultPreview
					projectId={projectId}
					searchScope={searchScope}
					path={results[selectedIndex]?.path ?? null}
				/>
			</div>
		</SearchOverlayShell>
	);
}
