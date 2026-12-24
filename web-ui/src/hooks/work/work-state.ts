import type { WorkStateResponse } from "@runtime-contract";
import { TRPCClientError } from "@trpc/client";
import { useEffect, useSyncExternalStore } from "react";
import { getRuntimeTrpcClient } from "@/runtime/trpc-client";

export const getWorkApi = () => getRuntimeTrpcClient(null).work;

type WorkCapability = "unknown" | "supported" | "unsupported";
interface WorkStateSnapshot {
	capability: WorkCapability;
	data: WorkStateResponse | null;
	error: Error | null;
}

let snapshot: WorkStateSnapshot = { capability: "unknown", data: null, error: null };
let inFlight: Promise<WorkStateResponse | null> | null = null;
let version = 0;
const subscribers = new Set<() => void>();

function subscribe(listener: () => void) {
	subscribers.add(listener);
	return () => subscribers.delete(listener);
}

function publish(next: WorkStateSnapshot) {
	snapshot = next;
	for (const listener of subscribers) listener();
}

export function setWorkState(data: WorkStateResponse | null) {
	version++;
	publish({ capability: data ? "supported" : snapshot.capability, data, error: null });
}

export function refreshWorkState(): Promise<WorkStateResponse | null> {
	if (snapshot.capability === "unsupported") return Promise.resolve(null);
	if (inFlight) return inFlight;
	const requestVersion = version;
	inFlight = Promise.resolve().then(async () => {
		try {
			const data = (await getWorkApi()?.getState.query()) ?? null;
			if (requestVersion === version) publish({ capability: data ? "supported" : "unsupported", data, error: null });
			return data;
		} catch (cause) {
			const code = cause instanceof TRPCClientError ? cause.data?.code : undefined;
			if (requestVersion === version) {
				if (code === "NOT_FOUND" || code === "METHOD_NOT_SUPPORTED") {
					publish({ capability: "unsupported", data: null, error: null });
				} else {
					publish({
						...snapshot,
						error: cause instanceof Error ? cause : new Error("Could not load Work settings."),
					});
				}
			}
			return null;
		} finally {
			inFlight = null;
		}
	});
	return inFlight;
}

export function useWorkRuntimeState(probe: boolean) {
	const state = useSyncExternalStore(subscribe, () => snapshot);
	useEffect(() => {
		if (probe) void refreshWorkState();
	}, [probe]);
	return { ...state, refetch: refreshWorkState, setData: setWorkState };
}

type ProfileInvalidation = (profileId?: string) => void;
const profileSubscribers = new Set<ProfileInvalidation>();

/** Invalidation is deliberately separate from mutation results, which can include credential state. */
export function invalidateWorkSettings(profileId?: string) {
	if (snapshot.capability === "unsupported") return;
	version++;
	if (inFlight) void inFlight.then(() => refreshWorkState());
	else void refreshWorkState();
	for (const listener of profileSubscribers) listener(profileId);
}

export function subscribeToWorkProfileChanges(listener: ProfileInvalidation) {
	profileSubscribers.add(listener);
	return () => {
		profileSubscribers.delete(listener);
	};
}
