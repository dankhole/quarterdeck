import { createHash } from "node:crypto";
import { z } from "zod";
import { safeIntegrationNavigationUrl } from "../../../integrations/link-parsing.js";
import type { WorkHttpClient, WorkHttpResult, WorkSourceFailure } from "../../types.js";

export const GRAPH_ORIGIN = "https://graph.microsoft.com";
const DAY_MS = 86_400_000;

export type OutlookFailure = { ok: false; failure: WorkSourceFailure; httpStatus?: number };
export type OutlookResult<T> = { ok: true; data: T } | OutlookFailure;

export function outlookError(message: string): OutlookFailure {
	return { ok: false, failure: { kind: "error", message } };
}

export function outlookAuthRequired(message: string): OutlookFailure {
	return { ok: false, failure: { kind: "auth_required", message } };
}

const oauthErrorSchema = z.object({ error: z.string() });

export function oauthErrorCode(response: WorkHttpResult): string | undefined {
	if (response.kind !== "http_error") return;
	return oauthErrorSchema.safeParse(response.body).data?.error;
}

export function retryAfterMs(response: WorkHttpResult, now: number): number | null {
	if (response.kind !== "http_error") return null;
	const value = Object.entries(response.headers)
		.find(([name]) => name.toLowerCase() === "retry-after")?.[1]
		.trim();
	if (!value) return null;
	const delay = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - now;
	return Number.isFinite(delay) ? Math.max(0, Math.min(delay, DAY_MS)) : null;
}

export function outlookHttpResult(response: WorkHttpResult, now: number): OutlookResult<unknown> {
	switch (response.kind) {
		case "ok":
			return { ok: true, data: response.body };
		case "aborted":
			return outlookError("The Outlook request was cancelled.");
		case "timeout":
			return { ok: false, failure: { kind: "unreachable", message: "Outlook did not respond in time." } };
		case "unreachable":
			return { ok: false, failure: { kind: "unreachable", message: "Outlook could not be reached." } };
		case "http_error": {
			const delay = retryAfterMs(response, now);
			if (response.status === 429 || (response.status === 503 && delay !== null)) {
				return {
					ok: false,
					failure: { kind: "rate_limited", message: "Outlook is limiting requests.", retryAfterMs: delay },
				};
			}
			if (response.status === 401 || response.status === 403) {
				return {
					...outlookAuthRequired(
						"Outlook rejected the saved sign-in or its permissions. Sign in again in Work settings.",
					),
					httpStatus: response.status,
				};
			}
			return { ...outlookError(`Outlook returned HTTP ${response.status}.`), httpStatus: response.status };
		}
	}
}

export function outlookVersion(value: unknown): string {
	return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export function graphUrl(path: string, params?: Record<string, string>): string {
	const url = new URL(`${GRAPH_ORIGIN}/v1.0${path}`);
	if (params) url.search = new URLSearchParams(params).toString();
	return url.href;
}

export function outlookLink(value: string | null | undefined): string | null {
	const link = safeIntegrationNavigationUrl(value, true);
	return link?.startsWith("https://") && link.length <= 2048 ? link : null;
}

export interface OutlookGraph {
	get(url: string, prefer?: string): Promise<OutlookResult<unknown>>;
}

export function createOutlookGraph(
	http: WorkHttpClient,
	accessToken: string,
	signal: AbortSignal,
	now: () => number,
): OutlookGraph {
	return {
		async get(url, prefer) {
			if (signal.aborted) return outlookError("The Outlook request was cancelled.");
			const endpoint = URL.parse(url);
			if (
				endpoint?.origin !== GRAPH_ORIGIN ||
				endpoint.protocol !== "https:" ||
				endpoint.username ||
				endpoint.password ||
				endpoint.hash
			) {
				return outlookError("Outlook returned an invalid Microsoft Graph URL.");
			}
			const response = await http.request({
				method: "GET",
				url: endpoint.href,
				headers: {
					Accept: "application/json",
					Authorization: `Bearer ${accessToken}`,
					...(prefer ? { Prefer: prefer } : {}),
				},
				signal,
			});
			return outlookHttpResult(response, now());
		},
	};
}

export const accountFieldSchema = z
	.string()
	.trim()
	.min(1)
	.max(320)
	.regex(/^[^\p{Cc}]+$/u);
export const emailPartySchema = z.object({
	emailAddress: z.object({ name: z.string().nullish(), address: z.string().nullish() }).nullish(),
});
const userSchema = z.object({
	id: z
		.string()
		.trim()
		.min(1)
		.max(128)
		.regex(/^[^\p{Cc}]+$/u),
	userPrincipalName: z.unknown().optional(),
	mail: z.unknown().optional(),
});

export async function outlookIdentity(
	graph: OutlookGraph,
): Promise<OutlookResult<{ id: string; account: string; addresses: Set<string> }>> {
	const response = await graph.get(graphUrl("/me", { $select: "id,userPrincipalName,mail" }));
	if (!response.ok) return response;
	const user = userSchema.safeParse(response.data).data;
	const mail = accountFieldSchema.safeParse(user?.mail).data;
	const account = accountFieldSchema.safeParse(user?.userPrincipalName).data ?? mail;
	if (!user || !account) return outlookError("Microsoft Graph did not report the signed-in account.");
	const addresses = new Set([account.toLowerCase()]);
	if (mail) addresses.add(mail.toLowerCase());
	return { ok: true, data: { id: user.id, account, addresses } };
}
