import { z } from "zod";
import type { WorkJiraConnection } from "../../../core/api/work.js";
import { isIntegrationAuthUrlAllowed, normalizeIntegrationBaseUrl } from "../../../integrations/host-normalization.js";
import type { WorkHttpResult, WorkSourceContext, WorkSourceFailure } from "../../types.js";

export type JiraResult<T> = { ok: true; data: T } | { ok: false; failure: WorkSourceFailure };
export type JiraConnectionContext = Pick<WorkSourceContext, "profile" | "credentials" | "http" | "signal" | "now">;

const jiraUserSchema = z.object({
	accountId: z.string().min(1).nullish(),
	key: z.string().min(1).nullish(),
	name: z.string().min(1).nullish(),
	displayName: z.string().nullish(),
});
export type JiraUser = z.infer<typeof jiraUserSchema>;
export { jiraUserSchema };

export interface JiraClient {
	baseUrl: string;
	flavor: "cloud" | "server";
	restPath: "/rest/api/3" | "/rest/api/2";
	get(path: string, params?: Record<string, string>): Promise<JiraResult<unknown>>;
}

export function jiraError(message: string): JiraResult<never> {
	return { ok: false, failure: { kind: "error", message } };
}

function authRequired(message: string): JiraResult<never> {
	return { ok: false, failure: { kind: "auth_required", message } };
}

function connectionBase(connection: WorkJiraConnection | null): string | null {
	const normalized = connection && normalizeIntegrationBaseUrl(connection.baseUrl);
	return normalized && isIntegrationAuthUrlAllowed(normalized.baseUrl) ? normalized.baseUrl : null;
}

export function hasJiraConnection(connection: WorkJiraConnection | null): boolean {
	return !!connectionBase(connection) && (connection?.authKind !== "cloud_basic" || !!connection.email.trim());
}

function header(headers: Record<string, string>, name: string): string | undefined {
	return Object.entries(headers).find(([key]) => key.toLowerCase() === name)?.[1];
}

function retryDelay(value: string | undefined, now: number): number | null {
	if (!value) return null;
	const delay = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - now;
	return Number.isFinite(delay) ? Math.max(0, Math.min(delay, 24 * 60 * 60 * 1000)) : null;
}

function resultFor(response: WorkHttpResult, identityRequest: boolean, now: () => number): JiraResult<unknown> {
	switch (response.kind) {
		case "ok":
			return { ok: true, data: response.body };
		case "aborted":
			return jiraError("Jira check was cancelled.");
		case "timeout":
			return { ok: false, failure: { kind: "unreachable", message: "Jira did not respond in time." } };
		case "unreachable":
			return { ok: false, failure: { kind: "unreachable", message: "Jira could not be reached." } };
		case "http_error": {
			const retryAfter = header(response.headers, "retry-after");
			if (
				response.status === 429 ||
				(response.status === 403 && (retryAfter || header(response.headers, "x-ratelimit-remaining") === "0"))
			) {
				return {
					ok: false,
					failure: {
						kind: "rate_limited",
						message: "Jira is limiting requests.",
						retryAfterMs: retryDelay(retryAfter, now()),
					},
				};
			}
			if (response.status === 401 || (response.status === 403 && identityRequest)) {
				return authRequired("Jira rejected the saved credentials or their permissions.");
			}
			return jiraError(`Jira returned HTTP ${response.status}.`);
		}
	}
}

export async function connectJira(context: JiraConnectionContext): Promise<JiraResult<JiraClient>> {
	const connection = context.profile.connections.jira;
	const baseUrl = connectionBase(connection);
	if (!connection || !baseUrl) return jiraError("Set a valid HTTPS Jira base URL before connecting.");
	const cloud = connection.authKind === "cloud_basic";
	const email = connection.email.trim();
	if (cloud && !email) return jiraError("Set the email address for your Jira Cloud account.");
	if (context.signal.aborted) return jiraError("Jira check was cancelled.");
	const credential = await context.credentials.read("jira", { signal: context.signal });
	if (credential.status === "missing")
		return authRequired("Save a Jira API token or personal access token to connect.");
	if (credential.status === "unavailable") return jiraError("The system credential store could not be read.");
	const authorization = cloud
		? `Basic ${Buffer.from(`${email}:${credential.secret}`, "utf8").toString("base64")}`
		: `Bearer ${credential.secret}`;
	const restPath = cloud ? "/rest/api/3" : "/rest/api/2";
	return {
		ok: true,
		data: {
			baseUrl,
			flavor: cloud ? "cloud" : "server",
			restPath,
			async get(path, params) {
				if (context.signal.aborted) return jiraError("Jira check was cancelled.");
				const query = params ? `?${new URLSearchParams(params)}` : "";
				const response = await context.http.request({
					method: "GET",
					url: `${baseUrl}${path}${query}`,
					headers: { Accept: "application/json", Authorization: authorization },
					signal: context.signal,
				});
				return resultFor(response, path === `${restPath}/myself`, context.now);
			},
		},
	};
}

export async function jiraIdentity(client: JiraClient): Promise<JiraResult<JiraUser>> {
	const response = await client.get(`${client.restPath}/myself`);
	if (!response.ok) return response;
	const parsed = jiraUserSchema.safeParse(response.data);
	if (!parsed.success || !jiraUserId(client, parsed.data))
		return jiraError("Jira did not report the account identity.");
	return { ok: true, data: parsed.data };
}

export function jiraUserId(client: JiraClient, user: JiraUser | null | undefined): string | null {
	return (client.flavor === "cloud" ? user?.accountId : (user?.key ?? user?.name)) ?? null;
}

export function sameJiraUser(client: JiraClient, left: JiraUser | null | undefined, right: JiraUser): boolean {
	if (!left) return false;
	if (client.flavor === "cloud") return !!left.accountId && left.accountId === right.accountId;
	if (left.key && right.key) return left.key === right.key;
	return !!left.name && left.name.toLowerCase() === right.name?.toLowerCase();
}
