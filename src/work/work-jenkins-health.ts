import { z } from "zod";
import type { WorkProfileSettings } from "../core/api/work.js";
import type { WorkSourceFailure, WorkSourceSyncResult } from "./types.js";

export const jenkinsStopsSchema = z.record(
	z.string(),
	z.discriminatedUnion("kind", [
		z.object({ kind: z.literal("auth_required") }),
		z.object({ kind: z.literal("rate_limited"), until: z.number() }),
	]),
);
type JenkinsStops = z.infer<typeof jenkinsStopsSchema>;
const MINUTE = 60_000;

export function watchedJenkinsControllerIds(profile: WorkProfileSettings): string[] {
	const watched = new Set(profile.watch.jenkins.jobs.map(({ hostId }) => hostId));
	return profile.connections.jenkins.flatMap(({ id }) => (watched.has(id) ? [id] : []));
}

export function jenkinsControllerPlan(profile: WorkProfileSettings, previous: JenkinsStops | undefined, now: number) {
	const ids = watchedJenkinsControllerIds(profile);
	const stops = new Map<string, JenkinsStops[string]>();
	const skipped = ids.filter((id) => {
		const prior = previous && Object.hasOwn(previous, id) ? previous[id] : undefined;
		if (!prior || (prior.kind === "rate_limited" && prior.until <= now)) return false;
		stops.set(id, prior);
		return true;
	});
	return { ids, stops, skipped };
}

export function reconcileJenkinsControllers(
	plan: ReturnType<typeof jenkinsControllerPlan>,
	result: WorkSourceSyncResult | undefined,
	now: number,
): { stopped: WorkSourceFailure | null; warning: string | null } {
	const { ids, stops } = plan;
	const failures = result?.controllerFailures;
	let problems = 0;
	for (const id of ids) {
		const failure = failures && Object.hasOwn(failures, id) ? failures[id] : undefined;
		if (!failure) continue;
		problems++;
		if (failure.kind === "auth_required") stops.set(id, { kind: failure.kind });
		else if (failure.kind === "rate_limited")
			stops.set(id, { kind: failure.kind, until: now + Math.max(1000, failure.retryAfterMs ?? MINUTE) });
	}
	const blocked = [...stops.values()];
	if (ids.length && blocked.length === ids.length) {
		const retry = Math.min(...blocked.flatMap((entry) => (entry.kind === "rate_limited" ? [entry.until] : [])));
		const stopped: WorkSourceFailure = Number.isFinite(retry)
			? {
					kind: "rate_limited",
					message: "No watched Jenkins controller can be checked right now.",
					retryAfterMs: Math.max(0, retry - now),
				}
			: { kind: "auth_required", message: "Sign in again to check the watched Jenkins controllers." };
		return { stopped, warning: stopped.message };
	}
	const authCount = blocked.filter(({ kind }) => kind === "auth_required").length;
	const rateCount = blocked.length - authCount;
	return {
		stopped: null,
		warning:
			[
				authCount ? `${authCount} Jenkins controller(s) need a valid credential.` : null,
				rateCount ? `${rateCount} Jenkins controller(s) are waiting for an API rate limit.` : null,
				problems > blocked.length ? "Some Jenkins controllers could not be checked." : null,
			]
				.filter(Boolean)
				.join(" ") || null,
	};
}
