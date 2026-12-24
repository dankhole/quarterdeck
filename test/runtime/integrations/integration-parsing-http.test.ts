import { describe, expect, it, vi } from "vitest";
import type { RuntimeJiraSettings, RuntimeRepoHostSettings } from "../../../src/core/api/integrations.js";
import type { IntegrationAuth } from "../../../src/integrations/contracts.js";
import { IntegrationHttpClient } from "../../../src/integrations/http-client.js";
import { parseJiraLink, parsePullRequestLink } from "../../../src/integrations/link-parsing.js";

const bitbucket: RuntimeRepoHostSettings = { kind: "bitbucket_server", baseUrl: "https://git.example/scm" };
const jira: RuntimeJiraSettings = { baseUrl: "https://jira.example/jira", authMode: "bearer", username: null };
const auth: IntegrationAuth = { kind: "bearer", source: "saved", token: "test-token" };

describe("integration link parsing", () => {
	it("canonicalizes supported pull request URL shapes without leaking incidental query data", () => {
		expect(parsePullRequestLink("https://GitHub.com/Acme/tools/pull/42/checks?token=ignore#builds")).toEqual({
			url: "https://github.com/Acme/tools/pull/42",
			provider: "github",
			host: "github.com",
			namespace: "Acme",
			repo: "tools",
			number: 42,
		});
		expect(
			parsePullRequestLink("https://git.example/scm/users/alex/repos/tools/pull-requests/42/diff", bitbucket),
		).toMatchObject({
			url: "https://git.example/scm/users/alex/repos/tools/pull-requests/42",
			provider: "bitbucket_server",
			namespace: "~alex",
		});
		expect(
			parsePullRequestLink("https://git.example/scm/projects/TEAM/repos/tools/pull-requests/42", bitbucket)
				?.namespace,
		).toBe("TEAM");
		expect(parsePullRequestLink("https://other.example/org/repo/pull/1", bitbucket)?.provider).toBe("unknown");
	});

	it("requires an explicitly configured HTTP origin and rejects user info or invalid URL identifiers", () => {
		const configured = { ...bitbucket, baseUrl: "http://git.example:8888/scm" };
		const path = "/scm/projects/TEAM/repos/tools/pull-requests/1";
		expect(parsePullRequestLink(`http://git.example:8888${path}`, configured)?.host).toBe("git.example:8888");
		expect(parsePullRequestLink(`http://git.example${path}`, configured)).toBeNull();
		expect(parsePullRequestLink(`https://name:password@git.example${path}`, configured)).toBeNull();
		expect(parsePullRequestLink("https://github.com/a%2Fb/repo/pull/1")).toBeNull();
		expect(parsePullRequestLink("https://github.com/a/repo/pull/999999999999999999")).toBeNull();
	});

	it("resolves Jira browse links, issue selectors and configured bare keys", () => {
		for (const input of [
			"app-12",
			"https://jira.example/jira/browse/APP-12#link",
			"https://jira.example/jira/secure/board?selectedIssue=APP-12&secret=ignore",
		]) {
			expect(parseJiraLink(input, jira)).toEqual({
				url: "https://jira.example/jira/browse/APP-12",
				host: "jira.example",
				key: "APP-12",
			});
		}
		expect(parseJiraLink("https://other.example/context/board?selectedIssue=APP-12&token=ignore", jira)?.url).toBe(
			"https://other.example/context/board?selectedIssue=APP-12",
		);
		for (const path of [
			"/jira/software/c/projects/APP/issues/APP-12",
			"/jira/servicedesk/projects/APP/queues/custom/13/APP-12",
		]) {
			const url = `https://example.atlassian.net${path}`;
			expect(parseJiraLink(`${url}?other=discard#section`, jira)).toMatchObject({ url, key: "APP-12" });
		}
		expect(
			parseJiraLink("https://example.atlassian.net/jira/software/c/projects/APP/issues?selectedIssue=APP-12")?.key,
		).toBe("APP-12");
		expect(parseJiraLink("APP-12")).toBeNull();
		expect(parseJiraLink("https://jira.example/jira/browse/APP-0", jira)).toBeNull();
	});
});

