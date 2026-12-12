import { z } from "zod";
import type { WorkSourceFailure } from "../../types.js";
import type { JiraClient } from "./client.js";

const PAGE_SIZE = 50;
const MAX_PAGES = 50;

const offsetPage = z.object({
	issues: z.array(z.unknown()),
	startAt: z.number().int().nonnegative().optional(),
	total: z.number().int().nonnegative().optional(),
	isLast: z.boolean().optional(),
});
const cursorPage = z.object({
	issues: z.array(z.unknown()),
	isLast: z.boolean().optional(),
	nextPageToken: z.string().min(1).max(4096).nullish(),
});

type PageEndpoint = {
	path: string;
	params: Record<string, string>;
	pagination: "offset" | "cursor";
};

export interface JiraScan<T> {
	rows: T[];
	pagesRead: number;
	failure: WorkSourceFailure | null;
}

export function searchEndpoint(client: JiraClient, jql: string, fields: string): PageEndpoint {
	return client.flavor === "cloud"
		? { path: `${client.restPath}/search/jql`, params: { jql, fields }, pagination: "cursor" }
		: { path: `${client.restPath}/search`, params: { jql, fields }, pagination: "offset" };
}

/** Return usable rows even if later pages or individual issues could not be read. */
export async function readJiraPages<T extends { key: string }>(
	client: JiraClient,
	endpoint: PageEndpoint,
	rowSchema: z.ZodType<T>,
): Promise<JiraScan<T>> {
	const scan: JiraScan<T> = { rows: [], pagesRead: 0, failure: null };
	const incomplete = (message: string): JiraScan<T> => {
		scan.failure = { kind: "error", message };
		return scan;
	};
	const seenKeys = new Set<string>();
	const seenTokens = new Set<string>();
	let startAt = 0;
	let token: string | null = null;

	for (let page = 0; page < MAX_PAGES; page++) {
		const cursorBased = endpoint.pagination === "cursor";
		const params: Record<string, string> = { ...endpoint.params, maxResults: String(PAGE_SIZE) };
		if (!cursorBased) params.startAt = String(startAt);
		else if (token) params.nextPageToken = token;
		const response = await client.get(endpoint.path, params);
		if (!response.ok) {
			scan.failure = response.failure;
			return scan;
		}
		const parsed = cursorBased ? cursorPage.safeParse(response.data) : offsetPage.safeParse(response.data);
		if (!parsed.success) return incomplete("Jira returned an invalid issue page.");
		const body = parsed.data;
		if ("startAt" in body && body.startAt !== undefined && body.startAt !== startAt) {
			return incomplete("Jira returned an unexpected issue page offset.");
		}
		scan.pagesRead++;
		for (const row of body.issues) {
			const issue = rowSchema.safeParse(row);
			if (!issue.success) {
				scan.failure ??= { kind: "error", message: "Jira returned invalid issue data." };
				continue;
			}
			if (seenKeys.has(issue.data.key)) {
				scan.failure ??= { kind: "error", message: "Jira returned overlapping issue pages." };
				continue;
			}
			seenKeys.add(issue.data.key);
			scan.rows.push(issue.data);
		}
		if (cursorBased) {
			const next = "nextPageToken" in body ? body.nextPageToken : null;
			if (body.isLast === true && next) return incomplete("Jira returned conflicting issue pagination metadata.");
			if (!next && body.isLast !== false) return scan;
			if (!next || seenTokens.has(next)) return incomplete("Jira issue pagination did not advance.");
			seenTokens.add(next);
			token = next;
		} else {
			const total = "total" in body ? body.total : undefined;
			startAt += body.issues.length;
			if (body.isLast === true && (total === undefined || startAt >= total)) return scan;
			if (body.isLast === undefined && total !== undefined && startAt >= total) return scan;
			if (!body.issues.length || (total === undefined && body.isLast === undefined)) {
				return incomplete("Jira issue pagination did not advance.");
			}
		}
	}
	return incomplete("Jira issue pagination reached the safety limit.");
}
