import { describe, expect, it } from "vitest";
import type { WorkHttpResult } from "../../../../src/work/types.js";
import { channelId, httpError, ok, secret, setup, threadTs, workspace } from "./fixtures.js";

const reply = { kind: "slack_reply", channelId, threadTs, text: "  Thanks, alice!\n\nSee `example.ts`.  " } as const;
const react = { kind: "slack_react", channelId, messageTs: threadTs, emoji: "+1" } as const;

describe("Slack Work actions", () => {
	it.each([threadTs, null])("sends exact text with only the approved thread timestamp: %s", async (threadTs) => {
		const payload = { ...reply, threadTs };
		const fixture = setup(payload, [ok({ ok: true, ts: "1234567895.012345" })]);
		expect(fixture.action.preview).toBe(
			`${threadTs === null ? "Send a message" : `Reply to thread ${threadTs}`} in ${workspace} · conversation ${channelId} as U01234.\n\n${reply.text}`,
		);
		expect(await fixture.execute()).toMatchObject({
			status: "succeeded",
			resultUrl: `${workspace}/archives/${channelId}/p1234567895012345`,
		});
		expect(fixture.request).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				method: "POST",
				url: "https://slack.com/api/chat.postMessage",
				headers: expect.objectContaining({ Authorization: `Bearer ${secret}` }),
				form: {
					channel: channelId,
					text: reply.text,
					unfurl_links: "false",
					unfurl_media: "false",
					...(threadTs ? { thread_ts: threadTs } : {}),
				},
			}),
		);
	});

	it.each([
		{ ok: true, user_id: "U98765", url: workspace },
		{ ok: true, user_id: "U01234", url: "https://other.example.com" },
	])("blocks before posting if the Slack token does not match the approved user and workspace", async (identity) => {
		const fixture = setup(reply, [], { identity: ok(identity) });
		expect(await fixture.execute()).toMatchObject({ status: "blocked" });
		expect(fixture.identityRequest).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ method: "POST", url: "https://slack.com/api/auth.test", form: {} }),
		);
		expect(fixture.request).not.toHaveBeenCalled();
	});

	it("reacts to the exact approved message, not the newest one", async () => {
		const fixture = setup(react, [ok({ ok: true })]);
		expect(fixture.action.preview).toContain(`Add :+1: to message ${threadTs}`);
		expect(await fixture.execute()).toMatchObject({ status: "succeeded" });
		expect(fixture.request).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				method: "POST",
				url: "https://slack.com/api/reactions.add",
				form: { channel: channelId, timestamp: threadTs, name: "+1" },
			}),
		);
	});

	it("accepts an existing reaction as success without retrying", async () => {
		const fixture = setup(react, [ok({ ok: false, error: "already_reacted" })]);
		expect(await fixture.execute()).toMatchObject({
			status: "succeeded",
			message: expect.stringContaining("already present"),
		});
		expect(fixture.request).toHaveBeenCalledTimes(1);
	});

	it("uses Slack's JSON envelope even when HTTP status is 200", async () => {
		for (const [error, status] of [
			["missing_scope", "failed"],
			["message_not_found", "blocked"],
			["fatal_error", "unknown_outcome"],
		]) {
			const fixture = setup(reply, [ok({ ok: false, error })]);
			expect(await fixture.execute()).toMatchObject({ status });
			expect(fixture.request).toHaveBeenCalledTimes(1);
		}
	});

	it("blocks practice mode without looking up credentials", async () => {
		const fixture = setup(reply, [], { practice: true });
		expect(fixture.executor.practiceVariant(reply)).toBeNull();
		expect(await fixture.execute()).toMatchObject({ status: "blocked" });
		expect(fixture.request).not.toHaveBeenCalled();
		expect(fixture.read).not.toHaveBeenCalled();
	});
});

const outcomes: Array<[WorkHttpResult, string]> = [
	[httpError(401), "failed"],
	[httpError(404), "blocked"],
	[httpError(429), "failed"],
	[httpError(408), "unknown_outcome"],
	[httpError(503), "unknown_outcome"],
	[httpError(307), "unknown_outcome"],
	[{ kind: "timeout" }, "unknown_outcome"],
	[{ kind: "aborted" }, "unknown_outcome"],
	[{ kind: "unreachable", message: `Reset: ${secret}` }, "unknown_outcome"],
	[{ kind: "unreachable", message: `DNS: ${secret}`, notSent: true }, "failed"],
];

describe("action outcomes", () => {
	it.each(outcomes)(
		"classifies a single write result %o as %s without leaking server details",
		async (response, status) => {
			const fixture = setup(reply, [response]);
			const result = await fixture.execute();
			expect(result).toMatchObject({ status });
			expect(result.message).not.toContain(secret);
			expect(fixture.request).toHaveBeenCalledTimes(1);
		},
	);

	it("treats an exception from the transport as ambiguous after dispatch", async () => {
		const fixture = setup(reply, []);
		fixture.request.mockRejectedValueOnce(new Error(secret));
		const result = await fixture.execute();
		expect(result).toMatchObject({ status: "unknown_outcome" });
		expect(result.message).not.toContain(secret);
		expect(fixture.request).toHaveBeenCalledTimes(1);
	});

	it("fails before sending when already cancelled or missing a credential", async () => {
		const cancelled = setup(reply, []);
		cancelled.controller.abort();
		expect(await cancelled.execute()).toMatchObject({ status: "failed" });
		expect(cancelled.read).not.toHaveBeenCalled();
		expect(cancelled.request).not.toHaveBeenCalled();
		const missing = setup(reply, [], { credential: { status: "missing" } });
		expect(await missing.execute()).toMatchObject({ status: "failed" });
		expect(missing.request).not.toHaveBeenCalled();
	});
});
