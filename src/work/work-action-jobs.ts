import { createHash, randomUUID } from "node:crypto";
import type { z } from "zod";
import type {
	WorkAction,
	WorkActionPayload,
	WorkItem,
	WorkProfileSettings,
	workApproveActionRequestSchema,
	workProposeActionRequestSchema,
	workResolveUnknownActionRequestSchema,
	workUpdateActionRequestSchema,
} from "../core/api/work.js";
import { workActionPayloadSchema, workSuggestionVersion } from "../core/api/work.js";
import { safeIntegrationNavigationUrl } from "../integrations/link-parsing.js";
import { hashWorkActionPayload } from "./actions/payload-hash.js";
import type { WorkActionExecutor, WorkCredentialAccess, WorkHttpClient } from "./types.js";
import { actionCredentialSlot, actionReviewVersion, actionTarget } from "./work-action-targets.js";
import { WorkError } from "./work-errors.js";
import { connectionIdentity } from "./work-profiles.js";
import { createReadOnlyWorkHttpClient, isReadOnlyWorkRequest } from "./work-read-http.js";
import type { WorkProfileFiles, WorkStore, WorkStoredAction } from "./work-store.js";

interface ActionDeps {
	store: WorkStore;
	executors: readonly WorkActionExecutor[];
	itemProfile: (itemId: string) => Promise<string>;
	actionProfile: (actionId: string) => Promise<string>;
	credentialsFor: (profileId: string) => WorkCredentialAccess;
	http: WorkHttpClient;
	now: () => number;
	allowed: (profileId: string) => boolean;
	profileMutable: (profileId: string) => boolean;
	profileEpoch?: (profileId: string) => number;
	mayPersist: () => boolean;
}

function destinationStamp(payload: WorkActionPayload, profile: WorkProfileSettings) {
	const slot = actionCredentialSlot(payload);
	return createHash("sha256")
		.update(connectionIdentity(profile, slot) ?? "unconfigured")
		.digest("hex");
}

function targetMatches(payload: WorkActionPayload, item: WorkItem) {
	const facet = item.facet;
	if (payload.kind === "jenkins_rebuild")
		return (
			facet.source === "jenkins" &&
			payload.hostId === facet.hostId &&
			payload.jobPath === facet.jobPath &&
			payload.buildNumber === facet.buildNumber
		);
	if ("incidentId" in payload)
		return facet.source === "pagerduty" && facet.entity === "incident" && payload.incidentId === facet.id;
	if ("hostId" in payload)
		return (
			facet.source === "pull_request" &&
			payload.hostId === facet.hostId &&
			payload.namespace === facet.namespace &&
			payload.repo === facet.repo &&
			payload.number === facet.number
		);
	if ("key" in payload) return facet.source === "jira" && payload.key === facet.key;
	return (
		facet.source === "slack" &&
		payload.channelId === facet.channelId &&
		(payload.kind !== "slack_reply" || payload.threadTs === facet.threadTs)
	);
}

function requireItem(data: WorkProfileFiles, id: string) {
	const item = data.items.records.find((entry) => entry.item.id === id)?.item;
	if (!item) throw new WorkError("NOT_FOUND", "The Work item no longer exists.");
	return item;
}

function proposalVersion(item: WorkItem, payload: WorkActionPayload) {
	return payload.kind === "pr_review_status" && item.facet.source === "pull_request"
		? item.facet.headCommit
		: actionReviewVersion(item);
}

const CHANGED_BEFORE_SEND = {
	status: "blocked",
	message: "Work, the source, or its settings changed before the action was sent.",
} as const;
const UPDATED_SOURCE =
	"The source changed after this action was proposed. The approved payload and destination are unchanged.";

export class WorkActionJobs {
	private readonly executing = new Map<
		string,
		{ profileId: string; controller: AbortController; done: Promise<WorkAction> }
	>();
	private readonly claims = new Set<string>();
	private readonly receipts = new Map<
		string,
		{ profileId: string; result: Pick<WorkAction, "status" | "completedAt" | "message" | "resultUrl"> }
	>();
	private retryTimer: ReturnType<typeof setTimeout> | undefined;
	private stopping = false;
	constructor(private readonly deps: ActionDeps) {}

