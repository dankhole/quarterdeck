import type { WorkSlackChannelGroup } from "../../../core/api/work.js";
import type { WorkSourceContext } from "../../types.js";
import { SlackReadError, type SlackReader } from "./api.js";
import {
	type Conversation,
	type Cursor,
	type GroupCursor,
	isDm,
	type Lane,
	newestFirst,
	newLane,
	userInfoSchema,
} from "./cursor.js";
import { enabledMention } from "./discovery.js";
import { type DuePartition, duePartition, oldestDue } from "./freshness.js";
import { readMessageWindow } from "./history.js";
import { classifyMention, groupMatches } from "./matching.js";
import type { Route, SlackObservations } from "./observations.js";

interface HistoryJob extends DuePartition {
	conversation: Conversation;
	lane: Lane;
	group?: { settings: WorkSlackChannelGroup; state: GroupCursor };
}

export function configureGroups(cursor: Cursor, groups: readonly WorkSlackChannelGroup[]): Set<string> {
	const channels = new Set<string>();
	const keys = new Set<string>();
	let changed = false;
	for (const group of groups) {
		const channelIds = [...new Set(group.channelIds.filter((id) => /^[CG][A-Z0-9]{0,63}$/.test(id)))].sort();
		for (const channel of channelIds) channels.add(channel);
		const key = `group:${group.id}`;
		keys.add(key);
		const signature = JSON.stringify([group.rule, channelIds]);
		if (cursor.groups[key]?.signature === signature) continue;
		cursor.groups[key] = {
			signature,
			checkedAt: null,
			roundDueAt: null,
			remaining: null,
			lanes: Object.fromEntries(channelIds.map((id) => [id, newLane()])),
		};
		changed = true;
	}
	for (const key in cursor.groups) {
		if (!keys.has(key)) {
			delete cursor.groups[key];
			changed = true;
		}
	}
	if (changed) {
		cursor.joinedDiscovery.checkedAt = null;
		cursor.joinedDiscovery.cursor = null;
		cursor.joinedDiscovery.joined = cursor.joinedDiscovery.joined.filter((id) => channels.has(id));
	}
	return channels;
}

export function historyJobs(cursor: Cursor, { profile }: WorkSourceContext, now: number): HistoryJob[] {
	const candidates: HistoryJob[] = [];
	const settings = profile.watch.slack;
	if (settings.directMessages) {
		for (const conversation of Object.values(cursor.dms)) {
			cursor.dmLanes[conversation.id] ??= newLane();
			const lane = cursor.dmLanes[conversation.id];
			const due = duePartition(lane, now, profile.schedule.slackMinutes, lane.window !== null);
			if (due) candidates.push({ ...due, conversation, lane });
		}
	}
	for (const group of settings.channelGroups) {
		const state = cursor.groups[`group:${group.id}`];
		if (!state) continue;
		const dueAt =
			state.roundDueAt ?? (state.checkedAt === null ? now : state.checkedAt + group.intervalMinutes * 60_000);
		if (!state.remaining && dueAt > now) continue;
		state.remaining ??= Object.keys(state.lanes);
		state.roundDueAt = dueAt;
		if (!state.remaining.length) {
			state.checkedAt = now;
			state.roundDueAt = null;
			state.remaining = null;
			continue;
		}
		for (const id of state.remaining) {
			const conversation: Conversation = {
				id,
				name: null,
				kind: id.startsWith("G") ? "private_channel" : "channel",
				peer: null,
			};
			state.lanes[id] ??= newLane();
			const lane = state.lanes[id];
			candidates.push({
				dueAt,
				lastAttemptAt: lane.lastAttemptAt,
				conversation,
				lane,
				group: { settings: group, state },
			});
		}
	}
	return candidates.sort(oldestDue);
}

export async function pollHistory(
	api: SlackReader,
	job: HistoryJob,
	context: WorkSourceContext,
	cursor: Cursor,
	observations: SlackObservations,
	user: string,
	now: number,
	fallback: boolean,
) {
	const { conversation, lane } = job;
	const page = await readMessageWindow(api, conversation.id, null, lane, now, context.lookbackSince);
	const watch = context.profile.watch.slack;
	const fallbackJoined = fallback && cursor.joinedDiscovery.joined.includes(conversation.id);
	for (const message of page.messages) {
		let route: Route | null = null;
		if (job.group) {
			const mention = classifyMention(message.text, user, context.profile.connections.slack?.userGroupIds ?? []);
			if (fallbackJoined) route = enabledMention(message.text, user, context.profile);
			if (groupMatches(job.group.settings.rule, message.text, mention)) {
				route = { kind: route?.kind ?? "slack_channel", groupId: job.group.settings.id };
			}
		}
		observations.read(conversation, message, route, watch.threads);
	}
	for (const ts of page.missing) observations.remove(conversation, ts);
	if (page.complete && job.group) {
		const { state } = job.group;
		state.remaining = state.remaining?.filter((id) => id !== conversation.id) ?? [];
		if (!state.remaining.length) {
			state.checkedAt = now;
			state.roundDueAt = null;
			state.remaining = null;
		}
	}
	return page;
}

