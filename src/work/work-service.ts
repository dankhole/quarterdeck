import { randomUUID } from "node:crypto";
import type { z } from "zod";
import type { RuntimeWorkNotification } from "../core/api/notification-presentation.js";
import type * as wire from "../core/api/work.js";
import {
	type WorkListItemsResponse,
	type WorkListTab,
	type WorkProfileSettings,
	type WorkSourceHealth,
	workListTabSchema,
	workProfileSettingsSchema,
} from "../core/api/work.js";
import { safeIntegrationNavigationUrl } from "../integrations/link-parsing.js";
import { WorkReviewCleanupError } from "./suggestions/review-cleanup-error.js";
import type {
	WorkActionExecutor,
	WorkCredentialAccess,
	WorkHttpClient,
	WorkReviewContextProvider,
	WorkSourceConnector,
	WorkSourceFailure,
	WorkSourceSyncResult,
	WorkSuggestionRunner,
} from "./types.js";
import { WorkActionJobs } from "./work-action-jobs.js";
import { actionCredentialSlot, workItemCredentialSlot } from "./work-action-targets.js";
import type { WorkCredentials } from "./work-adapters.js";
import { WorkDeviceLogins } from "./work-device-login.js";
import { WorkError } from "./work-errors.js";
import { limitWorkSyncRequests, WORK_REQUEST_BUDGET_MESSAGE } from "./work-http-admission.js";
import {
	applyNoise,
	describeItem,
	itemMaintenanceDue,
	maintainWorkItems,
	markReviewPending,
	nextTimestamp,
	reconcileWorkItems,
	reevaluateWorkScope,
	resetPullRequestCoverage,
	setItemState,
	summarize,
	tabRows,
	templatesFor,
	waitingRecord,
	workServiceSubject,
} from "./work-items.js";
import {
	jenkinsControllerPlan,
	reconcileJenkinsControllers,
	watchedJenkinsControllerIds,
} from "./work-jenkins-health.js";
import {
	type PublishWorkNotification,
	recentWorkNotifications,
	recordWorkObservationNotifications,
} from "./work-notifications.js";
import {
	configuredSlots,
	connectionIdentity,
	credentialScope,
	exportWorkProfile,
	normalizeWorkProfile,
	pullRequestWatchChanges,
	slotSource,
} from "./work-profiles.js";
import { createReadOnlyWorkHttpClient } from "./work-read-http.js";
import { unconfiguredHealth, WORK_SOURCES, WorkScheduler } from "./work-scheduler.js";
import { type WorkProfileFiles, WorkStore } from "./work-store.js";
import { cancelSuggestionRecord, WorkSuggestionJobs } from "./work-suggestion-jobs.js";
import { settleWorkSync, WORK_SYNC_CHECKPOINT_MS, WORK_SYNC_LIMIT_MS } from "./work-sync-deadline.js";
import { buildWorkTaskDraft, jiraRoute, trackedRepository, workTaskProject } from "./work-task-draft.js";

const OK = { ok: true } as const;
const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const VISIBILITY_TTL = 90 * SECOND;
const CATCH_UP_QUIET_AFTER = 60 * MINUTE;
const profileMissing = () => new WorkError("NOT_FOUND", "The Work profile no longer exists.");
const itemMissing = () => new WorkError("NOT_FOUND", "The Work item no longer exists.");
export interface WorkServiceDependencies {
	stateHome: string;
	store?: WorkStore;
	connectors: readonly WorkSourceConnector[];
	runner: WorkSuggestionRunner;
	review: WorkReviewContextProvider;
	executors: readonly WorkActionExecutor[];
	credentials: WorkCredentials;
	http: WorkHttpClient;
	resolveProjectPath: (id: string) => Promise<string | null>;
	listProjectTasks: (id: string) => Promise<ReadonlyMap<string, number> | null>;
	preparePullRequestBranch?: (
		projectPath: string,
		branch: string,
		commit: string,
		signal: AbortSignal,
	) => Promise<boolean>;
	/** Read-only: whether a full commit ID exists locally in the project repository. */
	hasCommit?: (projectPath: string, commit: string, signal: AbortSignal) => Promise<boolean>;
	publishNotification?: PublishWorkNotification;
	now?: () => number;
}

export class WorkService {
	readonly actions: WorkActionJobs;
	private readonly store: WorkStore;
	private readonly readHttp: WorkHttpClient;
	private readonly now: () => number;
	private readonly connectors: ReadonlyMap<wire.WorkSourceKind, WorkSourceConnector>;
	private readonly scheduler: WorkScheduler;
	private readonly suggestions: WorkSuggestionJobs;
	private readonly shutdown = new AbortController();
	private readonly deviceLogins: WorkDeviceLogins;
	private readonly suspended = new Set<string>();
	private readonly profileEpoch = new Map<string, number>();
	private readonly visibleClients = new Map<string, number>();
	private enabled = false;
	private persistenceAllowed = true;
	private disabling: Promise<void> | null = null;
	private closing: Promise<void> | null = null;
	private readiness: Promise<void> | null = null;
	private administration: Promise<unknown> = Promise.resolve();
	private maintenance: Promise<void> | null = null;
	private lastMaintenanceAt = -Infinity;
	private lastReviewCleanupAt = -Infinity;
	private readonly checkMetrics = new Map<
		wire.WorkSourceKind,
		{ checks: number; durationMs: number; status: WorkSourceHealth["status"] }
	>();

	constructor(private readonly deps: WorkServiceDependencies) {
		this.now = deps.now ?? Date.now;
		this.store = deps.store ?? new WorkStore(deps.stateHome);
		this.readHttp = createReadOnlyWorkHttpClient(deps.http);
		this.deviceLogins = new WorkDeviceLogins(this.readHttp, this.now, this.shutdown.signal);
		this.connectors = new Map(deps.connectors.map((connector) => [connector.source, connector]));
		const store = this.store;
		const now = this.now;
		const allowed = (id: string) => this.allowed(id);
		const mayPersist = () => this.persistenceAllowed;
		this.scheduler = new WorkScheduler({
			connectors: this.connectors,
			now,
			profiles: async () => (await this.catalog()).profiles.filter((profile) => allowed(profile.id)),
			persistedHealth: async (id) => {
				const { cursors } = await store.readCursors(id);
				return Object.fromEntries(Object.entries(cursors.sources).map(([kind, entry]) => [kind, entry.health]));
			},
			check: (profile, connector, signal) => this.check(profile, connector, signal),
			idle: (profiles) => this.onIdle(profiles),
		});
		this.suggestions = new WorkSuggestionJobs({
			store,
			now,
			allowed,
			mayPersist,
			runner: deps.runner,
			review: deps.review,
			resolveProjectPath: deps.resolveProjectPath,
			publishNotification: deps.publishNotification,
		});
		this.actions = new WorkActionJobs({
			store,
			now,
			allowed,
			profileMutable: (id) => !this.suspended.has(id) && !this.shutdown.signal.aborted,
			profileEpoch: (id) => this.profileEpoch.get(id) ?? 0,
			mayPersist,
			executors: deps.executors,
			http: deps.http,
			credentialsFor: (id) => deps.credentials.forProfile(id),
			itemProfile: (id) => this.locate("items", id),
			actionProfile: (id) => this.locate("actions", id),
		});
	}

	private allowed(id: string) {
		return this.enabled && !this.disabling && !this.shutdown.signal.aborted && !this.suspended.has(id);
	}

	private requireEnabled(profile: WorkProfileSettings) {
		if (!this.allowed(profile.id) || profile.paused)
			throw new WorkError(
				"PRECONDITION_FAILED",
				"Enable Work and resume this profile before running this operation.",
			);
	}

