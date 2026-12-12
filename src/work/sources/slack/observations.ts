import { createHash } from "node:crypto";
import type { WorkProfileSettings } from "../../../core/api/work.js";
import type { WorkSourceObservation } from "../../types.js";
import {
	after,
	type Conversation,
	type Cursor,
	isDm,
	type Message,
	newestFirst,
	type SlackItem,
	type SlackKind,
	sourceKey,
	timestampMs,
} from "./cursor.js";
import { classifyMention, groupingKeys, slackPermalink } from "./matching.js";

export type Route = { kind: SlackKind; groupId?: string };
const routeOrder = {
	slack_dm: 5,
	slack_mention: 4,
	slack_group_mention: 3,
	slack_thread: 2,
	slack_channel: 1,
} satisfies Record<SlackKind, number>;
const retainedMessages = 12;
interface Change {
	edited: boolean;
	deleted: boolean;
	lastDeletedTs: string | null;
}

function changedMessage(a: Message, b: Message): boolean {
	return a.text !== b.text || a.editedAt !== b.editedAt || a.user !== b.user || a.bot !== b.bot;
}

export class SlackObservations {
	private readonly updates = new Map<string, Change>();

	constructor(
		private readonly cursor: Cursor,
		private readonly profile: WorkProfileSettings,
		private readonly me: string,
		private readonly now: number,
	) {}

	read(
		conversation: Conversation,
		message: Message,
		route: Route | null,
		trackParticipation: boolean,
		root?: string,
	): void {
		const dm = isDm(conversation);
		const thread = root ?? message.threadTs ?? message.ts;
		const threadKey = sourceKey(conversation.id, thread);
		if (dm && !this.profile.watch.slack.directMessages) return;
		if (message.deleted) {
			this.remove(conversation, message.ts, thread);
			return;
		}
		const participating = trackParticipation && this.fromMe(message);
		if (dm) {
			// A threaded DM remains one conversation item, but reply reads still need a root.
			if (message.replyCount > 0 || (message.threadTs && message.threadTs !== message.ts)) {
				this.cursor.items[threadKey] ??= this.newItem(conversation, thread, "slack_thread");
				const item = this.cursor.items[threadKey];
				item.hasReplies = true;
				item.touchedAt = this.now;
			}
			this.upsert(sourceKey(conversation.id, null), conversation, null, message, { kind: "slack_dm" }, false);
			return;
		}
		this.upsert(threadKey, conversation, thread, message, route, participating);
	}

	remove(conversation: Conversation, ts: string, root?: string): void {
		const dm = isDm(conversation);
		const key = sourceKey(conversation.id, dm ? null : (root ?? ts));
		const item = this.cursor.items[key];
		if (item) this.deleteMessage(key, item, ts);
		if (dm && (!root || root === ts)) {
			const threadKey = sourceKey(conversation.id, ts);
			delete this.cursor.items[threadKey];
			delete this.cursor.threads[threadKey];
		}
	}

	nameUpdated(id: string): void {
		for (const [key, item] of Object.entries(this.cursor.items)) {
			if (
				item.visible &&
				!item.deleted &&
				item.messages.length &&
				(item.conversation.peer === id || item.messages.some((message) => message.user === id))
			)
				this.note(key);
		}
	}

	usersToResolve(): string[] {
		const ids = new Set<string>();
		for (const key of [...this.updates.keys(), ...Object.keys(this.cursor.items)]) {
			const item = this.cursor.items[key];
			if (!item?.visible) continue;
			if (item.conversation.peer) ids.add(item.conversation.peer);
			for (const msg of [...item.messages].reverse()) if (msg.user) ids.add(msg.user);
		}
		return [...ids].filter((id) => /^[UW]/.test(id) && (this.cursor.users[id]?.expiresAt ?? 0) <= this.now);
	}

	hasUpdates(): boolean {
		return this.updates.size > 0;
	}

	results(): WorkSourceObservation[] {
		return [...this.updates].flatMap(([key, change]) => {
			const item = this.cursor.items[key];
			return item?.visible ? [this.observation(key, item, change)] : [];
		});
	}

	private newItem(conversation: Conversation, threadTs: string | null, kind: SlackKind): SlackItem {
		return {
			conversation,
			threadTs,
			kind,
			groupIds: [],
			messages: [],
			deleted: false,
			visible: false,
			participating: false,
			firstParticipationTs: null,
			lastOwnTs: null,
			attentionTs: null,
			hasReplies: false,
			touchedAt: this.now,
		};
	}

