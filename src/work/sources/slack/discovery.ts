import type { WorkProfileSettings } from "../../../core/api/work.js";
import { SlackReadError, type SlackReader } from "./api.js";
import {
	after,
	type Cursor,
	conversationPageSchema,
	newSearch,
	normalizeMessage,
	searchPageSchema,
	timestampMs,
	toConversation,
	toSlackTs,
} from "./cursor.js";
import { duePartition, oldestDue } from "./freshness.js";
import { classifyMention } from "./matching.js";
import type { Route, SlackObservations } from "./observations.js";

const discoveryInterval = 15 * 60_000;
export const searchScopeRetry = 30 * 60_000;
const dmLimit = 1000;

type ReadStatus = { complete: boolean; warning?: string };

export async function discoverConversations(
	api: SlackReader,
	cursor: Cursor,
	mode: "dm" | "joined",
	now: number,
	groupChannels: ReadonlySet<string>,
): Promise<ReadStatus> {
	const lane = mode === "dm" ? cursor.dmDiscovery : cursor.joinedDiscovery;
	if (!lane.cursor && lane.checkedAt !== null && lane.checkedAt + discoveryInterval > now) return { complete: true };
	if (!api.canRead("users.conversations")) return { complete: false };
	const initialPage = lane.cursor === null;
	if (initialPage) lane.seen = [];
	let page: Awaited<ReturnType<typeof readPage>>;
	function readPage() {
		return api.read("users.conversations", conversationPageSchema, {
			types: mode === "dm" ? "im,mpim" : "public_channel,private_channel",
			limit: "100",
			...(lane.cursor ? { cursor: lane.cursor } : {}),
		});
	}
	try {
		page = await readPage();
	} catch (error) {
		if (error instanceof SlackReadError && error.code === "invalid_cursor") lane.cursor = null;
		throw error;
	}
	const seen = new Set(lane.seen);
	let capped = false;
	for (const entry of page.channels) {
		if (mode === "joined" && !groupChannels.has(entry.id)) continue;
		if (seen.size >= dmLimit && !seen.has(entry.id)) {
			capped = true;
			continue;
		}
		seen.add(entry.id);
		if (mode === "dm") {
			const conversation = toConversation({ ...entry, is_im: !entry.is_mpim });
			cursor.dms[entry.id] = conversation;
		}
	}
	lane.seen = [...seen];
	if (mode === "joined") lane.joined = [...new Set([...lane.joined, ...seen])];
	const next = page.response_metadata?.next_cursor?.trim();
	if ((next && (next === lane.cursor || next.length > 4096)) || (page.has_more && !next) || capped) {
		lane.cursor = null;
		lane.checkedAt = null;
		return {
			complete: false,
			warning: capped
				? "Slack conversation discovery reached its safety limit."
				: "Slack did not provide a usable conversation page cursor.",
		};
	}
	lane.cursor = next || null;
	if (lane.cursor) return { complete: false };
	lane.checkedAt = now;
	if (mode === "joined") lane.joined = lane.seen;
	else {
		for (const id of Object.keys(cursor.dms)) {
			if (seen.has(id)) continue;
			delete cursor.dms[id];
			delete cursor.dmLanes[id];
		}
	}
	return { complete: true };
}

// User-group membership comes from the connection, while the toggles live under watch.
export function enabledMention(text: string, user: string, profile: WorkProfileSettings): Route | null {
	const watch = profile.watch.slack;
	if (watch.mentions && classifyMention(text, user, []) === "direct") return { kind: "slack_mention" };
	if (watch.groupMentions && classifyMention(text, "", profile.connections.slack?.userGroupIds ?? []) === "group") {
		return { kind: "slack_group_mention" };
	}
	return null;
}

type SearchJob = { key: string; query: string; kind: "direct" | "group" | "owned"; group?: string };

