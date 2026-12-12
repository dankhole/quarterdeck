import { z } from "zod";

export const slackId = z.string().regex(/^[A-Z][A-Z0-9]{0,63}$/);
export const slackTs = z
	.string()
	.max(32)
	.regex(/^\d{1,10}\.\d{1,6}$/);
const millis = z.number().int().nonnegative();
const slackUserId = slackId.refine((id) => /^[UW]/.test(id));
const maybeCursor = z.string().max(4096).nullable();
export const authSchema = z.object({ user_id: slackUserId, user: z.string().optional() });
export const emptyReadTimes = () => ({ "conversations.history": 0, "conversations.replies": 0 });
const conversationSchema = z.object({
	id: slackId,
	name: z.string().max(255).nullable(),
	kind: z.enum(["dm", "group_dm", "channel", "private_channel"]),
	peer: slackId.nullable(),
});
export type Conversation = z.infer<typeof conversationSchema>;

export const conversationPageSchema = z.object({
	channels: z.array(
		z.object({
			id: slackId,
			name: z.string().optional(),
			user: slackId.optional(),
			is_im: z.boolean().optional(),
			is_mpim: z.boolean().optional(),
			is_private: z.boolean().optional(),
		}),
	),
	response_metadata: z.object({ next_cursor: z.string().optional() }).optional(),
	has_more: z.boolean().optional(),
});

const messageSchema = z.object({
	ts: slackTs,
	threadTs: slackTs.nullable(),
	text: z.string().max(8_000),
	user: slackId.nullable(),
	bot: slackId.nullable(),
	editedAt: slackTs.nullable(),
	replyCount: z.number().int().nonnegative(),
	deleted: z.boolean(),
});
export type Message = z.infer<typeof messageSchema>;
const slackMessageFields = z.object({
	ts: slackTs,
	thread_ts: slackTs.optional(),
	text: z.string().optional(),
	user: slackId.optional(),
	bot_id: slackId.optional(),
	subtype: z.string().optional(),
	edited: z.object({ ts: slackTs }).optional(),
	reply_count: z.number().int().nonnegative().optional(),
	deleted_ts: slackTs.optional(),
	permalink: z.string().optional(),
});
export const slackMessageSchema = slackMessageFields.extend({
	previous_message: slackMessageFields.optional(),
	message: slackMessageFields.optional(),
});
export type SlackMessage = z.infer<typeof slackMessageSchema>;
export const messagePageSchema = z.object({
	messages: z.array(slackMessageSchema),
	response_metadata: z.object({ next_cursor: z.string().optional() }).optional(),
	has_more: z.boolean().optional(),
});

export const searchPageSchema = z.object({
	messages: z.object({
		matches: z.array(
			slackMessageSchema.extend({
				channel: z.object({
					id: slackId,
					name: z.string().optional(),
					is_im: z.boolean().optional(),
					is_mpim: z.boolean().optional(),
					is_private: z.boolean().optional(),
				}),
			}),
		),
		pagination: z
			.object({ page: z.number().int().positive(), page_count: z.number().int().nonnegative() })
			.optional(),
		paging: z.object({ page: z.number().int().positive(), pages: z.number().int().nonnegative() }).optional(),
	}),
});

export const userInfoSchema = z.object({
	user: z.object({
		name: z.string().optional(),
		real_name: z.string().optional(),
		profile: z.object({ display_name: z.string().optional(), real_name: z.string().optional() }).optional(),
	}),
});

export function toConversation(value: z.infer<typeof conversationPageSchema>["channels"][number]): Conversation {
	return {
		id: value.id,
		name: value.name?.slice(0, 255) || null,
		kind: value.is_mpim
			? "group_dm"
			: value.is_im || value.id.startsWith("D")
				? "dm"
				: value.is_private || value.id.startsWith("G")
					? "private_channel"
					: "channel",
		peer: value.user ?? null,
	};
}

export function normalizeMessage(value: SlackMessage): Message | null {
	const deleted = value.subtype === "message_deleted" || value.subtype === "tombstone";
	const data = value.message ?? value.previous_message ?? value;
	if (!deleted && data.text === undefined && !data.user && !data.bot_id) return null;
	if (
		!deleted &&
		data.subtype &&
		!["bot_message", "me_message", "file_share", "thread_broadcast", "message_changed", "reply_broadcast"].includes(
			data.subtype,
		)
	)
		return null;
	const permalink = value.permalink ? URL.parse(value.permalink) : null;
	const linkedThread = slackTs.safeParse(permalink?.searchParams.get("thread_ts"));
	return {
		ts: value.deleted_ts ?? data.ts,
		threadTs: data.thread_ts ?? linkedThread.data ?? null,
		text: deleted ? "" : (data.text ?? "").slice(0, 8_000),
		user: data.user ?? null,
		bot: data.bot_id ?? null,
		editedAt: data.edited?.ts ?? (value.subtype === "message_changed" ? value.ts : null),
		replyCount: data.reply_count ?? 0,
		deleted,
	};
}