	private upsert(
		key: string,
		conversation: Conversation,
		root: string | null,
		message: Message,
		route: Route | null,
		participating: boolean,
	): void {
		let item = this.cursor.items[key];
		if (!item) {
			if (!route && !participating) return;
			item = this.cursor.items[key] = this.newItem(conversation, root, route?.kind ?? "slack_thread");
		}
		if (item.deleted) return;
		const previousKind = item.kind;
		const previousGroup = item.groupIds[0];
		const previousAttention = item.attentionTs;
		const wasVisible = item.visible;
		if (route && routeOrder[route.kind] > routeOrder[item.kind]) item.kind = route.kind;
		if (route?.groupId && !item.groupIds.includes(route.groupId)) item.groupIds.push(route.groupId);
		if (participating) {
			item.participating = true;
			if (item.firstParticipationTs === null || after(item.firstParticipationTs, message.ts)) {
				item.firstParticipationTs = message.ts;
			}
		}
		item.hasReplies ||= message.replyCount > 0 || (root !== null && root !== message.ts);
		if (item.participating && item.hasReplies && item.kind === "slack_channel") item.kind = "slack_thread";
		item.visible ||= route !== null || (item.participating && item.hasReplies);
		// History often supplies only a channel ID. Don't discard names learned from search.
		item.conversation = {
			...conversation,
			name: conversation.name ?? item.conversation.name,
			peer: conversation.peer ?? item.conversation.peer,
		};
		const old = item.messages.find((entry) => entry.ts === message.ts);
		// Search can briefly return stale copies of edited messages.
		if (old?.editedAt && (!message.editedAt || Number(message.editedAt) < Number(old.editedAt))) return;
		if (this.fromMe(message) && after(message.ts, item.lastOwnTs)) item.lastOwnTs = message.ts;
		// Only new addressed messages advance the high-water mark. Keep it even
		// when the message is deleted or ages out of the retained display window.
		if (
			!old &&
			(!message.editedAt || after(message.ts, item.messages.at(-1)?.ts ?? null)) &&
			after(message.ts, item.attentionTs) &&
			this.addressedToMe(item, message)
		) {
			item.attentionTs = message.ts;
		}
		const combined = [...item.messages.filter((entry) => entry.ts !== message.ts), message];
		const rootMessage = root ? combined.find((entry) => entry.ts === root) : undefined;
		const latest = combined.filter((entry) => entry.ts !== root).sort((a, b) => newestFirst(a.ts, b.ts));
		item.messages = [
			...latest.slice(0, retainedMessages - Number(Boolean(rootMessage))),
			...(rootMessage ? [rootMessage] : []),
		].reverse();
		if (
			item.visible &&
			(!wasVisible ||
				previousKind !== item.kind ||
				previousGroup !== item.groupIds[0] ||
				previousAttention !== item.attentionTs ||
				(item.messages.includes(message) && (!old || changedMessage(old, message))))
		) {
			item.touchedAt = this.now;
			this.note(key).edited ||= Boolean(old && (old.editedAt !== message.editedAt || old.text !== message.text));
		}
	}

	private fromMe(message: Message): boolean {
		return message.user === this.me && !message.bot;
	}

	private addressedToMe(item: SlackItem, message: Message): boolean {
		if (this.fromMe(message) || (!message.user && !message.bot)) return false;
		if (isDm(item.conversation)) return true;
		if (classifyMention(message.text, this.me, this.profile.connections.slack?.userGroupIds ?? [])) return true;
		return (
			this.profile.watch.slack.threads &&
			item.firstParticipationTs !== null &&
			message.ts !== item.threadTs &&
			after(message.ts, item.firstParticipationTs)
		);
	}

	private deleteMessage(key: string, item: SlackItem, ts: string): void {
		const wasKnown = item.messages.some((message) => message.ts === ts);
		if (item.deleted || (!wasKnown && item.threadTs !== ts)) return;
		item.messages = item.messages.filter((message) => message.ts !== ts);
		if (item.lastOwnTs === ts)
			item.lastOwnTs = item.messages.filter((message) => this.fromMe(message)).at(-1)?.ts ?? null;
		item.deleted ||= item.threadTs === ts;
		item.touchedAt = this.now;
		const change = this.note(key);
		change.deleted = true;
		change.lastDeletedTs = ts;
	}

	private note(key: string): Change {
		const existing = this.updates.get(key);
		if (existing) return existing;
		const change = { edited: false, deleted: false, lastDeletedTs: null };
		this.updates.set(key, change);
		return change;
	}