	/** Called synchronously at the committed config publication point, not from a board refresh. */
	setEnabled(enabled: boolean) {
		if (this.shutdown.signal.aborted || this.enabled === enabled) return;
		this.enabled = enabled;
		this.scheduler.setEnabled(enabled);
		if (!enabled) {
			this.suggestions.abortProfile();
			const disabling = this.admin(async () => {
				if (!this.persistenceAllowed) return;
				for (const { id } of (await this.catalog()).profiles)
					await this.cancelProfileSuggestions(id, "Work was turned off.");
			})
				.catch(() => {})
				.finally(() => {
					if (this.disabling === disabling) this.disabling = null;
					this.scheduler.wake();
				});
			this.disabling = disabling;
		}
	}

	private ensureReady() {
		this.readiness ??= (async () => {
			for (const { id } of (await this.store.catalog()).profiles) {
				await this.actions.reconcile(id).catch(() => {});
				if (await this.store.hasQueuedSuggestions(id, true).catch(() => false)) {
					await this.cancelProfileSuggestions(id, "Quarterdeck restarted before the suggestion completed.").catch(
						() => {},
					);
				}
			}
		})().catch((error: unknown) => {
			this.readiness = null;
			throw error;
		});
		return this.readiness;
	}

	private async catalog() {
		await this.ensureReady();
		return this.store.catalog();
	}

	private async profile(id: string) {
		const profile = (await this.catalog()).profiles.find((entry) => entry.id === id);
		if (!profile) throw profileMissing();
		return profile;
	}

	private async locate(kind: "items" | "actions" | "suggestions", id: string) {
		for (const profile of (await this.catalog()).profiles) {
			const found =
				kind === "items"
					? await this.store
							.readIndex(profile.id)
							.then(({ items }) => items.records.some(({ item }) => item.id === id))
							.catch(() => false)
					: await (kind === "actions"
							? this.store.readActions(profile.id)
							: this.store.readSuggestions(profile.id)
						)
							.then((rows) => rows.some((entry) => entry.id === id))
							.catch(() => false);
			if (found) return profile.id;
		}
		throw kind === "items" ? itemMissing() : new WorkError("NOT_FOUND", "This Work record no longer exists.");
	}

	private admin<T>(operation: () => Promise<T>): Promise<T> {
		const result = this.administration.then(operation);
		this.administration = result.catch(() => {});
		return result;
	}

	private async fenced<T>(id: string, operation: () => Promise<T>) {
		this.profileEpoch.set(id, (this.profileEpoch.get(id) ?? 0) + 1);
		this.suspended.add(id);
		this.scheduler.abortProfile(id);
		try {
			return await operation();
		} finally {
			this.suspended.delete(id);
			this.scheduler.wake();
		}
	}

	private health(profile: WorkProfileSettings, data: WorkProfileFiles) {
		return WORK_SOURCES.map((source) => {
			const health = this.scheduler.projection(
				profile,
				data.cursors.sources[source]?.health ?? unconfiguredHealth(source),
			);
			return source === "pull_request" && this.suggestions.hasUnconfirmedCleanup(profile.id)
				? {
						...health,
						message: ["AI run cleanup unconfirmed.", health.message].filter(Boolean).join(" ").slice(0, 1000),
					}
				: health;
		});
	}

	private async profileResponse(profile: WorkProfileSettings) {
		const data = await this.store.readCursors(profile.id);
		const credentials = await Promise.all(
			configuredSlots(profile).map((slot) => this.deps.credentials.status(profile.id, slot)),
		);
		return { profile, credentials, health: this.health(profile, data) };
	}

	private async cancelProfileSuggestions(id: string, reason: string) {
		await this.store.update(id, (data) => {
			for (const entry of data.suggestions) cancelSuggestionRecord(entry, this.now(), reason);
		});
	}

	async getState(): Promise<wire.WorkStateResponse> {
		const catalog = await this.catalog();
		const profiles = await Promise.all(
			catalog.profiles.map(async (profile) => ({
				id: profile.id,
				name: profile.name,
				paused: profile.paused,
				needsYouCount: this.enabled
					? await this.store
							.readIndex(profile.id)
							.then((data) => tabRows(data, "needs_you", false, profile, this.now()).length)
							.catch(() => 0)
					: 0,
			})),
		);
		return { enabled: this.enabled, activeProfileId: catalog.activeProfileId, profiles };
	}

	setVisibility(visible: boolean, clientId: string) {
		if (visible) this.visibleClients.set(clientId, this.now() + VISIBILITY_TTL);
		else this.visibleClients.delete(clientId);
		for (const [id, until] of this.visibleClients) if (until <= this.now()) this.visibleClients.delete(id);
		this.scheduler.reportVisibility(this.visibleClients.size > 0);
		return OK;
	}

	private renewVisibility(clientId: string | undefined) {
		if (clientId && this.visibleClients.has(clientId)) this.setVisibility(true, clientId);
	}

	async setActiveProfile(id: string) {
		await this.catalog();
		await this.store.updateCatalog((catalog) => {
			if (!catalog.profiles.some((profile) => profile.id === id)) throw profileMissing();
			catalog.activeProfileId = id;
		});
		return this.getState();
	}

	async createProfile(input: z.infer<typeof wire.workCreateProfileRequestSchema>) {
		return this.admin(async () => {
			await this.catalog();
			const now = this.now();
			const profile = normalizeWorkProfile(
				workProfileSettingsSchema.parse({
					...input.template?.settings,
					id: randomUUID(),
					name: input.name,
					createdAt: now,
					updatedAt: now,
				}),
			);
			if (input.template) {
				const { settings } = exportWorkProfile(profile);
				Object.assign(profile, settings);
				profile.paused = true;
				for (const template of profile.templates) template.startDirectly = false;
				for (const feature of Object.values(profile.ai.features)) feature.mode = "off";
			}
			await this.store.updateCatalog((catalog) => {
				catalog.profiles.push(profile);
				catalog.activeProfileId ??= profile.id;
			});
			this.scheduler.wake();
			return this.profileResponse(profile);
		});
	}

	async getProfile(id: string) {
		return this.profileResponse(await this.profile(id));
	}

	async saveProfile(input: z.infer<typeof wire.workSaveProfileRequestSchema>) {
		const id = input.profile.id;
		return this.admin(() =>
			this.fenced(id, async () => {
				const old = await this.profile(id);
				if (old.updatedAt !== input.expectedUpdatedAt)
					throw new WorkError("CONFLICT", "The Work profile changed. Reload it before saving.");
				const profile = normalizeWorkProfile(
					{
						...input.profile,
						createdAt: old.createdAt,
						updatedAt: nextTimestamp(this.now(), old.updatedAt),
					},
					old,
				);
				this.deviceLogins.forget(id);
				const changedConnections = new Set(
					configuredSlots(old).filter((slot) => credentialScope(old, slot) !== credentialScope(profile, slot)),
				);
				const changedIdentities = new Set(
					[...configuredSlots(old), ...configuredSlots(profile)].filter(
						(slot) => connectionIdentity(old, slot) !== connectionIdentity(profile, slot),
					),
				);
				const { reviewChanged, resetPulls } = pullRequestWatchChanges(old, profile);
				const jenkinsWatchChanged =
					watchedJenkinsControllerIds(old).sort().join(":") !==
					watchedJenkinsControllerIds(profile).sort().join(":");
				const removed = (await this.store.readCredentialSlots(id)).filter((slot) => changedConnections.has(slot));
				if (changedConnections.size) {
					this.suggestions.abortProfile(id);
					await Promise.all([this.actions.drain(id), this.suggestions.drain(id)]);
					if (removed.length) await this.clearStoredCredentials(id, removed);
				}
				if (profile.paused) this.suggestions.abortProfile(id);
				await this.store.updateProfile(id, profile, (data) => {
					for (const record of data.items.records) {
						const slot = workItemCredentialSlot(record.item);
						if (slot && changedConnections.has(slot) && !record.item.sourceKey.startsWith("retired:")) {
							record.item.sourceKey = `retired:${record.item.id}`;
							record.ownGroupKey = null;
							record.item.groupKeys = [];
							record.item.sourceClosed = true;
							record.inactiveSince = this.now();
							record.item.changeNote =
								"The connection changed. This item remains linked to its previous destination.";
							record.item.updatedAt = nextTimestamp(this.now(), record.item.updatedAt);
						}
						const facet = record.item.facet;
						if (
							facet.source === "pull_request" &&
							(reviewChanged.has(facet.hostId) || changedIdentities.has(`git_host:${facet.hostId}`))
						)
							markReviewPending(record, this.now());
						reevaluateWorkScope(record, profile, this.now());
						applyNoise(record, profile, this.now());
					}
					for (const disposition of data.items.dispositions) {
						const slot =
							disposition.source === "pull_request"
								? `git_host:${disposition.hostId}`
								: disposition.source === "jenkins"
									? `jenkins:${disposition.hostId}`
									: disposition.source === "datadog"
										? "datadog_api"
										: disposition.source;
						if (changedConnections.has(slot)) disposition.sourceKey = `retired:${disposition.id}`;
					}
					data.cursors.credentialSlots = data.cursors.credentialSlots.filter((slot) => !removed.includes(slot));
					for (const slot of changedIdentities) this.resetSourceHistory(data, slot);
					if (jenkinsWatchChanged) this.resetJenkinsHistory(data);
					if (resetPulls) resetPullRequestCoverage(data);
					maintainWorkItems(data, profile, this.now());
					if (profile.paused)
						for (const entry of data.suggestions)
							cancelSuggestionRecord(entry, this.now(), "The Work profile was paused.");
				});
				for (const slot of changedIdentities) this.scheduler.resetCredential(id, slotSource(slot));
				if (jenkinsWatchChanged) this.scheduler.resetCredential(id, "jenkins");
				return this.profileResponse(profile);
			}),
		);
	}