export async function pollReplies(
	api: SlackReader,
	cursor: Cursor,
	context: WorkSourceContext,
	observations: SlackObservations,
	now: number,
): Promise<{ complete: boolean; warning: string | null } | null> {
	const { profile } = context;
	const watch = profile.watch.slack;
	const open = new Set(context.openSourceKeys);
	const candidates = Object.entries(cursor.items)
		.flatMap(([key, item]) => {
			if (!item.threadTs || item.deleted) return [];
			const dm = isDm(item.conversation);
			const regular = dm
				? watch.directMessages
				: (watch.threads && item.participating) ||
					(watch.mentions && item.kind === "slack_mention") ||
					(watch.groupMentions && item.kind === "slack_group_mention");
			const intervals = regular ? [profile.schedule.slackMinutes] : [];
			if (!dm && item.hasReplies) {
				for (const group of watch.channelGroups) {
					if (item.groupIds.includes(group.id) && group.channelIds.includes(item.conversation.id))
						intervals.push(group.intervalMinutes);
				}
			}
			if (!intervals.length) return [];
			cursor.threads[key] ??= newLane();
			const lane = cursor.threads[key];
			const due = duePartition(lane, now, Math.min(...intervals), lane.window !== null);
			return due ? [{ ...due, key, item, root: item.threadTs, lane }] : [];
		})
		.sort(
			(a, b) =>
				oldestDue(a, b) || Number(open.has(b.key)) - Number(open.has(a.key)) || b.item.touchedAt - a.item.touchedAt,
		);
	const next = candidates[0];
	if (!next) return null;
	if (!api.canRead("conversations.replies")) return { complete: false, warning: null };
	const { item, root, lane } = next;
	let page: Awaited<ReturnType<typeof readMessageWindow>>;
	try {
		page = await readMessageWindow(api, item.conversation.id, root, lane, now, context.lookbackSince);
	} catch (error) {
		if (!(error instanceof SlackReadError) || error.code !== "thread_not_found") throw error;
		// Slack also returns this for non-threadable messages. Only close a thread
		// when we previously observed its replies and know there was a thread.
		if (!item.hasReplies || !lane.latestTs) throw error;
		observations.remove(item.conversation, root, root);
		return { complete: candidates.length <= 1, warning: null };
	}
	// Apply the user's first reply before later replies in the same page, so
	// activity from before they joined the thread does not count as attention.
	for (const message of page.messages.sort((a, b) => newestFirst(b.ts, a.ts))) {
		observations.read(item.conversation, message, null, watch.threads, root);
	}
	for (const ts of page.missing) observations.remove(item.conversation, ts, root);
	return { complete: page.complete && candidates.length <= 1, warning: page.warning };
}

const usersLimit = 256;
const itemsLimit = 240;

export async function lookupUser(
	api: SlackReader,
	cursor: Cursor,
	observations: SlackObservations,
	id: string,
	now: number,
): Promise<void> {
	const { user } = await api.read("users.info", userInfoSchema, { user: id });
	const name =
		[user.profile?.display_name, user.profile?.real_name, user.real_name, user.name]
			.map((value) => value?.trim())
			.find(Boolean)
			?.slice(0, 255) ?? null;
	if (name !== (cursor.users[id]?.name ?? null)) observations.nameUpdated(id);
	cursor.users[id] = { name, expiresAt: now + (name ? 24 * 60 * 60_000 : 60 * 60_000) };
}

export function boundCursor(cursor: Cursor, openKeys: readonly string[]): boolean {
	const open = new Set(openKeys);
	const items = Object.entries(cursor.items).sort(
		([keyA, a], [keyB, b]) => Number(open.has(keyB)) - Number(open.has(keyA)) || b.touchedAt - a.touchedAt,
	);
	for (const [key] of items.slice(itemsLimit)) {
		delete cursor.items[key];
		delete cursor.threads[key];
	}
	const userEntries = Object.entries(cursor.users).sort(([, a], [, b]) => b.expiresAt - a.expiresAt);
	for (const [key] of userEntries.slice(usersLimit)) delete cursor.users[key];
	return items.length > itemsLimit;
}
