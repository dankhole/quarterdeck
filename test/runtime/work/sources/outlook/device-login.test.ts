import { describe, expect, it, vi } from "vitest";
import {
	pollOutlookDeviceLogin,
	refreshOutlookAccessToken,
	startOutlookDeviceLogin,
} from "../../../../../src/work/sources/outlook/device-login.js";
import type { WorkHttpRequest, WorkHttpResult } from "../../../../../src/work/types.js";

const connection = { tenantId: "example.com", clientId: "acme-public-app", account: "" };
const signal = new AbortController().signal;
const login = "https://login.microsoftonline.com/example.com/oauth2/v2.0";
const scope = "offline_access Mail.Read Calendars.Read User.Read";
const now = () => Date.parse("2026-06-15T16:00:00Z");

function ok(body: unknown): WorkHttpResult {
	return { kind: "ok", status: 200, body, headers: {} };
}

function problem(error: string, status = 400, headers = {}): WorkHttpResult {
	return { kind: "http_error", status, body: { error, error_description: "secret from provider" }, headers };
}

function reply(response: WorkHttpResult) {
	return { request: vi.fn(async (_request: WorkHttpRequest) => response) };
}

describe("Outlook public-client device authorization", () => {
	it("requests precisely the read-only delegated scopes and returns the code and verification link", async () => {
		const http = reply(
			ok({
				device_code: "example-device-secret",
				user_code: "ASDF-JKL",
				verification_uri: "https://microsoft.com/devicelogin",
				expires_in: 900,
				message: "provider message with private data",
			}),
		);
		const startedAt = Date.now();
		const result = await startOutlookDeviceLogin(http, connection, signal);
		expect(result).toMatchObject({
			ok: true,
			deviceCode: "example-device-secret",
			userCode: "ASDF-JKL",
			verificationUri: "https://microsoft.com/devicelogin",
			intervalSeconds: 5,
		});
		if (!result.ok) throw new Error(result.failure.message);
		expect(result.expiresAt).toBeGreaterThanOrEqual(startedAt + 900_000);
		expect(result.expiresAt).toBeLessThanOrEqual(Date.now() + 900_000);
		expect(result.message).not.toContain("private data");
		expect(http.request).toHaveBeenCalledExactlyOnceWith({
			method: "POST",
			url: `${login}/devicecode`,
			form: { client_id: connection.clientId, scope },
			headers: { Accept: "application/json" },
			signal,
		});
	});

	it.each([
		["authorization_pending", { status: "pending" }],
		["slow_down", { status: "pending", slowDown: true }],
		["expired_token", { status: "expired" }],
		["code_expired", { status: "expired" }],
		["authorization_declined", { status: "denied" }],
		["access_denied", { status: "denied" }],
		["invalid_client", { status: "failed" }],
	])("maps %s without leaking the provider error body", async (code, expected) => {
		const http = reply(problem(code));
		const result = await pollOutlookDeviceLogin(http, connection, "example-device-secret", signal);
		expect(result).toMatchObject(expected);
		expect(JSON.stringify(result)).not.toContain("secret from provider");
		expect(http.request).toHaveBeenCalledExactlyOnceWith({
			method: "POST",
			url: `${login}/token`,
			form: {
				client_id: connection.clientId,
				grant_type: "urn:ietf:params:oauth:grant-type:device_code",
				device_code: "example-device-secret",
			},
			headers: { Accept: "application/json" },
			signal,
		});
	});

	it("supplies the Retry-After delay when the token poll is throttled", async () => {
		const http = reply(problem("throttled", 429, { "Retry-After": "11" }));
		await expect(pollOutlookDeviceLogin(http, connection, "example-device-secret", signal)).resolves.toEqual({
			status: "pending",
			retryAfterMs: 11_000,
		});
	});

	it.each([{ kind: "timeout" }, { kind: "unreachable", message: "private error" }] as const)(
		"keeps polling after a transient device token failure",
		async (unavailable) => {
			await expect(
				pollOutlookDeviceLogin(reply(unavailable), connection, "example-device-secret", signal),
			).resolves.toMatchObject({ status: "pending" });
		},
	);

	it("gets the signed-in account ID and label via Graph /me, ignoring token claims", async () => {
		const http = {
			request: vi.fn(async (request: WorkHttpRequest) => {
				if (request.url === `${login}/token`) {
					const idToken = `header.${Buffer.from(JSON.stringify({ preferred_username: "bob@example.com" })).toString("base64url")}.signature`;
					return ok({ access_token: "example-access", refresh_token: "example-refresh", id_token: idToken });
				}
				expect(new URL(request.url)).toMatchObject({ origin: "https://graph.microsoft.com", pathname: "/v1.0/me" });
				expect(request).toMatchObject({
					method: "GET",
					headers: { Authorization: "Bearer example-access" },
					signal,
				});
				expect(new URL(request.url).searchParams.get("$select")).toBe("id,userPrincipalName,mail");
				return ok({ id: "alice-id", mail: "alice@example.com" });
			}),
		};
		await expect(pollOutlookDeviceLogin(http, connection, "example-device-secret", signal)).resolves.toMatchObject({
			status: "succeeded",
			account: "alice@example.com",
			accountId: "alice-id",
		});
	});

	it("does not send malformed tenant paths, aborted requests, or an unsafe verification link", async () => {
		const http = reply(
			ok({
				device_code: "example-device-secret",
				user_code: "ABCD",
				verification_uri: "http://example.com/",
				expires_in: 900,
			}),
		);
		await expect(startOutlookDeviceLogin(http, { ...connection, tenantId: ".." }, signal)).resolves.toMatchObject({
			ok: false,
		});
		await expect(
			refreshOutlookAccessToken(http, connection, "example-refresh", AbortSignal.abort()),
		).resolves.toMatchObject({ ok: false });
		expect(http.request).not.toHaveBeenCalled();
		await expect(startOutlookDeviceLogin(http, connection, signal)).resolves.toMatchObject({ ok: false });
		expect(http.request).toHaveBeenCalledTimes(1);
	});
});

