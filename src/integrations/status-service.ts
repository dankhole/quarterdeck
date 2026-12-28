import type { RuntimeBoardData } from "../core/api/board.js";
import type {
	RuntimeIntegrationAttempt,
	RuntimeIntegrationTarget,
	RuntimeJiraIssueStatusData,
	RuntimeProjectIntegrationSettings,
	RuntimePullRequestStatusData,
	RuntimeTaskIntegrationStatusRequest,
	RuntimeTaskIntegrationStatusResponse,
	RuntimeTaskJiraLink,
	RuntimeTaskPullRequestLink,
} from "../core/api/integrations.js";
import { createTaggedLogger } from "../core/runtime-logger.js";
import type { ProjectIntegrationSettingsService } from "./contracts.js";
import {
	AUTOMATIC_REQUESTS_PER_MINUTE,
	type IntegrationFetchResult,
	type IntegrationHttpClient,
	type IntegrationStatusResult,
	integrationOutcomeMessage,
} from "./http-client.js";
import {
	type CachedIntegrationStatus,
	type IntegrationStatusCacheStore,
	MAX_INTEGRATION_CACHE_ENTRIES,
} from "./status-cache-store.js";

const log = createTaggedLogger("integration-status");
const FRESH_MS = 60_000;
const REFRESH_WAIT_MS = 12_000;
const CREDENTIAL_RETRY_MS = 60_000;
const CACHE_FLUSH_MS = 500;
const SHUTDOWN_FLUSH_MS = 1_000;
const GLOBAL_LIMIT = 6;
const ORIGIN_LIMIT = 3;
const QUEUE_LIMIT = 600;

export type IntegrationLookup<T> =
	| { tracked: false; outcome: "not_configured" | "unsupported" }
	| {
			tracked: true;
			origin: string;
			requestCost?: number;
			configurationId: string;
			credentialId: string;
			fetch: (signal: AbortSignal, automatic: boolean) => Promise<IntegrationStatusResult<T>>;
	  };
type LinkedTask = { taskId: string } & (
	| { kind: "pullRequest"; link: RuntimeTaskPullRequestLink }
	| { kind: "jira"; link: RuntimeTaskJiraLink }
);
type DataByKind = { pullRequest: RuntimePullRequestStatusData; jira: RuntimeJiraIssueStatusData };
type Observation = {
	[K in keyof DataByKind]: { kind: K; result: IntegrationStatusResult<DataByKind[K]> };
}[keyof DataByKind];

/** Replace the entire commit-scoped success or keep it untouched on a failure. */
function lastSuccess<T>(
	result: IntegrationFetchResult<T>,
	at: number,
	prior: { fetchedAt: number; data: T } | null | undefined,
) {
	return result.outcome === "ok" ? { fetchedAt: at, data: result.data } : (prior ?? null);
}
type StatusTarget = {
	[K in keyof DataByKind]: Extract<LinkedTask, { kind: K }> & { lookup: IntegrationLookup<DataByKind[K]> };
}[keyof DataByKind];

type StatusDependencies = {
	settings: Pick<ProjectIntegrationSettingsService, "getSettings">;
	http: Pick<IntegrationHttpClient, "isKnownReachable" | "hasConnectivityFailure" | "isDeferred" | "resetBackoff">;
	cache: IntegrationStatusCacheStore;
	/** Reads and applies the synchronous observation within the regular board lock. */
	withBoard: <T>(projectId: string, read: (board: RuntimeBoardData) => T) => Promise<T | null>;
	pullRequest: (
		projectId: string,
		settings: RuntimeProjectIntegrationSettings,
		url: string,
	) => IntegrationLookup<RuntimePullRequestStatusData>;
	jira: (
		projectId: string,
		settings: RuntimeProjectIntegrationSettings,
		url: string,
	) => IntegrationLookup<RuntimeJiraIssueStatusData>;
	now?: () => number;
};

