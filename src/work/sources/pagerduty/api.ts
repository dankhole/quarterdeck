import { z } from "zod";
import type { WorkPagerDutyConnection } from "../../../core/api/work.js";
import { normalizeIntegrationBaseUrl } from "../../../integrations/host-normalization.js";
import type { WorkHttpResult, WorkSourceContext, WorkSourceFailure } from "../../types.js";

export const PAGERDUTY_ACCEPT = "application/vnd.pagerduty+json;version=2";
export const pagerDutyId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const email = z.email().max(320);
const userSchema = z.object({ user: z.object({ id: pagerDutyId, email }) });
export type PagerDutyUser = z.infer<typeof userSchema>["user"];

export function pagerDutySettings(connection: WorkPagerDutyConnection | null) {
	if (!connection) return null;
	const api = normalizeIntegrationBaseUrl(connection.apiBaseUrl)?.baseUrl;
	const web = normalizeIntegrationBaseUrl(connection.webUrl)?.baseUrl;
	const parsed = email.safeParse(connection.email.trim());
	if (!api?.startsWith("https://") || !web?.startsWith("https://") || !parsed.success) return null;
	return { api, web, email: parsed.data };
}

export function pagerDutyAuthorization(token: string) {
	return `Token token=${token}`;
}

export function parsePagerDutyUser(value: unknown): PagerDutyUser | null {
	const parsed = userSchema.safeParse(value);
	return parsed.success ? parsed.data.user : null;
}

export function samePagerDutyEmail(left: string, right: string) {
	return left.toLowerCase() === right.toLowerCase();
}

export function pagerDutyIncidentUrl(web: string, id: string) {
	return `${web}/incidents/${id}`;
}

export const REQUEST_LIMIT = 108; // Keep room below Work's per-check limit.

type Result<T> = { ok: true; data: T } | { ok: false; failure: WorkSourceFailure };
export function invalidPagerDutyResponse(message: string) {
	return { ok: false, failure: { kind: "error", message } } as const;
}

function rejected(): Result<never> {
	return {
		ok: false,
		failure: { kind: "auth_required", message: "PagerDuty rejected the saved token or its permissions." },
	};
}

function retryDelay(headers: Record<string, string>, now: number) {
	const header = (name: string) =>
		Object.entries(headers)
			.find(([key]) => key.toLowerCase() === name)?.[1]
			.trim();
	const retry = header("retry-after");
	const reset = header("ratelimit-reset"); // PagerDuty's reset is a duration in seconds.
	const ms = retry ? (/^\d+$/.test(retry) ? Number(retry) * 1000 : Date.parse(retry) - now) : Number(reset) * 1000;
	return Number.isFinite(ms) ? Math.max(0, Math.min(ms, 24 * 60 * 60 * 1000)) : null;
}

function readResult(response: WorkHttpResult, now: number, readingNotes: boolean): Result<unknown> {
	switch (response.kind) {
		case "ok":
			return { ok: true, data: response.body };
		case "aborted":
			return invalidPagerDutyResponse("The PagerDuty check was cancelled.");
		case "timeout":
		case "unreachable":
			return { ok: false, failure: { kind: "unreachable", message: "PagerDuty could not be reached." } };
		case "http_error":
			if (response.status === 429)
				return {
					ok: false,
					failure: {
						kind: "rate_limited",
						message: "PagerDuty is limiting requests.",
						retryAfterMs: retryDelay(response.headers, now),
					},
				};
			if (response.status === 403 && readingNotes)
				return invalidPagerDutyResponse("The saved PagerDuty token cannot read some incident notes.");
			if (response.status === 401 || response.status === 403) return rejected();
			if (response.status >= 500)
				return {
					ok: false,
					failure: { kind: "unreachable", message: "PagerDuty could not complete the request." },
				};
			return invalidPagerDutyResponse(`PagerDuty returned HTTP ${response.status}.`);
	}
}

export async function connectPagerDuty(
	context: Pick<WorkSourceContext, "credentials" | "http" | "now" | "profile" | "signal">,
) {
	const settings = pagerDutySettings(context.profile.connections.pagerduty);
	if (!settings) return invalidPagerDutyResponse("Set the PagerDuty HTTPS URLs and account email in Work Settings.");
	if (context.signal.aborted) return invalidPagerDutyResponse("The PagerDuty check was cancelled.");
	const credential = await context.credentials.read("pagerduty", { signal: context.signal }).catch(() => null);
	if (!credential || credential.status === "unavailable")
		return invalidPagerDutyResponse("The system credential store could not be read.");
	if (credential.status !== "found" || !/^[!-~]+$/.test(credential.secret))
		return {
			ok: false,
			failure: { kind: "auth_required", message: "Save a valid PagerDuty user API token in Work Settings." },
		} as const;
	const authorization = pagerDutyAuthorization(credential.secret);
	let remaining = REQUEST_LIMIT;
	return {
		ok: true,
		data: {
			...settings,
			remaining: () => remaining,
			async get(path: string, query?: URLSearchParams): Promise<Result<unknown>> {
				if (context.signal.aborted) return invalidPagerDutyResponse("The PagerDuty check was cancelled.");
				if (remaining-- <= 0) return invalidPagerDutyResponse("The PagerDuty check reached its request limit.");
				const response = await context.http
					.request({
						method: "GET",
						url: `${settings.api}${path}${query?.size ? `?${query}` : ""}`,
						headers: { Accept: PAGERDUTY_ACCEPT, Authorization: authorization },
						signal: context.signal,
					})
					.catch(() => null);
				return readResult(response ?? { kind: "unreachable", message: "" }, context.now(), path.endsWith("/notes"));
			},
		},
	} as const;
}

export type PagerDutyClient = Extract<Awaited<ReturnType<typeof connectPagerDuty>>, { ok: true }>["data"];

export async function verifyPagerDutyUser(client: PagerDutyClient): Promise<Result<PagerDutyUser>> {
	const response = await client.get("/users/me");
	if (!response.ok) return response;
	const user = parsePagerDutyUser(response.data);
	if (!user || !samePagerDutyEmail(user.email, client.email))
		return {
			ok: false,
			failure: {
				kind: "auth_required",
				message:
					"PagerDuty did not confirm the configured account email. Check the email and user API token in Work Settings.",
			},
		};
	return { ok: true, data: user };
}
