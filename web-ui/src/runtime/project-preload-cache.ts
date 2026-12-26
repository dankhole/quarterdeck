import { getRuntimeTrpcClient } from "@/runtime/trpc-client";
import type { RuntimeProjectStateResponse } from "@/runtime/types";

interface PreloadCacheEntry {
	projectState: RuntimeProjectStateResponse;
	fetchedAt: number;
	expiry: ReturnType<typeof setTimeout>;
}

const PRELOAD_TTL_MS = 15_000;
/** Cap total concurrent hover-preload fetches so a fast sweep across many
 * project rows cannot flood the runtime alongside the selected project's
 * own fetch. */
const MAX_CONCURRENT_PRELOADS = 3;
// A sweep across Projects can touch many full boards. Retain only the
// most recent completions, and release them even when navigation stops.
const MAX_RETAINED_PRELOADS = 3;
const cache = new Map<string, PreloadCacheEntry>();

function discardPreload(projectId: string): void {
	const entry = cache.get(projectId);
	if (!entry) return;
	clearTimeout(entry.expiry);
	cache.delete(projectId);
}

const inflight = new Map<string, { controller: AbortController; deadline: ReturnType<typeof setTimeout> }>();

function retireRequest(projectId: string): void {
	const request = inflight.get(projectId);
	if (!request) return;
	inflight.delete(projectId);
	clearTimeout(request.deadline);
	request.controller.abort();
}

/** The exact project ID whose own stream/fetch is still hydrating, or `null`
 * when none is. Hover preload is purely opportunistic and must yield to that
 * one fetch — but only for that project; hovering any other project row must
 * keep working normally. */
let hydratingProjectId: string | null = null;

/** Call from project-sync state tracking so hover preload of this exact
 * project pauses while it is still loading. Pass `null` once hydration ends
 * (success, give-up deadline, or project switch). */
export function setSelectedProjectHydrating(projectId: string | null): void {
	hydratingProjectId = projectId;
}

/**
 * Fire-and-forget: fetches project state for the given project and caches it.
 * Deduplicates concurrent requests, caps total concurrency, and respects a
 * short TTL so stale data is never served. Called on hover of a project row.
 */
export function preloadProjectState(projectId: string): void {
	if (projectId === hydratingProjectId) {
		return;
	}
	const existing = cache.get(projectId);
	if (existing && Date.now() - existing.fetchedAt < PRELOAD_TTL_MS) {
		return;
	}
	if (inflight.has(projectId)) {
		return;
	}
	if (inflight.size >= MAX_CONCURRENT_PRELOADS) {
		return;
	}
	const controller = new AbortController();
	const deadline = setTimeout(() => retireRequest(projectId), PRELOAD_TTL_MS);
	const request = { controller, deadline };
	inflight.set(projectId, request);
	const client = getRuntimeTrpcClient(projectId);
	// No getState fallback: a full read can start session reconciliation.
	client.project.getPreview
		.query(undefined, { signal: controller.signal })
		.then((projectState) => {
			if (inflight.get(projectId) !== request) return;
			discardPreload(projectId);
			if (cache.size >= MAX_RETAINED_PRELOADS) {
				const oldest = cache.keys().next();
				if (!oldest.done) discardPreload(oldest.value);
			}
			const expiry = setTimeout(() => discardPreload(projectId), PRELOAD_TTL_MS);
			cache.set(projectId, { projectState, fetchedAt: Date.now(), expiry });
		})
		.catch(() => {
			// Preload is opportunistic — swallow errors silently.
		})
		.finally(() => {
			clearTimeout(deadline);
			if (inflight.get(projectId) === request) inflight.delete(projectId);
		});
}

/** Retire both stored data and its producer when a project's location changes. */
export function invalidateProjectPreload(projectId: string): void {
	discardPreload(projectId);
	retireRequest(projectId);
}

/**
 * Returns and removes a preloaded project state snapshot for the given project.
 * Returns null if no entry exists or the entry has expired.
 */
export function consumeProjectPreload(projectId: string): RuntimeProjectStateResponse | null {
	// Explicit navigation needs a fresh read; never race it with a late preview.
	retireRequest(projectId);
	const entry = cache.get(projectId);
	if (!entry) {
		return null;
	}
	discardPreload(projectId);
	if (Date.now() - entry.fetchedAt >= PRELOAD_TTL_MS) {
		return null;
	}
	return entry.projectState;
}

/** Test-only: clear all module-level preload state (cache, in-flight
 * trackers, and the hydrating-project gate) so tests do not leak state
 * across cases or files. */
export function resetProjectPreloadCacheForTests(): void {
	for (const projectId of cache.keys()) discardPreload(projectId);
	for (const projectId of inflight.keys()) retireRequest(projectId);
	hydratingProjectId = null;
}