	async setProfilePaused(id: string, paused: boolean) {
		return this.admin(() =>
			this.fenced(id, async () => {
				const profile = await this.profile(id);
				this.deviceLogins.forget(id);
				if (paused) this.suggestions.abortProfile(id);
				const updated = { ...profile, paused, updatedAt: nextTimestamp(this.now(), profile.updatedAt) };
				await this.store.updateCatalog((catalog) => {
					catalog.profiles = catalog.profiles.map((entry) => (entry.id === id ? updated : entry));
				});
				if (paused) await this.cancelProfileSuggestions(id, "The Work profile was paused.");
				return this.profileResponse(updated);
			}),
		);
	}

	async exportProfileTemplate(id: string) {
		const profile = await this.profile(id);
		return {
			template: exportWorkProfile(profile),
			note: "Local project routes, account identities, and credentials are not included. Reconnect the imported profile and choose its project routes before enabling it.",
		};
	}

	private async clearStoredCredentials(id: string, only?: readonly wire.WorkCredentialSlot[]) {
		const slots = await this.store.readCredentialSlots(id);
		for (const slot of slots) {
			if (only && !only.includes(slot)) continue;
			if (!(await this.deps.credentials.clear(id, slot)))
				throw new WorkError(
					"PRECONDITION_FAILED",
					"The saved Work credentials could not be removed. Unlock the system credential store and try again.",
				);
		}
	}

	async deleteProfile(input: z.infer<typeof wire.workDeleteProfileRequestSchema>) {
		return this.admin(() =>
			this.fenced(input.profileId, async () => {
				const id = input.profileId;
				const profile = await this.profile(id);
				if (input.confirmName !== profile.name)
					throw new WorkError("BAD_REQUEST", "Enter the exact Work profile name to delete it.");
				this.deviceLogins.forget(id);
				this.suggestions.abortProfile(id);
				await Promise.all([
					this.scheduler.forgetProfile(id),
					this.suggestions.drain(id),
					this.actions.drain(id),
					this.maintenance,
				]);
				await this.requireReviewCleanup([id], async () =>
					this.cleanReviewWorktrees((await this.catalog()).profiles.filter((entry) => entry.id !== id)),
				);
				await this.clearStoredCredentials(id);
				await this.store.removeProfile(id);
				this.profileEpoch.delete(id);
				return this.getState();
			}),
		);
	}

	async deleteAllData() {
		return this.admin(async () => {
			const { profiles } = await this.catalog();
			this.deviceLogins.close();
			for (const { id } of profiles) this.suspended.add(id);
			try {
				this.suggestions.abortProfile();
				await Promise.all([
					...profiles.map(({ id }) => this.scheduler.forgetProfile(id)),
					this.suggestions.drain(),
					this.actions.drain(),
					this.maintenance,
				]);
				await this.requireReviewCleanup(
					profiles.map(({ id }) => id),
					() => this.deps.review.cleanup([], []),
					true,
				);
				for (const { id } of profiles) await this.clearStoredCredentials(id);
				await this.store.clear();
				this.profileEpoch.clear();
				this.checkMetrics.clear();
				return OK;
			} finally {
				for (const { id } of profiles) this.suspended.delete(id);
				this.scheduler.wake();
			}
		});
	}

	private resetJenkinsHistory(data: WorkProfileFiles, controllerId?: string) {
		const prior = data.cursors.sources.jenkins;
		if (!prior) return;
		if (controllerId && prior.jenkinsStops) delete prior.jenkinsStops[controllerId];
		// Each controller cursor carries its own watch/identity stamp. Keep other partitions' progress.
		prior.health = unconfiguredHealth("jenkins");
	}

	private resetSourceHistory(data: WorkProfileFiles, slot: wire.WorkCredentialSlot) {
		if (slot.startsWith("jenkins:")) this.resetJenkinsHistory(data, slot.slice("jenkins:".length));
		else delete data.cursors.sources[slotSource(slot)];
	}

	private async changeCredential(
		id: string,
		slot: wire.WorkCredentialSlot,
		secret: string | null,
		expectedProfileUpdatedAt?: number,
	) {
		return this.admin(() =>
			this.fenced(id, async () => {
				const profile = await this.profile(id);
				if (secret !== null && expectedProfileUpdatedAt !== profile.updatedAt)
					throw new WorkError(
						"CONFLICT",
						"The Work profile changed. Reload its connection before entering the credential again.",
					);
				if (secret !== null && !configuredSlots(profile).includes(slot))
					throw new WorkError("BAD_REQUEST", "Add and save this connection before entering its credential.");
				const source = slotSource(slot);
				if (slot === "outlook") this.deviceLogins.forget(id);
				// Do not switch the account underneath an action already on its way to the host.
				await this.actions.drain(id);
				await this.store.update(id, (data) => {
					// Record the slot before a native write so a lost write acknowledgement
					// cannot orphan the credential or authorize a proposal for the old account.
					if (secret !== null && !data.cursors.credentialSlots.includes(slot))
						data.cursors.credentialSlots.push(slot);
					for (const action of data.actions) {
						if (action.status !== "proposed" && action.status !== "blocked") continue;
						if (actionCredentialSlot(action.payload) !== slot) continue;
						action.status = "discarded";
						action.completedAt = this.now();
						action.message =
							"The connection credential may have changed. Review the item and propose a new action.";
					}
				});
				const ok = await (secret === null
					? this.deps.credentials.clear(id, slot)
					: this.deps.credentials.set(id, slot, secret)
				).catch(() => false);
				if (!ok)
					throw new WorkError(
						"PRECONDITION_FAILED",
						"The Work credential could not be updated. Check the token and unlock the system credential store.",
					);
				const clearStatus = (data: WorkProfileFiles) => {
					if (secret === null)
						data.cursors.credentialSlots = data.cursors.credentialSlots.filter((entry) => entry !== slot);
					this.resetSourceHistory(data, slot);
				};
				if (slot === "outlook" && profile.connections.outlook) {
					profile.connections.outlook.account = "";
					profile.updatedAt = nextTimestamp(this.now(), profile.updatedAt);
					await this.store.updateProfile(id, profile, clearStatus);
				} else await this.store.update(id, clearStatus);
				this.scheduler.resetCredential(id, source);
				return this.profileResponse(profile);
			}),
		);
	}

