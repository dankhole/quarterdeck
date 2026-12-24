import type { WorkSourceConnector, WorkSourceContext, WorkSourceSyncResult } from "../../types.js";
import { createSlackReader, isFatalRead, SlackReadError, type SlackReader } from "./api.js";
import { authSchema, emptyReadTimes, readCursor } from "./cursor.js";
import { discoverConversations, discoverSearch } from "./discovery.js";
import { workspaceOrigin } from "./matching.js";
import { SlackObservations } from "./observations.js";
import { boundCursor, configureGroups, historyJobs, lookupUser, pollHistory, pollReplies } from "./polling.js";

type Sync = Awaited<ReturnType<WorkSourceConnector["sync"]>>;

async function syncSlack(context: WorkSourceContext): Promise<Sync> {
	const { profile } = context;
	const watch = profile.watch.slack;
	const workspace = workspaceOrigin(profile.connections.slack?.workspaceUrl ?? "");
	if (!workspace)
		return { ok: false, failure: { kind: "error", message: "Set an HTTPS Slack workspace URL in Work settings." } };
	const cursor = readCursor(context.cursor, workspace);
	const now = context.now();
	let observations: SlackObservations | undefined;
	let api: SlackReader | undefined;
	let complete = true;
	const warnings = new Set<string>();
	let lastFailure: SlackReadError | undefined;

	function record(status: { complete: boolean; warning?: string | null } | null): void {
		if (!status) return;
		complete &&= status.complete;
		if (status.warning) warnings.add(status.warning);
	}
	async function attempt<T>(fn: () => Promise<T>): Promise<T | undefined> {
		try {
			return await fn();
		} catch (error) {
			if (!(error instanceof SlackReadError) || isFatalRead(error)) throw error;
			if (error.failure.kind === "unreachable") lastFailure = error;
			complete = false;
			warnings.add(error.message);
			return undefined;
		}
	}
	function finish(): WorkSourceSyncResult {
		const saved = observations?.results() ?? [];
		if (boundCursor(cursor, context.openSourceKeys)) {
			warnings.add("Slack reached its tracking limit; older conversations and threads may not be rechecked.");
		}
		return {
			observations: saved,
			complete,
			cursor,
			closedKeys: [],
			warning: warnings.size
				? [...warnings].join(" ").slice(0, 1000)
				: complete
					? null
					: "Slack has more messages to check on the next sync.",
		};
	}

	try {
		const reader = await createSlackReader(context, cursor.nextReadAt);
		api = reader;
		const identity = await api.read("auth.test", authSchema);
		const configuredUser = profile.connections.slack?.userId.trim();
		if (configuredUser && configuredUser !== identity.user_id) {
			return {
				ok: false,
				failure: {
					kind: "auth_required",
					message: "The Slack token belongs to a different user than the ID in Work settings.",
				},
			};
		}
		if (cursor.user && cursor.user !== identity.user_id) {
			Object.assign(cursor, { ...readCursor(null, workspace), nextReadAt: cursor.nextReadAt });
		}
		cursor.user = identity.user_id;
		const output = new SlackObservations(cursor, profile, identity.user_id, now);
		observations = output;
		const channels = configureGroups(cursor, watch.channelGroups);
		if (watch.directMessages)
			record((await attempt(() => discoverConversations(reader, cursor, "dm", now, channels))) ?? null);
		record(
			(await attempt(() =>
				discoverSearch(reader, cursor, output, profile, identity.user_id, now, context.lookbackSince),
			)) ?? null,
		);
		const fallback = cursor.searchUnavailable !== null;
		let jobs = historyJobs(cursor, context, now);
		if (fallback && jobs.some((job) => job.group)) {
			const membership = await attempt(() => discoverConversations(reader, cursor, "joined", now, channels));
			record(membership ?? null);
			// Only check membership when a group is due. If the listing is still
			// paging, do not consume its channels' windows before membership is known.
			if (membership && !membership.complete) jobs = jobs.filter((job) => !job.group);
		}
		const job = jobs[0];
		if (job) {
			if (reader.canRead("conversations.history")) {
				record(
					(await attempt(() =>
						pollHistory(reader, job, context, cursor, output, identity.user_id, now, fallback),
					)) ?? null,
				);
			} else complete = false;
			if (jobs.length > 1) complete = false;
		}
		record((await attempt(() => pollReplies(reader, cursor, context, output, now))) ?? null);
		if (!reader.hasReadData() && !output.hasUpdates() && lastFailure) {
			// Keep the partition's turn in the cursor even if its page failed, so
			// a dead channel does not repeatedly starve the rest of the due queue.
			return { ok: false, failure: lastFailure.failure, partialResult: finish() };
		}
		for (const id of output.usersToResolve()) {
			if (!api.canRead("users.info")) break;
			try {
				await lookupUser(api, cursor, output, id, now);
			} catch (error) {
				if (!(error instanceof SlackReadError) || isFatalRead(error)) throw error;
				cursor.users[id] = { name: cursor.users[id]?.name ?? null, expiresAt: now + 60 * 60_000 };
				if (error.code === "missing_scope" || error.code === "not_allowed_token_type") {
					warnings.add(error.message);
					break;
				}
			}
		}
		return { ok: true, result: finish() };
	} catch (error) {
		if (!(error instanceof SlackReadError)) throw error;
		if ((!api?.hasAttemptedData() && !observations?.hasUpdates()) || error.code === "aborted")
			return { ok: false, failure: error.failure };
		complete = false;
		warnings.add(error.message);
		return { ok: false, failure: error.failure, partialResult: finish() };
	}
}

export function createSlackSourceConnector(): WorkSourceConnector {
	return {
		source: "slack",
		isConfigured(profile) {
			const watch = profile.watch.slack;
			return Boolean(
				workspaceOrigin(profile.connections.slack?.workspaceUrl ?? "") &&
					(watch.directMessages ||
						watch.mentions ||
						watch.groupMentions ||
						watch.threads ||
						watch.channelGroups.length),
			);
		},
		sync: syncSlack,
		async testConnection(context, slot) {
			if (slot !== "slack") return { ok: false, message: "Select the Slack credential slot.", identity: null };
			try {
				const api = await createSlackReader(context, emptyReadTimes());
				const identity = await api.read("auth.test", authSchema);
				return {
					ok: true,
					message: "Slack connected.",
					identity: identity.user?.trim().slice(0, 255) || identity.user_id,
				};
			} catch (error) {
				if (!(error instanceof SlackReadError)) throw error;
				return { ok: false, message: error.message, identity: null };
			}
		},
	};
}
