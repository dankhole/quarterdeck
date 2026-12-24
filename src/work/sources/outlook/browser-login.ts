import { createHash, randomBytes } from "node:crypto";
import type { WorkHttpClient } from "../../types.js";
import {
	authorizeBase,
	authRequest,
	CANCELLED,
	INVALID_CONNECTION,
	OUTLOOK_SCOPES,
	type OutlookSignInResult,
	oauthResult,
	verifyTokenResponse,
} from "./oauth.js";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "[::1]", "localhost"]);
const PKCE_CHALLENGE = /^[A-Za-z0-9_-]{43}$/;
const PKCE_VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/;

type BrowserClient = { tenantId: string; clientId: string; redirectUri: string };

function isLoopbackRedirect(value: string): boolean {
	const url = URL.parse(value);
	return (
		!!url &&
		url.protocol === "http:" &&
		LOOPBACK_HOSTS.has(url.hostname) &&
		!!url.port &&
		!url.username &&
		!url.password &&
		!url.search &&
		!url.hash
	);
}

export function createPkcePair(): { codeVerifier: string; codeChallenge: string } {
	const codeVerifier = randomBytes(32).toString("base64url");
	return { codeVerifier, codeChallenge: createHash("sha256").update(codeVerifier).digest("base64url") };
}

export function buildAuthorizeUrl(
	input: BrowserClient & {
		state: string;
		codeChallenge: string;
		scopes?: string | readonly string[];
	},
): string {
	const base = authorizeBase(input);
	if (!base) throw new Error(INVALID_CONNECTION);
	if (!isLoopbackRedirect(input.redirectUri) || !input.state || !PKCE_CHALLENGE.test(input.codeChallenge)) {
		throw new Error("Invalid Outlook browser sign-in session settings.");
	}
	const scopes = typeof input.scopes === "string" ? input.scopes.trim().split(/\s+/) : input.scopes;
	const allowed = OUTLOOK_SCOPES.split(" ");
	if (scopes && (scopes.length !== allowed.length || !allowed.every((scope) => scopes.includes(scope)))) {
		throw new Error("Outlook browser sign-in requires the read-only mail and calendar scopes.");
	}
	const url = new URL(`${base}/authorize`);
	url.search = new URLSearchParams({
		client_id: input.clientId,
		response_type: "code",
		response_mode: "query",
		redirect_uri: input.redirectUri,
		state: input.state,
		code_challenge: input.codeChallenge,
		code_challenge_method: "S256",
		scope: OUTLOOK_SCOPES,
	}).toString();
	return url.href;
}

export async function exchangeAuthorizationCode(
	input: BrowserClient & {
		code: string;
		codeVerifier: string;
		http: WorkHttpClient;
		signal: AbortSignal;
	},
): Promise<OutlookSignInResult> {
	const { http, signal, code, codeVerifier, redirectUri } = input;
	if (signal.aborted) return { status: "failed", message: CANCELLED };
	if (!authorizeBase(input)) return { status: "failed", message: INVALID_CONNECTION };
	if (!code || !isLoopbackRedirect(redirectUri) || !PKCE_VERIFIER.test(codeVerifier)) {
		return { status: "failed", message: "Invalid Outlook browser sign-in session settings." };
	}
	const response = await authRequest(
		http,
		input,
		"token",
		{
			grant_type: "authorization_code",
			code,
			redirect_uri: redirectUri,
			code_verifier: codeVerifier,
			scope: OUTLOOK_SCOPES,
		},
		signal,
	);
	if (signal.aborted) return { status: "failed", message: CANCELLED };
	const result = oauthResult(response, Date.now());
	if (!result.ok) return { status: "failed", message: result.failure.message };
	const verified = await verifyTokenResponse(http, result.data, signal);
	return verified.ok ? verified.data : { status: "failed", message: verified.failure.message };
}