	private executor(payload: WorkActionPayload) {
		const executor = this.deps.executors.find((entry) => entry.kinds.includes(payload.kind));
		if (!executor) throw new WorkError("BAD_REQUEST", "This Work action is not available.");
		return executor;
	}

	private preview(profile: WorkProfileSettings, payload: WorkActionPayload, item: WorkItem) {
		const executor = this.executor(payload);
		const extra = profile.practiceMode
			? executor.practiceVariant(payload) === "draft"
				? " (Practice mode: save as draft only.)"
				: " (Practice mode: sending is blocked.)"
			: "";
		return `${executor.describe(payload, profile, item)}${extra}`.slice(0, 2000);
	}

	private async prepare(profileId: string, itemId: string, payload: WorkActionPayload) {
		const executor = this.executor(payload);
		if (!executor.prepare) return null;
		if (!this.deps.profileMutable(profileId))
			throw new WorkError("CONFLICT", "The Work profile is being updated. Try again.");
		const epoch = this.deps.profileEpoch?.(profileId);
		const profile = (await this.deps.store.catalog()).profiles.find(({ id }) => id === profileId);
		if (!profile) throw new WorkError("NOT_FOUND", "The Work profile no longer exists.");
		const data = await this.deps.store.read(profileId);
		const target = actionTarget(data, requireItem(data, itemId));
		if (!target || !targetMatches(payload, target))
			throw new WorkError("BAD_REQUEST", "The action destination does not match this Work item.");
		const snapshot = {
			profileUpdatedAt: profile.updatedAt,
			epoch,
			targetId: target.id,
			targetVersion: target.updatedAt,
		};
		const blocked = (message: string) => ({
			snapshot,
			payload:
				payload.kind === "jenkins_rebuild"
					? {
							kind: payload.kind,
							hostId: payload.hostId,
							jobPath: payload.jobPath,
							buildNumber: payload.buildNumber,
						}
					: payload,
			blocked: message.trim().slice(0, 2000) || "Quarterdeck could not prepare this action.",
		});
		if (!this.deps.allowed(profileId) || profile.paused)
			return blocked("Enable Work and resume this profile to prepare the action.");
		if (target.sourceClosed) return blocked("The item closed before the action could be prepared.");
		const signal = AbortSignal.timeout(45_000);
		const access = this.deps.credentialsFor(profileId);
		const current = () =>
			!signal.aborted && this.deps.profileMutable(profileId) && epoch === this.deps.profileEpoch?.(profileId);
		const result = await executor
			.prepare(payload, {
				profile,
				item: target,
				signal,
				credentials: {
					read: async (slot, options) => {
						if (!current() || slot !== actionCredentialSlot(payload)) return { status: "missing" };
						const read = await access.read(slot, options);
						return current() ? read : { status: "missing" };
					},
				},
				http: createReadOnlyWorkHttpClient(this.deps.http),
			})
			.catch(() => ({ ok: false, blocked: "Quarterdeck could not prepare this action." }) as const);
		if (!result.ok) return blocked(result.blocked);
		const parsed = workActionPayloadSchema.safeParse(result.payload);
		if (!parsed.success || parsed.data.kind !== payload.kind || !targetMatches(parsed.data, target))
			return blocked("The prepared action did not match the selected item.");
		return { snapshot, payload: parsed.data, blocked: null };
	}

	private requireCurrentPreparation(
		preparation: Awaited<ReturnType<WorkActionJobs["prepare"]>>,
		target: WorkItem,
		profile: WorkProfileSettings,
	) {
		if (!preparation) return;
		const { snapshot } = preparation;
		if (
			snapshot.profileUpdatedAt !== profile.updatedAt ||
			snapshot.epoch !== this.deps.profileEpoch?.(profile.id) ||
			snapshot.targetId !== target.id ||
			snapshot.targetVersion !== target.updatedAt
		)
			throw new WorkError("CONFLICT", "The item or connection changed while preparing this action. Try again.");
	}

