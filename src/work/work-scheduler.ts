import {
	type WorkProfileSettings,
	type WorkSourceHealth,
	type WorkSourceKind,
	workSourceKindSchema,
} from "../core/api/work.js";
import type { WorkSourceConnector, WorkSourceFailure } from "./types.js";

const MINUTE = 60_000;
const VISIBILITY_TTL = 90_000;
export const WORK_SOURCES = workSourceKindSchema.options;

export function inQuietHours(profile: WorkProfileSettings, now: number): boolean {
	const quiet = profile.schedule.quietHours;
	if (!quiet) return false;
	const date = new Date(now);
	const local = date.getHours() * 60 + date.getMinutes();
	const minutes = (time: string) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3));
	const start = minutes(quiet.start);
	const end = minutes(quiet.end);
	const today = date.getDay();
	if (end >= start) return quiet.days.includes(today) && local >= start && local <= end;
	return (quiet.days.includes(today) && local >= start) || (quiet.days.includes((today + 6) % 7) && local <= end);
}

export function unconfiguredHealth(source: WorkSourceKind): WorkSourceHealth {
	return {
		source,
		status: "not_configured",
		lastSuccessAt: null,
		lastAttemptAt: null,
		nextCheckAt: null,
		message: null,
	};
}

function intervalFor(profile: WorkProfileSettings, source: WorkSourceKind, visible: boolean) {
	const { schedule } = profile;
	const minutes = {
		slack: schedule.slackMinutes,
		jira: schedule.jiraMinutes,
		pull_request: schedule.pullRequestMinutes,
		jenkins: schedule.jenkinsMinutes,
		pagerduty: schedule.pagerdutyMinutes,
		datadog: schedule.datadogMinutes,
		outlook: schedule.outlookMinutes,
	} satisfies Record<WorkSourceKind, number>;
	return minutes[source] * MINUTE * (visible ? 1 : schedule.backgroundSlowdown);
}

interface CheckSlot {
	lastAttempt: number | null;
	failures: number;
	retryAt: number;
	blocked: boolean;
	active?: { controller: AbortController; done: Promise<void> };
}

interface SchedulerDependencies {
	connectors: ReadonlyMap<WorkSourceKind, WorkSourceConnector>;
	now: () => number;
	profiles: () => Promise<WorkProfileSettings[]>;
	persistedHealth: (profileId: string) => Promise<Partial<Record<WorkSourceKind, WorkSourceHealth>>>;
	check: (
		profile: WorkProfileSettings,
		connector: WorkSourceConnector,
		signal: AbortSignal,
	) => Promise<WorkSourceFailure | null>;
	idle: (profiles: readonly WorkProfileSettings[]) => void;
}

/** One in-flight check per source/profile. The service owns results; the scheduler owns only admission and timing. */
export class WorkScheduler {
	private enabled = false;
	private visibleUntil = 0;
	private timer: ReturnType<typeof setTimeout> | null = null;
	private tick: Promise<void> | null = null;
	private readonly slots = new Map<string, Map<WorkSourceKind, CheckSlot>>();
	private readonly hydration = new Map<
		string,
		{ promise: Promise<Map<WorkSourceKind, CheckSlot>>; reset: Set<WorkSourceKind> }
	>();

	constructor(private readonly deps: SchedulerDependencies) {}

	private visible() {
		return this.visibleUntil > this.deps.now();
	}

	/** Visibility is a lease: a closed renderer need not deliver a final mutation. */
	reportVisibility(visible: boolean) {
		this.visibleUntil = visible ? this.deps.now() + VISIBILITY_TTL : 0;
		this.wake();
	}

	setEnabled(enabled: boolean) {
		if (this.enabled === enabled) return;
		this.enabled = enabled;
		if (enabled) this.wake();
		else {
			if (this.timer) clearTimeout(this.timer);
			this.timer = null;
			for (const id of this.slots.keys()) this.abortProfile(id);
		}
	}

	wake() {
		if (!this.enabled) return;
		if (this.timer) clearTimeout(this.timer);
		this.arm(0);
	}

	private arm(delay: number) {
		this.timer = setTimeout(() => {
			this.timer = null;
			if (!this.enabled || this.tick) return;
			this.tick = this.checkDue()
				.catch(() => {})
				.finally(() => {
					this.tick = null;
					if (this.enabled && !this.timer) this.arm(15_000);
				});
		}, delay);
		this.timer.unref();
	}

	private async checkDue() {
		const profiles = await this.deps.profiles();
		for (const profile of profiles) {
			if (!this.enabled) return;
			if (profile.paused || inQuietHours(profile, this.deps.now())) continue;
			await this.runProfile(profile, undefined, false).catch(() => {});
		}
		if (this.enabled) this.deps.idle(profiles);
	}

