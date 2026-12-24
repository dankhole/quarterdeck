import { z } from "zod";
import type { WorkSourceFailure } from "../../types.js";
import { GRAPH_ORIGIN, type OutlookGraph } from "./graph.js";

const MAX_PAGES_PER_LIST = 20;
const NEXT_LINK_LIMIT = 8192;
export const nextLinkSchema = z.string().min(1).max(NEXT_LINK_LIMIT);
const pageSchema = z.object({ value: z.array(z.unknown()), "@odata.nextLink": z.unknown().optional() });

type PageResult =
	| { complete: true }
	| { complete: false; next: string | null; failure: WorkSourceFailure | null; warning: string; httpStatus?: number };

type Options<T> = {
	initialUrl: string;
	next: string | null;
	prefer?: string;
	rowSchema: z.ZodType<T>;
	visit(row: T): boolean;
};

function continuation(value: string, firstPath: string): string | null {
	const url = URL.parse(value);
	if (url?.origin !== GRAPH_ORIGIN || url.protocol !== "https:" || url.username || url.password || url.hash)
		return null;
	const path = url.pathname.toLowerCase().replaceAll("%27", "'");
	const sameCollection =
		path === firstPath ||
		(firstPath === "/v1.0/me/mailfolders/inbox/messages" && path === "/v1.0/me/mailfolders('inbox')/messages");
	return sameCollection && url.href.length <= NEXT_LINK_LIMIT ? url.href : null;
}

export async function readOutlookPages<T>(graph: OutlookGraph, options: Options<T>): Promise<PageResult> {
	const { initialUrl, next, prefer, rowSchema, visit } = options;
	const initialPath = new URL(initialUrl).pathname.toLowerCase();
	let url = next ? continuation(next, initialPath) : initialUrl;
	const seen = new Set<string>([initialUrl]);
	let warning: string | null = null;
	for (let visited = 0; visited < MAX_PAGES_PER_LIST; visited++) {
		if (!url) break;
		const response = await graph.get(url, prefer);
		if (!response.ok) {
			return {
				complete: false,
				// Bad/expired cursors and invalid rows require a new sweep; don't repeatedly request that cursor.
				next: !warning && response.failure.kind !== "error" && url !== initialUrl ? url : null,
				failure: response.failure,
				httpStatus: response.httpStatus,
				warning: response.failure.message,
			};
		}
		const page = pageSchema.safeParse(response.data).data;
		if (!page)
			return { complete: false, next: null, failure: null, warning: "Outlook returned an invalid list page." };
		for (const row of page.value) {
			const parsed = rowSchema.safeParse(row);
			if (!parsed.success) warning ??= "Outlook returned invalid list data.";
			else if (!visit(parsed.data)) warning ??= "Outlook reached its item tracking limit.";
		}
		const nextLink = page["@odata.nextLink"];
		if (nextLink == null)
			return warning ? { complete: false, next: null, failure: null, warning } : { complete: true };
		seen.add(url);
		const parsedLink = nextLinkSchema.safeParse(nextLink).data;
		url = parsedLink ? continuation(parsedLink, initialPath) : null;
		if (!url || seen.has(url)) {
			return { complete: false, next: null, failure: null, warning: "Outlook pagination did not advance safely." };
		}
	}
	return {
		complete: false,
		next: warning ? null : url,
		failure: null,
		warning:
			warning ??
			(url ? "Outlook has more pages to check on the next sync." : "Outlook returned an invalid continuation URL."),
	};
}