	async setCredential(input: z.infer<typeof wire.workSetCredentialRequestSchema>) {
		if (input.slot === "outlook")
			throw new WorkError("BAD_REQUEST", "Use Microsoft device sign-in to connect Outlook.");
		return this.changeCredential(input.profileId, input.slot, input.secret, input.expectedProfileUpdatedAt);
	}
	clearCredential(input: z.infer<typeof wire.workClearCredentialRequestSchema>) {
		return this.changeCredential(input.profileId, input.slot, null);
	}

	async startDeviceLogin(input: z.infer<typeof wire.workDeviceLoginStartRequestSchema>) {
		const profile = await this.profile(input.profileId);
		if (this.suspended.has(profile.id)) throw new WorkError("CONFLICT", "The Work profile is changing. Try again.");
		return this.deviceLogins.start(profile, input.expectedProfileUpdatedAt);
	}

	async startBrowserLogin(input: z.infer<typeof wire.workBrowserLoginStartRequestSchema>) {
		const profile = await this.profile(input.profileId);
		if (this.suspended.has(profile.id)) throw new WorkError("CONFLICT", "The Work profile is changing. Try again.");
		return this.deviceLogins.startBrowser(profile, input.expectedProfileUpdatedAt);
	}

	async pollDeviceLogin(input: z.infer<typeof wire.workDeviceLoginPollRequestSchema>) {
		const profile = await this.profile(input.profileId);
		return this.deviceLogins.poll(profile, input.loginId, ({ account, accountId, refreshToken: token }, isCurrent) =>
			this.admin(() =>
				this.fenced(profile.id, async () => {
					const latest = await this.profile(profile.id);
					if (!isCurrent() || latest.updatedAt !== profile.updatedAt || !latest.connections.outlook)
						throw new WorkError("CONFLICT", "The Work profile changed. Start Outlook sign-in again.");
					// Index the slot before writing it so even a lost native-store acknowledgment remains cleanable.
					await this.store.update(profile.id, (data) => {
						if (!data.cursors.credentialSlots.includes("outlook")) data.cursors.credentialSlots.push("outlook");
					});
					if (!isCurrent()) throw new WorkError("CONFLICT", "Start Outlook sign-in again.");
					if (!(await this.deps.credentials.set(profile.id, "outlook", token).catch(() => false)))
						throw new WorkError(
							"PRECONDITION_FAILED",
							"Could not save the Outlook credential. Unlock the system credential store and sign in again.",
						);
					const previousAccountId = latest.connections.outlook.verifiedAccountId;
					const changedAccount = !!previousAccountId && previousAccountId !== accountId;
					latest.connections.outlook.account = account;
					latest.connections.outlook.verifiedAccountId = accountId;
					latest.updatedAt = nextTimestamp(this.now(), latest.updatedAt);
					await this.store.updateProfile(profile.id, latest, (data) => {
						delete data.cursors.sources.outlook;
						if (!changedAccount) return;
						for (const record of data.items.records) {
							if (record.item.source !== "outlook" || record.item.sourceKey.startsWith("retired:")) continue;
							record.item.sourceKey = `retired:${record.item.id}`;
							record.item.sourceClosed = true;
							record.item.changeNote = "The Outlook account changed. This item belongs to the previous account.";
							record.item.updatedAt = nextTimestamp(this.now(), record.item.updatedAt);
							record.inactiveSince ??= this.now();
						}
						for (const disposition of data.items.dispositions)
							if (disposition.source === "outlook") disposition.sourceKey = `retired:${disposition.id}`;
					});
					this.scheduler.resetCredential(profile.id, "outlook");
				}),
			),
		);
	}

	cancelDeviceLogin(input: z.infer<typeof wire.workDeviceLoginCancelRequestSchema>) {
		return this.deviceLogins.cancel(input.profileId, input.loginId);
	}

	private readCredentials(
		profile: WorkProfileSettings,
		slots: readonly wire.WorkCredentialSlot[],
		signal: AbortSignal,
	): WorkCredentialAccess {
		const isCurrent = async () => {
			if (signal.aborted || this.suspended.has(profile.id)) return false;
			const latest = (await this.store.catalog()).profiles.find(({ id }) => id === profile.id);
			return latest?.updatedAt === profile.updatedAt && !signal.aborted && !this.suspended.has(profile.id);
		};
		const credentials = this.deps.credentials.forProfile(
			profile.id,
			slots.includes("outlook") ? isCurrent : undefined,
		);
		return {
			read: async (slot, options) => {
				if (!slots.includes(slot) || !(await isCurrent())) return { status: "missing" };
				const read = await credentials.read(slot, options);
				return (await isCurrent()) ? read : { status: "missing" };
			},
			rotate: credentials.rotate,
		};
	}

	async testConnection(input: z.infer<typeof wire.workTestConnectionRequestSchema>) {
		const profile = await this.profile(input.profileId);
		const connector = this.connectors.get(slotSource(input.slot));
		if (!connector || !configuredSlots(profile).includes(input.slot))
			return { ok: false, identity: null, message: "Save the connection settings first." };
		const signal = AbortSignal.any([this.shutdown.signal, AbortSignal.timeout(45 * SECOND)]);
		const slots = connector.source === "datadog" ? ["datadog_api", "datadog_app"] : [input.slot];
		try {
			const result = await connector.testConnection(
				{
					profile,
					credentials: this.readCredentials(profile, slots, signal),
					http: this.readHttp,
					signal,
					now: this.now,
				},
				input.slot,
			);
			return { ...result, message: result.message.slice(0, 1000), identity: result.identity?.slice(0, 255) ?? null };
		} catch {
			return { ok: false, identity: null, message: "Could not test this connection." };
		}
	}

