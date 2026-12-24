import { describe, expect, it } from "vitest";
import { type WorkProfileSettings, workProfileSettingsSchema } from "../../../../../src/core/api/work.js";
import { createSlackSourceConnector } from "../../../../../src/work/sources/slack/index.js";
import type {
	WorkHttpRequest,
	WorkHttpResult,
	WorkSourceContext,
	WorkSourceSyncResult,
} from "../../../../../src/work/types.js";

const connector = createSlackSourceConnector();
const firstCheck = 1_750_000_120_000;
const one = "1750000010.000001";
const two = "1750000020.000002";
const three = "1750000030.000003";
const four = "1750000040.000004";
const self = "UALICE";
const bob = "UBOB";
const token = "synthetic-test-token";
const ok = (body: object): WorkHttpResult => ({ kind: "ok", status: 200, headers: {}, body: { ...body, ok: true } });
const slackError = (error: string, fields: object = {}, headers: Record<string, string> = {}): WorkHttpResult => ({
	kind: "ok",
	status: 200,
	headers,
	body: { ...fields, ok: false, error },
});
const msg = (ts: string, user: string, text: string, extra: object = {}) => ({ ts, user, text, ...extra });

function profile(watch: Partial<WorkProfileSettings["watch"]["slack"]> = {}): WorkProfileSettings {
	return workProfileSettingsSchema.parse({
		id: "acme",
		name: "ACME",
		createdAt: 0,
		updatedAt: 0,
		connections: { slack: { workspaceUrl: "https://slack.example.com", userId: self, userGroupIds: ["STEAM"] } },
		watch: { slack: { directMessages: false, mentions: false, groupMentions: false, threads: false, ...watch } },
		schedule: { slackMinutes: 1 },
	});
}

type Handler = (method: string, form: Record<string, string>) => WorkHttpResult | undefined;
function fixture(settings: WorkProfileSettings, handler: Handler) {
	const calls: { method: string; form: Record<string, string> }[] = [];
	const signals = new AbortController();
	const context: WorkSourceContext = {
		profile: settings,
		cursor: null,
		openSourceKeys: [],
		signal: signals.signal,
		now: () => firstCheck,
		lookbackSince: firstCheck - 120_000,
		credentials: {
			async read(slot, options) {
				expect(slot).toBe("slack");
				expect(options?.signal).toBe(signals.signal);
				return { status: "found", secret: token };
			},
		},
		http: {
			async request(request: WorkHttpRequest) {
				const method = request.url.replace("https://slack.com/api/", "");
				expect(request.url).toBe(`https://slack.com/api/${method}`);
				expect(request.method).toBe("POST");
				expect(request.headers?.Authorization).toBe(`Bearer ${token}`);
				expect(request.signal).toBe(signals.signal);
				const form = request.form ?? {};
				calls.push({ method, form });
				if (method === "conversations.history" || method === "conversations.replies") expect(form.limit).toBe("15");
				const result = handler(method, form);
				if (result) return result;
				if (method === "auth.test") return ok({ user_id: self, user: "alice" });
				if (method === "users.info")
					return ok({ user: { profile: { display_name: form.user === self ? "alice" : "bob" } } });
				throw new Error(`No synthetic response for ${method}`);
			},
		},
	};
	async function sync(previous?: WorkSourceSyncResult, minutes = 0): Promise<WorkSourceSyncResult> {
		const result = await connector.sync({
			...context,
			cursor: previous?.cursor ?? null,
			now: () => firstCheck + minutes * 60_000,
		});
		if (!result.ok) throw new Error(result.failure.message);
		return result.result;
	}
	const forMethod = (method: string) => calls.filter((call) => call.method === method).map(({ form }) => form);
	return { context, sync, forMethod };
}

const search = (matches: unknown[], page = 1, pages = 1) => ok({ messages: { matches, paging: { page, pages } } });
const dm = { id: "D123", is_im: true, user: bob };

function group(id: string, channel: string, intervalMinutes: number, rule: "all" | "questions" | "mentions") {
	return { id, name: id, channelIds: [channel], intervalMinutes, rule };
}