type PendingHead = {
	url: string;
	signal: AbortSignal;
	lastSuccess: { fetchedAt: number; data: RuntimePullRequestStatusData };
};

type ProjectCache = {
	read: Promise<void>;
	entries: Map<string, CachedIntegrationStatus>;
	pendingHeads: WeakMap<CachedIntegrationStatus, PendingHead>;
	dirty: boolean;
	timer?: ReturnType<typeof setTimeout>;
	write?: Promise<void>;
};

type RefreshJob = {
	key: string;
	projectId: string;
	origin: string;
	force: boolean;
	controller: AbortController;
	target: TrackedTarget;
	lastChecked: number;
	work: (signal: AbortSignal, automatic: boolean) => Promise<"busy" | undefined>;
	done: Promise<"busy" | undefined>;
	finish: (outcome?: "busy") => void;
};

type TrackedTarget = {
	[K in keyof DataByKind]: Extract<LinkedTask, { kind: K }> & {
		lookup: Extract<IntegrationLookup<DataByKind[K]>, { tracked: true }>;
	};
}[keyof DataByKind];
type CredentialPause = { credentialId: string; attempt: RuntimeIntegrationAttempt; until?: number };

function compareJobs(left: RefreshJob, right: RefreshJob): number {
	return Number(right.force) - Number(left.force) || left.lastChecked - right.lastChecked;
}
type PendingObservation = {
	target: TrackedTarget;
	observation: Observation;
	at: number;
	signal: AbortSignal;
	finish: () => void;
};
type ProjectResults = { pending: PendingObservation[]; flush: ReturnType<typeof setImmediate> };

function isTrackedTarget(target: StatusTarget): target is TrackedTarget {
	return target.lookup.tracked;
}

function isOriginFailure(outcome: IntegrationFetchResult<unknown>["outcome"]): boolean {
	return outcome === "unreachable" || outcome === "rate_limited" || outcome === "certificate_error";
}

function targetKind(target: LinkedTask["kind"]): RuntimeIntegrationTarget {
	return target === "pullRequest" ? "repo_host" : "jira";
}

function statusKey(task: { kind: LinkedTask["kind"]; taskId: string }): string {
	return JSON.stringify([task.kind, task.taskId]);
}

function flightKey(projectId: string, target: LinkedTask): string {
	return JSON.stringify([projectId, target.kind, target.taskId, target.link.linkId]);
}

function boardLinks(board: RuntimeBoardData): LinkedTask[] {
	const links: LinkedTask[] = [];
	for (const column of board.columns) {
		for (const card of column.cards) {
			if (card.pullRequestLink) links.push({ taskId: card.id, kind: "pullRequest", link: card.pullRequestLink });
			if (card.jiraLink) links.push({ taskId: card.id, kind: "jira", link: card.jiraLink });
		}
	}
	return links;
}