	private async check(
		profile: WorkProfileSettings,
		connector: WorkSourceConnector,
		signal: AbortSignal,
	): Promise<WorkSourceFailure | null> {
		const started = this.now();
		const source = connector.source;
		const data = await this.store.read(profile.id);
		const previous = data.cursors.sources[source];
		if (
			!this.allowed(profile.id) ||
			signal.aborted ||
			(await this.profile(profile.id)).updatedAt !== profile.updatedAt
		)
			return null;
		const softStop = AbortSignal.timeout(WORK_SYNC_CHECKPOINT_MS);
		const hardStop = AbortSignal.timeout(WORK_SYNC_LIMIT_MS);
		const boundedSignal = AbortSignal.any([signal, softStop]);
		const budget = limitWorkSyncRequests(this.readHttp);
		const jenkins = source === "jenkins" ? jenkinsControllerPlan(profile, previous?.jenkinsStops, started) : null;
		const hasEligibleController = !jenkins?.ids.length || jenkins.skipped.length < jenkins.ids.length;
		type SyncReply = Awaited<ReturnType<WorkSourceConnector["sync"]>>;
		let reply: SyncReply;
		const emptyProgress: WorkSourceSyncResult = {
			observations: [],
			closedKeys: [],
			complete: false,
			cursor: previous?.cursor ?? null,
			warning: null,
		};
		const timeFailure = { kind: "unreachable", message: "The source check timed out." } as const;
		try {
			reply = !hasEligibleController
				? { ok: true, result: emptyProgress }
				: ((await settleWorkSync(
						connector.sync({
							profile,
							credentials: this.readCredentials(
								profile,
								configuredSlots(profile).filter((slot) => slotSource(slot) === source),
								boundedSignal,
							),
							http: budget.client,
							signal: boundedSignal,
							now: this.now,
							cursor: previous?.cursor ?? null,
							checkpointAt: started + WORK_SYNC_CHECKPOINT_MS,
							skipControllerIds: jenkins?.skipped,
							lookbackSince: Math.max(
								0,
								(previous?.health.lastSuccessAt ?? started) -
									profile.schedule.initialLookbackHours * 60 * MINUTE,
							),
							openSourceKeys: data.items.records.flatMap(({ item }) =>
								item.source === source && !item.sourceClosed ? [item.sourceKey] : [],
							),
						}),
						AbortSignal.any([signal, hardStop]),
					)) ?? { ok: false, failure: timeFailure });
		} catch {
			reply = { ok: false, failure: { kind: "error", message: "Work could not check this source." } };
		}
		if (signal.aborted) return null;
		if (
			budget.hitLimit() &&
			!boundedSignal.aborted &&
			(reply.ok || !["rate_limited", "auth_required"].includes(reply.failure.kind))
		) {
			const progress = reply.ok ? reply.result : reply.partialResult;
			reply = {
				ok: true,
				result: {
					observations: progress?.observations ?? [],
					closedKeys: progress?.closedKeys ?? [],
					outOfScopeKeys: source === "jenkins" ? progress?.outOfScopeKeys : undefined,
					cursor: progress?.cursor ?? previous?.cursor ?? null,
					complete: false,
					warning: WORK_REQUEST_BUDGET_MESSAGE,
					controllerFailures: progress?.controllerFailures,
					prCoverage: progress?.prCoverage,
				},
			};
		}
		if (softStop.aborted) {
			const progress = reply.ok ? reply.result : reply.partialResult;
			reply = { ok: false, failure: timeFailure, partialResult: progress };
		}
		if (jenkins) {
			let progress = reply.ok ? reply.result : reply.partialResult;
			// Legacy/global failures can prove a controller is blocked only when exactly one was attempted.
			if (
				!reply.ok &&
				["auth_required", "rate_limited"].includes(reply.failure.kind) &&
				!progress?.controllerFailures
			) {
				const attempted = jenkins.ids.filter((id) => !jenkins.skipped.includes(id));
				const first = attempted[0];
				if (attempted.length === 1 && first)
					progress = { ...(progress ?? emptyProgress), controllerFailures: { [first]: reply.failure } };
				else if (attempted.length > 1)
					reply = {
						ok: true,
						result: { ...(progress ?? emptyProgress), complete: false, warning: reply.failure.message },
					};
			}
			const { stopped, warning } = reconcileJenkinsControllers(jenkins, progress, this.now());
			if (stopped) reply = { ok: false, failure: stopped, partialResult: progress };
			else if (warning && (reply.ok || progress?.controllerFailures))
				reply = {
					ok: true,
					result: {
						...(progress ?? emptyProgress),
						complete: false,
						warning: [warning, progress?.warning].filter(Boolean).join(" "),
					},
				};
		}
		const readWatermark = previous?.lastReadAt ?? previous?.health.lastSuccessAt ?? null;
		const incremental =
			readWatermark !== null && started - readWatermark >= 0 && started - readWatermark <= CATCH_UP_QUIET_AFTER;
		const observationResult = reply.ok
			? reply.result
			: reply.partialResult && { ...reply.partialResult, complete: false };
		const freshHints = new Map(
			observationResult?.observations.map((entry) => [entry.sourceKey, entry.freshForAutomation]),
		);
		if (this.allowed(profile.id) && !boundedSignal.aborted && freshHints.size) {
			if (incremental || [...freshHints.values()].includes(true))
				await this.suggestions.prepareAutomaticAgents(profile);
			else if (observationResult?.observations.some(({ kind }) => kind === "meeting"))
				await this.suggestions.prepareAutomaticAgents(profile, ["meeting_prep"]);
		}
		const committed = await this.store.update(profile.id, (current, latest) => {
			if (!this.allowed(latest.id) || latest.paused || signal.aborted || latest.updatedAt !== profile.updatedAt)
				return null;
			let notifications: RuntimeWorkNotification[] = [];
			const status = reply.ok ? (reply.result.complete ? "ok" : "incomplete") : reply.failure.kind;
			const prior = current.cursors.sources[source];
			const now = this.now();
			const health: WorkSourceHealth = {
				source,
				status,
				lastAttemptAt: started,
				prCoverage: observationResult?.prCoverage,
				lastSuccessAt: status === "ok" ? now : (prior?.health.lastSuccessAt ?? null),
				nextCheckAt:
					!reply.ok && reply.failure.kind === "rate_limited" ? now + (reply.failure.retryAfterMs ?? MINUTE) : null,
				message: (reply.ok ? reply.result.warning : reply.failure.message)?.slice(0, 1000) ?? null,
			};
			// Connectors define cursors so successful partitions can advance on partial reads without skipping failed partitions.
			current.cursors.sources[source] = {
				health,
				cursor: observationResult ? (observationResult.cursor ?? null) : (prior?.cursor ?? null),
				jenkinsStops: jenkins ? Object.fromEntries(jenkins.stops) : undefined,
				lastReadAt:
					observationResult &&
					(observationResult.complete ||
						observationResult.observations.length > 0 ||
						observationResult.closedKeys.length > 0)
						? started
						: prior?.lastReadAt,
			};
			if (observationResult) {
				const observations = observationResult.observations.map((entry) => ({
					...entry,
					url: safeIntegrationNavigationUrl(entry.url, true),
				}));
				const changes = reconcileWorkItems(current, latest, source, { ...observationResult, observations }, now);
				const recent = changes.filter(
					({ item, previous }) =>
						item.kind === "meeting" ||
						(freshHints.get(item.sourceKey) ??
							(incremental && (previous !== null || item.sourceUpdatedAt >= (readWatermark ?? started)))),
				);
				this.suggestions.onObservations(current, latest, recent);
				notifications = recordWorkObservationNotifications(current, latest, recent, now);
				if (observationResult.closedKeys.length || changes.some(({ item }) => item.sourceClosed))
					this.lastReviewCleanupAt = -Infinity;
			}
			const timeChanges = maintainWorkItems(current, latest, now);
			this.suggestions.onObservations(current, latest, timeChanges);
			notifications.push(...recordWorkObservationNotifications(current, latest, timeChanges, now));
			this.checkMetrics.set(source, {
				checks: (this.checkMetrics.get(source)?.checks ?? 0) + 1,
				durationMs: Math.max(0, now - started),
				status,
			});
			return notifications;
		});
		if (committed && this.allowed(profile.id) && !signal.aborted) {
			for (const event of committed) this.deps.publishNotification?.(event);
			this.suggestions.kick(profile.id);
		}
		return committed && !reply.ok ? reply.failure : null;
	}

	async refresh(input: z.infer<typeof wire.workRefreshRequestSchema>) {
		const profile = await this.profile(input.profileId);
		this.requireEnabled(profile);
		await this.scheduler.runProfile(profile, input.source, true);
		return OK;
	}

	/** Both removal and relocation retire the old checkout's routing and temporary review worktrees. */
	async clearProjectRoutes(projectId: string, removed = false) {
		return this.admin(async () => {
			if (this.shutdown.signal.aborted) return;
			const profiles = (await this.catalog()).profiles;
			if (removed) await this.removeTaskLinks(projectId);
			const affected = profiles.filter(
				(profile) =>
					profile.watch.pullRequests.repositories.some((repo) => repo.projectId === projectId) ||
					profile.watch.jira.routes.some((route) => route.projectId === projectId) ||
					profile.watch.jenkins.jobs.some((job) => job.projectId === projectId) ||
					profile.templates.some((template) => template.projectId === projectId),
			);
			if (!affected.length) return;
			for (const { id } of affected) {
				this.suspended.add(id);
				this.scheduler.abortProfile(id);
				this.suggestions.abortProfile(id);
			}
			try {
				await Promise.all([this.maintenance, ...affected.map(({ id }) => this.suggestions.drain(id))]);
				const targets = new Map(affected.map((profile) => [profile.id, profile]));
				const openItems = (
					await Promise.all(
						profiles.map(async ({ id }) => {
							const profile = targets.get(id);
							return (await this.store.readOpenReviewItems(id)).filter(
								(item) => !profile || trackedRepository(item, profile)?.projectId !== projectId,
							);
						}),
					)
				).flat();
				await this.deps.review.cleanup(profiles, openItems);
				await this.store.updateCatalog((catalog) => {
					for (const profile of catalog.profiles) {
						if (!targets.has(profile.id)) continue;
						for (const repo of profile.watch.pullRequests.repositories)
							if (repo.projectId === projectId) repo.projectId = null;
						for (const job of profile.watch.jenkins.jobs) if (job.projectId === projectId) job.projectId = null;
						profile.watch.jira.routes = profile.watch.jira.routes.filter(
							(route) => route.projectId !== projectId,
						);
						for (const template of profile.templates)
							if (template.projectId === projectId) template.projectId = null;
						this.deviceLogins.forget(profile.id);
						profile.updatedAt = nextTimestamp(this.now(), profile.updatedAt);
					}
				});
			} finally {
				for (const { id } of affected) this.suspended.delete(id);
				this.scheduler.wake();
			}
		});
	}