	async propose(input: z.infer<typeof workProposeActionRequestSchema>) {
		const profileId = await this.deps.itemProfile(input.itemId);
		const prepared = await this.prepare(profileId, input.itemId, input.payload);
		const payload = prepared?.payload ?? input.payload;
		const proposed = await this.deps.store.update(profileId, (data, profile) => {
			if (!this.deps.profileMutable(profileId))
				throw new WorkError("CONFLICT", "The Work profile is being updated. Try again.");
			const item = requireItem(data, input.itemId);
			const target = actionTarget(data, item);
			if (!target || !targetMatches(payload, target))
				throw new WorkError("BAD_REQUEST", "The action destination does not match this Work item.");
			this.requireCurrentPreparation(prepared, target, profile);
			const suggestion = data.suggestions.find((entry) => entry.id === input.suggestionId);
			if (
				input.suggestionId &&
				(!suggestion ||
					suggestion.itemId !== item.id ||
					suggestion.status !== "succeeded" ||
					suggestion.basedOnVersion !== workSuggestionVersion(item, suggestion.feature))
			) {
				throw new WorkError(
					"CONFLICT",
					"This suggestion is no longer current. Review the item and propose the action again.",
				);
			}
			const action: WorkStoredAction = {
				destination: destinationStamp(payload, profile),
				id: randomUUID(),
				profileId,
				itemId: item.id,
				payload,
				payloadHash: hashWorkActionPayload(payload),
				status: prepared?.blocked ? "blocked" : "proposed",
				origin: suggestion ? "suggestion" : "user",
				suggestionId: input.suggestionId,
				basedOnVersion: proposalVersion(target, payload),
				preview: this.preview(profile, payload, target),
				practice: profile.practiceMode,
				createdAt: this.deps.now(),
				approvedAt: null,
				completedAt: prepared?.blocked ? this.deps.now() : null,
				resultUrl: null,
				message: prepared?.blocked ?? null,
			};
			data.actions.push(action);
			return action;
		});
		if (!proposed) throw new WorkError("NOT_FOUND", "The Work profile no longer exists.");
		return proposed;
	}

	private async mutate(
		actionId: string,
		change: (action: WorkStoredAction, data: WorkProfileFiles, profile: WorkProfileSettings) => void,
	) {
		const id = await this.deps.actionProfile(actionId);
		const updated = await this.deps.store.update(id, (data, profile) => {
			const action = data.actions.find((entry) => entry.id === actionId);
			if (!action) throw new WorkError("NOT_FOUND", "The Work action no longer exists.");
			change(action, data, profile);
			return action;
		});
		if (!updated) throw new WorkError("NOT_FOUND", "The Work profile no longer exists.");
		return updated;
	}

	async update(input: z.infer<typeof workUpdateActionRequestSchema>) {
		const executor = this.executor(input.payload);
		const starting = executor.prepare ? await this.actionForPreparation(input) : null;
		const prepared = starting ? await this.prepare(starting.profileId, starting.itemId, input.payload) : null;
		const payload = prepared?.payload ?? input.payload;
		return this.mutate(input.actionId, (action, data, profile) => {
			if (!this.deps.profileMutable(profile.id))
				throw new WorkError("CONFLICT", "The Work profile is being updated. Try again.");
			if (action.status !== "proposed" && action.status !== "blocked")
				throw new WorkError("CONFLICT", "This action cannot be edited. Propose a new one if appropriate.");
			const expected = starting?.payloadHash ?? input.expectedPayloadHash;
			if (expected !== undefined && action.payloadHash !== expected)
				throw new WorkError("CONFLICT", "The action changed. Reload the latest proposal before editing.");
			const item = actionTarget(data, requireItem(data, action.itemId));
			if (!item || !targetMatches(payload, item))
				throw new WorkError("BAD_REQUEST", "The action destination does not match this Work item.");
			this.requireCurrentPreparation(prepared, item, profile);
			if (
				action.practice !== profile.practiceMode ||
				action.destination !== destinationStamp(action.payload, profile) ||
				action.preview !== this.preview(profile, action.payload, item)
			) {
				throw new WorkError(
					"CONFLICT",
					"The item or destination changed. Review the item and propose a new action.",
				);
			}
			action.payload = payload;
			action.basedOnVersion = proposalVersion(item, payload);
			action.payloadHash = hashWorkActionPayload(payload);
			action.preview = this.preview(profile, payload, item);
			action.status = prepared?.blocked ? "blocked" : "proposed";
			action.approvedAt = null;
			action.completedAt = prepared?.blocked ? this.deps.now() : null;
			action.message = prepared?.blocked ?? null;
		});
	}

