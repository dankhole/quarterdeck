import { createHash, randomUUID } from "node:crypto";
import {
	type WorkItem,
	type WorkProfileSettings,
	type WorkSuggestion,
	type WorkSuggestionFeature,
	workCostSummarySchema,
	workSuggestionFeatureSchema,
	workSuggestionOutputSchema,
} from "../core/api/work.js";
import { meetingContext, usesSuppliedMeetingItems } from "./suggestions/meeting-context.js";
import type {
	WorkReviewContextProvider,
	WorkSuggestionContext,
	WorkSuggestionRunner,
	WorkSuggestionRunResult,
} from "./types.js";
import { WorkError } from "./work-errors.js";
import { inactive, setItemState, suggestionVersion, type WorkObservationChange, waitingRecord } from "./work-items.js";
import { type PublishWorkNotification, recordWorkNotification } from "./work-notifications.js";
import { inQuietHours } from "./work-scheduler.js";
import type { WorkProfileFiles, WorkStore } from "./work-store.js";
import { trackedRepository, workTaskProject } from "./work-task-draft.js";

const RUN_TIMEOUT_MS = 120_000;
export const activeSuggestion = (suggestion: WorkSuggestion) =>
	suggestion.status === "queued" || suggestion.status === "running";
function today(now: number) {
	const date = new Date(now);
	return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

const UNCONFIRMED_CLEANUP = "AI run cleanup unconfirmed. Quarterdeck is still checking that its processes stopped.";
const COST_NOTE = "Providers that do not report a price count toward the automatic run limit only.";

function pricedProvider(agent: WorkSuggestion["agent"], data: WorkProfileFiles) {
	// Claude reports a total; other providers are only priced here after a report
	// from that provider establishes that the installed path actually reports cost.
	return (
		agent.agentId === "claude" ||
		data.suggestions.some((entry) => entry.agent.agentId === agent.agentId && entry.costUsd !== null)
	);
}

export function costFor(data: WorkProfileFiles, profile: WorkProfileSettings, now: number, reservedUsd = 0) {
	const day = today(now);
	const cost =
		data.costs.find((entry) => entry.day === day) ??
		workCostSummarySchema.parse({
			day,
			automaticRuns: 0,
			totalRuns: 0,
			estimatedUsd: 0,
			byFeature: Object.fromEntries(workSuggestionFeatureSchema.options.map((feature) => [feature, 0])),
			automaticStoppedReason: null,
		});
	cost.automaticStoppedReason =
		cost.automaticRuns >= profile.limits.dailyAutomaticRuns
			? "The daily automatic run limit was reached."
			: profile.limits.dailyCostCapUsd !== null && cost.estimatedUsd >= profile.limits.dailyCostCapUsd
				? "The daily AI cost cap was reached for priced automatic runs."
				: null;
	return { ...cost, reservedUsd, costNote: COST_NOTE };
}

export function cancelSuggestionRecord(suggestion: WorkSuggestion, now: number, reason: string) {
	if (!activeSuggestion(suggestion)) return;
	suggestion.status = "cancelled";
	suggestion.completedAt = now;
	suggestion.error = reason;
}

function newRun(
	profile: WorkProfileSettings,
	item: WorkItem | null,
	feature: WorkSuggestionFeature,
	trigger: WorkSuggestion["trigger"],
	now: number,
	question: string | null,
): WorkSuggestion {
	return {
		id: randomUUID(),
		profileId: profile.id,
		itemId: item?.id ?? null,
		feature,
		status: "queued",
		trigger,
		basedOnVersion: item ? suggestionVersion(item, feature) : "",
		agent: profile.ai.features[feature].agent ?? profile.ai.defaultAgent,
		createdAt: now,
		startedAt: null,
		completedAt: null,
		costUsd: null,
		error: null,
		output: null,
		question,
	};
}

/** A manual suggestion is still available, but an excluded or unverified review is not an automation trigger. */
function suppressAutomaticReviewWork(profile: WorkProfileSettings, item: WorkItem) {
	const { facet } = item;
	if (facet.source !== "pull_request") return false;
	return (
		facet.queues.includes("excluded") ||
		!trackedRepository(item, profile) ||
		(facet.queues.includes("needs_verification") &&
			profile.watch.pullRequests.reviewPolicies?.some(({ hostId }) => hostId === facet.hostId) === true)
	);
}

function canAutoReview(
	profile: WorkProfileSettings,
	item: WorkItem,
	previous: WorkItem | null,
	data: WorkProfileFiles,
) {
	const pr = item.facet;
	if (pr.source !== "pull_request" || !trackedRepository(item, profile)?.autoReview || pr.state !== "open")
		return false;
	const rules = profile.watch.pullRequests;
	const host = profile.connections.gitHosts.find((entry) => entry.id === pr.hostId);
	const policy = rules.reviewPolicies?.find(({ hostId }) => hostId === pr.hostId);
	if (policy && !pr.queues.includes("needs_my_review")) return false;
	if (pr.draft && !rules.includeDrafts) return false;
	if (rules.skipOwnForReview && host?.username.toLowerCase() === pr.author.toLowerCase()) return false;
	if (
		rules.autoReviewAuthors.length &&
		!rules.autoReviewAuthors.some((name) => name.toLowerCase() === pr.author.toLowerCase())
	)
		return false;
	if (
		rules.autoReviewMaxChangedLines !== null &&
		pr.changedLines !== null &&
		pr.changedLines > rules.autoReviewMaxChangedLines
	)
		return false;
	const old = previous?.facet.source === "pull_request" ? previous.facet : null;
	// A claim rechecks the current filters above, not the trigger or its own queued review.
	if (!old) return true;
	const published = old.draft && !pr.draft;
	if (published && !policy) return true;
	const newlyEligible = !!policy && (published || !old.queues.includes("needs_my_review"));
	return (
		(pr.headCommit !== old.headCommit || newlyEligible) &&
		(profile.ai.rerunReviewOnNewCommit ||
			!data.suggestions.some(
				(entry) =>
					entry.itemId === item.id &&
					entry.feature === "pr_review" &&
					(entry.status === "succeeded" || activeSuggestion(entry)),
			))
	);
}

interface SuggestionJobDeps {
	store: WorkStore;
	runner: WorkSuggestionRunner;
	review: WorkReviewContextProvider;
	now: () => number;
	allowed: (profileId: string) => boolean;
	mayPersist: () => boolean;
	resolveProjectPath: (id: string) => Promise<string | null>;
	publishNotification?: PublishWorkNotification;
}

export class WorkSuggestionJobs {
	private readonly active = new Map<
		string,
		{
			id: string;
			profileId: string;
			controller: AbortController;
			done: Promise<void>;
			costDay: string;
			reservedUsd: number;
		}
	>();
	private readonly pumping = new Map<string, Promise<void>>();
	private claimTail: Promise<void> = Promise.resolve();
	private readonly cleanupPending = new Map<string, string>();

	reservedUsd(profileId: string, day: string) {
		return [...this.active.values()]
			.filter((job) => job.profileId === profileId && job.costDay === day)
			.reduce((sum, job) => sum + job.reservedUsd, 0);
	}

	hasUnconfirmedCleanup(profileId: string) {
		return [...this.cleanupPending.values()].includes(profileId);
	}

	costSummary(data: WorkProfileFiles, profile: WorkProfileSettings, now: number) {
		return costFor(data, profile, now, this.reservedUsd(profile.id, today(now)));
	}

	private retryCleanup(suggestion: WorkSuggestion, retry: () => Promise<boolean>, release?: () => void) {
		this.cleanupPending.set(suggestion.id, suggestion.profileId);
		let delay = 1_000;
		const schedule = () => {
			const timer = setTimeout(() => {
				void Promise.resolve()
					.then(retry)
					.catch(() => false)
					.then((stopped) => {
						if (!stopped) {
							delay = Math.min(60_000, delay * 2);
							schedule();
							return;
						}
						release?.();
						this.cleanupPending.delete(suggestion.id);
						this.active.delete(suggestion.id);
						this.kick(suggestion.profileId);
					});
			}, delay);
			timer.unref();
		};
		schedule();
	}
	constructor(private readonly deps: SuggestionJobDeps) {}

	private async agentAvailable(profile: WorkProfileSettings, feature: WorkSuggestionFeature) {
		const agent = profile.ai.features[feature].agent ?? profile.ai.defaultAgent;
		if ((agent.agentId === "pi" || agent.agentId === "codex") && this.deps.runner.checkAvailability)
			return this.deps.runner.checkAvailability(agent).catch(() => false);
		return this.deps.runner.isAvailable(agent);
	}

	async prepareAutomaticAgents(
		profile: WorkProfileSettings,
		features: readonly WorkSuggestionFeature[] = workSuggestionFeatureSchema.options,
	) {
		await Promise.all(
			(["codex", "pi"] as const).map(async (agentId) => {
				const candidate = features.find(
					(feature) =>
						profile.ai.features[feature].mode === "automatic" &&
						(profile.ai.features[feature].agent ?? profile.ai.defaultAgent).agentId === agentId,
				);
				if (candidate) await this.agentAvailable(profile, candidate);
			}),
		);
	}

	async assertAvailable(profile: WorkProfileSettings, feature: WorkSuggestionFeature) {
		const config = profile.ai.features[feature];
		if (config.mode === "off")
			throw new WorkError("PRECONDITION_FAILED", "Enable this AI feature in the Work profile first.");
		if (!(await this.agentAvailable(profile, feature))) {
			throw new WorkError(
				"PRECONDITION_FAILED",
				this.deps.runner.unavailableReason?.(config.agent ?? profile.ai.defaultAgent) ??
					"The selected agent is unavailable for Work suggestions.",
			);
		}
	}

	onObservations(data: WorkProfileFiles, profile: WorkProfileSettings, changes: WorkObservationChange[]) {
		if (!this.deps.allowed(profile.id) || profile.paused) return;
		for (const { item, previous } of changes) {
			if (item.sourceClosed || inactive(item.state) || suppressAutomaticReviewWork(profile, item)) continue;
			const features: WorkSuggestionFeature[] = [];
			if (item.kind === "meeting") {
				if (item.state === "needs_you") this.queueAutomatic(data, profile, item, "meeting_prep");
				continue;
			}
			if (!previous) features.push("triage", "summary", "suggested_task");
			if (
				item.state === "needs_you" &&
				(item.source === "slack" || (item.facet.source === "pull_request" && item.facet.threadsAwaitingYou > 0))
			)
				features.push("reply_draft");
			if (item.messages.some((message) => message.fromMe)) features.push("waiting_detection");
			if (canAutoReview(profile, item, previous, data)) features.push("pr_review");
			for (const feature of features) this.queueAutomatic(data, profile, item, feature);
		}
	}

	private queueAutomatic(
		data: WorkProfileFiles,
		profile: WorkProfileSettings,
		item: WorkItem | null,
		feature: WorkSuggestionFeature,
	) {
		const config = profile.ai.features[feature];
		if (config.mode !== "automatic") return;
		const now = this.deps.now();
		if (
			data.suggestions.some(
				(entry) =>
					entry.itemId === (item?.id ?? null) &&
					entry.feature === feature &&
					(entry.trigger === "automatic" || activeSuggestion(entry)) &&
					(item
						? entry.basedOnVersion === suggestionVersion(item, feature)
						: today(entry.createdAt) === today(now)),
			)
		)
			return;
		const cost = costFor(data, profile, now);
		const suggestion = newRun(profile, item, feature, "automatic", now, null);
		if (
			cost.automaticRuns >= profile.limits.dailyAutomaticRuns ||
			(pricedProvider(suggestion.agent, data) && cost.automaticStoppedReason)
		)
			return;
		if (!this.deps.runner.isAvailable(suggestion.agent)) {
			suggestion.status = "failed";
			suggestion.completedAt = now;
			suggestion.error = (
				this.deps.runner.unavailableReason?.(suggestion.agent) ??
				"The selected agent is unavailable for Work suggestions."
			).slice(0, 2000);
		}
		data.suggestions.push(suggestion);
	}

	queueDaily(data: WorkProfileFiles, profile: WorkProfileSettings) {
		if (
			!profile.paused &&
			this.deps.allowed(profile.id) &&
			!inQuietHours(profile, this.deps.now()) &&
			data.items.records.length
		)
			this.queueAutomatic(data, profile, null, "daily_summary");
	}

	request(
		data: WorkProfileFiles,
		profile: WorkProfileSettings,
		item: WorkItem | null,
		feature: WorkSuggestionFeature,
		question: string | null,
	) {
		const config = profile.ai.features[feature];
		if (config.mode === "off")
			throw new WorkError("PRECONDITION_FAILED", "Enable this AI feature in the Work profile first.");
		if (
			(item === null) !== (feature === "daily_summary") ||
			(feature === "pr_review" && item?.facet.source !== "pull_request") ||
			(feature === "meeting_prep" && (item?.facet.source !== "outlook" || item.facet.entity !== "event")) ||
			(feature === "follow_up" && !question?.trim())
		) {
			throw new WorkError("BAD_REQUEST", "Choose an item and input that match this suggestion feature.");
		}
		const agent = config.agent ?? profile.ai.defaultAgent;
		if (!this.deps.runner.isAvailable(agent))
			throw new WorkError(
				"PRECONDITION_FAILED",
				this.deps.runner.unavailableReason?.(agent) ?? "The selected agent is unavailable for Work suggestions.",
			);
		const duplicate = data.suggestions.find(
			(entry) =>
				activeSuggestion(entry) &&
				entry.itemId === (item?.id ?? null) &&
				entry.feature === feature &&
				entry.basedOnVersion === (item ? suggestionVersion(item, feature) : "") &&
				entry.question === question,
		);
		if (duplicate) return duplicate;
		const suggestion = newRun(profile, item, feature, "user", this.deps.now(), question);
		data.suggestions.push(suggestion);
		return suggestion;
	}

	abort(id: string) {
		this.active.get(id)?.controller.abort();
	}

	abortProfile(profileId?: string) {
		for (const [id, job] of this.active) {
			if (profileId && profileId !== job.profileId) continue;
			this.abort(id);
		}
	}

	async drain(profileId?: string) {
		await Promise.all([...this.pumping].filter(([id]) => !profileId || profileId === id).map(([, job]) => job));
		await Promise.all(
			[...this.active.values()].filter((job) => !profileId || profileId === job.profileId).map((job) => job.done),
		);
		if ([...this.cleanupPending.values()].some((id) => !profileId || id === profileId))
			throw new WorkError("PRECONDITION_FAILED", UNCONFIRMED_CLEANUP);
	}

	kick(profileId: string) {
		if (!this.deps.allowed(profileId) || this.pumping.has(profileId)) return;
		const claim = this.claimTail.then(async () => {
			if (await this.deps.store.hasQueuedSuggestions(profileId)) await this.pump(profileId);
		});
		this.claimTail = claim.catch(() => {});
		const job = claim.catch(() => {}).finally(() => this.pumping.delete(profileId));
		this.pumping.set(profileId, job);
	}

	private async pump(profileId: string) {
		let run:
			| { skip: true }
			| {
					suggestion: WorkSuggestion;
					item: WorkItem | null;
					profile: WorkProfileSettings;
					previousNotes: string[];
					digest: string | null;
					relatedItems?: WorkSuggestionContext["relatedItems"];
					costDay: string;
					reservedUsd: number;
			  }
			| null
			| undefined;
		do {
			run = await this.deps.store.update(profileId, (data, profile) => {
				if (!this.deps.allowed(profileId) || profile.paused) return null;
				if (
					this.active.size >= 3 ||
					[...this.active.values()].filter((job) => job.profileId === profileId).length >=
						profile.limits.maxConcurrentRuns
				)
					return null;
				const now = this.deps.now();
				const quiet = inQuietHours(profile, now);
				const cost = costFor(data, profile, now);
				const reserved = this.reservedUsd(profileId, cost.day);
				const queued = data.suggestions.filter((entry) => entry.status === "queued");
				const suggestion =
					queued.find((entry) => entry.trigger === "user") ??
					(!quiet
						? queued.find(
								(entry) =>
									reserved === 0 || cost.automaticStoppedReason !== null || !pricedProvider(entry.agent, data),
							)
						: undefined);
				if (!suggestion) return null;
				const record = data.items.records.find((record) => record.item.id === suggestion.itemId);
				const item = record?.item ?? null;
				const feature = profile.ai.features[suggestion.feature];
				const automaticBlocked =
					suggestion.trigger === "automatic" &&
					(feature.mode !== "automatic" ||
						record?.reviewPending ||
						(item && suppressAutomaticReviewWork(profile, item)) ||
						(suggestion.feature === "pr_review" && (!item || !canAutoReview(profile, item, null, data))));
				if (
					feature.mode === "off" ||
					automaticBlocked ||
					(suggestion.itemId &&
						(!item ||
							suggestionVersion(item, suggestion.feature) !== suggestion.basedOnVersion ||
							item.sourceClosed))
				) {
					cancelSuggestionRecord(
						suggestion,
						now,
						"The source or suggestion settings changed before the run started.",
					);
					return { skip: true } as const;
				}
				const isPriced = pricedProvider(suggestion.agent, data);
				if (
					suggestion.trigger === "automatic" &&
					(cost.automaticRuns >= profile.limits.dailyAutomaticRuns || (isPriced && cost.automaticStoppedReason))
				) {
					suggestion.status = "skipped_limit";
					suggestion.completedAt = now;
					suggestion.error = cost.automaticStoppedReason;
					return { skip: true } as const;
				}
				cost.totalRuns++;
				if (suggestion.trigger === "automatic") cost.automaticRuns++;
				// In the absence of a hard provider quote, hold all remaining dollars for
				// one priced automatic run. No second priced run can oversubscribe them.
				const reservedUsd =
					suggestion.trigger === "automatic" && isPriced && profile.limits.dailyCostCapUsd !== null
						? Math.max(0, profile.limits.dailyCostCapUsd - cost.estimatedUsd)
						: 0;
				const existingCost = data.costs.findIndex((entry) => entry.day === cost.day);
				if (existingCost < 0) data.costs.push(cost);
				else data.costs[existingCost] = cost;
				suggestion.startedAt = now;
				suggestion.status = "running";
				const previousNotes = data.suggestions
					.filter((entry) => entry.itemId === suggestion.itemId && entry.output)
					.slice(-8)
					.map((entry) => JSON.stringify(entry.output).slice(0, 4000));
				const digest =
					suggestion.feature === "daily_summary"
						? data.items.records
								.filter(
									({ item, reviewPending }) =>
										!reviewPending && !inactive(item.state) && !suppressAutomaticReviewWork(profile, item),
								)
								.sort((a, b) => b.item.updatedAt - a.item.updatedAt)
								.slice(0, 100)
								.map(({ item }) => `[${item.state}] ${item.title.slice(0, 240)} — ${item.reason.slice(0, 240)}`)
								.join("\n")
						: null;
				const meeting =
					suggestion.feature === "meeting_prep" && item
						? data.items.records.find((record) => record.item.id === item.id)
						: undefined;
				const relatedItems = meeting
					? meetingContext(meeting, data.items.records, profile.connections.outlook?.account ?? "")
					: undefined;
				return { suggestion, item, profile, previousNotes, digest, relatedItems, costDay: cost.day, reservedUsd };
			});
			if (run && !("skip" in run)) {
				const { suggestion, item, profile, previousNotes, digest, relatedItems, costDay, reservedUsd } = run;
				const controller = new AbortController();
				if (!this.deps.allowed(profileId)) controller.abort();
				const done = this.execute(
					suggestion,
					item,
					profile,
					{ diff: null, reviewWorktreePath: null, previousNotes, digest, relatedItems },
					controller.signal,
				)
					.catch(() => {})
					.finally(() => {
						if (!this.cleanupPending.has(suggestion.id)) {
							this.active.delete(suggestion.id);
							this.kick(profileId);
						}
					});
				this.active.set(suggestion.id, { id: suggestion.id, profileId, controller, done, costDay, reservedUsd });
			}
		} while (run);
	}

	private async execute(
		suggestion: WorkSuggestion,
		item: WorkItem | null,
		profile: WorkProfileSettings,
		context: WorkSuggestionContext,
		abort: AbortSignal,
	) {
		const signal = AbortSignal.any([abort, AbortSignal.timeout(RUN_TIMEOUT_MS)]);
		let result: WorkSuggestionRunResult;
		let release: (() => void) | undefined;
		try {
			signal.throwIfAborted();
			let reviewError: string | null = null;
			if (item && suggestion.feature === "pr_review") {
				const diff = await this.deps.review.diffFor(profile, item, signal);
				if (diff.ok) context.diff = diff.diff;
				else reviewError = diff.error;
				if (
					!reviewError &&
					profile.ai.prReviewMode === "review_worktree" &&
					suggestion.agent.agentId === "claude"
				) {
					const review = await this.deps.review.ensureReviewWorktree(profile, item, signal);
					if (review.ok) {
						context.reviewWorktreePath = review.path;
						release = review.release;
					} else reviewError = review.error;
				}
			}
			signal.throwIfAborted();
			result = reviewError
				? { ok: false, error: reviewError, costUsd: null }
				: await this.deps.runner.run({
						feature: suggestion.feature,
						item,
						profile,
						agent: suggestion.agent,
						question: suggestion.question,
						promptNotes: profile.ai.features[suggestion.feature].promptNotes,
						context,
						signal,
						timeoutMs: RUN_TIMEOUT_MS,
					});
		} catch {
			result = {
				ok: false,
				error: signal.aborted
					? "The suggestion stopped before it completed."
					: "The suggestion could not be prepared. Try again.",
				costUsd: null,
			};
		}
		const retry = result.ok ? undefined : result.retryUnconfirmedCleanup;
		if (retry) this.retryCleanup(suggestion, retry, release);
		else release?.();
		const parsed = result.ok ? workSuggestionOutputSchema.safeParse(result.output) : null;
		if (item && parsed?.success && parsed.data.feature === "suggested_task" && parsed.data.projectId) {
			const routed = workTaskProject(item, profile, null);
			if (
				(routed && routed !== parsed.data.projectId) ||
				!(await this.deps.resolveProjectPath(parsed.data.projectId).catch(() => null))
			)
				parsed.data.projectId = null;
		}
		if (!this.deps.mayPersist()) return;
		const notification = await this.deps.store.update(profile.id, (data, currentProfile) => {
			const now = this.deps.now();
			const cost =
				result.costUsd !== null && Number.isFinite(result.costUsd) && result.costUsd >= 0 ? result.costUsd : null;
			const stored = data.suggestions.find((entry) => entry.id === suggestion.id);
			if (!stored) return;
			stored.costUsd = cost;
			const ledger = data.costs.find((entry) => entry.day === today(suggestion.startedAt ?? now));
			if (ledger && cost !== null) {
				ledger.estimatedUsd += cost;
				ledger.byFeature[suggestion.feature] += cost;
			} else if (ledger && !abort.aborted) {
				ledger.unknownCostRuns = (ledger.unknownCostRuns ?? 0) + 1;
			}
			if (retry) {
				stored.status = abort.aborted || stored.status === "cancelled" ? "cancelled" : "failed";
				stored.completedAt = now;
				stored.error = UNCONFIRMED_CLEANUP;
				return;
			}
			if (stored.status !== "running") return;
			stored.completedAt = now;
			if (abort.aborted || currentProfile.paused || !this.deps.allowed(profile.id)) {
				cancelSuggestionRecord(stored, now, "The Work suggestion was cancelled.");
				return;
			}
			if (
				!signal.aborted &&
				parsed?.success &&
				parsed.data.feature === stored.feature &&
				(parsed.data.feature !== "meeting_prep" ||
					(parsed.data.brief.trim() && usesSuppliedMeetingItems(parsed.data.relatedItemIds, context.relatedItems)))
			) {
				stored.status = "succeeded";
				stored.output = parsed.data;
				const current = data.items.records.find(
					(entry) =>
						entry.item.id === item?.id && suggestionVersion(entry.item, stored.feature) === stored.basedOnVersion,
				);
				if (
					!current ||
					current.item.sourceClosed ||
					current.reviewPending ||
					(current.item.source === "pull_request" && current.outOfScope) ||
					suppressAutomaticReviewWork(currentProfile, current.item)
				)
					return;
				if (stored.feature === "pr_review")
					return recordWorkNotification(
						data,
						currentProfile,
						current.item,
						"review_ready",
						stored.basedOnVersion,
						now,
					);
				if (
					parsed.data.feature === "triage" &&
					currentProfile.ai.applyTriageAutomatically &&
					current.item.kind !== "meeting" &&
					current.item.stateSource !== "user" &&
					!inactive(current.item.state) &&
					!["done", "hidden", "snoozed"].includes(parsed.data.state)
				) {
					setItemState(current, parsed.data.state, "ai", now);
				}
				if (parsed.data.feature === "waiting_detection") {
					for (const wait of parsed.data.waits) {
						if (!current.item.messages.some((message) => message.fromMe && message.id === wait.messageId))
							continue;
						const key = createHash("sha256").update(`${current.item.id}:${wait.messageId}`).digest("hex");
						if (!data.items.records.some((record) => record.item.sourceKey === `waiting:${key}`))
							data.items.records.push(
								waitingRecord(
									profile.id,
									wait.summary || "Waiting for a reply",
									wait.askedOf,
									null,
									current.item,
									now,
									key,
									wait.messageId,
								),
							);
					}
				}
			} else {
				stored.status = "failed";
				stored.error = (result.ok ? "The agent did not provide a valid response. Try again." : result.error).slice(
					0,
					2000,
				);
			}
		});
		if (notification && !abort.aborted && this.deps.allowed(profile.id))
			this.deps.publishNotification?.(notification);
	}
}
