import type { WorkHttpClient } from "./types.js";

const ACTIVE_PER_ORIGIN = 2;
const MAX_QUEUED_PER_ORIGIN = 16;
const QUEUE_TIMEOUT_MS = 8_000;
const MAX_REQUESTS_PER_SYNC = 120;
export const WORK_REQUEST_BUDGET_MESSAGE =
	"This source reached the per-check request limit. The next check will continue from saved progress.";

type Acquire = () => void;
interface OriginState {
	active: number;
	queued: Acquire[];
}

/** Bounded, FIFO HTTP admission separate from source retry and scheduling policy. */
export class WorkHttpAdmission {
	private readonly origins = new Map<string, OriginState>();

	async acquire(origin: string, signal?: AbortSignal): Promise<Acquire | null> {
		if (signal?.aborted) return null;
		const state = this.origins.get(origin) ?? { active: 0, queued: [] };
		this.origins.set(origin, state);
		const enter = () => {
			state.active++;
			return () => {
				state.active--;
				state.queued.shift()?.();
				if (!state.active && !state.queued.length) this.origins.delete(origin);
			};
		};
		if (state.active < ACTIVE_PER_ORIGIN) return enter();
		if (state.queued.length >= MAX_QUEUED_PER_ORIGIN) return null;
		return new Promise((resolve) => {
			const finish = (release: Acquire | null) => {
				clearTimeout(timer);
				signal?.removeEventListener("abort", cancel);
				resolve(release);
			};
			const admit = () => finish(enter());
			const cancel = () => {
				const index = state.queued.indexOf(admit);
				if (index >= 0) state.queued.splice(index, 1);
				finish(null);
			};
			const timer = setTimeout(cancel, QUEUE_TIMEOUT_MS);
			timer.unref();
			state.queued.push(admit);
			signal?.addEventListener("abort", cancel, { once: true });
		});
	}
}

/** A connector gets a fresh budget on each check, shared by all of its subrequests. */
export function limitWorkSyncRequests(http: WorkHttpClient) {
	let remaining = MAX_REQUESTS_PER_SYNC;
	let limited = false;
	const client: WorkHttpClient = {
		async request(input) {
			if (remaining-- > 0) return http.request(input);
			limited = true;
			return { kind: "unreachable", message: WORK_REQUEST_BUDGET_MESSAGE, notSent: true };
		},
	};
	return { client, hitLimit: () => limited };
}
