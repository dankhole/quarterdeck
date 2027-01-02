import { useSyncExternalStore } from "react";
import type { RuntimeAgentId } from "@/runtime/types";
import { LocalStorageKey, readLocalStorageItem, subscribePreferenceStorage } from "@/storage/local-storage-store";
import { normalizeTaskAgentId } from "@/utils/task-agent-display";

/** The new-task preference survives temporary CLI failures. It is distinct from the setup fallback. */
export function readRememberedTaskAgentId(): RuntimeAgentId | null {
	const raw = readLocalStorageItem(LocalStorageKey.TaskCreateLastAgentId);
	return raw ? normalizeTaskAgentId(raw) : null;
}

export function useRememberedTaskAgentId(): RuntimeAgentId | null {
	return useSyncExternalStore(subscribePreferenceStorage, readRememberedTaskAgentId);
}
