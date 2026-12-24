import type { RuntimeJiraStatusEntry, RuntimePullRequestStatusEntry } from "@runtime-contract";
import { createContext, type ReactNode, useCallback, useContext, useMemo, useSyncExternalStore } from "react";
import type { BoardData } from "@/types";
import {
	type IntegrationLinkStatusStore,
	type ObservedIntegrationStatus,
	type TaskIntegrationLinks,
	taskIntegrationStatusKey,
} from "./task-integration-statuses";
import { type UseTaskIntegrationStatusesResult, useTaskIntegrationStatuses } from "./use-task-integration-statuses";

interface TaskIntegrationStatusContextValue extends UseTaskIntegrationStatusesResult {
	projectId: string | null;
}

const TaskIntegrationStatusContext = createContext<TaskIntegrationStatusContextValue | null>(null);
const noop = () => {};
const emptySnapshot = () => undefined;

/** One poll per displayed project; status updates do not publish React context changes. */
export function TaskIntegrationStatusProvider({
	projectId,
	board,
	children,
}: {
	projectId: string | null;
	board: BoardData;
	children: ReactNode;
}): React.ReactElement {
	const statuses = useTaskIntegrationStatuses(projectId, board.columns);
	const context = useMemo(() => ({ projectId, ...statuses }), [projectId, statuses]);
	return <TaskIntegrationStatusContext.Provider value={context}>{children}</TaskIntegrationStatusContext.Provider>;
}

function useLinkStatus<Entry extends RuntimePullRequestStatusEntry | RuntimeJiraStatusEntry>(
	store: IntegrationLinkStatusStore<Entry> | undefined,
	taskId: string,
	linkId: string | undefined,
): ObservedIntegrationStatus<Entry> | undefined {
	const key = linkId ? taskIntegrationStatusKey(taskId, linkId) : undefined;
	const subscribe = useCallback(
		(listener: () => void) => (store && key ? store.subscribe(key, listener) : noop),
		[store, key],
	);
	const snapshot = useCallback(() => (store && key ? store.get(key) : undefined), [store, key]);
	return useSyncExternalStore(subscribe, snapshot, emptySnapshot);
}

export interface TaskIntegrationStatus {
	projectId: string | null;
	pullRequest: ObservedIntegrationStatus<RuntimePullRequestStatusEntry> | undefined;
	jira: ObservedIntegrationStatus<RuntimeJiraStatusEntry> | undefined;
	refreshTask: UseTaskIntegrationStatusesResult["refreshTask"] | undefined;
}

export function useTaskIntegrationStatus(
	card: TaskIntegrationLinks,
	projectId?: string,
	linkOnly = false,
): TaskIntegrationStatus {
	const context = useContext(TaskIntegrationStatusContext);
	const current = !linkOnly && context && (!projectId || projectId === context.projectId) ? context : null;
	const pullRequest = useLinkStatus(current?.store.pullRequests, card.id, card.pullRequestLink?.linkId);
	const jira = useLinkStatus(current?.store.jiraIssues, card.id, card.jiraLink?.linkId);
	return { projectId: current?.projectId ?? null, pullRequest, jira, refreshTask: current?.refreshTask };
}