describe("Outlook refresh grant", () => {
	it("returns the new credentials, rotation, and absolute expiry", async () => {
		const http = reply(ok({ access_token: "example-access", refresh_token: "example-rotated", expires_in: 3600 }));
		await expect(refreshOutlookAccessToken(http, connection, "example-refresh", signal, now)).resolves.toEqual({
			ok: true,
			accessToken: "example-access",
			refreshToken: "example-rotated",
			expiresAt: now() + 3_600_000,
		});
		expect(http.request).toHaveBeenCalledExactlyOnceWith({
			method: "POST",
			url: `${login}/token`,
			form: { client_id: connection.clientId, grant_type: "refresh_token", refresh_token: "example-refresh", scope },
			headers: { Accept: "application/json" },
			signal,
		});
	});

	it("keeps the previous refresh token when rotation was not offered", async () => {
		const http = reply(ok({ access_token: "example-access", expires_in: 3600 }));
		await expect(refreshOutlookAccessToken(http, connection, "example-refresh", signal, now)).resolves.toMatchObject({
			ok: true,
			refreshToken: null,
		});
	});

	it.each([
		["invalid_grant", "Sign in again"],
		["interaction_required", "security check"],
		["consent_required", "Your admin must consent"],
		["invalid_client", "Allow public client flows"],
		["unauthorized_client", "desktop redirect URI"],
		["invalid_scope", "delegated Mail.Read"],
	])("explains the fixed remediation for %s", async (code, message) => {
		await expect(
			refreshOutlookAccessToken(reply(problem(code)), connection, "example-refresh", signal, now),
		).resolves.toMatchObject({
			ok: false,
			failure: { kind: "auth_required", message: expect.stringContaining(message) },
		});
	});

	it.each([
		[problem("unauthorized", 401), { kind: "auth_required" }],
		[
			problem("busy", 503, { "retry-after": "Mon, 15 Jun 2026 16:00:30 GMT" }),
			{ kind: "rate_limited", retryAfterMs: 30_000 },
		],
	] as const)("maps rejected credentials and Retry-After without provider data", async (response, expected) => {
		const result = await refreshOutlookAccessToken(reply(response), connection, "example-refresh", signal, now);
		expect(result).toMatchObject({ ok: false, failure: expected });
		expect(JSON.stringify(result)).not.toContain("secret from provider");
	});
});
