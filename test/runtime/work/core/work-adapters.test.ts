import { expect, it, vi } from "vitest";
import type { WorkHttpRequest } from "../../../../src/work/types.js";
import { createWorkHttpClient } from "../../../../src/work/work-adapters.js";
import { limitWorkSyncRequests, WorkHttpAdmission } from "../../../../src/work/work-http-admission.js";
import { createReadOnlyWorkHttpClient } from "../../../../src/work/work-read-http.js";

it("admits only GETs, fixed Slack reads, single GraphQL queries, and Outlook OAuth requests through the read-only client", async () => {
	const request = vi.fn(async () => ({ kind: "ok", status: 200, headers: {}, body: null }) as const);
	const read = createReadOnlyWorkHttpClient({ request });
	const allowed: WorkHttpRequest[] = [
		{ method: "GET", url: "https://example.com/items" },
		{ method: "POST", url: "https://slack.com/api/conversations.history", form: { channel: "C123" } },
		{
			method: "POST",
			url: "https://login.microsoftonline.com/example.com/oauth2/v2.0/devicecode",
			form: { client_id: "example" },
		},
		{
			method: "POST",
			url: "https://login.microsoftonline.com/example.com/oauth2/v2.0/token",
			form: { client_id: "example" },
		},
		{
			method: "POST",
			url: "https://example.com/api/graphql",
			body: { query: "query ReadExample { status }", variables: {} },
		},
	];
	for (const input of allowed) await expect(read.request(input)).resolves.toMatchObject({ kind: "ok" });
	for (const input of [
		{ method: "POST", url: "https://slack.com/api/chat.postMessage" },
		{ method: "POST", url: "https://slack.com.example.com/api/auth.test" },
		{ method: "PUT", url: "https://example.com/items" },
		{
			method: "POST",
			url: "https://login.microsoftonline.com.example.com/example.com/oauth2/v2.0/token",
			form: { client_id: "example" },
		},
		{
			method: "POST",
			url: "https://login.microsoftonline.com/example.com/oauth2/v2.0/authorize",
			form: { client_id: "example" },
		},
		{
			method: "POST",
			url: "https://login.microsoftonline.com/example.com/oauth2/v2.0/token?extra=1",
			form: { client_id: "example" },
		},
		{
			method: "POST",
			url: "https://login.microsoftonline.com:1111/example.com/oauth2/v2.0/token",
			form: { client_id: "example" },
		},
		{
			method: "POST",
			url: "https://login.microsoftonline.com/%2Fexample.com/oauth2/v2.0/token",
			form: { client_id: "example" },
		},
		{
			method: "POST",
			url: "https://login.microsoftonline.com/example.com/oauth2/v2.0/token",
			body: { client_id: "example" },
		},
		{ method: "POST", url: "https://graph.microsoft.com/v1.0/me/sendMail", form: { client_id: "example" } },
		{ method: "POST", url: "https://example.com/graphql", body: { query: "mutation Write { assign }" } },
		{
			method: "POST",
			url: "https://example.com/graphql",
			body: { query: "query Read { status } mutation Write { assign }" },
		},
		{
			method: "POST",
			url: "https://example.com/graphql",
			body: { query: "query Read { status }", extensions: { persistedQuery: {} } },
		},
	] as const)
		await expect(read.request(input)).resolves.toMatchObject({ kind: "unreachable", notSent: true });
	expect(request).toHaveBeenCalledTimes(5);
});