	private observation(key: string, item: SlackItem, change: Change): WorkSourceObservation {
		const messages = item.messages.map((message) => ({
			id: message.ts,
			author: this.name(message.user),
			authorId: message.user ?? message.bot,
			fromMe: this.fromMe(message),
			at: timestampMs(message.ts),
			text: message.text,
		}));
		const dm = isDm(item.conversation);
		const latest = item.messages.at(-1);
		const latestTs = latest?.ts ?? change.lastDeletedTs ?? item.threadTs ?? "0.000000";
		const latestFromMe = messages.at(-1)?.fromMe ?? false;
		const people = [
			...new Set([
				...(item.conversation.peer ? [item.conversation.peer] : []),
				...item.messages.flatMap((m) => (m.user && !m.bot ? [m.user] : [])),
			]),
		];
		const participants = people.slice(0, 50).map((id) => ({ id, name: this.name(id) }));
		const latestAuthor = this.name(latest?.user ?? null) ?? latest?.user ?? latest?.bot ?? "a participant";
		const peer = item.conversation.peer ?? people.find((id) => id !== this.me) ?? null;
		const chat =
			item.conversation.kind === "group_dm"
				? "Group direct message"
				: `Direct message${peer ? ` with ${this.name(peer) ?? peer}` : ""}`;
		const channelName = item.conversation.name ? `#${item.conversation.name}` : "Slack channel";
		const title = dm
			? chat
			: `${channelName}: ${item.messages[0]?.text.replace(/\s+/g, " ").trim().slice(0, 160) || "Slack thread"}`;
		const groupId =
			item.groupIds.find((id) => this.profile.watch.slack.channelGroups.some((group) => id === group.id)) ?? null;
		const groupName = this.profile.watch.slack.channelGroups.find((group) => group.id === groupId)?.name;
		const answered = item.attentionTs !== null && item.lastOwnTs !== null && after(item.lastOwnTs, item.attentionTs);
		const outstanding = item.attentionTs !== null && !answered;
		const reason = item.deleted
			? "The original Slack message was deleted"
			: latestFromMe
				? "You sent the latest message"
				: answered
					? "You replied after the latest message that needed you"
					: item.kind === "slack_dm"
						? `${chat.startsWith("Group") ? "Group direct message" : "Direct message"} from ${latestAuthor}`
						: item.kind === "slack_mention"
							? `${latestAuthor} mentioned you in ${channelName}`
							: item.kind === "slack_group_mention"
								? `A group you belong to was mentioned in ${channelName}`
								: item.kind === "slack_thread"
									? `New activity in a thread you are in (${channelName})`
									: groupName
										? `A message matched the ${groupName} channel group`
										: `Watched message in ${channelName}`;
		const suggestedState = item.deleted
			? "done"
			: latestFromMe || !latest || (!outstanding && item.kind !== "slack_channel")
				? "watching"
				: item.kind === "slack_channel" || item.kind === "slack_group_mention"
					? "for_review"
					: "needs_you";
		return {
			source: "slack",
			sourceKey: key,
			kind: item.kind,
			title,
			reason,
			url: slackPermalink(this.cursor.workspace, item.conversation.id, item.threadTs ?? latestTs),
			suggestedState,
			sourceVersion: createHash("sha256")
				.update(JSON.stringify([item.deleted, item.messages.map((m) => [m.ts, m.user, m.bot, m.editedAt, m.text])]))
				.digest("hex"),
			attentionVersion: item.attentionTs ?? "none",
			sourceUpdatedAt: change.deleted
				? this.now
				: Math.max(0, ...item.messages.map((m) => timestampMs(m.editedAt ?? m.ts))),
			messages,
			body: null,
			facet: {
				source: "slack",
				channelId: item.conversation.id,
				channelName: item.conversation.name,
				conversationKind: item.conversation.kind,
				threadTs: item.threadTs,
				latestTs,
				latestFromMe,
				participants,
				channelGroupId: groupId,
				edited: change.edited || item.messages.some((m) => m.editedAt !== null),
				deleted: item.deleted || change.deleted,
			},
			groupKeys: [...new Set(item.messages.flatMap((m) => groupingKeys(m.text, this.profile)))].slice(0, 20),
			ownGroupKey: null,
			changeNote:
				change.deleted && change.edited
					? "Slack messages were edited and deleted"
					: change.deleted
						? "A Slack message was deleted"
						: change.edited
							? "A Slack message was edited"
							: null,
			sourceClosed: item.deleted,
			ruleSubjects: {
				people,
				bots: [...new Set(item.messages.flatMap((m) => (m.bot ? [m.bot] : [])))],
				channels: [item.conversation.id],
				repository: null,
				author: latest?.user ?? latest?.bot ?? null,
			},
		};
	}

	private name(id: string | null): string | null {
		return id ? (this.cursor.users[id]?.name ?? null) : null;
	}
}
