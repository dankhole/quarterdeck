import {
	RUNTIME_INTEGRATION_STATUS_REQUEST_MAX_TASKS,
	type RuntimeTaskIntegrationStatusResponse,
} from "@runtime-contract";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef } from "react";
import { getRuntimeTrpcClient } from "@/runtime/trpc-client";
import type { BoardColumn } from "@/types";
import {
	getTaskIntegrationTargets,
	type TaskIntegrationLinkTarget,
	TaskIntegrationStatusStore,
} from "./task-integration-statuses";

const POLL_INTERVAL_MS = 30_000;

export interface UseTaskIntegrationStatusesResult {
	store: TaskIntegrationStatusStore;
	refreshTask: (taskId: string) => Promise<boolean>;
}

export function useTaskIntegrationStatuses(
	projectId: string | null,
	columns: readonly BoardColumn[],
): UseTaskIntegrationStatusesResult {
	const targets = useMemo(() => getTaskIntegrationTargets(columns), [columns]);
	const scope = useMemo(() => ({ projectId, store: new TaskIntegrationStatusStore(), cursor: "" }), [projectId]);
	const currentTargets = useRef(targets);
	const active = useRef<{ scope: typeof scope; controller: AbortController } | null>(null);
	useLayoutEffect(() => {
		const controller = new AbortController();
		active.current = { scope, controller };
		return () => controller.abort();
	}, [scope]);
	useLayoutEffect(() => {
		currentTargets.current = targets;
		// Even without a poll (such as while hidden) remove replaced or unlinked entries.
		const now = Date.now();
		scope.store.record(targets, [], undefined, now, now);
	}, [scope, targets]);

	const record = useCallback(
		(
			requested: readonly TaskIntegrationLinkTarget[],
			response: RuntimeTaskIntegrationStatusResponse | undefined,
			startedAt: number,
		) => {
			if (active.current?.scope !== scope || active.current.controller.signal.aborted) return;
			scope.store.record(currentTargets.current, requested, response, startedAt, Date.now());
		},
		[scope],
	);

	// The timer must not restart for unrelated board changes (titles, prompts, etc.).
	const targetKey = useMemo(() => JSON.stringify(targets), [targets]);
	const hasTargets = targets.length > 0;
	useEffect(() => {
		if (!projectId || !hasTargets) return;
		let pending: AbortController | null = null;
		let timer: number | undefined;
		const poll = async () => {
			if (document.visibilityState !== "visible" || pending) return;
			const controller = new AbortController();
			pending = controller;
			const all = currentTargets.current;
			const limit = RUNTIME_INTEGRATION_STATUS_REQUEST_MAX_TASKS;
			const afterPrevious = all.findIndex(({ taskId }) => taskId.localeCompare(scope.cursor) > 0);
			const start = afterPrevious < 0 ? 0 : afterPrevious;
			const tasks =
				all.length <= limit ? all : Array.from({ length: limit }, (_, i) => all[(start + i) % all.length]!);
			scope.cursor = tasks.at(-1)?.taskId ?? "";
			const startedAt = Date.now();
			try {
				const response = await getRuntimeTrpcClient(projectId).integrations.getTaskStatuses.query(
					{ tasks },
					{ signal: controller.signal },
				);
				if (!controller.signal.aborted) record(tasks, response, startedAt);
			} catch {
				if (!controller.signal.aborted) record(tasks, undefined, startedAt);
			} finally {
				if (pending === controller) pending = null;
			}
		};
		const update = () => {
			window.clearTimeout(timer);
			if (document.visibilityState === "visible") {
				void poll();
				timer = window.setTimeout(update, POLL_INTERVAL_MS);
			} else {
				pending?.abort();
				pending = null;
			}
		};
		update();
		document.addEventListener("visibilitychange", update);
		return () => {
			pending?.abort();
			window.clearTimeout(timer);
			document.removeEventListener("visibilitychange", update);
		};
	}, [projectId, hasTargets, targetKey, record, scope]);

	const refreshTask = useCallback(
		async (taskId: string): Promise<boolean> => {
			const target = currentTargets.current.find((item) => item.taskId === taskId);
			const signal = active.current?.controller.signal;
			if (!projectId || !target || !signal || signal.aborted || active.current?.scope !== scope) return false;
			const startedAt = Date.now();
			try {
				const response = await getRuntimeTrpcClient(projectId).integrations.refreshTask.mutate(
					{ taskId },
					{ signal },
				);
				record([target], response, startedAt);
				return !signal.aborted;
			} catch {
				record([target], undefined, startedAt);
				return false;
			}
		},
		[projectId, scope, record],
	);

	return useMemo(() => ({ store: scope.store, refreshTask }), [scope, refreshTask]);
}
