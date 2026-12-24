import type { PiTaskUsage, PiUsageObservation } from "../core/api/task-usage";

// Pi refreshes live snapshots every 15 seconds. Give it two missed refreshes
// before hiding the numbers, including when a provider or runtime is replaced.
export const PI_USAGE_TTL_MS = 45_000;
const MAX_LAUNCHES = 1_024;

export interface PiUsageIdentity {
	projectId: string;
	taskId: string;
	sessionInstanceId: string;
}

interface StoredObservation extends PiUsageObservation {
	observedAt: number;
}

/** Numeric telemetry only; never a source of current PTY identity or lifecycle state. */
export class PiUsageStore {
	private readonly launches = new Map<string, StoredObservation>();

	constructor(private readonly now: () => number = Date.now) {}

	observe(identity: PiUsageIdentity, observation: PiUsageObservation): void {
		const key = launchKey(identity);
		const previous = this.launches.get(key);
		// Keep the ordering fence after freshness expires. A delayed pre-invalidation
		// delivery must not make a previously cleared observation visible again.
		if (previous && observation.sequence <= previous.sequence) return;
		this.launches.delete(key);
		this.launches.set(key, {
			sequence: observation.sequence,
			context: observation.context && { ...observation.context },
			tokens: observation.tokens && { ...observation.tokens },
			observedAt: this.now(),
		});
		if (this.launches.size > MAX_LAUNCHES) {
			const oldest = this.launches.keys().next();
			if (!oldest.done) this.launches.delete(oldest.value);
		}
	}

	read(identity: PiUsageIdentity): PiTaskUsage {
		const observation = this.launches.get(launchKey(identity));
		if (!observation || this.now() - observation.observedAt >= PI_USAGE_TTL_MS) {
			return { agent: "pi", context: null, tokens: null, observedAt: null };
		}
		return {
			agent: "pi",
			context: observation.context && { ...observation.context },
			tokens: observation.tokens && { ...observation.tokens },
			observedAt: observation.observedAt,
		};
	}
}

function launchKey({ projectId, taskId, sessionInstanceId }: PiUsageIdentity): string {
	return JSON.stringify([projectId, taskId, sessionInstanceId]);
}