	private async slotsFor(profileId: string) {
		const current = this.slots.get(profileId);
		if (current) return current;
		const pending = this.hydration.get(profileId);
		if (pending) return pending.promise;
		const reset = new Set<WorkSourceKind>();
		const promise = this.deps
			.persistedHealth(profileId)
			.then((health) => {
				const slots = new Map<WorkSourceKind, CheckSlot>();
				if (this.hydration.get(profileId)?.reset !== reset) return slots;
				for (const source of WORK_SOURCES) {
					const previous = reset.has(source) ? undefined : health[source];
					slots.set(source, {
						lastAttempt: previous?.lastAttemptAt ?? null,
						retryAt: previous?.nextCheckAt ?? 0,
						failures: 0,
						blocked: previous?.status === "auth_required",
					});
				}
				this.slots.set(profileId, slots);
				return slots;
			})
			.finally(() => {
				if (this.hydration.get(profileId)?.reset === reset) this.hydration.delete(profileId);
			});
		this.hydration.set(profileId, { promise, reset });
		return promise;
	}

	async runProfile(profile: WorkProfileSettings, source: WorkSourceKind | undefined, manual: boolean) {
		const slots = await this.slotsFor(profile.id);
		if (manual)
			await Promise.all(
				[...slots].flatMap(([kind, slot]) =>
					(!source || source === kind) && slot.active?.controller.signal.aborted ? [slot.active.done] : [],
				),
			);
		if (!this.enabled || profile.paused) return;
		const now = this.deps.now();
		const pending: Promise<void>[] = [];
		for (const [kind, slot] of slots) {
			if (source && kind !== source) continue;
			const connector = this.deps.connectors.get(kind);
			if (!connector?.isConfigured(profile) || slot.blocked || now < slot.retryAt) continue;
			if (slot.active) {
				if (manual) pending.push(slot.active.done);
				continue;
			}
			if (
				!manual &&
				slot.lastAttempt !== null &&
				now < slot.lastAttempt + intervalFor(profile, kind, this.visible())
			)
				continue;
			const controller = new AbortController();
			const done = this.deps
				.check(profile, connector, controller.signal)
				.catch((): WorkSourceFailure => ({ kind: "error", message: "Work could not check this source." }))
				.then((failure) => {
					if (controller.signal.aborted) return;
					slot.lastAttempt = now;
					slot.blocked = failure?.kind === "auth_required";
					slot.failures = failure ? slot.failures + 1 : 0;
					const classifiedDelay = failure?.kind === "rate_limited" ? (failure.retryAfterMs ?? MINUTE) : 0;
					const backoff = Math.min(30 * MINUTE, 30_000 * 2 ** Math.min(slot.failures - 1, 6));
					slot.retryAt = failure ? this.deps.now() + Math.max(classifiedDelay, backoff) : 0;
				})
				.finally(() => {
					slot.active = undefined;
				});
			slot.active = { controller, done };
			if (manual) pending.push(done);
		}
		await Promise.all(pending);
	}

	projection(profile: WorkProfileSettings, base: WorkSourceHealth): WorkSourceHealth {
		const connector = this.deps.connectors.get(base.source);
		if (!connector?.isConfigured(profile)) return unconfiguredHealth(base.source);
		if (!this.enabled || profile.paused) return { ...base, status: "paused", nextCheckAt: null };
		const slot = this.slots.get(profile.id)?.get(base.source);
		if (slot?.active && !slot.active.controller.signal.aborted)
			return { ...base, status: "checking", nextCheckAt: null };
		if (slot?.blocked || (!slot && base.status === "auth_required"))
			return { ...base, status: "auth_required", nextCheckAt: null };
		const lastAttempt = slot?.lastAttempt ?? base.lastAttemptAt;
		const nextCheckAt = Math.max(
			this.deps.now(),
			slot?.retryAt ?? base.nextCheckAt ?? 0,
			(lastAttempt ?? 0) + intervalFor(profile, base.source, this.visible()),
		);
		return { ...base, status: base.status === "not_configured" ? "stale" : base.status, nextCheckAt };
	}

	abortProfile(id: string, source?: WorkSourceKind) {
		for (const [kind, slot] of this.slots.get(id) ?? []) {
			if (!source || source === kind) slot.active?.controller.abort();
		}
	}

	resetCredential(id: string, source: WorkSourceKind) {
		this.abortProfile(id, source);
		this.hydration.get(id)?.reset.add(source);
		const slot = this.slots.get(id)?.get(source);
		if (slot) {
			slot.blocked = false;
			slot.lastAttempt = null;
			slot.retryAt = 0;
			slot.failures = 0;
		}
		this.wake();
	}

	async forgetProfile(id: string) {
		this.abortProfile(id);
		this.hydration.delete(id);
		await Promise.all([...(this.slots.get(id)?.values() ?? [])].map((slot) => slot.active?.done));
		this.slots.delete(id);
	}

	async close() {
		this.setEnabled(false);
		await this.tick;
		await Promise.all([...this.slots.keys()].map((id) => this.forgetProfile(id)));
	}
}
