import {
	type WorkItemDetailResponse,
	type WorkListItemsResponse,
	type workAddNoiseRuleRequestSchema,
	type workListItemsRequestSchema,
	workProfileResponseSchema,
} from "@runtime-contract";
import { TRPCClientError } from "@trpc/client";
import { useCallback, useEffect } from "react";
import type { z } from "zod";
import { getRuntimeBrowserClientId } from "@/runtime/runtime-client-id";
import { useTrpcQuery } from "@/runtime/use-trpc-query";
import { useInterval } from "@/utils/react-use";
import { getWorkApi, subscribeToWorkProfileChanges, useWorkRuntimeState } from "./work-state";

export { getWorkApi } from "./work-state";

const STATE_POLL_MS = 30_000;
const CONTENT_POLL_MS = 10_000;

export function useWorkState(configEnabled: boolean) {
	const query = useWorkRuntimeState(configEnabled);
	useInterval(query.refetch, configEnabled && query.capability !== "unsupported" ? STATE_POLL_MS : null);
	return {
		state: configEnabled && query.data?.enabled ? query.data : null,
		refetch: query.refetch,
		setData: query.setData,
	};
}

// Serialize reports so an older hide cannot overtake a newer show from this window.
let visibilityReport: Promise<unknown> = Promise.resolve();
function reportVisibility(visible: boolean) {
	visibilityReport = visibilityReport
		.then(() => getWorkApi()?.setVisibility.mutate({ visible, clientId: getRuntimeBrowserClientId() }))
		.catch(() => {});
}

export function useWorkVisibility(visible: boolean) {
	useEffect(() => {
		if (!visible) return;
		reportVisibility(true);
		return () => reportVisibility(false);
	}, [visible]);
	useInterval(() => reportVisibility(true), visible ? STATE_POLL_MS : null);
}

type ListInput = z.input<typeof workListItemsRequestSchema>;

export function useWorkItems(
	{ profileId, tab, query, prQueue, prRepository, jiraBoardId, includeSnoozed }: ListInput,
	enabled: boolean,
	visible: boolean,
) {
	const { hostId, namespace, repo } = prRepository ?? {};
	const key = JSON.stringify([profileId, tab, query, prQueue, hostId, namespace, repo, jiraBoardId, includeSnoozed]);
	const queryFn = useCallback(
		async (): Promise<{ key: string; list: WorkListItemsResponse }> => ({
			key,
			list: await getWorkApi().listItems.query({
				profileId,
				tab,
				query,
				prQueue,
				...(hostId && namespace && repo ? { prRepository: { hostId, namespace, repo } } : {}),
				jiraBoardId,
				includeSnoozed,
			}),
		}),
		[key, profileId, tab, query, prQueue, hostId, namespace, repo, jiraBoardId, includeSnoozed],
	);
	const result = useTrpcQuery({ enabled, queryFn, retainDataOnError: true });
	useInterval(result.refetch, enabled && visible ? CONTENT_POLL_MS : null);
	useEffect(
		() =>
			enabled
				? subscribeToWorkProfileChanges((affected) => {
						if (!affected || affected === profileId) void result.refetch();
					})
				: undefined,
		[enabled, profileId, result.refetch],
	);
	return { ...result, data: result.data?.key === key ? result.data.list : null };
}

export function useWorkItem(itemId: string | null, visible: boolean) {
	const queryFn = useCallback(async (): Promise<WorkItemDetailResponse> => {
		if (!itemId) throw new Error("Select a work item first.");
		return await getWorkApi().getItem.query({ itemId });
	}, [itemId]);
	const result = useTrpcQuery({ enabled: !!itemId, queryFn, retainDataOnError: true });
	useInterval(result.refetch, itemId && visible ? CONTENT_POLL_MS : null);
	return { ...result, data: result.data?.item.id === itemId ? result.data : null };
}

export function useWorkProfile(profileId: string) {
	const queryFn = useCallback(
		async () => workProfileResponseSchema.parse(await getWorkApi().getProfile.query({ profileId })),
		[profileId],
	);
	const query = useTrpcQuery({ enabled: true, queryFn, retainDataOnError: true });
	useEffect(
		() =>
			subscribeToWorkProfileChanges((affected) => {
				if (!affected || affected === profileId) void query.refetch();
			}),
		[profileId, query.refetch],
	);
	return query;
}

export function useWorkActionHistory(profileId: string, visible: boolean) {
	const queryFn = useCallback(() => getWorkApi().actionHistory.query({ profileId }), [profileId]);
	const query = useTrpcQuery({ enabled: true, queryFn, retainDataOnError: true });
	useInterval(
		query.refetch,
		visible && query.data?.actions.some(({ status }) => status === "executing") ? CONTENT_POLL_MS : null,
	);
	return query;
}

export function useWorkDailySummary(profileId: string, visible: boolean) {
	const queryFn = useCallback(async () => {
		const result = await getWorkApi().listSuggestions.query({
			profileId,
			itemId: null,
			feature: "daily_summary",
			limit: 1,
		});
		return result.suggestions[0] ?? null;
	}, [profileId]);
	const result = useTrpcQuery({ enabled: visible, queryFn, retainDataOnError: true });
	useInterval(result.refetch, visible ? CONTENT_POLL_MS : null);
	return result;
}

export function addWorkNoiseRule(input: z.input<typeof workAddNoiseRuleRequestSchema>) {
	return getWorkApi().addNoiseRule.mutate(input);
}

export function isWorkConflict(error: unknown): boolean {
	return error instanceof TRPCClientError && error.data?.code === "CONFLICT";
}

export function useWorkTaskLinks(projectId: string | null, enabled: boolean) {
	const queryFn = useCallback(
		async () => ({ projectId, links: projectId ? (await getWorkApi().taskLinks.query({ projectId })).links : [] }),
		[projectId],
	);
	const query = useTrpcQuery({ enabled: enabled && !!projectId, queryFn, retainDataOnError: true });
	useInterval(query.refetch, enabled && projectId ? STATE_POLL_MS : null);
	return { links: enabled && query.data?.projectId === projectId ? query.data.links : null, refetch: query.refetch };
}
