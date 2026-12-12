import { z } from "zod";
import { workOutlookConnectionSchema } from "../../../core/api/work.js";
import type { WorkHttpClient, WorkHttpResult } from "../../types.js";
import {
	createOutlookGraph,
	oauthErrorCode,
	outlookAuthRequired,
	outlookError,
	outlookHttpResult,
	outlookIdentity,
} from "./graph.js";

const AUTH_ORIGIN = "https://login.microsoftonline.com";
export const OUTLOOK_SCOPES = "offline_access Mail.Read Calendars.Read User.Read";
export const INVALID_CONNECTION = "Set a valid Outlook tenant ID and application (client) ID in Work settings.";
export const CANCELLED = "Outlook sign-in was cancelled.";

export const secretSchema = z.string().regex(/^[\x21-\x7e]+$/);
export const secondsSchema = z.number().int().positive();
export const tokenSchema = z.object({
	access_token: secretSchema.max(65_536),
	refresh_token: secretSchema.max(4096).nullish(),
	token_type: z.string().toLowerCase().pipe(z.literal("bearer")).optional(),
});

type OAuthClient = { tenantId: string; clientId: string };
type VerifiedSignIn = { status: "succeeded"; refreshToken: string; account: string; accountId: string };
export type OutlookSignInResult = VerifiedSignIn | { status: "failed"; message: string };

export function authorizeBase(client: OAuthClient): string | null {
	const parsed = workOutlookConnectionSchema.safeParse(client).data;
	return parsed?.tenantId === client.tenantId &&
		parsed.clientId === client.clientId &&
		/^[a-z0-9]/i.test(parsed.tenantId)
		? `${AUTH_ORIGIN}/${parsed.tenantId}/oauth2/v2.0`
		: null;
}

export function authRequest(
	http: WorkHttpClient,
	client: OAuthClient,
	endpoint: "devicecode" | "token",
	form: Record<string, string>,
	signal: AbortSignal,
): Promise<WorkHttpResult> {
	const base = authorizeBase(client);
	if (!base || signal.aborted) return Promise.resolve({ kind: "aborted", notSent: true });
	return http.request({
		method: "POST",
		url: `${base}/${endpoint}`,
		headers: { Accept: "application/json" },
		form: { ...form, client_id: client.clientId },
		signal,
	});
}

export function oauthResult(response: WorkHttpResult, now: number) {
	switch (oauthErrorCode(response)) {
		case "invalid_grant":
			return outlookAuthRequired("The Outlook sign-in is no longer valid. Sign in again in Work settings.");
		case "interaction_required":
			return outlookAuthRequired("Microsoft needs you to sign in again to complete an account or security check.");
		case "consent_required":
			return outlookAuthRequired(
				"Your admin must consent to Mail.Read and Calendars.Read for this app. Then sign in again.",
			);
		case "invalid_client":
			return outlookAuthRequired(
				"Check the Outlook tenant and client IDs and enable ‘Allow public client flows’ on the app registration for device sign-in.",
			);
		case "unauthorized_client":
			return outlookAuthRequired(
				"The Outlook app registration does not allow this sign-in. Enable ‘Allow public client flows’ for device sign-in or check the desktop redirect URI for browser sign-in.",
			);
		case "invalid_scope":
			return outlookAuthRequired(
				"Add the delegated Mail.Read, Calendars.Read, and User.Read permissions to the Outlook app registration, then sign in again.",
			);
		default:
			return outlookHttpResult(response, now);
	}
}

export async function verifyTokenResponse(http: WorkHttpClient, data: unknown, signal: AbortSignal) {
	const tokens = tokenSchema.safeParse(data).data;
	if (!tokens?.refresh_token) return outlookError("Outlook did not return a refresh token.");
	// Always resolve identity at Microsoft Graph. Token claims are not an account binding.
	const identity = await outlookIdentity(createOutlookGraph(http, tokens.access_token, signal, Date.now));
	if (signal.aborted) return outlookError(CANCELLED);
	if (!identity.ok) return identity;
	return {
		ok: true,
		data: {
			status: "succeeded",
			account: identity.data.account,
			accountId: identity.data.id,
			refreshToken: tokens.refresh_token,
		},
	} as const;
}