	private async requireReviewCleanup(profileIds: readonly string[], clean: () => Promise<void>, all = false) {
		try {
			await clean();
		} catch (error) {
			const relevant =
				error instanceof WorkReviewCleanupError
					? error.failures.filter(({ profileId }) => all || profileId === null || profileIds.includes(profileId))
					: null;
			// A failed cleanup for a different profile does not endanger this deletion:
			// its checkout records stay in the Work tree untouched.
			if (relevant?.length === 0) return;
			// Keep the T5 custody/cleanup records in the Work tree for the next attempt.
			await this.store.updateCatalog((catalog) => {
				for (const profile of catalog.profiles)
					if (profileIds.includes(profile.id) && !profile.paused) {
						profile.paused = true;
						profile.updatedAt = nextTimestamp(this.now(), profile.updatedAt);
					}
			});
			const detail = relevant
				? ` ${relevant.length} unfinished ${relevant.length === 1 ? "artifact" : "artifacts"} (${[...new Set(relevant.map(({ artifact }) => artifact))].join(", ")}).`
				: "";
			throw new WorkError(
				"PRECONDITION_FAILED",
				`Review checkout cleanup is incomplete.${detail} Work data was kept so you can retry deletion.`,
			);
		}
	}

	private async cleanReviewWorktrees(profiles: readonly WorkProfileSettings[]) {
		const open = (await Promise.all(profiles.map(({ id }) => this.store.readOpenReviewItems(id)))).flat();
		return this.deps.review.cleanup(profiles, open);
	}

	private onIdle(profiles: readonly WorkProfileSettings[]) {
		if (!this.enabled || this.maintenance) return;
		const now = this.now();
		for (const profile of profiles) if (!profile.paused) this.suggestions.kick(profile.id);
		if (now - this.lastMaintenanceAt < MINUTE) return;
		this.lastMaintenanceAt = now;
		this.maintenance = (async () => {
			for (const profile of profiles) {
				const { id } = profile;
				if (!this.allowed(id) || profile.paused) continue;
				const index = await this.store.readMaintenanceIndex(id).catch(() => null);
				if (!index) continue;
				const automaticDaily =
					profile.ai.features.daily_summary.mode === "automatic" && index.items.records.length > 0;
				if (!automaticDaily && !itemMaintenanceDue(index, profile, now)) continue;
				const automaticFeatures: wire.WorkSuggestionFeature[] = [];
				if (automaticDaily) automaticFeatures.push("daily_summary");
				if (index.items.records.some(({ item }) => item.kind === "meeting")) automaticFeatures.push("meeting_prep");
				if (automaticFeatures.length) await this.suggestions.prepareAutomaticAgents(profile, automaticFeatures);
				const events = await this.store
					.update(id, (data, profile) => {
						if (!this.allowed(id) || profile.paused) return [];
						const at = this.now();
						const changes = maintainWorkItems(data, profile, at);
						this.suggestions.onObservations(data, profile, changes);
						this.suggestions.queueDaily(data, profile);
						return recordWorkObservationNotifications(data, profile, changes, at);
					})
					.catch(() => null);
				if (this.allowed(id)) for (const event of events ?? []) this.deps.publishNotification?.(event);
				this.suggestions.kick(id);
			}
			if (this.enabled && now - this.lastReviewCleanupAt >= 30 * MINUTE) {
				this.lastReviewCleanupAt = now;
				await this.cleanReviewWorktrees((await this.catalog()).profiles);
			}
		})()
			.catch(() => {})
			.finally(() => {
				this.maintenance = null;
			});
	}

	private async updateItem(
		id: string,
		update: (
			record: WorkProfileFiles["items"]["records"][number],
			data: WorkProfileFiles,
			profile: WorkProfileSettings,
		) => void,
	) {
		const profileId = await this.locate("items", id);
		const result = await this.store.update(profileId, (data, profile) => {
			const record = data.items.records.find(({ item }) => item.id === id);
			if (!record) throw itemMissing();
			update(record, data, profile);
			return describeItem(record, data, profile);
		});
		if (!result) throw profileMissing();
		return result;
	}

	async listItems(
		input: z.infer<typeof wire.workListItemsRequestSchema>,
		clientId?: string,
	): Promise<WorkListItemsResponse> {
		this.renewVisibility(clientId);
		const profile = await this.profile(input.profileId);
		const data = await this.store.read(profile.id);
		const now = this.now();
		const query = input.query?.trim().toLowerCase();
		const matchesFilter = (item: wire.WorkItem) => {
			const facet = item.facet;
			const { prQueue, jiraBoardId } = input;
			if (facet.source === "pull_request") {
				const repo = input.prRepository;
				if (
					repo &&
					(repo.hostId !== facet.hostId ||
						repo.namespace.toLowerCase() !== facet.namespace.toLowerCase() ||
						repo.repo.toLowerCase() !== facet.repo.toLowerCase())
				)
					return false;
				if (prQueue) return facet.queues.some((queue) => queue === prQueue);
			}
			if (facet.source === "jira" && jiraBoardId) return facet.boardIds.includes(jiraBoardId);
			return true;
		};
		// A child can match its parent even when it belongs to a different tab.
		const childrenByParent = new Map<string, wire.WorkItem[]>();
		if (query) {
			for (const { item } of data.items.records) {
				const { parentItemId } = item;
				if (parentItemId === null) continue;
				const children = childrenByParent.get(parentItemId);
				if (children) children.push(item);
				else childrenByParent.set(parentItemId, [item]);
			}
		}
		const matchesQuery = (item: wire.WorkItem) =>
			!query ||
			[item.title, item.reason, item.body, ...item.messages.map((message) => message.text)].some((text) =>
				text?.toLowerCase().includes(query),
			);
		const orderByReview =
			input.tab === "pull_requests" && !!profile.watch.pullRequests.reviewPolicies?.length && !input.prQueue;
		const waiting = (item: wire.WorkItem) => Number(orderByReview && item.kind === "pr_waiting_for_replies");
		const items = tabRows(data, input.tab, input.includeSnoozed, profile, now, input.prQueue === "excluded")
			.filter(
				(item) => matchesFilter(item) && (matchesQuery(item) || childrenByParent.get(item.id)?.some(matchesQuery)),
			)
			.sort(
				(a, b) =>
					waiting(a) - waiting(b) || Number(b.unread) - Number(a.unread) || b.sourceUpdatedAt - a.sourceUpdatedAt,
			)
			.map((item) => summarize(item, data));
		const counts = Object.fromEntries(
			workListTabSchema.options.map((tab) => [tab, tabRows(data, tab, false, profile, now).length]),
		) as Record<WorkListTab, number>;
		return {
			items,
			counts,
			health: this.health(profile, data),
			cost: this.suggestions.costSummary(data, profile, now),
			dailySummary: data.suggestions
				.filter((entry) => entry.itemId === null && entry.feature === "daily_summary")
				.at(-1),
			jiraColumns: profile.watch.jira.boards.map((board) => ({
				boardId: board.id,
				name: board.name,
				columns: [
					...new Set(
						data.items.records.flatMap(({ item }) =>
							item.facet.source === "jira" && item.facet.boardIds.includes(board.id) && item.facet.column
								? [item.facet.column]
								: [],
						),
					),
				].slice(0, 50),
			})),
			notifications: this.enabled ? recentWorkNotifications(data, profile, now) : [],
			revision: data.items.revision,
		};
	}

