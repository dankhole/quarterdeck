import { integrationWebUrl } from "../integrations/link-parsing.js";
import type { WorkHttpClient, WorkHttpRequest } from "./types.js";

const SLACK_READS = new Set([
	"/api/auth.test",
	"/api/users.conversations",
	"/api/conversations.history",
	"/api/conversations.replies",
	"/api/search.messages",
	"/api/users.info",
]);

export function isReadOnlyWorkRequest(input: WorkHttpRequest) {
	if (input.method === "GET") return input.body === undefined && input.form === undefined;
	if (input.method !== "POST") return false;
	const url = integrationWebUrl(input.url);
	if (!url || url.search || url.hash) return false;
	if (url.origin === "https://slack.com") return SLACK_READS.has(url.pathname);
	if (url.hostname === "login.microsoftonline.com")
		return (
			url.origin === "https://login.microsoftonline.com" &&
			input.body === undefined &&
			input.form !== undefined &&
			/^\/[A-Za-z0-9][A-Za-z0-9.-]{0,254}\/oauth2\/v2\.0\/(?:devicecode|token)$/.test(url.pathname)
		);
	if (!url.pathname.endsWith("/graphql") || input.form !== undefined) return false;
	const body = input.body;
	if (!body || typeof body !== "object" || !("query" in body) || typeof body.query !== "string") return false;
	// Reject alternative operations, persisted-query extensions, and batching. The
	// conservative keyword check is intentional: connectors use fixed read queries.
	return (
		Object.keys(body).every((key) => key === "query" || key === "variables") &&
		/^\s*query\b/.test(body.query) &&
		!/\b(?:mutation|subscription)\b/.test(body.query)
	);
}

export function createReadOnlyWorkHttpClient(http: WorkHttpClient): WorkHttpClient {
	return {
		async request(input) {
			if (!isReadOnlyWorkRequest(input))
				return {
					kind: "unreachable",
					message: "This request is not permitted for read-only Work clients.",
					notSent: true,
				};
			return http.request(input);
		},
	};
}
