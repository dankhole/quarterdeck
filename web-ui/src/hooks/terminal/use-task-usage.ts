import { useLayoutEffect, useState } from "react";
import { useDocumentVisibility } from "@/hooks/notifications/use-document-visibility";
import { getRuntimeTrpcClient } from "@/runtime/trpc-client";
import type { RuntimeTaskUsageResponse } from "../../../../src/core/api/task-usage";

export interface TaskUsageTarget {
	projectId: string;
	taskId: string;
	sessionInstanceId: string | null;
}

const REFRESH_MS = { pi: 3_000, codex: 30_000 };

/** Each reader is mounted for only one open panel/launch; the Codex reader also requires opt-in. */
export function useTaskUsage({ projectId, taskId, sessionInstanceId }: TaskUsageTarget, agent: "pi" | "codex") {
	const [usage, setUsage] = useState<RuntimeTaskUsageResponse | null>();
	const isVisible = useDocumentVisibility();

	useLayoutEffect(() => {
		if (!sessionInstanceId || !isVisible) return;
		const controller = new AbortController();
		let refresh: ReturnType<typeof setTimeout> | undefined;
		const read = async () => {
			if (controller.signal.aborted || document.visibilityState === "hidden") return;
			try {
				const result = await getRuntimeTrpcClient(projectId).runtime.readTaskUsage.query(
					{ taskId, sessionInstanceId, ...(agent === "codex" ? { includeCodexQuota: true } : {}) },
					{ signal: controller.signal },
				);
				if (!controller.signal.aborted) setUsage(result.agent === agent ? result : null);
			} catch {
				if (!controller.signal.aborted) setUsage(null);
			} finally {
				// One in-flight read at a time; a late response cannot overwrite a newer poll.
				if (!controller.signal.aborted) refresh = setTimeout(() => void read(), REFRESH_MS[agent]);
			}
		};
		void read();
		return () => {
			// Abort at commit (before a queued refresh can run after opt-out or navigation).
			controller.abort();
			clearTimeout(refresh);
		};
	}, [agent, isVisible, projectId, sessionInstanceId, taskId]);

	return sessionInstanceId ? usage : null;
}
