import { z } from "zod";
import type {
	RuntimeJiraIssueStatusData,
	RuntimeJiraSettings,
	RuntimeParsedJiraLink,
} from "../../core/api/integrations.js";
import type { IntegrationAuth } from "../contracts.js";
import type { IntegrationFetchResult, IntegrationJsonClient } from "../http-client.js";
import { configuredIntegrationOrigin } from "../link-parsing.js";

const jiraIssue = z.object({
	key: z.string().min(1).max(64),
	fields: z.object({
		summary: z.string(),
		status: z.object({ name: z.string().min(1), statusCategory: z.object({ key: z.string() }).nullish() }),
		assignee: z.object({ displayName: z.string().nullish() }).nullish(),
		issuetype: z.object({ name: z.string().nullish() }).nullish(),
	}),
});

export async function fetchJiraIssue(
	http: IntegrationJsonClient,
	settings: RuntimeJiraSettings,
	auth: IntegrationAuth,
	link: RuntimeParsedJiraLink,
	signal?: AbortSignal,
): Promise<IntegrationFetchResult<RuntimeJiraIssueStatusData>> {
	if (!configuredIntegrationOrigin(settings.baseUrl, link.url, "jira")) return { outcome: "not_configured" };
	const response = await http.requestJson({
		baseUrl: settings.baseUrl,
		path: `/rest/api/2/issue/${encodeURIComponent(link.key)}?fields=summary,status,assignee,issuetype`,
		auth,
		signal,
	});
	if (response.outcome !== "ok") return response;
	const parsed = jiraIssue.safeParse(response.data);
	if (!parsed.success) return { outcome: "error" };
	const { key, fields } = parsed.data;
	const category = fields.status.statusCategory?.key;
	return {
		outcome: "ok",
		data: {
			key,
			summary: fields.summary.slice(0, 1000),
			statusName: fields.status.name.slice(0, 200),
			statusCategory:
				category === "new"
					? "todo"
					: category === "indeterminate"
						? "in_progress"
						: category === "done"
							? "done"
							: "unknown",
			issueType: fields.issuetype?.name?.slice(0, 200) ?? null,
			assignee: fields.assignee?.displayName?.slice(0, 320) ?? null,
			url: link.url,
		},
	};
}

export async function testJiraConnection(
	http: IntegrationJsonClient,
	settings: RuntimeJiraSettings,
	auth: IntegrationAuth,
	signal?: AbortSignal,
): Promise<IntegrationFetchResult<string | null>> {
	const response = await http.requestJson({ baseUrl: settings.baseUrl, path: "/rest/api/2/myself", auth, signal });
	if (response.outcome !== "ok") return response;
	const parsed = z
		.object({
			displayName: z.string().min(1).optional(),
			name: z.string().min(1).optional(),
			accountId: z.string().min(1).optional(),
		})
		.safeParse(response.data);
	if (!parsed.success) return { outcome: "error" };
	const account = parsed.data.displayName || parsed.data.name || parsed.data.accountId;
	return account ? { outcome: "ok", data: account.slice(0, 320) } : { outcome: "error" };
}
