import { useEffect, useMemo, useState } from "react";

import { getRuntimeTrpcClient } from "@/runtime/trpc-client";
import type { RuntimeDiffMode, RuntimeWorkdirChangesMode, RuntimeWorkdirFileChange } from "@/runtime/types";

export interface UseFileDiffContentOptions {
	projectId: string | null;
	taskId: string | null;
	baseRef: string | null;
	mode: RuntimeWorkdirChangesMode;
	fromRef?: string | null;
	toRef?: string | null;
	diffMode?: RuntimeDiffMode | null;
	selectedFile: RuntimeWorkdirFileChange | null;
	/** Fallback for change lists without per-file content revisions. */
	changesGeneratedAt?: number | null;
}

export interface UseFileDiffContentResult {
	oldText: string | null;
	newText: string | null;
	isLoading: boolean;
	isError: boolean;
}

const EMPTY_RESULT: UseFileDiffContentResult = { oldText: null, newText: null, isLoading: false, isError: false };
const LOADING_RESULT = { ...EMPTY_RESULT, isLoading: true };
const ERROR_RESULT = { ...EMPTY_RESULT, isError: true };

interface CachedDiff {
	version: string;
	result: UseFileDiffContentResult;
}

export function useFileDiffContent(options: UseFileDiffContentOptions): UseFileDiffContentResult {
	const { projectId, taskId, baseRef, mode, fromRef, toRef, diffMode, selectedFile, changesGeneratedAt } = options;
	const scope = useMemo(
		() => ({
			projectId,
			input: {
				taskId,
				baseRef: baseRef ?? undefined,
				mode,
				...(fromRef ? { fromRef } : {}),
				...(toRef ? { toRef } : {}),
				...(diffMode ? { diffMode } : {}),
			},
		}),
		[projectId, taskId, baseRef, mode, fromRef, toRef, diffMode],
	);
	const { path, previousPath, status, additions, deletions, contentRevision } = selectedFile ?? {};
	const version = JSON.stringify([previousPath, status, additions, deletions, contentRevision || changesGeneratedAt]);
	const [cache, setCache] = useState(() => ({ scope, files: new Map<string, CachedDiff>() }));
	const [failed, setFailed] = useState<{ path: string; version: string; scope: typeof scope } | null>(null);

	// Check freshness on every selection, including files that were idle during a refresh.
	const entry = path && cache.scope === scope ? cache.files.get(path) : undefined;
	const cached = entry?.version === version ? entry.result : null;

	useEffect(() => {
		setFailed(null);
		if (!scope.projectId || !path || !status || cached) return;

		const controller = new AbortController();
		const { signal } = controller;
		void (async () => {
			try {
				const client = getRuntimeTrpcClient(scope.projectId);
				const { oldText, newText } = await client.project.getFileDiff.query(
					{ ...scope.input, path, previousPath, status },
					{ signal },
				);
				if (signal.aborted) return;
				setCache((current) => {
					const files = new Map(current.scope === scope ? current.files : undefined);
					files.set(path, { version, result: { ...EMPTY_RESULT, oldText, newText } });
					return { scope, files };
				});
			} catch {
				if (!signal.aborted) setFailed({ path, version, scope });
			}
		})();
		return () => controller.abort();
	}, [scope, path, previousPath, status, version, cached]);

	if (!projectId || !path || !status) return EMPTY_RESULT;
	if (failed?.scope === scope && failed.path === path && failed.version === version) return ERROR_RESULT;
	return cached ?? LOADING_RESULT;
}
