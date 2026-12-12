import { type LimitedMethod, SlackReadError, type SlackReader } from "./api.js";
import {
	after,
	type Lane,
	type Message,
	messagePageSchema,
	newestFirst,
	normalizeMessage,
	toSlackTs,
} from "./cursor.js";

const recentLimit = 10;

export async function readMessageWindow(
	api: SlackReader,
	channel: string,
	root: string | null,
	lane: Lane,
	now: number,
	lookbackSince: number,
): Promise<{ messages: Message[]; missing: string[]; complete: boolean; warning: string | null }> {
	const method: LimitedMethod = root ? "conversations.replies" : "conversations.history";
	lane.lastAttemptAt = now;
	const oldest = lane.recent.at(-1) ?? lane.latestTs ?? root ?? toSlackTs(lane.lastCheckedAt ?? lookbackSince);
	lane.window ??= { from: oldest, before: toSlackTs(now), cursor: null, unseen: [...lane.recent], recent: [] };
	const window = lane.window;
	const readPage = () =>
		api.read(method, messagePageSchema, {
			channel,
			...(root ? { ts: root } : {}),
			...(window.cursor ? { cursor: window.cursor } : {}),
			oldest: window.from,
			latest: window.before,
			inclusive: "true",
			limit: "15",
		});
	let response: Awaited<ReturnType<typeof readPage>>;
	try {
		response = await readPage();
	} catch (error) {
		// Cursors can expire during sleep. Retry the same uncommitted time window
		// on the next sync rather than dropping unread pages or marking items gone.
		if (error instanceof SlackReadError && error.code === "invalid_cursor") lane.window = null;
		throw error;
	}
	const messages = response.messages.flatMap((entry) => {
		const normalized = normalizeMessage(entry);
		return normalized ? [normalized] : [];
	});
	const seen = new Set([...response.messages.map(({ ts }) => ts), ...messages.map(({ ts }) => ts)]);
	window.unseen = window.unseen.filter((ts) => !seen.has(ts));
	window.recent = [...new Set([...window.recent, ...messages.filter((m) => !m.deleted).map(({ ts }) => ts)])]
		.sort(newestFirst)
		.slice(0, recentLimit);
	const next = response.response_metadata?.next_cursor?.trim();
	if (next || response.has_more) {
		if (next && next !== window.cursor && next.length <= 4096) {
			window.cursor = next;
			return { messages, missing: [], complete: false, warning: null };
		}
		// History is newest-first; replies are oldest-first. Slack also supports
		// timestamp pagination when it signals has_more without a cursor.
		const ordered = response.messages.map(({ ts }) => ts).sort(newestFirst);
		const boundary = root ? ordered[0] : ordered.at(-1);
		if (!next && boundary && after(boundary, window.from) && after(window.before, boundary)) {
			window.cursor = null;
			if (root) window.from = boundary;
			else window.before = boundary;
			return { messages, missing: [], complete: false, warning: null };
		}
		// Missing or repeated page boundary is not proof of a deletion.
		lane.window = null;
		return {
			messages,
			missing: [],
			complete: false,
			warning: `Slack ${method} returned no usable next page cursor.`,
		};
	}
	const missing = window.unseen;
	lane.latestTs = window.recent[0] && after(window.recent[0], lane.latestTs) ? window.recent[0] : lane.latestTs;
	lane.recent = window.recent;
	lane.lastCheckedAt = now;
	lane.window = null;
	return { messages, missing, complete: true, warning: null };
}
