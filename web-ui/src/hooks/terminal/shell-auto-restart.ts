export const MAX_RESTARTS = 3;
export const RATE_LIMIT_WINDOW_MS = 30_000;
export const RESTART_DELAY_MS = 1000;

/**
 * Check whether a restart is allowed given the recent restart timestamps.
 * Uses a sliding window rate limiter.
 */
export function canRestart(timestamps: number[], now: number): boolean {
	const recent = timestamps.filter((t) => now - t < RATE_LIMIT_WINDOW_MS);
	return recent.length < MAX_RESTARTS;
}

/**
 * Record a restart timestamp and return the pruned list (only recent entries).
 */
export function recordRestart(timestamps: number[], now: number): number[] {
	const recent = timestamps.filter((t) => now - t < RATE_LIMIT_WINDOW_MS);
	recent.push(now);
	return recent;
}