export async function discoverSearch(
	api: SlackReader,
	cursor: Cursor,
	observations: SlackObservations,
	profile: WorkProfileSettings,
	user: string,
	now: number,
	lookbackSince: number,
): Promise<ReadStatus> {
	const watch = profile.watch.slack;
	const jobs: SearchJob[] = [];
	if (watch.mentions) jobs.push({ key: "search:direct", query: `<@${user}>`, kind: "direct" });
	if (watch.groupMentions) {
		for (const group of new Set(profile.connections.slack?.userGroupIds ?? [])) {
			if (/^S[A-Z0-9]+$/.test(group))
				jobs.push({ key: `search:group:${group}`, query: `<!subteam^${group}>`, kind: "group", group });
		}
	}
	if (watch.threads) jobs.push({ key: "search:owned", query: "from:me", kind: "owned" });
	const jobKeys = new Set(jobs.map(({ key }) => key));
	for (const key in cursor.search) if (!jobKeys.has(key)) delete cursor.search[key];
	if (!jobs.length) {
		cursor.searchUnavailable = null;
		return { complete: true };
	}
	const previousWarning = cursor.searchUnavailable?.warning;
	const dueJobs = jobs
		.flatMap((job) => {
			cursor.search[job.key] ??= newSearch();
			const position = cursor.search[job.key];
			const due = duePartition(position, now, profile.schedule.slackMinutes, position.page > 1);
			return due ? [{ ...job, ...due, position }] : [];
		})
		.sort(oldestDue);
	if (!dueJobs.length || (cursor.searchUnavailable && cursor.searchUnavailable.until > now)) {
		return { complete: true, warning: previousWarning };
	}
	let complete = true;
	for (const job of dueJobs) {
		if (!api.canRead("search.messages")) return { complete: false };
		const { position } = job;
		position.lastAttemptAt = now;
		position.oldest ??= position.latestTs ?? toSlackTs(lookbackSince);
		const floor = position.oldest;
		// Slack searches by date, not by fractional timestamps. Overlap one day for
		// workspace time zones; enforce the precise boundary on returned matches.
		const earliestDay = new Date(timestampMs(floor) - 86_400_000).toISOString().slice(0, 10);
		try {
			const page = await api.read("search.messages", searchPageSchema, {
				query: `${job.query} after:${earliestDay}`,
				count: "20",
				page: String(position.page),
				sort: "timestamp",
				sort_dir: "asc",
			});
			cursor.searchUnavailable = null;
			for (const match of page.messages.matches) {
				const message = normalizeMessage(match);
				if (!message || Number(message.ts) < Number(floor)) continue;
				if (after(message.ts, position.latestTs)) position.latestTs = message.ts;
				const conversation = toConversation(match.channel);
				const isOwned = !message.bot && message.user === user;
				if (job.kind === "owned" && isOwned) observations.read(conversation, message, null, true);
				if (job.kind === "direct" && classifyMention(message.text, user, []) === "direct") {
					observations.read(conversation, message, { kind: "slack_mention" }, watch.threads);
				}
				if (job.kind === "group" && job.group && classifyMention(message.text, "", [job.group]) === "group") {
					observations.read(conversation, message, enabledMention(message.text, user, profile), watch.threads);
				}
			}
			const pagination = page.messages.pagination;
			const paging = page.messages.paging;
			const pages = pagination?.page_count ?? paging?.pages;
			const currentPage = pagination?.page ?? paging?.page;
			if (
				currentPage !== position.page ||
				pages === undefined ||
				(pages < currentPage && page.messages.matches.length > 0)
			) {
				position.page = 1;
				return { complete: false, warning: "Slack search did not provide usable pagination." };
			}
			if (pages > position.page) {
				position.page++;
				complete = false;
			} else {
				position.page = 1;
				position.oldest = null;
				position.lastCheckedAt = now;
			}
		} catch (error) {
			if (
				error instanceof SlackReadError &&
				(error.code === "missing_scope" || error.code === "not_allowed_token_type")
			) {
				const warning = `${error.message} Mention and thread discovery is limited to watched channels.`;
				cursor.searchUnavailable = { until: now + searchScopeRetry, warning };
				return { complete: false, warning };
			}
			throw error;
		}
	}
	return { complete };
}
