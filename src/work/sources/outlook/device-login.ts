import { z } from "zod";
import type { WorkOutlookConnection } from "../../../core/api/work.js";
import type { WorkHttpClient } from "../../types.js";
import { type OutlookFailure, oauthErrorCode, outlookError, outlookLink, retryAfterMs } from "./graph.js";
import {
	authorizeBase,
	authRequest,
	CANCELLED,
	INVALID_CONNECTION,
	OUTLOOK_SCOPES,
	type OutlookSignInResult,
	oauthResult,
	secondsSchema,
	secretSchema,
	tokenSchema,
	verifyTokenResponse,
} from "./oauth.js";

const deviceSchema = z.object({
	device_code: secretSchema.max(65_536),
	user_code: z
		.string()
		.trim()
		.min(1)
		.max(64)
		.regex(/^[^\p{Cc}]+$/u),
	verification_uri: z.string().max(2048),
	expires_in: secondsSchema.max(86_400),
	interval: secondsSchema.max(60).default(5),
});
const refreshSchema = tokenSchema.extend({ expires_in: secondsSchema.max(7 * 86_400) });

type DeviceLoginStart =
	| OutlookFailure
	| {
			ok: true;
			deviceCode: string;
			userCode: string;
			verificationUri: string;
			expiresAt: number;
			intervalSeconds: number;
			message: string;
	  };
type DeviceLoginPoll =
	| OutlookSignInResult
	| { status: "pending"; slowDown?: true; retryAfterMs?: number }
	| { status: "expired" | "denied"; message: string };
type RefreshResult = OutlookFailure | { ok: true; accessToken: string; refreshToken: string | null; expiresAt: number };

export function hasOutlookConnection(connection: WorkOutlookConnection | null): connection is WorkOutlookConnection {
	return connection !== null && authorizeBase(connection) !== null;
}

export async function startOutlookDeviceLogin(
	http: WorkHttpClient,
	connection: WorkOutlookConnection,
	signal: AbortSignal,
): Promise<DeviceLoginStart> {
	if (signal.aborted) return outlookError(CANCELLED);
	if (!hasOutlookConnection(connection)) return outlookError(INVALID_CONNECTION);
	const startedAt = Date.now();
	const response = await authRequest(http, connection, "devicecode", { scope: OUTLOOK_SCOPES }, signal);
	if (signal.aborted) return outlookError(CANCELLED);
	const result = oauthResult(response, Date.now());
	if (!result.ok) return result;
	const device = deviceSchema.safeParse(result.data).data;
	const verificationUri = outlookLink(device?.verification_uri);
	if (!device || !verificationUri) return outlookError("Outlook did not return a valid device sign-in code.");
	return {
		ok: true,
		deviceCode: device.device_code,
		userCode: device.user_code,
		verificationUri,
		expiresAt: startedAt + device.expires_in * 1000,
		intervalSeconds: device.interval,
		message: "Open the Microsoft sign-in page and enter the code to connect Outlook.",
	};
}

/** One poll. The caller schedules the next one, increasing its interval by 5s on slow_down. */
export async function pollOutlookDeviceLogin(
	http: WorkHttpClient,
	connection: WorkOutlookConnection,
	deviceCode: string,
	signal: AbortSignal,
): Promise<DeviceLoginPoll> {
	if (signal.aborted) return { status: "failed", message: CANCELLED };
	if (!hasOutlookConnection(connection)) return { status: "failed", message: INVALID_CONNECTION };
	const response = await authRequest(
		http,
		connection,
		"token",
		{
			grant_type: "urn:ietf:params:oauth:grant-type:device_code",
			device_code: deviceCode,
		},
		signal,
	);
	if (signal.aborted) return { status: "failed", message: CANCELLED };
	switch (oauthErrorCode(response)) {
		case "authorization_pending":
			return { status: "pending" };
		case "slow_down": {
			const delay = retryAfterMs(response, Date.now());
			return { status: "pending", slowDown: true, ...(delay !== null ? { retryAfterMs: delay } : {}) };
		}
		case "code_expired":
		case "expired_token":
			return { status: "expired", message: "The Outlook sign-in code expired. Start sign-in again." };
		case "authorization_declined":
		case "access_denied":
			return { status: "denied", message: "Outlook sign-in was declined." };
	}
	const result = oauthResult(response, Date.now());
	if (!result.ok) {
		if (result.failure.kind === "rate_limited")
			return { status: "pending", retryAfterMs: result.failure.retryAfterMs ?? 60_000 };
		if (result.failure.kind === "unreachable") return { status: "pending", slowDown: true };
		return { status: "failed", message: result.failure.message };
	}
	const verified = await verifyTokenResponse(http, result.data, signal);
	return verified.ok ? verified.data : { status: "failed", message: verified.failure.message };
}

export async function refreshOutlookAccessToken(
	http: WorkHttpClient,
	connection: WorkOutlookConnection,
	refreshToken: string,
	signal: AbortSignal,
	now = Date.now,
): Promise<RefreshResult> {
	if (signal.aborted) return outlookError(CANCELLED);
	if (!hasOutlookConnection(connection)) return outlookError(INVALID_CONNECTION);
	const startedAt = now();
	const response = await authRequest(
		http,
		connection,
		"token",
		{
			grant_type: "refresh_token",
			refresh_token: refreshToken,
			scope: OUTLOOK_SCOPES,
		},
		signal,
	);
	if (signal.aborted) return outlookError(CANCELLED);
	const result = oauthResult(response, now());
	if (!result.ok) return result;
	const tokens = refreshSchema.safeParse(result.data).data;
	if (!tokens) return outlookError("Outlook did not return a valid access token.");
	return {
		ok: true,
		accessToken: tokens.access_token,
		refreshToken: tokens.refresh_token ?? null,
		expiresAt: startedAt + tokens.expires_in * 1000,
	};
}