	private async actionForPreparation(input: z.infer<typeof workUpdateActionRequestSchema>) {
		const id = await this.deps.actionProfile(input.actionId);
		const action = (await this.deps.store.readActions(id)).find(({ id }) => id === input.actionId);
		if (!action) throw new WorkError("NOT_FOUND", "The Work action no longer exists.");
		if (
			(action.status !== "proposed" && action.status !== "blocked") ||
			(input.expectedPayloadHash !== undefined && action.payloadHash !== input.expectedPayloadHash)
		)
			throw new WorkError("CONFLICT", "The action changed. Reload the latest proposal before editing.");
		return action;
	}

	async approve(input: z.infer<typeof workApproveActionRequestSchema>) {
		if (this.claims.has(input.actionId)) throw new WorkError("CONFLICT", "Only a proposed action can be approved.");
		this.claims.add(input.actionId);
		try {
			return await this.claimAndExecute(input);
		} finally {
			this.claims.delete(input.actionId);
		}
	}

	private async claimAndExecute(input: z.infer<typeof workApproveActionRequestSchema>) {
		const claimed = await this.mutate(input.actionId, (action, data, profile) => {
			if (!this.deps.allowed(profile.id) || profile.paused)
				throw new WorkError("PRECONDITION_FAILED", "Enable Work and resume this profile before approving actions.");
			if (action.status !== "proposed") throw new WorkError("CONFLICT", "Only a proposed action can be approved.");
			if (
				action.preview !== input.reviewedPreview ||
				action.payloadHash !== input.payloadHash ||
				hashWorkActionPayload(action.payload) !== input.payloadHash
			)
				throw new WorkError("CONFLICT", "The action changed. Review the latest preview before approving.");
			const item = actionTarget(data, requireItem(data, action.itemId));
			const payload = action.payload;
			const blocked =
				!item ||
				!targetMatches(payload, item) ||
				item.sourceClosed ||
				(payload.kind === "pr_review_status" &&
					(item.facet.source !== "pull_request" || payload.commit !== item.facet.headCommit));
			const reviewVersion = item && actionReviewVersion(item);
			const sourceChanged = payload.kind !== "pr_review_status" && reviewVersion !== action.basedOnVersion;
			if (
				!blocked &&
				(item.id !== input.reviewedTargetId ||
					reviewVersion !== input.reviewedSourceVersion ||
					(sourceChanged && !input.acknowledgeSourceChange))
			)
				throw new WorkError("CONFLICT", "The source changed. Review the latest content before approving.");
			const message = blocked
				? "The source changed or closed. Review the current item before proposing another action."
				: action.practice !== profile.practiceMode ||
						action.destination !== destinationStamp(payload, profile) ||
						action.preview !== this.preview(profile, payload, item)
					? "The destination or practice mode changed. Propose a new action to review the new preview."
					: profile.practiceMode && this.executor(payload).practiceVariant(payload) !== "draft"
						? "This destination cannot save a draft. Nothing was sent in practice mode."
						: null;
			if (message) {
				action.status = "blocked";
				action.completedAt = this.deps.now();
				action.message = message;
				return;
			}
			if (sourceChanged) action.message = UPDATED_SOURCE;
			action.status = "executing";
			action.approvedTargetId = input.reviewedTargetId;
			action.approvedSourceVersion = input.reviewedSourceVersion;
			action.approvedAt = this.deps.now();
		});
		if (claimed.status !== "executing") return claimed;
		const controller = new AbortController();
		const done = this.execute(claimed, controller.signal)
			.catch(() => claimed)
			.finally(() => this.executing.delete(claimed.id));
		this.executing.set(claimed.id, { profileId: claimed.profileId, controller, done });
		return claimed;
	}

