import { z } from "zod";
import { type HostReader, header } from "./http.js";
import { type Coverage, invalid } from "./model.js";

const MAX_REPOSITORY_PAGES = 30;
// Even a PR with large independent collections must fit in a fresh 120-request check.
export const MAX_DETAIL_PAGES = 12;
const PAGE_SIZE = 100;
const bitbucketPage = z.object({
	values: z.array(z.unknown()),
	isLastPage: z.boolean(),
	start: z.number().int().nonnegative().optional(),
	nextPageStart: z.unknown().optional(),
});
const completeBitbucketPage = bitbucketPage
	.extend({
		size: z.number().int().nonnegative().optional(),
		truncated: z.boolean().optional(),
		isTruncated: z.boolean().optional(),
	})
	.refine(({ values, size, truncated, isTruncated }) => {
		return !truncated && !isTruncated && (size === undefined || size === values.length);
	});

function incomplete(values: unknown[], started: boolean, message: string): Coverage<unknown> {
	return { values, started, failure: invalid(message).failure };
}

export async function bitbucketPages(
	host: HostReader,
	path: string,
	query: Record<string, string> = {},
	options: { legacyPath?: string; repositoryList?: boolean; requireComplete?: boolean } = {},
): Promise<Coverage<unknown>> {
	const { legacyPath, repositoryList, requireComplete } = options;
	const pageSchema = requireComplete ? completeBitbucketPage : bitbucketPage;
	const values: unknown[] = [];
	let start = 0;
	for (let i = 0; i < (repositoryList ? MAX_REPOSITORY_PAGES : MAX_DETAIL_PAGES); i++) {
		const pageQuery = new URLSearchParams({ ...query, limit: String(PAGE_SIZE), start: String(start) });
		let response = await host.request(`${path}?${pageQuery}`, { repositoryList });
		if (
			i === 0 &&
			legacyPath &&
			((!response.ok && (response.status === 404 || response.status === 400)) ||
				(response.ok && z.object({ state: z.string() }).safeParse(response.value.body).success))
		) {
			path = legacyPath;
			response = await host.request(`${path}?${pageQuery}`);
		}
		if (!response.ok) return { values, started: i > 0, failure: response.failure };
		const page = pageSchema.safeParse(response.value.body);
		if (!page.success || (page.data.start !== undefined && start !== page.data.start)) {
			return incomplete(values, i > 0, "Bitbucket returned an invalid collection page.");
		}
		values.push(...page.data.values);
		if (page.data.isLastPage) return { values, started: true, failure: null };
		const next = page.data.nextPageStart;
		if (typeof next !== "number" || !Number.isSafeInteger(next) || next <= start) {
			return incomplete(values, true, "Bitbucket pagination has a missing or repeated cursor.");
		}
		start = next;
	}
	return incomplete(values, true, "Bitbucket pagination reached the safety limit.");
}

/** Only accept the page number from provider metadata; never request a Link URL verbatim. */
function githubNext(
	link: string | undefined,
	requestUrl: string,
	page: number,
	knownLast: number | null,
): { next: number | null; last: number | null } | "invalid" {
	if (!link) return knownLast !== null && knownLast > page ? "invalid" : { next: null, last: knownLast };
	let nextPage: number | null = null;
	let lastPage: number | null = null;
	const requested = new URL(requestUrl);
	for (const part of link.split(/,(?=\s*<)/)) {
		const entry = /^\s*<([^>]+)>\s*;\s*rel="([^"\s]+)"\s*$/.exec(part);
		if (!entry?.[1] || !entry[2]) return "invalid";
		if (entry[2] !== "next" && entry[2] !== "last") continue;
		const url = URL.parse(entry[1], requested.href);
		const numbers = url?.searchParams.getAll("page");
		const number = Number(numbers?.[0]);
		if (
			!url ||
			url.origin !== requested.origin ||
			url.username ||
			url.password ||
			url.hash ||
			numbers?.length !== 1 ||
			!/^\d+$/.test(numbers[0] ?? "") ||
			!Number.isSafeInteger(number) ||
			number < 1
		)
			return "invalid";
		if (entry[2] === "next") {
			if (number !== page + 1 || nextPage !== null) return "invalid";
			nextPage = number;
		} else {
			if (number < page || lastPage !== null) return "invalid";
			lastPage = number;
		}
	}
	if (lastPage !== null && knownLast !== null && lastPage !== knownLast) return "invalid";
	const last = lastPage ?? knownLast;
	if (last !== null && (nextPage !== null ? nextPage > last : last > page)) return "invalid";
	return { next: nextPage, last };
}

export async function githubPages(
	host: HostReader,
	path: string,
	query: Record<string, string> = {},
	options: { envelope?: "check_runs"; repositoryList?: boolean } = {},
): Promise<Coverage<unknown>> {
	const { envelope, repositoryList } = options;
	const values: unknown[] = [];
	let total: number | null = null;
	let knownLast: number | null = null;
	for (let page = 1; page <= (repositoryList ? MAX_REPOSITORY_PAGES : MAX_DETAIL_PAGES); page++) {
		const pageQuery = new URLSearchParams({ ...query, per_page: String(PAGE_SIZE), page: String(page) });
		const route = `${path}?${pageQuery}`;
		const response = await host.request(route, { repositoryList });
		if (!response.ok) return { values, started: page > 1, failure: response.failure };
		const body = response.value.body;
		if (envelope) {
			const parsed = z
				.object({ check_runs: z.array(z.unknown()), total_count: z.number().int().nonnegative() })
				.safeParse(body);
			if (!parsed.success || (total !== null && total !== parsed.data.total_count)) {
				return incomplete(values, page > 1, "GitHub returned an inconsistent check run collection.");
			}
			total = parsed.data.total_count;
			values.push(...parsed.data.check_runs);
		} else {
			if (!Array.isArray(body)) return incomplete(values, page > 1, "GitHub returned an invalid collection page.");
			values.push(...body);
		}
		const pagination = githubNext(
			header(response.value.headers, "link"),
			`${host.bases.rest}${route}`,
			page,
			knownLast,
		);
		if (pagination === "invalid")
			return incomplete(values, true, "GitHub pagination has a missing or invalid cursor.");
		knownLast = pagination.last;
		if (pagination.next === null) {
			if (total !== null && values.length !== total)
				return incomplete(values, true, "GitHub omitted check run pages.");
			return { values, started: true, failure: null };
		}
	}
	return incomplete(values, true, "GitHub pagination reached the safety limit.");
}