	async getItem(id: string) {
		const profile = await this.profile(await this.locate("items", id));
		await this.actions.reconcile(profile.id).catch(() => {});
		const data = await this.store.read(profile.id);
		const record = data.items.records.find(({ item }) => item.id === id);
		if (!record) throw itemMissing();
		return describeItem(record, data, profile);
	}

	async markSeen(id: string, attentionVersion?: string) {
		const profileId = await this.locate("items", id);
		await this.store.updateIndex(profileId, ({ records }) => {
			const item = records.find(({ item }) => item.id === id)?.item;
			if (!item) throw itemMissing();
			if (attentionVersion === undefined || attentionVersion === (item.attentionVersion ?? item.sourceVersion))
				item.unread = false;
		});
		return OK;
	}

	async updateItemState(input: z.infer<typeof wire.workUpdateItemStateRequestSchema>) {
		return this.updateItem(input.itemId, (record) => {
			const now = this.now();
			if (record.item.updatedAt !== input.expectedUpdatedAt)
				throw new WorkError("CONFLICT", "The Work item changed. Refresh and try again.");
			if (input.state === "snoozed") {
				if ((input.snoozedUntil === null || input.snoozedUntil === undefined) && !input.snoozeUntilChange)
					throw new WorkError("BAD_REQUEST", "Choose a future time or snooze until the source changes.");
				if (input.snoozedUntil != null && input.snoozedUntil <= now)
					throw new WorkError("BAD_REQUEST", "Choose a future snooze time.");
				if (record.item.state !== "snoozed") {
					record.resumeState = record.item.state;
					record.resumeStateSource = record.item.stateSource;
				}
				record.item.snoozedUntil = input.snoozedUntil ?? null;
				record.snoozeUntilChange = input.snoozeUntilChange ?? false;
				record.item.snoozeUntilChange = record.snoozeUntilChange;
			}
			setItemState(record, input.state, "user", now);
		});
	}

	async createWaiting(input: z.infer<typeof wire.workCreateWaitingRequestSchema>) {
		await this.profile(input.profileId);
		const result = await this.store.update(input.profileId, (data, profile) => {
			const origin = data.items.records.find(({ item }) => item.id === input.originItemId)?.item ?? null;
			if (input.originItemId && !origin) throw itemMissing();
			const record = waitingRecord(profile.id, input.title, input.askedOf, input.followUpAt, origin, this.now());
			data.items.records.push(record);
			return describeItem(record, data, profile);
		});
		if (!result) throw profileMissing();
		return result;
	}

	async listSuggestions(input: z.infer<typeof wire.workListSuggestionsRequestSchema>) {
		await this.profile(input.profileId);
		const data = await this.store.read(input.profileId);
		return {
			suggestions: data.suggestions
				.filter(
					(entry) =>
						(input.itemId === undefined || entry.itemId === input.itemId) &&
						(!input.feature || entry.feature === input.feature),
				)
				.slice(-input.limit)
				.reverse(),
		};
	}

	async addNoiseRule(input: z.infer<typeof wire.workAddNoiseRuleRequestSchema>) {
		const id = input.profileId;
		return this.admin(() =>
			this.fenced(id, async () => {
				const profile = await this.profile(id);
				if (profile.rules.length >= 500)
					throw new WorkError("PRECONDITION_FAILED", "This Work profile already has 500 noise rules.");
				if (
					profile.rules.some(
						(rule) =>
							rule.kind === input.rule.kind && rule.value.toLowerCase() === input.rule.value.toLowerCase(),
					)
				)
					return this.profileResponse(profile);
				this.deviceLogins.forget(id);
				profile.rules.push({ ...input.rule, id: randomUUID(), createdAt: this.now() });
				profile.updatedAt = nextTimestamp(this.now(), profile.updatedAt);
				await this.store.updateCatalog((catalog) => {
					catalog.profiles = catalog.profiles.map((entry) => (entry.id === id ? profile : entry));
				});
				await this.store.update(id, (data) => {
					for (const record of data.items.records) applyNoise(record, profile, this.now());
				});
				return this.profileResponse(profile);
			}),
		);
	}

	async requestSuggestion(input: z.infer<typeof wire.workRequestSuggestionSchema>) {
		const starting = await this.profile(input.profileId);
		this.requireEnabled(starting);
		await this.suggestions.assertAvailable(starting, input.feature);
		const suggestion = await this.store.update(input.profileId, (data, profile) => {
			this.requireEnabled(profile);
			if (profile.updatedAt !== starting.updatedAt)
				throw new WorkError("CONFLICT", "The Work profile changed. Try again.");
			const item = data.items.records.find((entry) => entry.item.id === input.itemId)?.item ?? null;
			if (input.itemId && !item) throw itemMissing();
			return this.suggestions.request(data, profile, item, input.feature, input.question ?? null);
		});
		if (!suggestion) throw profileMissing();
		this.suggestions.kick(input.profileId);
		return suggestion;
	}

	async cancelSuggestion(id: string) {
		const profileId = await this.locate("suggestions", id);
		this.suggestions.abort(id);
		const result = await this.store.update(profileId, (data) => {
			const entry = data.suggestions.find((suggestion) => suggestion.id === id);
			if (!entry) throw new WorkError("NOT_FOUND", "The suggestion no longer exists.");
			cancelSuggestionRecord(entry, this.now(), "You cancelled this Work suggestion.");
			return entry;
		});
		if (!result) throw profileMissing();
		return result;
	}

	async actionHistory(input: z.infer<typeof wire.workActionHistoryRequestSchema>) {
		await this.profile(input.profileId);
		await this.actions.reconcile(input.profileId).catch(() => {});
		const quarantinedCount = await this.store.countQuarantinedActions(input.profileId);
		return {
			actions: (await this.store.readActions(input.profileId)).slice(-input.limit).reverse(),
			quarantinedCount,
		};
	}

	async listJiraTransitions(input: z.infer<typeof wire.workJiraTransitionsRequestSchema>) {
		const profile = await this.profile(input.profileId);
		this.requireEnabled(profile);
		return this.actions.listJiraTransitions(
			profile,
			input.key,
			AbortSignal.any([this.shutdown.signal, AbortSignal.timeout(45 * SECOND)]),
		);
	}

	async buildTaskDraft(input: z.infer<typeof wire.workBuildTaskDraftRequestSchema>) {
		const profile = await this.profile(await this.locate("items", input.itemId));
		this.requireEnabled(profile);
		const data = await this.store.read(profile.id);
		const item = data.items.records.find((entry) => entry.item.id === input.itemId)?.item;
		if (!item) throw itemMissing();
		const route = jiraRoute(item, profile);
		const templateId = input.templateId ?? route?.templateId;
		const template = templatesFor(item, profile).find((entry) => entry.id === templateId) ?? null;
		if (input.templateId && !template)
			throw new WorkError("BAD_REQUEST", "This task template is not available for the item.");
		const groupKeys = new Set(item.groupKeys);
		const related =
			groupKeys.size && (item.source === "pagerduty" || item.source === "datadog")
				? data.items.records.flatMap(({ item: candidate, ownGroupKey }) =>
						ownGroupKey && groupKeys.has(ownGroupKey) && candidate.id !== item.id ? [candidate] : [],
					)
				: [];
		const projectId = workTaskProject(item, profile, template, related);
		const projectPath = projectId ? await this.deps.resolveProjectPath(projectId) : null;
		const current = await this.profile(profile.id);
		this.requireEnabled(current);
		if (current.updatedAt !== profile.updatedAt)
			throw new WorkError("CONFLICT", "The Work profile changed. Try again.");
		const facet = item.facet;
		const branchPrepared = !!(
			projectPath &&
			facet.source === "pull_request" &&
			(await this.deps.preparePullRequestBranch?.(
				projectPath,
				facet.sourceBranch,
				facet.headCommit,
				this.shutdown.signal,
			))
		);
		const buildCommitAvailable = !!(
			projectPath &&
			facet.source === "jenkins" &&
			facet.commit &&
			(await this.deps.hasCommit?.(projectPath, facet.commit, this.shutdown.signal))
		);
		return buildWorkTaskDraft(
			item,
			profile,
			template,
			data.suggestions.filter((entry) => entry.itemId === item.id),
			this.now(),
			!!projectPath,
			branchPrepared,
			projectId,
			item.parentItemId
				? data.items.records.find(({ item: candidate }) => candidate.id === item.parentItemId)?.item
				: undefined,
			buildCommitAvailable,
		);
	}