	private async execute(action: WorkStoredAction, signal: AbortSignal) {
		let invoked = false;
		let outcome: Awaited<ReturnType<WorkActionExecutor["execute"]>>;
		try {
			outcome = await this.runExecutor(action, signal, () => {
				invoked = true;
			});
		} catch {
			outcome = invoked
				? {
						status: "unknown_outcome",
						message:
							"Quarterdeck could not confirm the result. Check the destination before doing anything else.",
					}
				: { status: "failed", message: "The action could not be prepared. Nothing was sent." };
		}
		this.receipts.set(action.id, {
			profileId: action.profileId,
			result: {
				status: outcome.status,
				completedAt: this.deps.now(),
				message: [outcome.message, action.message].filter(Boolean).join(" ").slice(0, 2000) || null,
				resultUrl: outcome.status === "succeeded" ? safeIntegrationNavigationUrl(outcome.resultUrl, true) : null,
			},
		});
		if (this.deps.mayPersist()) await this.reconcile(action.profileId).catch(() => this.armRetry());
		return action;
	}

	private async executionTarget(action: WorkStoredAction, signal: AbortSignal) {
		const profile = (await this.deps.store.catalog()).profiles.find((entry) => entry.id === action.profileId);
		const data = await this.deps.store.read(action.profileId);
		const origin = data.items.records.find((entry) => entry.item.id === action.itemId)?.item;
		const item = origin && actionTarget(data, origin);
		const claim = data.actions.find((entry) => entry.id === action.id);
		const ready =
			claim?.status === "executing" &&
			claim.approvedTargetId === action.approvedTargetId &&
			claim.approvedSourceVersion === action.approvedSourceVersion &&
			claim.payloadHash === action.payloadHash &&
			claim.destination === action.destination &&
			profile &&
			item &&
			this.deps.allowed(profile.id) &&
			!profile.paused &&
			!signal.aborted &&
			!item.sourceClosed &&
			profile.practiceMode === action.practice &&
			targetMatches(action.payload, item) &&
			item.id === action.approvedTargetId &&
			actionReviewVersion(item) === action.approvedSourceVersion &&
			(action.payload.kind !== "pr_review_status" ||
				(item.facet.source === "pull_request" && item.facet.headCommit === action.payload.commit)) &&
			action.destination === destinationStamp(action.payload, profile) &&
			this.preview(profile, action.payload, item) === action.preview;
		return ready ? { profile, item } : null;
	}

	private async runExecutor(
		action: WorkStoredAction,
		signal: AbortSignal,
		markInvoked: () => void,
	): Promise<Awaited<ReturnType<WorkActionExecutor["execute"]>>> {
		const target = await this.executionTarget(action, signal);
		if (!target) return CHANGED_BEFORE_SEND;
		const executor = this.executor(action.payload);
		// Credential and provider preflights (including POST reads) can outlive a sync.
		// Fence the first mutation, never reinterpret a possibly sent write as blocked.
		let dispatched = false;
		let refused = false;
		const beforeSend = async () => {
			if (dispatched) return true;
			if (refused || !(await this.executionTarget(action, signal).catch(() => null))) {
				refused = true;
				return false;
			}
			dispatched = true;
			return true;
		};
		const transport = this.deps.http;
		const http: WorkHttpClient = {
			async request(input) {
				if (isReadOnlyWorkRequest(input)) return transport.request(input);
				if (transport.requestGuarded) return transport.requestGuarded(input, beforeSend);
				if (!(await beforeSend())) return { kind: "aborted", notSent: true };
				return transport.request(input);
			},
		};
		markInvoked();
		const result = await executor.execute(action, {
			...target,
			credentials: this.deps.credentialsFor(target.profile.id),
			http,
			signal,
		});
		return refused ? CHANGED_BEFORE_SEND : result;
	}

	private armRetry() {
		if (this.retryTimer || this.stopping || this.receipts.size === 0 || !this.deps.mayPersist()) return;
		this.retryTimer = setTimeout(() => {
			this.retryTimer = undefined;
			void this.flushReceipts().finally(() => this.armRetry());
		}, 1_000);
		this.retryTimer.unref();
	}