export const timestampMs = (ts: string) => Math.floor(Number(ts) * 1000 + 0.0005);
export const after = (ts: string, other: string | null) => other === null || Number(ts) > Number(other);
export const toSlackTs = (ms: number) => (Math.max(0, ms) / 1000).toFixed(6);
export const newestFirst = (a: string, b: string) => Number(b) - Number(a);

const windowSchema = z.object({
	from: slackTs,
	before: slackTs,
	cursor: maybeCursor,
	unseen: z.array(slackTs),
	recent: z.array(slackTs),
});
const partitionClock = {
	firstDueAt: millis.nullable().default(null),
	lastCheckedAt: millis.nullable().default(null),
	lastAttemptAt: millis.nullable(),
};
const laneSchema = z.object({
	...partitionClock,
	latestTs: slackTs.nullable(),
	recent: z.array(slackTs),
	window: windowSchema.nullable(),
});
export type Lane = z.infer<typeof laneSchema>;
export const newLane = (): Lane => ({
	firstDueAt: null,
	latestTs: null,
	lastCheckedAt: null,
	lastAttemptAt: null,
	recent: [],
	window: null,
});

const discoverySchema = z.object({
	cursor: maybeCursor,
	checkedAt: millis.nullable(),
	seen: z.array(slackId),
	joined: z.array(slackId),
});
const defaultDiscovery = () => ({ cursor: null, checkedAt: null, seen: [], joined: [] });
export type Discovery = z.infer<typeof discoverySchema>;
const searchSchema = z.object({
	...partitionClock,
	latestTs: slackTs.nullable(),
	oldest: slackTs.nullable(),
	page: z.number().int().positive(),
});
export type SearchPosition = z.infer<typeof searchSchema>;
export const newSearch = (): SearchPosition => ({
	firstDueAt: null,
	lastCheckedAt: null,
	lastAttemptAt: null,
	latestTs: null,
	oldest: null,
	page: 1,
});

const groupSchema = z.object({
	signature: z.string(),
	checkedAt: millis.nullable(),
	roundDueAt: millis.nullable().default(null),
	remaining: z.array(slackId).nullable(),
	lanes: z.record(slackId, laneSchema),
});
export type GroupCursor = z.infer<typeof groupSchema>;

const slackKindSchema = z.enum(["slack_dm", "slack_mention", "slack_group_mention", "slack_thread", "slack_channel"]);
export type SlackKind = z.infer<typeof slackKindSchema>;

const itemSchema = z.object({
	conversation: conversationSchema,
	threadTs: slackTs.nullable(),
	kind: slackKindSchema,
	groupIds: z.array(z.string()),
	messages: z.array(messageSchema),
	deleted: z.boolean(),
	visible: z.boolean(),
	participating: z.boolean(),
	firstParticipationTs: slackTs.nullable().default(null),
	lastOwnTs: slackTs.nullable().default(null),
	attentionTs: slackTs.nullable().default(null),
	hasReplies: z.boolean(),
	touchedAt: millis,
});
export type SlackItem = z.infer<typeof itemSchema>;

const storedCursor = z.object({
	version: z.literal(1),
	workspace: z.string(),
	user: slackUserId.nullable(),
	nextReadAt: z.object({ "conversations.history": millis, "conversations.replies": millis }),
	dmDiscovery: discoverySchema,
	joinedDiscovery: discoverySchema,
	dms: z.record(slackId, conversationSchema),
	dmLanes: z.record(slackId, laneSchema),
	groups: z.record(z.string().startsWith("group:"), groupSchema),
	threads: z.record(z.string().startsWith("slack:"), laneSchema),
	items: z.record(z.string().startsWith("slack:"), itemSchema),
	search: z.record(z.string().startsWith("search:"), searchSchema),
	searchUnavailable: z.object({ until: millis, warning: z.string() }).nullable(),
	users: z.record(slackUserId, z.object({ name: z.string().max(255).nullable(), expiresAt: millis })),
});
export type Cursor = z.infer<typeof storedCursor>;

export function readCursor(input: unknown, workspace: string): Cursor {
	const cursor = storedCursor.safeParse(input);
	if (cursor.success && cursor.data.workspace === workspace) return cursor.data;
	return {
		version: 1,
		workspace,
		user: null,
		nextReadAt: emptyReadTimes(),
		dmDiscovery: defaultDiscovery(),
		joinedDiscovery: defaultDiscovery(),
		dms: {},
		dmLanes: {},
		groups: {},
		threads: {},
		items: {},
		search: {},
		searchUnavailable: null,
		users: {},
	};
}

export function isDm(conversation: Conversation): boolean {
	return conversation.kind === "dm" || conversation.kind === "group_dm";
}

export function sourceKey(channel: string, threadTs: string | null): string {
	return threadTs ? `slack:${channel}:${threadTs}` : `slack:${channel}`;
}
