import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
	buildAuthorizeUrl,
	createPkcePair,
	exchangeAuthorizationCode,
} from "../../../../../src/work/sources/outlook/browser-login.js";
import type { WorkHttpRequest, WorkHttpResult } from "../../../../../src/work/types.js";

const CLIENT = { tenantId: "example.com", clientId: "acme-app", redirectUri: "http://localhost:51234/oauth/callback" };
const SCOPES = "offline_access Mail.Read Calendars.Read User.Read";
const BASE = "https://login.microsoftonline.com/example.com/oauth2/v2.0";
const reply = (body: unknown): WorkHttpResult => ({ kind: "ok", status: 200, body, headers: {} });

describe("Outlook OAuth browser sign-in", () => {
	it("builds a public-client authorize URL with a random verifier's S256 challenge and only read scopes", () => {
		const first = createPkcePair();
		const second = createPkcePair();
		expect(first.codeVerifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
		expect(first.codeVerifier).not.toEqual(second.codeVerifier);
		expect(first.codeChallenge).toBe(createHash("sha256").update(first.codeVerifier).digest("base64url"));
		const url = new URL(
			buildAuthorizeUrl({
				...CLIENT,
				state: "private-state",
				codeChallenge: first.codeChallenge,
				scopes: SCOPES.split(" "),
			}),
		);
		expect(`${url.origin}${url.pathname}`).toBe(`${BASE}/authorize`);
		expect(Object.fromEntries(url.searchParams)).toEqual({
			client_id: CLIENT.clientId,
			response_type: "code",
			response_mode: "query",
			redirect_uri: CLIENT.redirectUri,
			state: "private-state",
			code_challenge: first.codeChallenge,
			code_challenge_method: "S256",
			scope: SCOPES,
		});
		expect(url.href).not.toContain(first.codeVerifier);
	});

	it("exchanges the code only at Microsoft's token endpoint and uses Graph to verify the account", async () => {
		const { codeVerifier } = createPkcePair();
		const signal = new AbortController().signal;
		const http = {
			request: vi.fn(async (request: WorkHttpRequest): Promise<WorkHttpResult> => {
				if (request.method === "POST") {
					expect(request).toMatchObject({
						url: `${BASE}/token`,
						form: {
							grant_type: "authorization_code",
							client_id: CLIENT.clientId,
							code: "example-code",
							redirect_uri: CLIENT.redirectUri,
							code_verifier: codeVerifier,
							scope: SCOPES,
						},
						signal,
					});
					return reply({
						access_token: "example-access",
						refresh_token: "example-refresh",
						id_token: "untrusted-claims",
					});
				}
				const url = new URL(request.url);
				expect(`${url.origin}${url.pathname}`).toBe("https://graph.microsoft.com/v1.0/me");
				expect(request).toMatchObject({
					method: "GET",
					headers: { Authorization: "Bearer example-access" },
					signal,
				});
				return reply({ id: "alice-id", userPrincipalName: "alice@example.com" });
			}),
		};
		await expect(
			exchangeAuthorizationCode({ ...CLIENT, code: "example-code", codeVerifier, http, signal }),
		).resolves.toEqual({
			status: "succeeded",
			account: "alice@example.com",
			accountId: "alice-id",
			refreshToken: "example-refresh",
		});
		expect(http.request).toHaveBeenCalledTimes(2);
	});

	it("rejects a non-loopback redirect and any extra scope before sending a request", async () => {
		const { codeVerifier, codeChallenge } = createPkcePair();
		const redirectUri = "http://localhost.example.com:51234/oauth/callback";
		const http = { request: vi.fn() };
		expect(() => buildAuthorizeUrl({ ...CLIENT, state: "private-state", codeChallenge, redirectUri })).toThrow(
			"Invalid",
		);
		expect(() =>
			buildAuthorizeUrl({ ...CLIENT, state: "private-state", codeChallenge, scopes: `${SCOPES} Mail.ReadWrite` }),
		).toThrow("read-only");
		await expect(
			exchangeAuthorizationCode({
				...CLIENT,
				redirectUri,
				code: "example-code",
				codeVerifier,
				http,
				signal: new AbortController().signal,
			}),
		).resolves.toMatchObject({ status: "failed" });
		expect(http.request).not.toHaveBeenCalled();
	});
});