	private async flushReceipts(profileId?: string) {
		const profiles = new Set([...this.receipts.values()].map((receipt) => receipt.profileId));
		await Promise.allSettled(
			[...profiles].filter((id) => !profileId || id === profileId).map((id) => this.reconcile(id)),
		);
	}

	/** A receipt retries only the state write. Without a receipt or a live owner, a claim is uncertain. */
	async reconcile(profileId: string) {
		if (!this.deps.mayPersist()) return;
		const actions = await this.deps.store.readActions(profileId);
		const pending = [...this.receipts].filter(([, receipt]) => receipt.profileId === profileId);
		const orphaned = (action: WorkStoredAction) =>
			action.status === "executing" && !this.claims.has(action.id) && !this.executing.has(action.id);
		if (!pending.length && !actions.some(orphaned)) return;
		try {
			await this.deps.store.updateActionRecords(profileId, (current) => {
				for (const action of current) {
					if (action.status !== "executing") continue;
					const receipt = this.receipts.get(action.id);
					if (receipt) Object.assign(action, receipt.result);
					else if (orphaned(action)) {
						action.status = "unknown_outcome";
						action.completedAt = this.deps.now();
						action.message =
							"Quarterdeck could not confirm the result. Check the destination; this action will not be retried.";
					}
				}
			});
			for (const [id, receipt] of pending) if (this.receipts.get(id) === receipt) this.receipts.delete(id);
		} catch (error) {
			this.armRetry();
			throw error;
		}
	}

	discard(id: string) {
		return this.mutate(id, (action) => {
			if (action.status !== "proposed" && action.status !== "blocked" && action.status !== "failed")
				throw new WorkError("CONFLICT", "This action cannot be discarded.");
			action.status = "discarded";
			action.completedAt = this.deps.now();
		});
	}

	resolveUnknown(input: z.infer<typeof workResolveUnknownActionRequestSchema>) {
		return this.mutate(input.actionId, (action) => {
			if (action.status !== "unknown_outcome")
				throw new WorkError("CONFLICT", "This action does not have an unknown outcome.");
			action.message =
				input.resolution === "mark_sent"
					? "You confirmed the action was sent."
					: "You confirmed the action was not sent.";
			action.status = input.resolution === "mark_sent" ? "succeeded" : "failed";
			action.completedAt = this.deps.now();
		});
	}

	async listJiraTransitions(profile: WorkProfileSettings, key: string, signal: AbortSignal) {
		const executor = this.deps.executors.find(
			(entry) => entry.kinds.includes("jira_transition") && entry.listJiraTransitions,
		);
		const result = await executor?.listJiraTransitions?.(key, {
			profile,
			credentials: this.deps.credentialsFor(profile.id),
			http: createReadOnlyWorkHttpClient(this.deps.http),
			signal,
		});
		if (!result?.ok)
			throw new WorkError("PRECONDITION_FAILED", result?.message ?? "Jira transitions are unavailable.");
		return { transitions: result.transitions };
	}

	async drain(profileId?: string) {
		const entries = [...this.executing.values()].filter((entry) => !profileId || entry.profileId === profileId);
		await Promise.allSettled(entries.map((entry) => entry.done));
		await this.flushReceipts(profileId);
		if (
			this.deps.mayPersist() &&
			[...this.receipts.values()].some((receipt) => !profileId || profileId === receipt.profileId)
		) {
			throw new WorkError(
				"PRECONDITION_FAILED",
				"A Work action result could not be saved. Its receipt will be retried locally.",
			);
		}
	}

	async close(graceMs = 10_000) {
		this.stopping = true;
		if (this.retryTimer) clearTimeout(this.retryTimer);
		let timer: ReturnType<typeof setTimeout> | undefined;
		if (this.executing.size && graceMs > 0)
			await Promise.race([
				this.drain().catch(() => {}),
				new Promise<void>((resolve) => {
					timer = setTimeout(resolve, graceMs);
					timer.unref();
				}),
			]);
		if (timer) clearTimeout(timer);
		for (const entry of this.executing.values()) entry.controller.abort();
		await this.drain();
	}
}
