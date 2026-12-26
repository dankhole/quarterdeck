import type { KeyboardEvent } from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import { getRuntimeTrpcClient } from "@/runtime/trpc-client";
import type { RuntimeWorkdirFileSearchMatch } from "@/runtime/types";
import { useDebouncedEffect } from "@/utils/react-use";
import type { WorkdirSearchScope } from "./search-scope";
import { useSearchSelection } from "./use-search-selection";

const SEARCH_DEBOUNCE_MS = 150;
const SEARCH_RESULT_LIMIT = 50;

export interface UseFileFinderResult {
	query: string;
	setQuery: (q: string) => void;
	results: RuntimeWorkdirFileSearchMatch[];
	isLoading: boolean;
	truncated: boolean;
	error: string | null;
	selectedIndex: number;
	isHoverSelection: boolean;
	hoverIndex: (index: number) => void;
	handleKeyDown: (e: KeyboardEvent) => void;
	confirmSelection: () => void;
}

export function useFileFinder(options: {
	projectId: string | null;
	searchScope: WorkdirSearchScope;
	initialQuery?: string;
	onSelect: (filePath: string) => void;
}): UseFileFinderResult {
	const { projectId, searchScope, initialQuery = "", onSelect } = options;

	const [truncated, setTruncated] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [query, setQuery] = useState(initialQuery);
	const [results, setResults] = useState<RuntimeWorkdirFileSearchMatch[]>([]);
	const [isLoading, setIsLoading] = useState(Boolean(initialQuery.trim() && projectId));
	const { selectedIndex, setSelectedIndex, isHoverSelection, hoverIndex } = useSearchSelection(0);
	const requestIdRef = useRef(0);
	const trimmedQuery = query.trim();

	useEffect(() => {
		requestIdRef.current += 1;
		setResults([]);
		setTruncated(false);
		setError(null);
		setIsLoading(Boolean(trimmedQuery && projectId));
		return () => {
			requestIdRef.current += 1;
		};
	}, [query, trimmedQuery, projectId, searchScope]);

	useDebouncedEffect(
		() => {
			if (!trimmedQuery || !projectId) {
				return;
			}

			const requestId = ++requestIdRef.current;

			void (async () => {
				try {
					const trpcClient = getRuntimeTrpcClient(projectId);
					const payload = await trpcClient.project.searchFiles.query({
						query: trimmedQuery,
						limit: SEARCH_RESULT_LIMIT,
						taskId: searchScope.taskId,
						...(searchScope.baseRef ? { baseRef: searchScope.baseRef } : {}),
						...(searchScope.ref ? { ref: searchScope.ref } : {}),
					});
					if (requestId !== requestIdRef.current) {
						return;
					}
					const files = Array.isArray(payload.files) ? payload.files : [];
					setResults(files);
					setTruncated(payload.truncated ?? false);
					setSelectedIndex(0);
				} catch (error) {
					if (requestId === requestIdRef.current) {
						setResults([]);
						setError(error instanceof Error ? error.message : "Unable to search files.");
					}
				} finally {
					if (requestId === requestIdRef.current) {
						setIsLoading(false);
					}
				}
			})();
		},
		SEARCH_DEBOUNCE_MS,
		[query, trimmedQuery, projectId, searchScope, setSelectedIndex],
	);

	const confirmSelection = useCallback(() => {
		const match = results[selectedIndex];
		if (match) {
			onSelect(match.path);
		}
	}, [results, selectedIndex, onSelect]);

	const handleKeyDown = useCallback(
		(e: KeyboardEvent) => {
			if (e.key === "ArrowDown") {
				e.preventDefault();
				setSelectedIndex((prev) => (results.length === 0 ? 0 : (prev + 1) % results.length));
				return;
			}
			if (e.key === "ArrowUp") {
				e.preventDefault();
				setSelectedIndex((prev) => (results.length === 0 ? 0 : (prev - 1 + results.length) % results.length));
				return;
			}
			if (e.key === "Enter") {
				e.preventDefault();
				confirmSelection();
				return;
			}
		},
		[results.length, confirmSelection, setSelectedIndex],
	);

	return {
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
		confirmSelection,
	};
}