	async linkTask(input: z.infer<typeof wire.workLinkTaskRequestSchema>) {
		const project = await this.deps.listProjectTasks(input.projectId);
		if (project?.get(input.taskId) !== input.taskCreatedAt)
			throw new WorkError("NOT_FOUND", "The exact Quarterdeck task was not found in this project.");
		const id = await this.locate("items", input.itemId);
		const { items } = await this.store.readIndex(id);
		const known = items.records.find(({ item }) => item.id === input.itemId)?.item.taskLinks ?? [];
		const boards = new Map<string, ReadonlyMap<string, number> | null | undefined>([[input.projectId, project]]);
		await Promise.all(
			[...new Set(known.map((link) => link.projectId))]
				.filter((id) => !boards.has(id))
				.map(async (id) => boards.set(id, await this.deps.listProjectTasks(id).catch(() => undefined))),
		);
		const linkKey = (link: wire.WorkItemTaskLink) =>
			JSON.stringify([link.projectId, link.taskId, link.taskCreatedAt]);
		const dead = new Set(
			known
				.filter((link) => {
					const board = boards.get(link.projectId);
					return board !== undefined && board?.get(link.taskId) !== link.taskCreatedAt;
				})
				.map(linkKey),
		);
		return this.updateItem(input.itemId, ({ item }) => {
			item.taskLinks = item.taskLinks.filter((link) => !dead.has(linkKey(link)));
			const existing = item.taskLinks.find(
				(link) => link.projectId === input.projectId && link.taskId === input.taskId,
			);
			if (existing?.taskCreatedAt === input.taskCreatedAt) return;
			if (!existing && item.taskLinks.length >= 20)
				throw new WorkError("PRECONDITION_FAILED", "This item already links to the maximum of 20 tasks.");
			item.taskLinks = item.taskLinks.filter((link) => link !== existing);
			item.taskLinks.push({
				projectId: input.projectId,
				taskId: input.taskId,
				taskCreatedAt: input.taskCreatedAt,
				linkedAt: this.now(),
			});
			item.updatedAt = nextTimestamp(this.now(), item.updatedAt);
		});
	}

	async unlinkTask(input: z.infer<typeof wire.workUnlinkTaskRequestSchema>) {
		return this.updateItem(input.itemId, ({ item }) => {
			const links = item.taskLinks.filter(
				(link) =>
					link.projectId !== input.projectId ||
					link.taskId !== input.taskId ||
					link.taskCreatedAt !== input.taskCreatedAt,
			);
			if (links.length === item.taskLinks.length) return;
			item.taskLinks = links;
			item.updatedAt = nextTimestamp(this.now(), item.updatedAt);
		});
	}

	/** Existing lifecycle ownership calls this only for an exact permanently deleted card. */
	async removeTaskLinks(projectId: string, taskId?: string, taskCreatedAt?: number) {
		const { profiles } = await this.catalog();
		const matches = (link: wire.WorkItemTaskLink) =>
			link.projectId === projectId &&
			(taskId === undefined || (link.taskId === taskId && link.taskCreatedAt === taskCreatedAt));
		for (const { id } of profiles) {
			const read = await this.store.readIndex(id).catch(() => null);
			if (
				!read ||
				![...read.items.records.map(({ item }) => item), ...read.items.dispositions].some((entry) =>
					entry.taskLinks.some(matches),
				)
			)
				continue;
			await this.store.updateIndex(id, ({ records, dispositions }) => {
				for (const entry of [...records.map(({ item }) => item), ...dispositions])
					entry.taskLinks = entry.taskLinks.filter((link) => !matches(link));
			});
		}
	}

	async taskLinks(projectId: string): Promise<z.infer<typeof wire.workTaskLinksResponseSchema>> {
		if (!this.enabled) return { links: [] };
		const tasks = await this.deps.listProjectTasks(projectId);
		if (!tasks) return { links: [] };
		const { profiles } = await this.catalog();
		const links = await Promise.all(
			profiles.map(async ({ id }) => {
				const data = await this.store.readIndex(id).catch(() => null);
				if (!data) return [];
				return [...data.items.records.map(({ item }) => item), ...data.items.dispositions].flatMap((item) =>
					item.taskLinks
						.filter((link) => link.projectId === projectId && tasks.get(link.taskId) === link.taskCreatedAt)
						.map((link) => ({
							taskId: link.taskId,
							taskCreatedAt: link.taskCreatedAt,
							itemId: item.id,
							profileId: id,
							title: item.title,
							url: item.url,
							sourceClosed: item.sourceClosed,
							source: item.source,
						})),
				);
			}),
		);
		return { links: links.flat() };
	}

	async feedback(
		input: z.infer<typeof wire.workFeedbackRequestSchema>,
	): Promise<z.infer<typeof wire.workFeedbackResponseSchema>> {
		const { item, suggestions } = await this.getItem(input.itemId);
		if (input.suggestionId && !suggestions.some((entry) => entry.id === input.suggestionId))
			throw new WorkError("BAD_REQUEST", "This suggestion does not belong to the Work item.");
		if (input.kind === "should_have_shown" || input.suggestionId)
			return { proposedRule: null, message: "Review your profile rules and AI prompt notes. Nothing was changed." };
		const facet = item.facet;
		const candidate =
			facet.source === "slack"
				? { kind: "mute_channel" as const, value: facet.channelId }
				: facet.source === "pull_request"
					? { kind: "repository" as const, value: `${facet.namespace}/${facet.repo}` }
					: facet.source === "outlook" && facet.entity === "mail"
						? { kind: "sender" as const, value: (facet.sender ?? facet.from)?.address }
						: { kind: "service" as const, value: workServiceSubject(facet) };
		const proposedRule = candidate?.value
			? {
					...candidate,
					value: candidate.value.slice(0, 500),
					id: randomUUID(),
					note: input.note?.slice(0, 500) ?? null,
					createdAt: this.now(),
				}
			: null;
		return {
			proposedRule,
			message: proposedRule
				? "Review this suggested rule before adding it to your Work profile."
				: "There is no specific rule to suggest for this item. Nothing was changed.",
		};
	}

	getDiagnosticsSnapshot() {
		return { enabled: this.enabled, sources: Object.fromEntries(this.checkMetrics) };
	}

	close(persistenceAllowed = true): Promise<void> {
		if (this.closing) return this.closing;
		this.persistenceAllowed = persistenceAllowed;
		this.shutdown.abort();
		this.deviceLogins.close();
		const wasEnabled = this.enabled;
		this.enabled = false;
		this.suggestions.abortProfile();
		this.closing = (async () => {
			await Promise.all([
				this.scheduler.close(),
				this.suggestions.drain(),
				this.actions.close(persistenceAllowed ? 10_000 : 0),
				this.maintenance,
				this.administration,
			]);
			if (persistenceAllowed && wasEnabled)
				for (const { id } of (await this.catalog()).profiles)
					await this.cancelProfileSuggestions(id, "Quarterdeck shut down before the suggestion finished.");
		})();
		return this.closing;
	}
}