describe("Slack work source", () => {
	it("lists DMs and group DMs, keeps one item per conversation, and resumes a paginated list", async () => {
		const fx = fixture(profile({ directMessages: true }), (method, form) => {
			if (method === "users.conversations")
				return form.cursor
					? ok({ channels: [{ id: "G456", is_mpim: true, name: "alice-bob" }] })
					: ok({ channels: [dm], response_metadata: { next_cursor: "more-dms" } });
			if (method === "conversations.history")
				return ok({ messages: [msg(two, bob, "Could you review?"), msg(one, self, "hello")] });
		});
		const first = await fx.sync();
		expect(first.complete).toBe(false);
		expect(first.observations).toMatchObject([
			{
				sourceKey: "slack:D123",
				kind: "slack_dm",
				title: "Direct message with bob",
				reason: "Direct message from bob",
				suggestedState: "needs_you",
				url: "https://slack.example.com/archives/D123/p1750000020000002",
				messages: [
					{ text: "hello", author: "alice", fromMe: true },
					{ text: "Could you review?", author: "bob" },
				],
				facet: { conversationKind: "dm", threadTs: null, latestFromMe: false },
			},
		]);
		const second = await fx.sync(first, 1);
		expect(second.observations).toMatchObject([{ sourceKey: "slack:G456", facet: { conversationKind: "group_dm" } }]);
		expect(fx.forMethod("users.conversations")).toMatchObject([
			{ types: "im,mpim" },
			{ types: "im,mpim", cursor: "more-dms" },
		]);
		expect(fx.forMethod("conversations.history").map((form) => form.channel)).toEqual(["D123", "G456"]);
		expect(fx.forMethod("users.info")).toHaveLength(2);
	});

	it("detects edits and covered deletions, and stops asking for input when the latest message is yours", async () => {
		let messages = [msg(one, bob, "Could you review?")];
		const fx = fixture(profile({ directMessages: true }), (method) => {
			if (method === "users.conversations") return ok({ channels: [dm] });
			if (method === "conversations.history") return ok({ messages });
		});
		const first = await fx.sync();
		messages = [msg(two, self, "Taking a look"), msg(one, bob, "Could you review today?", { edited: { ts: three } })];
		const edited = await fx.sync(first, 1);
		expect(edited.observations).toMatchObject([
			{
				sourceKey: "slack:D123",
				suggestedState: "watching",
				changeNote: "A Slack message was edited",
				facet: { latestFromMe: true, edited: true, deleted: false },
			},
		]);
		expect(edited.observations[0]?.sourceVersion).not.toBe(first.observations[0]?.sourceVersion);
		expect(first.observations[0]?.attentionVersion).toBe(one);
		expect(edited.observations[0]?.attentionVersion).toBe(one);
		messages = [messages[1]];
		const deleted = await fx.sync(edited, 2);
		expect(deleted.observations).toMatchObject([
			{
				sourceKey: "slack:D123",
				suggestedState: "needs_you",
				changeNote: "A Slack message was deleted",
				sourceClosed: false,
				facet: { latestFromMe: false, deleted: true },
				messages: [{ id: one }],
			},
		]);
		expect(deleted.observations[0]?.attentionVersion).toBe(one);
		const unchanged = await fx.sync(deleted, 3);
		expect(unchanged.observations).toEqual([]);
		messages.push(msg(four, bob, "Any update?"));
		expect((await fx.sync(unchanged, 4)).observations).toMatchObject([{ attentionVersion: four }]);
	});

	it("uses reply history for a thread you joined and preserves its root as the item identity", async () => {
		const root = msg(one, self, "Does anyone have the build notes?");
		const replies = [root, msg(two, bob, "I can help", { thread_ts: one })];
		const fx = fixture(profile({ threads: true }), (method, form) => {
			if (method === "search.messages") {
				expect(form.query).toMatch(/^from:me after:/);
				return search([{ ...root, channel: { id: "C123", name: "project" } }]);
			}
			if (method === "conversations.replies") return ok({ messages: replies });
		});
		const first = await fx.sync();
		expect(first.observations).toMatchObject([
			{
				sourceKey: `slack:C123:${one}`,
				kind: "slack_thread",
				suggestedState: "needs_you",
				url: "https://slack.example.com/archives/C123/p1750000010000001",
				facet: { threadTs: one, latestTs: two, latestFromMe: false },
				messages: [{ id: one }, { id: two }],
			},
		]);
		replies.push(msg(three, self, "Thanks, got them", { thread_ts: one }));
		const second = await fx.sync(first, 1);
		expect(second.observations).toMatchObject([
			{
				sourceKey: `slack:C123:${one}`,
				suggestedState: "watching",
				attentionVersion: two,
				facet: { latestFromMe: true },
			},
		]);
		expect(first.observations[0]?.attentionVersion).toBe(two);
		replies.push(msg(four, bob, "I have a follow-up", { thread_ts: one }));
		expect((await fx.sync(second, 2)).observations).toMatchObject([
			{ attentionVersion: four, suggestedState: "needs_you" },
		]);
		expect(fx.forMethod("conversations.replies").map(({ ts }) => ts)).toEqual([one, one, one]);
	});

	it("includes threaded DM replies without creating a second item", async () => {
		const root = msg(one, bob, "Can you review?", { reply_count: 1 });
		const fx = fixture(profile({ directMessages: true }), (method) => {
			if (method === "users.conversations") return ok({ channels: [dm] });
			if (method === "conversations.history") return ok({ messages: [root] });
			if (method === "conversations.replies")
				return ok({ messages: [root, msg(two, self, "Yes", { thread_ts: one })] });
		});
		expect((await fx.sync()).observations).toMatchObject([
			{
				sourceKey: "slack:D123",
				suggestedState: "watching",
				messages: [{ id: one }, { id: two }],
			},
		]);
	});

	it("classifies direct/group mentions, verifies IDs, and extracts links only for configured hosts", async () => {
		const settings = profile({ mentions: true, groupMentions: true });
		settings.connections.gitHosts.push({
			id: "gh",
			baseUrl: "https://git.example.com",
			provider: "github",
			username: "alice",
		});
		settings.connections.gitHosts.push({
			id: "bb",
			baseUrl: "https://code.example.com/bitbucket",
			provider: "bitbucket_server",
			username: "alice",
		});
		settings.watch.pullRequests.repositories.push({
			hostId: "gh",
			namespace: "ACME",
			repo: "tools",
			projectId: null,
			autoReview: false,
		});
		settings.connections.jira = { baseUrl: "https://jira.example.com", authKind: "bearer", email: "" };
		const direct = msg(
			one,
			bob,
			`<@${self}> Please review <https://git.example.com/acme/tools/pull/12/files|PR 12>, ` +
				"https://code.example.com/bitbucket/users/bob/repos/tools/pull-requests/3. ACME-42, " +
				"<https://jira.example.com/browse/ACME-43|issue>, <https://wrong.example.com/browse/ACME-99|ACME-99>, " +
				"and https://git.example.com/another/acme/tools/pull/100",
		);
		const channel = { id: "C123", name: "project" };
		const fx = fixture(settings, (method, form) => {
			if (method === "search.messages")
				return form.query.startsWith("<@")
					? search([
							{ ...direct, channel },
							{ ...msg(three, bob, "<@UALICE123> not you"), channel },
						])
					: search([{ ...msg(two, bob, "<!subteam^STEAM|@team> heads up"), channel }]);
			if (method === "conversations.replies") return ok({ messages: [direct] });
		});
		const result = await fx.sync();
		expect(result.observations).toMatchObject([
			{
				kind: "slack_mention",
				suggestedState: "needs_you",
				groupKeys: ["pr:gh:ACME/tools#12", "pr:bb:~bob/tools#3", "jira:ACME-43", "jira:ACME-42"],
			},
			{ kind: "slack_group_mention", suggestedState: "for_review" },
		]);
	});

	it("does not reopen an answered mention for unrelated replies or edits", async () => {
		const root = msg(one, bob, `<@${self}> Could you check?`);
		const channel = { id: "C1" };
		const replies = [root, msg(two, self, "Done", { thread_ts: one })];
		const fx = fixture(profile({ mentions: true }), (method) => {
			if (method === "search.messages") return search([{ ...root, channel }]);
			if (method === "conversations.replies") return ok({ messages: replies });
		});
		const first = await fx.sync();
		expect(first.observations).toMatchObject([{ attentionVersion: one, suggestedState: "watching" }]);
		replies.push(msg(three, bob, "Thanks for the update, <@UCHARLIE>", { thread_ts: one }));
		const bystander = await fx.sync(first, 1);
		expect(bystander.observations).toMatchObject([
			{ attentionVersion: one, suggestedState: "watching", facet: { latestFromMe: false } },
		]);
		expect(bystander.observations[0]?.sourceVersion).not.toBe(first.observations[0]?.sourceVersion);
		replies[2] = msg(three, bob, `<@${self}> Can you check another one?`, { thread_ts: one, edited: { ts: four } });
		const edited = await fx.sync(bystander, 2);
		expect(edited.observations).toMatchObject([
			{ attentionVersion: one, suggestedState: "watching", changeNote: "A Slack message was edited" },
		]);
		expect(edited.observations[0]?.sourceVersion).not.toBe(bystander.observations[0]?.sourceVersion);
		replies.push(msg(four, bob, `<@${self}> One more question`, { thread_ts: one }));
		expect((await fx.sync(edited, 3)).observations).toMatchObject([
			{ attentionVersion: four, suggestedState: "needs_you" },
		]);
	});

	it("rotates through due DMs and does not count DMs still inside their interval against completeness", async () => {
		const settings = profile({ directMessages: true });
		settings.schedule.slackMinutes = 5;
		const fx = fixture(settings, (method) => {
			if (method === "users.conversations") return ok({ channels: ["DA", "DB", "DC"].map((id) => ({ ...dm, id })) });
			if (method === "conversations.history") return ok({ messages: [msg(one, bob, "Message")] });
		});
		let prior = await fx.sync();
		expect(prior.complete).toBe(false);
		prior = await fx.sync(prior, 1);
		expect(prior.complete).toBe(false);
		prior = await fx.sync(prior, 2);
		expect(prior.complete).toBe(true);
		prior = await fx.sync(prior, 3);
		expect(prior.complete).toBe(true);
		prior = await fx.sync(prior, 5);
		expect(prior.complete).toBe(true);
		expect(fx.forMethod("conversations.history").map(({ channel }) => channel)).toEqual(["DA", "DB", "DC", "DA"]);
	});

	it("picks the oldest due group, not the group least recently checked", async () => {
		const fx = fixture(
			profile({ channelGroups: [group("Slow", "C1", 15, "all"), group("Fast", "C2", 3, "all")] }),
			(method) => {
				if (method === "conversations.history") return ok({ messages: [] });
			},
		);
		const first = await fx.sync();
		const second = await fx.sync(first, 1);
		expect(second.complete).toBe(true);
		const bothDue = await fx.sync(second, 15);
		expect(bothDue.complete).toBe(false);
		const caughtUp = await fx.sync(bothDue, 16);
		expect(caughtUp.complete).toBe(true);
		expect(fx.forMethod("conversations.history").map(({ channel }) => channel)).toEqual(["C1", "C2", "C2", "C1"]);
	});

	it("yields a continuing history page to other due channels before resuming the first window", async () => {
		const settings = profile({ channelGroups: [{ ...group("Project", "C1", 5, "all"), channelIds: ["C1", "C2"] }] });
		const fx = fixture(settings, (method, form) => {
			if (method === "conversations.history")
				return form.channel === "C1" && !form.cursor
					? ok({ messages: [msg(two, bob, "Newest")], response_metadata: { next_cursor: "second-page" } })
					: ok({ messages: [msg(one, bob, "Earlier")] });
		});
		const first = await fx.sync();
		const second = await fx.sync(first, 1);
		const third = await fx.sync(second, 2);
		expect([first.complete, second.complete, third.complete]).toEqual([false, false, true]);
		expect(fx.forMethod("conversations.history")).toMatchObject([
			{ channel: "C1" },
			{ channel: "C2" },
			{ channel: "C1", cursor: "second-page" },
		]);
	});

	it("retains a failed channel's turn and gives the next due channel a chance", async () => {
		const settings = profile({ channelGroups: [{ ...group("Project", "C1", 5, "all"), channelIds: ["C1", "C2"] }] });
		const fx = fixture(settings, (method, form) => {
			if (method === "conversations.history") {
				return form.channel === "C1" ? { kind: "timeout" } : ok({ messages: [] });
			}
		});
		const first = await connector.sync(fx.context);
		expect(first).toMatchObject({ ok: false, failure: { kind: "unreachable" }, partialResult: { complete: false } });
		if (first.ok || !first.partialResult) throw new Error("Expected a resumable failure");
		const second = await fx.sync(first.partialResult, 1);
		expect(second.complete).toBe(false);
		expect(fx.forMethod("conversations.history").map(({ channel }) => channel)).toEqual(["C1", "C2"]);
	});

	it("does not treat fresh threads as deferred replies when the next due thread catches up", async () => {
		const settings = profile({ mentions: true });
		settings.schedule.slackMinutes = 5;
		const channel = { id: "C1" };
		const roots = [msg(one, bob, `<@${self}> One`), msg(two, bob, `<@${self}> Two`)];
		const fx = fixture(settings, (method, form) => {
			if (method === "search.messages") return search(roots.map((message) => ({ ...message, channel })));
			if (method === "conversations.replies") return ok({ messages: roots.filter(({ ts }) => ts === form.ts) });
		});
		const first = await fx.sync();
		const second = await fx.sync(first, 1);
		const idle = await fx.sync(second, 2);
		expect([first.complete, second.complete, idle.complete]).toEqual([false, true, true]);
		expect(fx.forMethod("conversations.replies").map(({ ts }) => ts)).toEqual([one, two]);
	});

	it("lets deferred searches catch up without rerunning searches still within their interval", async () => {
		const settings = profile({ groupMentions: true });
		settings.schedule.slackMinutes = 5;
		if (settings.connections.slack) settings.connections.slack.userGroupIds = ["SA", "SB", "SC", "SD", "SE"];
		const fx = fixture(settings, (method) => (method === "search.messages" ? search([]) : undefined));
		const first = await fx.sync();
		const second = await fx.sync(first, 1);
		const idle = await fx.sync(second, 2);
		expect([first.complete, second.complete, idle.complete]).toEqual([false, true, true]);
		expect(fx.forMethod("search.messages").map(({ query }) => query.split(" ")[0])).toEqual([
			"<!subteam^SA>",
			"<!subteam^SB>",
			"<!subteam^SC>",
			"<!subteam^SD>",
			"<!subteam^SE>",
		]);
	});

	it("polls channel groups independently and applies all, questions, and mentions rules", async () => {
		const fx = fixture(
			profile({
				channelGroups: [
					group("Project", "C1", 60, "all"),
					group("Questions", "C2", 5, "questions"),
					group("Mentions", "C3", 30, "mentions"),
				],
			}),
			(method, form) => {
				if (method !== "conversations.history") return undefined;
				if (form.channel === "C1") return ok({ messages: [msg(one, bob, "Release notes")] });
				if (form.channel === "C2")
					return ok({
						messages: [
							msg(one, bob, "Could anyone take a look"),
							msg(two, bob, "Notes https://example.com/?q=example"),
						],
					});
				return ok({ messages: [msg(one, bob, "<!subteam^STEAM|@team> heads up"), msg(two, bob, "Release notes")] });
			},
		);
		let prior = await fx.sync();
		expect(prior.complete).toBe(false);
		expect(prior.observations).toMatchObject([{ facet: { channelGroupId: "Project" } }]);
		prior = await fx.sync(prior, 1);
		expect(prior.observations).toMatchObject([{ facet: { channelGroupId: "Questions" }, messages: [{ id: one }] }]);
		prior = await fx.sync(prior, 2);
		expect(prior.observations).toMatchObject([{ facet: { channelGroupId: "Mentions" }, messages: [{ id: one }] }]);
		prior = await fx.sync(prior, 3);
		expect(prior.complete).toBe(true);
		expect(prior.observations).toEqual([]);
		await fx.sync(prior, 6);
		expect(fx.forMethod("conversations.history").map((form) => form.channel)).toEqual(["C1", "C2", "C3", "C2"]);
	});

	it("uses joined configured channels as a mention fallback and names the missing search scope", async () => {
		const fx = fixture(
			profile({ mentions: true, channelGroups: [group("Questions", "C1", 20, "questions")] }),
			(method, form) => {
				if (method === "search.messages") return slackError("missing_scope", { needed: "search:read" });
				if (method === "users.conversations") {
					expect(form.types).toBe("public_channel,private_channel");
					return ok({ channels: [{ id: "C1" }, { id: "CNOTCONFIGURED" }] });
				}
				if (method === "conversations.history" || method === "conversations.replies") {
					expect(form.channel).toBe("C1");
					return ok({ messages: [msg(one, bob, `<@${self}> heads up`)] });
				}
			},
		);
		const first = await fx.sync();
		expect(first.complete).toBe(false);
		expect(first.warning).toContain("search:read");
		expect(first.observations).toMatchObject([{ kind: "slack_mention" }]);
		const duringCooldown = await fx.sync(first, 1);
		expect(duringCooldown.complete).toBe(true);
		expect(duringCooldown.warning).toContain("search:read");
		expect(fx.forMethod("search.messages")).toHaveLength(1);
		expect(fx.forMethod("users.conversations")).toHaveLength(1);
	});

	it("resumes history pagination after the method's cooldown without inventing deletions", async () => {
		let phase = 1;
		const fx = fixture(profile({ directMessages: true }), (method, form) => {
			if (method === "users.conversations") return ok({ channels: [dm] });
			if (method === "conversations.history") {
				if (phase === 1) return ok({ messages: [msg(one, bob, "Original")] });
				return form.cursor
					? ok({ messages: [msg(one, bob, "Original")] })
					: ok({
							messages: [msg(two, bob, "New")],
							has_more: true,
							response_metadata: { next_cursor: "second-history" },
						});
			}
		});
		const first = await fx.sync();
		phase++;
		const page1 = await fx.sync(first, 1);
		expect(page1.complete).toBe(false);
		expect(page1.closedKeys).toEqual([]);
		expect(page1.observations).toMatchObject([{ changeNote: null, messages: [{ id: one }, { id: two }] }]);
		await fx.sync(page1, 1.5);
		expect(fx.forMethod("conversations.history")).toHaveLength(2);
		const page2 = await fx.sync(page1, 2);
		expect(page2.complete).toBe(true);
		expect(page2.observations).toEqual([]);
		expect(fx.forMethod("conversations.history").at(-1)).toMatchObject({ cursor: "second-history", oldest: one });
	});

	it("resumes the same Slack search page window rather than advancing past unread matches", async () => {
		const channel = { id: "C1" };
		const mention = (ts: string) => ({ ...msg(ts, bob, `<@${self}> ready?`), channel });
		const fx = fixture(profile({ mentions: true }), (method, form) => {
			if (method === "search.messages")
				return form.page === "1" ? search([mention(one)], 1, 2) : search([mention(two)], 2, 2);
			if (method === "conversations.replies") return ok({ messages: [mention(form.ts)] });
		});
		const first = await fx.sync();
		expect(first.complete).toBe(false);
		const second = await fx.sync(first, 1);
		expect(second.observations).toMatchObject([{ sourceKey: `slack:C1:${two}` }]);
		const scans = fx.forMethod("search.messages");
		expect(scans.map(({ page }) => page)).toEqual(["1", "2"]);
		expect(scans[0]?.query).toBe(scans[1]?.query);
	});

	it("restarts a history window when Slack expires its pagination cursor", async () => {
		let historyReads = 0;
		const fx = fixture(profile({ directMessages: true }), (method, form) => {
			if (method === "users.conversations") return ok({ channels: [dm] });
			if (method === "conversations.history") {
				if (++historyReads === 1)
					return ok({ messages: [msg(two, bob, "Newer")], response_metadata: { next_cursor: "expired" } });
				if (form.cursor) return slackError("invalid_cursor");
				return ok({ messages: [msg(two, bob, "Newer"), msg(one, bob, "Older")] });
			}
		});
		const first = await fx.sync();
		const failed = await connector.sync({ ...fx.context, cursor: first.cursor, now: () => firstCheck + 60_000 });
		expect(failed).toMatchObject({ ok: true, result: { complete: false, observations: [], closedKeys: [] } });
		if (!failed.ok) return;
		const recovered = await fx.sync(failed.result, 2);
		expect(recovered.complete).toBe(true);
		expect(recovered.observations).toMatchObject([{ messages: [{ id: one }, { id: two }] }]);
	});

	it("marks a positively deleted channel root closed with a change note", async () => {
		let deleted = false;
		const fx = fixture(profile({ channelGroups: [group("All", "C1", 1, "all")] }), (method) => {
			if (method === "conversations.history") return ok({ messages: deleted ? [] : [msg(one, bob, "Original")] });
		});
		const first = await fx.sync();
		deleted = true;
		const next = await fx.sync(first, 1);
		expect(next.observations).toMatchObject([
			{
				sourceKey: `slack:C1:${one}`,
				sourceClosed: true,
				suggestedState: "done",
				changeNote: "A Slack message was deleted",
				facet: { deleted: true },
				messages: [],
			},
		]);
	});

	it.each(["invalid_auth", "not_authed", "token_revoked"])(
		"maps Slack HTTP 200 %s to an auth failure",
		async (code) => {
			const fx = fixture(profile({ directMessages: true }), (method) =>
				method === "auth.test" ? slackError(code) : undefined,
			);
			await expect(connector.sync(fx.context)).resolves.toMatchObject({
				ok: false,
				failure: { kind: "auth_required" },
			});
		},
	);

	it("maps a Slack HTTP 200 rate-limit response and Retry-After", async () => {
		const fx = fixture(profile({ threads: true }), (method) =>
			method === "search.messages" ? slackError("ratelimited", {}, { "Retry-After": "21" }) : undefined,
		);
		await expect(connector.sync(fx.context)).resolves.toMatchObject({
			ok: false,
			failure: { kind: "rate_limited", retryAfterMs: 21_000 },
		});
	});

	it("preserves completed observations and cursor when a later method returns HTTP 429", async () => {
		const fx = fixture(profile({ directMessages: true }), (method) => {
			if (method === "users.conversations") return ok({ channels: [dm] });
			if (method === "conversations.history") return ok({ messages: [msg(one, bob, "Could you review?")] });
			if (method === "users.info")
				return { kind: "http_error", status: 429, headers: { "retry-after": "65" }, body: null };
		});
		await expect(connector.sync(fx.context)).resolves.toMatchObject({
			ok: false,
			failure: { kind: "rate_limited", retryAfterMs: 65_000 },
			partialResult: { complete: false, closedKeys: [], observations: [{ sourceKey: "slack:D123" }] },
		});
	});

	it("tests connection identity using only auth.test", async () => {
		const fx = fixture(profile(), () => undefined);
		expect(await connector.testConnection(fx.context, "slack")).toEqual({
			ok: true,
			message: "Slack connected.",
			identity: "alice",
		});
		expect(fx.forMethod("auth.test")).toHaveLength(1);
		expect(fx.forMethod("users.conversations")).toEqual([]);
	});
});
