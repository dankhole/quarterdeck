import { useEffect, useMemo, useState } from "react";
import { getRuntimeTrpcClient } from "@/runtime/trpc-client";
import type { RuntimeFileContentResponse } from "@/runtime/types";
import type { WorkdirSearchScope } from "./search-scope";

const HOVER_PREVIEW_DELAY_MS = 80;

interface PreviewState {
	key: string;
	content: RuntimeFileContentResponse | null;
	error: boolean;
}

export function useSearchPreview(
	projectId: string | null,
	scope: WorkdirSearchScope,
	path: string | null,
	defer: boolean,
) {
	const { taskId, baseRef, ref } = scope;
	// Readiness belongs to this highlight, not an earlier visit to the same path.
	const target = useMemo(
		() => (projectId && path ? { key: JSON.stringify([projectId, taskId, baseRef, ref, path]) } : null),
		[projectId, taskId, baseRef, ref, path],
	);
	const [ready, setReady] = useState<typeof target>(null);
	const [state, setState] = useState<PreviewState | null>(null);
	const requestKey = !defer || target === ready ? (target?.key ?? null) : null;

	useEffect(() => {
		if (!defer || !target) {
			setReady(target);
			return;
		}
		if (target === ready) return;
		const timer = setTimeout(() => setReady(target), HOVER_PREVIEW_DELAY_MS);
		return () => clearTimeout(timer);
	}, [target, defer, ready]);

	useEffect(() => {
		setState(null);
		if (!projectId || !path || !requestKey) return;
		const controller = new AbortController();
		void getRuntimeTrpcClient(projectId)
			.project.getFileContent.query(
				{ path, taskId, ...(baseRef ? { baseRef } : {}), ...(ref ? { ref } : {}) },
				{ signal: controller.signal },
			)
			.then(
				(content) => {
					if (!controller.signal.aborted) setState({ key: requestKey, content, error: false });
				},
				() => {
					if (!controller.signal.aborted) setState({ key: requestKey, content: null, error: true });
				},
			);
		return () => controller.abort();
	}, [projectId, taskId, baseRef, ref, path, requestKey]);
	const current = state?.key === requestKey ? state : null;
	return {
		content: current?.content ?? null,
		isError: current?.error ?? false,
		isLoading: Boolean(target && !current),
	};
}