/** Wait for work without extending the caller's deadline or cancelling shared work. */
async function waitAtMost(work: Promise<unknown>, budgetMs: number): Promise<void> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		await Promise.race([
			work,
			new Promise<void>((resolve) => {
				timer = setTimeout(resolve, budgetMs);
				timer.unref();
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
}

export class IntegrationStatusService {
	private readonly now: () => number;
	private readonly projects = new Map<string, ProjectCache>();
	private readonly removedProjects = new Set<string>();
	private readonly activeOrigins = new Map<string, number>();
	private readonly credentialPauses = new Map<string, Map<RuntimeIntegrationTarget, CredentialPause>>();
	private readonly credentialTests = new Map<string, Map<RuntimeIntegrationTarget, symbol>>();
	private readonly resultBatches = new Map<string, ProjectResults>();
	private readonly shutdown = new AbortController();
	private readonly flights = new Map<string, RefreshJob>();
	private readonly queue: RefreshJob[] = [];
	private active = 0;
	private pumpQueued = false;
	private closed = false;
	private disposal?: Promise<void>;

	constructor(private readonly deps: StatusDependencies) {
		this.now = deps.now ?? Date.now;
	}

	async getStatuses(
		projectId: string,
		request: RuntimeTaskIntegrationStatusRequest,
	): Promise<RuntimeTaskIntegrationStatusResponse> {
		const requested = new Map(request.tasks.map((task) => [task.taskId, task]));
		if (!requested.size) return this.toResponse(projectId, []);
		const targets = await this.observe(projectId, ({ kind, taskId, link }) => {
			const task = requested.get(taskId);
			return (kind === "pullRequest" ? task?.pullRequestLinkId : task?.jiraLinkId) === link.linkId;
		});
		if (!targets) return this.failedObservation();
		const originCost = new Map<string, number>();
		for (const { lookup } of targets) {
			if (lookup.tracked)
				originCost.set(lookup.origin, (lookup.requestCost ?? 1) + (originCost.get(lookup.origin) ?? 0));
		}
		const interval = (origin: string) =>
			Math.max(FRESH_MS, Math.ceil((originCost.get(origin) ?? 0) / AUTOMATIC_REQUESTS_PER_MINUTE) * FRESH_MS);
		for (const target of targets) {
			this.schedule(projectId, target, false, target.lookup.tracked ? interval(target.lookup.origin) : FRESH_MS);
		}
		return this.toResponse(projectId, targets, interval);
	}

	async refreshTask(
		projectId: string,
		taskId: string,
		resetCredential?: (target: RuntimeIntegrationTarget, wasRejected: boolean) => void,
	): Promise<RuntimeTaskIntegrationStatusResponse> {
		const startedAt = this.now();
		const select = (link: LinkedTask) => link.taskId === taskId;
		const targets = await this.observe(projectId, select);
		if (!targets) return this.failedObservation();
		for (const target of targets) {
			if (!target.lookup.tracked) continue;
			const credentialTarget = targetKind(target.kind);
			resetCredential?.(credentialTarget, this.hadAuthRejection(projectId, credentialTarget));
			this.resetBackoff(projectId, credentialTarget, [target.lookup.origin]);
		}
		const budget = REFRESH_WAIT_MS - (this.now() - startedAt);
		if (budget <= 0 || targets.length === 0) return this.toResponse(projectId, targets);
		let latest: StatusTarget[] | null = targets;
		const deferred = new Set<string>();
		await waitAtMost(
			Promise.all(
				targets.map(async (target) => {
					if ((await this.schedule(projectId, target, true)) === "busy")
						deferred.add(flightKey(projectId, target));
				}),
			).then(async () => {
				latest = await this.observe(projectId, select);
			}),
			budget,
		);
		return latest ? this.toResponse(projectId, latest, undefined, deferred) : this.failedObservation();
	}

	private createTarget(
		projectId: string,
		settings: RuntimeProjectIntegrationSettings,
		link: LinkedTask,
	): StatusTarget {
		return link.kind === "pullRequest"
			? { ...link, lookup: this.deps.pullRequest(projectId, settings, link.link.url) }
			: { ...link, lookup: this.deps.jira(projectId, settings, link.link.url) };
	}

	private failedObservation(): RuntimeTaskIntegrationStatusResponse {
		return { pullRequests: [], jiraIssues: [], serverTime: this.now(), observationFailed: true };
	}

	private async observe(projectId: string, select: (link: LinkedTask) => boolean): Promise<StatusTarget[] | null> {
		if (this.closed || this.removedProjects.has(projectId)) return null;
		try {
			const cache = this.projectCache(projectId);
			const [settings] = await Promise.all([this.deps.settings.getSettings(projectId), cache.read]);
			return await this.deps.withBoard(projectId, (board) => {
				if (!this.isCurrent(projectId, cache)) return null;
				const links = boardLinks(board);
				this.reconcileLinks(projectId, cache, settings, links);
				return links.filter(select).map((link) => this.createTarget(projectId, settings, link));
			});
		} catch {
			log.debug("Status observation failed", { outcome: "error" });
			return null;
		}
	}

	private projectCache(projectId: string): ProjectCache {
		const existing = this.projects.get(projectId);
		if (existing) return existing;
		const entries = new Map<string, CachedIntegrationStatus>();
		const read = Promise.resolve()
			.then(async () => {
				for (const entry of (await this.deps.cache.load(projectId)).slice().reverse())
					entries.set(statusKey(entry), entry);
			})
			.catch(() => log.debug("Status cache load failed", { outcome: "error" }));
		const cache: ProjectCache = { read, entries, pendingHeads: new WeakMap(), dirty: false };
		this.projects.set(projectId, cache);
		return cache;
	}

	private isCurrent(projectId: string, cache: ProjectCache): boolean {
		return !this.closed && this.projects.get(projectId) === cache;
	}

	/** Revalidate under the board lock, including on the next poll if a batch read failed. */
	private reconcileLinks(
		projectId: string,
		cache: ProjectCache,
		settings: RuntimeProjectIntegrationSettings,
		links: LinkedTask[],
	): Map<string, LinkedTask> {
		const byTask = new Map(links.map((link) => [statusKey(link), link]));
		for (const [key, entry] of cache.entries) {
			const current = byTask.get(key);
			if (!current || current.link.linkId !== entry.linkId) {
				cache.entries.delete(key);
				this.markDirty(projectId, cache);
				continue;
			}
			const pending = cache.pendingHeads.get(entry);
			if (!pending || entry.kind !== "pullRequest") continue;
			if (!pending.signal.aborted && current.link.url === pending.url) {
				const rechecked = this.createTarget(projectId, settings, current).lookup;
				if (rechecked.tracked && rechecked.configurationId === entry.configurationId) {
					cache.entries.set(key, { ...entry, lastSuccess: pending.lastSuccess, lastAttempt: null });
				}
			}
			cache.pendingHeads.delete(entry);
			this.markDirty(projectId, cache);
		}
		return byTask;
	}

	private matchingEntry(projectId: string, target: StatusTarget): CachedIntegrationStatus | undefined {
		const cache = this.projects.get(projectId);
		if (!cache) return;
		const entry = cache.entries.get(statusKey(target));
		return target.lookup.tracked &&
			entry?.kind === target.kind &&
			!cache.pendingHeads.has(entry) &&
			entry.linkId === target.link.linkId &&
			entry.configurationId === target.lookup.configurationId
			? entry
			: undefined;
	}

	private toResponse(
		projectId: string,
		targets: StatusTarget[],
		interval = (_origin: string) => FRESH_MS,
		deferred?: ReadonlySet<string>,
	): RuntimeTaskIntegrationStatusResponse {
		const serverTime = this.now();
		const response: RuntimeTaskIntegrationStatusResponse = { pullRequests: [], jiraIssues: [], serverTime };
		for (const target of targets) {
			const entry = this.matchingEntry(projectId, target);
			const lastAttempt = this.credentialPause(projectId, target)?.attempt ?? entry?.lastAttempt ?? null;
			const freshMs = target.lookup.tracked ? interval(target.lookup.origin) : FRESH_MS;
			const stale =
				!entry?.lastSuccess ||
				serverTime - entry.lastSuccess.fetchedAt > 2 * freshMs ||
				lastAttempt?.outcome !== "ok" ||
				(target.lookup.tracked && this.deps.http.hasConnectivityFailure(target.lookup.origin));
			const locallyDeferred = deferred?.has(flightKey(projectId, target));
			const fields = {
				taskId: target.taskId,
				linkId: target.link.linkId,
				tracked: target.lookup.tracked,
				lastAttempt: locallyDeferred
					? { at: serverTime, outcome: "busy" as const, message: integrationOutcomeMessage("busy") }
					: lastAttempt,
				stale,
				refreshing: target.lookup.tracked && this.flights.has(flightKey(projectId, target)),
			};
			if (target.kind === "pullRequest") {
				response.pullRequests.push({
					...fields,
					lastSuccess: entry?.kind === "pullRequest" ? entry.lastSuccess : null,
				});
			} else {
				response.jiraIssues.push({ ...fields, lastSuccess: entry?.kind === "jira" ? entry.lastSuccess : null });
			}
		}
		return response;
	}

	private schedule(
		projectId: string,
		target: StatusTarget,
		force: boolean,
		freshMs = FRESH_MS,
	): Promise<"busy" | undefined> | undefined {
		const cache = this.projects.get(projectId);
		if (this.closed || !cache || !isTrackedTarget(target)) return;
		const key = flightKey(projectId, target);
		const existing = this.flights.get(key);
		if (existing) {
			if (force && !existing.force) {
				existing.force = true;
				this.requestPump();
			}
			return existing.done;
		}
		const { origin } = target.lookup;
		const now = this.now();
		const lastAttempt = this.matchingEntry(projectId, target)?.lastAttempt;
		const perLinkCooldown = lastAttempt && !isOriginFailure(lastAttempt.outcome) && now - lastAttempt.at < freshMs;
		if (this.deps.http.isDeferred(origin, !force)) return force ? Promise.resolve("busy") : undefined;
		if (!force && (perLinkCooldown || this.credentialPause(projectId, target))) return;
		if (this.queue.length >= QUEUE_LIMIT) return force ? Promise.resolve("busy") : undefined;
		let finish: RefreshJob["finish"] = () => {};
		const done = new Promise<"busy" | undefined>((resolve) => {
			finish = resolve;
		});
		const job: RefreshJob = {
			key,
			projectId,
			origin,
			force,
			lastChecked: lastAttempt?.at ?? -Infinity,
			controller: new AbortController(),
			done,
			finish,
			target,
			work: (signal, automatic) => this.refreshLink(projectId, cache, job.target, signal, automatic),
		};
		this.flights.set(key, job);
		this.queue.push(job);
		// A background refresh starts after the polling response has been assembled.
		this.requestPump();
		return done;
	}

	private requestPump(): void {
		if (this.pumpQueued || this.closed) return;
		this.pumpQueued = true;
		queueMicrotask(() => {
			this.pumpQueued = false;
			this.pump();
		});
	}

	private pump(): void {
		if (this.closed) return;
		// Queue order is shared by polls for all projects. Unobserved and oldest
		// links get the next origin slot regardless of which poll arrived first.
		this.queue.sort(compareJobs);
		let coldActive = 0;
		for (const [origin, count] of this.activeOrigins) {
			if (!this.deps.http.isKnownReachable(origin)) coldActive += count;
		}
		for (let i = 0; i < this.queue.length && this.active < GLOBAL_LIMIT; ) {
			const job = this.queue[i];
			const active = this.activeOrigins.get(job.origin) ?? 0;
			const known = this.deps.http.isKnownReachable(job.origin);
			if (
				this.deps.http.isDeferred(job.origin, !job.force) ||
				(!job.force && this.credentialPause(job.projectId, job.target))
			) {
				this.queue.splice(i, 1);
				this.finishJob(job, "busy");
			} else if (active >= (known ? ORIGIN_LIMIT : 1) || (!known && coldActive >= 2)) {
				i++;
			} else {
				this.queue.splice(i, 1);
				this.active++;
				if (!known) coldActive++;
				this.activeOrigins.set(job.origin, active + 1);
				void job
					.work(AbortSignal.any([this.signal, job.controller.signal]), !job.force)
					.catch(() => {
						log.debug("Status refresh failed", { outcome: "error" });
						return undefined;
					})
					.then((result) => {
						this.active--;
						const remaining = (this.activeOrigins.get(job.origin) ?? 1) - 1;
						if (remaining) this.activeOrigins.set(job.origin, remaining);
						else this.activeOrigins.delete(job.origin);
						this.finishJob(job, result);
						this.requestPump();
					});
			}
		}
	}

	private finishJob(job: RefreshJob, outcome?: "busy"): void {
		if (this.flights.get(job.key) === job) this.flights.delete(job.key);
		job.finish(outcome);
	}

	private async refreshLink(
		projectId: string,
		cache: ProjectCache,
		target: TrackedTarget,
		signal: AbortSignal,
		automatic: boolean,
	): Promise<"busy" | undefined> {
		if (!this.isCurrent(projectId, cache) || signal.aborted) return;
		const observation: Observation =
			target.kind === "pullRequest"
				? { kind: target.kind, result: await this.fetchSafely(target.lookup, signal, automatic) }
				: { kind: target.kind, result: await this.fetchSafely(target.lookup, signal, automatic) };
		if (signal.aborted || !this.isCurrent(projectId, cache)) return;
		const deferred = observation.result.outcome !== "ok" && observation.result.deferred;
		const at = this.now();
		if (deferred) {
			if (observation.kind !== "pullRequest" || !("observed" in observation.result)) return "busy";
			const prior = this.matchingEntry(projectId, target);
			const data = observation.result.observed;
			if (prior?.kind !== "pullRequest" || !prior.lastSuccess) return "busy";
			if (prior.lastSuccess.data.headCommitSha === data.headCommitSha) return "busy";
			// Quarantine only this snapshot. Never publish a new head until its link and configuration revalidate.
			cache.pendingHeads.set(prior, { url: target.link.url, signal, lastSuccess: { fetchedAt: at, data } });
			this.markDirty(projectId, cache);
		}
		await new Promise<void>((finish) => {
			let batch = this.resultBatches.get(projectId);
			if (!batch) {
				const pending: PendingObservation[] = [];
				const flush = setImmediate(() => {
					this.resultBatches.delete(projectId);
					void this.storeBatch(projectId, cache, pending)
						.catch(() => log.debug("Status batch failed", { outcome: "error" }))
						.finally(() => {
							for (const result of pending) result.finish();
						});
				});
				batch = { pending, flush };
				this.resultBatches.set(projectId, batch);
			}
			batch.pending.push({ target, observation, at, signal, finish });
		});
		return deferred ? "busy" : undefined;
	}

	private async fetchSafely<T>(
		lookup: Extract<IntegrationLookup<T>, { tracked: true }>,
		signal: AbortSignal,
		automatic: boolean,
	): Promise<IntegrationStatusResult<T>> {
		try {
			return await lookup.fetch(signal, automatic);
		} catch {
			return { outcome: "error" };
		}
	}

	private async storeBatch(projectId: string, cache: ProjectCache, pending: PendingObservation[]): Promise<void> {
		if (!this.isCurrent(projectId, cache) || pending.every((entry) => entry.signal.aborted)) return;
		const settings = await this.deps.settings.getSettings(projectId);
		if (!this.isCurrent(projectId, cache)) return;
		await this.deps.withBoard(projectId, (board) => {
			if (!this.isCurrent(projectId, cache)) return;
			const byTask = this.reconcileLinks(projectId, cache, settings, boardLinks(board));
			for (const { target, observation, at, signal } of pending) {
				if (signal.aborted || "observed" in observation.result) continue;
				const key = statusKey(target);
				const current = byTask.get(key);
				if (!current || current.link.linkId !== target.link.linkId || current.link.url !== target.link.url)
					continue;
				const rechecked = this.createTarget(projectId, settings, current).lookup;
				const { configurationId, credentialId } = target.lookup;
				if (!rechecked.tracked || rechecked.configurationId !== configurationId) continue;
				const { result } = observation;
				const outcome = result.outcome === "ok" ? (result.degraded ?? "ok") : result.outcome;
				this.noteCredentialOutcome(projectId, targetKind(target.kind), credentialId, result.outcome);
				if (outcome !== "ok") log.debug("Status refresh outcome", { outcome });
				const prior = this.matchingEntry(projectId, target);
				const fields = {
					taskId: current.taskId,
					linkId: current.link.linkId,
					configurationId,
					lastAttempt: { at, outcome: result.outcome, message: integrationOutcomeMessage(result.outcome) },
				};
				const entry: CachedIntegrationStatus =
					observation.kind === "pullRequest"
						? {
								...fields,
								kind: observation.kind,
								lastSuccess: lastSuccess(
									observation.result,
									at,
									prior?.kind === observation.kind ? prior.lastSuccess : null,
								),
							}
						: {
								...fields,
								kind: observation.kind,
								lastSuccess: lastSuccess(
									observation.result,
									at,
									prior?.kind === observation.kind ? prior.lastSuccess : null,
								),
							};
				cache.entries.delete(key);
				cache.entries.set(key, entry);
				if (cache.entries.size > MAX_INTEGRATION_CACHE_ENTRIES) {
					const oldest = cache.entries.keys().next().value;
					if (oldest !== undefined) cache.entries.delete(oldest);
				}
				this.markDirty(projectId, cache);
			}
		});
	}

	get signal(): AbortSignal {
		return this.shutdown.signal;
	}

	beginCredentialTest(
		projectId: string,
		target: RuntimeIntegrationTarget,
		credentialId: string,
	): (outcome: IntegrationFetchResult<unknown>["outcome"]) => void {
		if (this.closed || this.removedProjects.has(projectId)) return () => {};
		let tests = this.credentialTests.get(projectId);
		if (!tests) {
			tests = new Map();
			this.credentialTests.set(projectId, tests);
		}
		const request = Symbol();
		tests.set(target, request);
		return (outcome) => {
			const current = this.credentialTests.get(projectId);
			if (current?.get(target) !== request) return;
			current.delete(target);
			if (!current.size) this.credentialTests.delete(projectId);
			this.noteCredentialOutcome(projectId, target, credentialId, outcome);
		};
	}

	private noteCredentialOutcome(
		projectId: string,
		target: RuntimeIntegrationTarget,
		credentialId: string,
		outcome: IntegrationFetchResult<unknown>["outcome"],
	): void {
		if (
			this.closed ||
			this.removedProjects.has(projectId) ||
			(outcome !== "auth_missing" && outcome !== "auth_rejected" && outcome !== "credential_store_unavailable")
		)
			return;
		let pauses = this.credentialPauses.get(projectId);
		if (!pauses) {
			pauses = new Map();
			this.credentialPauses.set(projectId, pauses);
		}
		pauses.set(target, {
			credentialId,
			attempt: { at: this.now(), outcome, message: integrationOutcomeMessage(outcome) },
			until: outcome === "credential_store_unavailable" ? this.now() + CREDENTIAL_RETRY_MS : undefined,
		});
	}

	private credentialPause(projectId: string, target: StatusTarget): CredentialPause | undefined {
		const pause = this.credentialPauses.get(projectId)?.get(targetKind(target.kind));
		return target.lookup.tracked &&
			pause?.credentialId === target.lookup.credentialId &&
			(pause.until === undefined || pause.until > this.now())
			? pause
			: undefined;
	}

	hadAuthRejection(projectId: string, target: RuntimeIntegrationTarget): boolean {
		const pause = this.credentialPauses.get(projectId)?.get(target);
		if (pause) return pause.attempt.outcome === "auth_rejected";
		const cache = this.projects.get(projectId);
		return [...(cache?.entries.values() ?? [])].some(
			(entry) => targetKind(entry.kind) === target && entry.lastAttempt?.outcome === "auth_rejected",
		);
	}

	resetBackoff(
		projectId: string,
		target: RuntimeIntegrationTarget | undefined,
		origins: readonly string[],
		invalidate = false,
	): void {
		for (const origin of origins) this.deps.http.resetBackoff(origin);
		if (target) {
			this.credentialPauses.get(projectId)?.delete(target);
			this.credentialTests.get(projectId)?.delete(target);
		} else {
			this.credentialPauses.delete(projectId);
			this.credentialTests.delete(projectId);
		}
		const cache = this.projects.get(projectId);
		if (cache) {
			for (const entry of cache.entries.values()) {
				const attempt = entry.lastAttempt;
				if (
					attempt &&
					(!target || targetKind(entry.kind) === target) &&
					(invalidate ||
						attempt.outcome === "auth_missing" ||
						attempt.outcome === "auth_rejected" ||
						attempt.outcome === "credential_store_unavailable")
				) {
					// A deliberate retry or credential change should not be blocked by a per-link cooldown.
					entry.lastAttempt = null;
					this.markDirty(projectId, cache);
				}
			}
		}
		if (invalidate) {
			for (const job of this.flights.values()) {
				if (job.projectId === projectId && (!target || targetKind(job.target.kind) === target)) this.cancelJob(job);
			}
		}
	}

	private cancelJob(job: RefreshJob): void {
		job.controller.abort();
		const index = this.queue.indexOf(job);
		if (index >= 0) this.queue.splice(index, 1);
		this.finishJob(job);
	}

	private dropBatch(projectId: string): void {
		const batch = this.resultBatches.get(projectId);
		if (!batch) return;
		this.resultBatches.delete(projectId);
		clearImmediate(batch.flush);
		for (const result of batch.pending) result.finish();
	}

	private markDirty(projectId: string, cache: ProjectCache): void {
		cache.dirty = true;
		if (cache.timer || !this.isCurrent(projectId, cache)) return;
		cache.timer = setTimeout(() => {
			cache.timer = undefined;
			void this.flush(projectId, cache);
		}, CACHE_FLUSH_MS);
		cache.timer.unref();
	}

	private async flush(projectId: string, cache: ProjectCache): Promise<void> {
		await cache.write;
		if (!cache.dirty || this.projects.get(projectId) !== cache) return;
		cache.dirty = false;
		const newestFirst = [...cache.entries.values()].filter((entry) => !cache.pendingHeads.has(entry)).reverse();
		cache.write = this.deps.cache
			.save(projectId, newestFirst)
			.catch(() => log.debug("Status cache flush failed", { outcome: "error" }));
		await cache.write;
	}

	async forgetProject(projectId: string): Promise<void> {
		this.removedProjects.add(projectId);
		const cache = this.projects.get(projectId);
		this.projects.delete(projectId);
		this.credentialPauses.delete(projectId);
		this.credentialTests.delete(projectId);
		this.dropBatch(projectId);
		clearTimeout(cache?.timer);
		for (const job of this.flights.values()) {
			if (job.projectId === projectId) this.cancelJob(job);
		}
		await cache?.write;
		await this.deps.cache
			.remove(projectId)
			.catch(() => log.debug("Status cache removal failed", { outcome: "error" }));
	}

	dispose(persist = true): Promise<void> {
		if (this.disposal) return this.disposal;
		this.closed = true;
		this.shutdown.abort();
		for (const projectId of this.resultBatches.keys()) this.dropBatch(projectId);
		this.credentialPauses.clear();
		this.credentialTests.clear();
		this.queue.length = 0;
		for (const job of this.flights.values()) {
			job.controller.abort();
			this.finishJob(job);
		}
		for (const cache of this.projects.values()) clearTimeout(cache.timer);
		this.disposal = waitAtMost(
			Promise.all(
				[...this.projects].map(([projectId, cache]) => (persist ? this.flush(projectId, cache) : cache.write)),
			),
			SHUTDOWN_FLUSH_MS,
		).finally(() => this.projects.clear());
		return this.disposal;
	}
}