describe("integration outbound JSON client", () => {
	const baseUrl = "https://jira.example/context";
	const path = "/rest/api/2/myself";

	it("rejects redirects without following or forwarding authorization", async () => {
		const fetchImpl = vi
			.fn<typeof fetch>()
			.mockResolvedValue(
				new Response(null, { status: 302, headers: { Location: "https://elsewhere.example/collect" } }),
			);
		const http = new IntegrationHttpClient(fetchImpl);
		expect(await http.requestJson({ baseUrl, path, auth })).toEqual({ outcome: "error" });
		expect(fetchImpl).toHaveBeenCalledExactlyOnceWith(
			new URL(`${baseUrl}${path}`),
			expect.objectContaining({
				redirect: "manual",
				headers: expect.objectContaining({ Authorization: "Bearer test-token", "User-Agent": "Quarterdeck" }),
			}),
		);
		expect(await http.requestJson({ baseUrl, path: "//elsewhere.example/collect", auth })).toEqual({
			outcome: "error",
		});
		expect(fetchImpl).toHaveBeenCalledTimes(1);
	});

	it("short-circuits missing auth and maps response failures without surfacing bodies or transport errors", async () => {
		const fetchImpl = vi
			.fn<typeof fetch>()
			.mockResolvedValueOnce(new Response("sensitive response", { status: 401 }))
			.mockResolvedValueOnce(new Response(null, { status: 403, headers: { "X-RateLimit-Remaining": "0" } }))
			.mockResolvedValueOnce(new Response(null, { status: 404 }))
			.mockResolvedValueOnce(new Response("malformed"))
			.mockRejectedValueOnce(new TypeError("sensitive system error"));
		let now = 10_000;
		const http = new IntegrationHttpClient(fetchImpl, () => now);
		expect(await http.requestJson({ baseUrl, path, auth: { kind: "none", state: "missing" } })).toEqual({
			outcome: "auth_missing",
		});
		expect(fetchImpl).not.toHaveBeenCalled();
		for (const outcome of ["auth_rejected", "rate_limited", "not_found", "error", "unreachable"]) {
			expect(await http.requestJson({ baseUrl, path, auth })).toEqual({ outcome });
			now += 30_000;
		}
	});

	it.each([
		"UNABLE_TO_VERIFY_LEAF_SIGNATURE",
		"SELF_SIGNED_CERT_IN_CHAIN",
		"CERT_HAS_EXPIRED",
		"DEPTH_ZERO_SELF_SIGNED_CERT",
		"ERR_TLS_CERT_ALTNAME_INVALID",
	])("classifies nested TLS error %s without the original message", async (code) => {
		const cause = new TypeError("sensitive details", { cause: { code } });
		const http = new IntegrationHttpClient(vi.fn<typeof fetch>().mockRejectedValue(cause));
		expect(await http.requestJson({ baseUrl, path, auth })).toEqual({ outcome: "certificate_error" });
	});

	it("permits one half-open probe after a TLS failure and restores parallelism only on success", async () => {
		let now = 1_000;
		let open = (_response: Response) => {};
		const probe = new Promise<Response>((resolve) => {
			open = resolve;
		});
		const fetchImpl = vi
			.fn<typeof fetch>()
			.mockImplementationOnce(async () => Response.json({}))
			.mockRejectedValueOnce(new Error("fetch failed", { cause: { code: "CERT_HAS_EXPIRED" } }))
			.mockReturnValueOnce(probe)
			.mockImplementation(async () => Response.json({}));
		const http = new IntegrationHttpClient(fetchImpl, () => now);
		const origin = new URL(baseUrl).origin;
		const request = { baseUrl, path, auth, automatic: true };
		await http.requestJson(request);
		expect(http.isKnownReachable(origin)).toBe(true);
		expect(await http.requestJson(request)).toEqual({ outcome: "certificate_error" });
		expect(http.isKnownReachable(origin)).toBe(false);
		now += 29_999;
		expect((await http.requestJson(request)).outcome).not.toBe("ok");
		expect(fetchImpl).toHaveBeenCalledTimes(2);
		now++;
		const first = http.requestJson(request);
		expect(await http.requestJson(request)).toEqual({ outcome: "busy", deferred: true });
		expect(fetchImpl).toHaveBeenCalledTimes(3);
		open(Response.json({}));
		await expect(first).resolves.toMatchObject({ outcome: "ok" });
		expect(
			(await Promise.all([http.requestJson(request), http.requestJson(request), http.requestJson(request)])).map(
				(result) => result.outcome,
			),
		).toEqual(["ok", "ok", "ok"]);
	});

	it("opens the breaker on a request deadline but not on service cancellation", async () => {
		const fetchImpl = vi.fn<typeof fetch>().mockImplementation(
			(_input, options) =>
				new Promise((_, reject) => {
					options?.signal?.addEventListener("abort", () => reject(options.signal?.reason), { once: true });
				}),
		);
		const http = new IntegrationHttpClient(fetchImpl);
		const origin = new URL(baseUrl).origin;
		const shutdown = new AbortController();
		const abandoned = http.requestJson({ baseUrl, path, auth, signal: shutdown.signal });
		shutdown.abort();
		expect(await abandoned).toEqual({ outcome: "busy", deferred: true });
		expect(http.isDeferred(origin, true)).toBe(false);
		const deadline = new AbortController();
		const timedOut = http.requestJson({ baseUrl, path, auth, signal: deadline.signal });
		deadline.abort(new DOMException("deadline exceeded", "TimeoutError"));
		expect(await timedOut).toEqual({ outcome: "unreachable" });
		expect(http.isDeferred(origin, true)).toBe(true);
	});

	it("limits automatic HTTP calls to 30 per origin in a rolling minute, not status jobs", async () => {
		let now = 1_000;
		const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () => Response.json({}));
		const http = new IntegrationHttpClient(fetchImpl, () => now);
		const automatic = http.forAutomaticRequests();
		const request = { baseUrl, path, auth };
		for (let i = 0; i < 30; i++) await automatic.requestJson(request);
		now += 59_999;
		expect(await automatic.requestJson(request)).toEqual({ outcome: "busy", deferred: true });
		expect(fetchImpl).toHaveBeenCalledTimes(30);
		await http.requestJson(request);
		now++;
		expect(await automatic.requestJson(request)).toMatchObject({ outcome: "ok" });
		expect(fetchImpl).toHaveBeenCalledTimes(32);
	});

	it("honors the later of Retry-After and rate-limit reset even after a manual backoff reset", async () => {
		let now = 100_000;
		const fetchImpl = vi
			.fn<typeof fetch>()
			.mockResolvedValueOnce(
				new Response(null, {
					status: 429,
					headers: {
						"Retry-After": "60",
						"X-RateLimit-Reset": "220",
					},
				}),
			)
			.mockImplementation(async () => Response.json({}));
		const http = new IntegrationHttpClient(fetchImpl, () => now);
		const request = { baseUrl, path, auth };
		expect(await http.requestJson(request)).toEqual({ outcome: "rate_limited" });
		http.resetBackoff(new URL(baseUrl).origin);
		now = 219_999;
		expect(await http.requestJson(request)).toEqual({ outcome: "busy", deferred: true });
		now++;
		expect(await http.requestJson(request)).toMatchObject({ outcome: "ok" });
	});

	it("bounds the bytes read even without a content-length header", async () => {
		const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(new Response(new Uint8Array(2 * 1024 * 1024 + 1)));
		expect(await new IntegrationHttpClient(fetchImpl).requestJson({ baseUrl, path, auth })).toEqual({
			outcome: "error",
		});
	});
});