it("queues by origin, does not consume an aborted slot, and bounds each source check", async () => {
	const limiter = new WorkHttpAdmission();
	const origin = "https://example.com";
	const first = await limiter.acquire(origin);
	const second = await limiter.acquire(origin);
	const cancel = new AbortController();
	const aborted = limiter.acquire(origin, cancel.signal);
	const next = limiter.acquire(origin);
	cancel.abort();
	await expect(aborted).resolves.toBeNull();
	first?.();
	const third = await next;
	expect(typeof third).toBe("function");
	second?.();
	third?.();
	const request = vi.fn(async () => ({ kind: "ok", status: 200, headers: {}, body: null }) as const);
	const budget = limitWorkSyncRequests({ request });
	for (let i = 0; i < 120; i++) await budget.client.request({ method: "GET", url: origin });
	await expect(budget.client.request({ method: "GET", url: origin })).resolves.toMatchObject({
		kind: "unreachable",
		notSent: true,
	});
	expect(budget.hitLimit()).toBe(true);
	expect(request).toHaveBeenCalledTimes(120);
});

it("checks the action guard after waiting for an HTTP slot and never dispatches a refused write", async () => {
	let release!: () => void;
	const hold = new Promise<void>((resolve) => {
		release = resolve;
	});
	let started!: () => void;
	const active = new Promise<void>((resolve) => {
		started = resolve;
	});
	let readsStarted = 0;
	const fetcher = vi.fn<typeof fetch>(async () => {
		if (++readsStarted === 2) started();
		await hold;
		return Response.json({ ok: true });
	});
	const client = createWorkHttpClient(fetcher);
	if (!client.requestGuarded) throw new Error("Missing queued request guard");
	const url = "https://example.com/api";
	const reads = [client.request({ method: "GET", url }), client.request({ method: "GET", url })];
	let current = true;
	const guard = vi.fn(async () => current);
	const queued = client.requestGuarded({ method: "POST", url }, guard);
	await active;
	current = false;
	release();
	expect(guard).not.toHaveBeenCalled();
	await Promise.all(reads);
	await expect(queued).resolves.toEqual({ kind: "aborted", notSent: true });
	expect(guard).toHaveBeenCalledOnce();
	expect(fetcher).toHaveBeenCalledTimes(2);
});

it("preserves diff media types and returns text; normal JSON is parsed", async () => {
	const fetcher = vi
		.fn<typeof fetch>()
		.mockResolvedValueOnce(new Response("diff --git a/file b/file", { headers: { "content-type": "text/plain" } }))
		.mockResolvedValueOnce(
			new Response(JSON.stringify({ fixture: true }), {
				headers: { "content-type": "application/json; charset=utf-8" },
			}),
		);
	const client = createWorkHttpClient(fetcher);
	await expect(
		client.request({
			method: "GET",
			url: "https://example.com/pull/12",
			headers: { accept: "application/vnd.github.diff" },
		}),
	).resolves.toMatchObject({ status: 200, body: "diff --git a/file b/file" });
	expect(new Headers(fetcher.mock.calls[0]?.[1]?.headers).get("accept")).toBe("application/vnd.github.diff");
	await expect(client.request({ method: "GET", url: "https://example.com/pull/12" })).resolves.toMatchObject({
		status: 200,
		body: { fixture: true },
	});
});

it("bounds responses and never follows redirects or sends authorization to a cleartext remote", async () => {
	const fetcher = vi
		.fn<typeof fetch>()
		.mockResolvedValueOnce(new Response("", { status: 302, headers: { location: "https://example.org/other" } }))
		.mockResolvedValueOnce(
			new Response("a".repeat(2 * 1024 * 1024 + 1), { headers: { "content-type": "text/plain" } }),
		);
	const client = createWorkHttpClient(fetcher);
	await expect(client.request({ method: "GET", url: "https://example.com/redirect" })).resolves.toMatchObject({
		kind: "http_error",
		status: 302,
	});
	expect(fetcher.mock.calls[0]?.[1]?.redirect).toBe("manual");
	await expect(client.request({ method: "GET", url: "https://example.com/oversized" })).resolves.toMatchObject({
		body: null,
	});
	await expect(
		client.request({
			method: "GET",
			url: "http://example.com/cleartext",
			headers: { authorization: "Bearer local-fake-token" },
		}),
	).resolves.toMatchObject({ kind: "http_error", status: 400 });
	expect(fetcher).toHaveBeenCalledTimes(2);
});
