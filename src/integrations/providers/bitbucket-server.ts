import { z } from "zod";
import {
	RUNTIME_CHECK_ITEMS_MAX,
	type RuntimeCheckItem,
	type RuntimeParsedPullRequestLink,
	type RuntimePullRequestChecks,
	type RuntimePullRequestStatusData,
	type RuntimeRepoHostSettings,
} from "../../core/api/integrations.js";
import type { IntegrationAuth } from "../contracts.js";
import type { IntegrationFetchFailure, IntegrationFetchResult, IntegrationJsonClient } from "../http-client.js";
import { configuredIntegrationOrigin, safeIntegrationNavigationUrl } from "../link-parsing.js";

const pullRequest = z.object({
	id: z.number().int().positive(),
	state: z.enum(["OPEN", "MERGED", "DECLINED"]),
	draft: z.boolean().optional(),
	title: z.string(),
	fromRef: z.object({ latestCommit: z.string().min(1).max(64), displayId: z.string().optional() }),
	toRef: z.object({ displayId: z.string().optional() }).optional(),
	reviewers: z.array(z.object({ status: z.string().optional() })).optional(),
});
const buildPage = z.object({
	values: z.array(z.unknown()),
	isLastPage: z.boolean(),
	nextPageStart: z.number().int().nonnegative().optional(),
});
const PREFERENCE_TTL_MS = 10 * 60_000;
const MAX_ORIGINS = 128;
type Endpoint = "repository" | "legacy";

export class BitbucketBuildEndpointCache {
	private readonly choices = new Map<string, { endpoint: Endpoint; until: number }>();

	constructor(private readonly now = Date.now) {}

	get(origin: string): Endpoint | undefined {
		const choice = this.choices.get(origin);
		if (choice && choice.until > this.now()) return choice.endpoint;
		this.choices.delete(origin);
	}

	set(origin: string, endpoint: Endpoint): void {
		if (this.get(origin) === endpoint) return;
		this.choices.delete(origin);
		if (this.choices.size >= MAX_ORIGINS) {
			const oldest = this.choices.keys().next().value;
			if (oldest !== undefined) this.choices.delete(oldest);
		}
		this.choices.set(origin, { endpoint, until: this.now() + PREFERENCE_TTL_MS });
	}
}

const build = z.object({
	state: z.string(),
	name: z.string().nullish(),
	key: z.string().nullish(),
	url: z.string().nullish(),
});

function parseBuild(value: unknown): RuntimeCheckItem | null {
	const parsed = build.safeParse(value);
	if (!parsed.success) return null;
	const { state, name, key, url } = parsed.data;
	const checkState =
		state === "SUCCESSFUL"
			? "passed"
			: state === "FAILED" || state === "CANCELLED"
				? "failed"
				: state === "INPROGRESS"
					? "pending"
					: null;
	return checkState
		? {
				name: (name || key || "Build").slice(0, 300),
				state: checkState,
				url: safeIntegrationNavigationUrl(url, true),
			}
		: null;
}

async function fetchChecks(
	http: IntegrationJsonClient,
	baseUrl: string,
	auth: IntegrationAuth,
	repository: string,
	commitSha: string,
	origin: string,
	preference?: BitbucketBuildEndpointCache,
	signal?: AbortSignal,
): Promise<IntegrationFetchResult<RuntimePullRequestChecks>> {
	let start = 0;
	let count = 0;
	const items: RuntimeCheckItem[] = [];
	let truncated = false;
	const commit = encodeURIComponent(commitSha);
	const repositoryEndpoint = `/rest/api/latest/${repository}/commits/${commit}/builds`;
	const legacyEndpoint = `/rest/build-status/1.0/commits/${commit}`;
	let endpoint = preference?.get(origin) === "legacy" ? legacyEndpoint : repositoryEndpoint;
	for (let pageNumber = 0; pageNumber < RUNTIME_CHECK_ITEMS_MAX; pageNumber++) {
		const remaining = RUNTIME_CHECK_ITEMS_MAX - count;
		const query = `?limit=${remaining}&start=${start}`;
		let response = await http.requestJson({ baseUrl, path: endpoint + query, auth, signal });
		if (
			pageNumber === 0 &&
			endpoint === repositoryEndpoint &&
			(response.outcome === "not_found" ||
				(response.outcome !== "ok" && response.httpStatus === 400) ||
				(response.outcome === "ok" && build.safeParse(response.data).success))
		) {
			// Atlassian 10.4 documents this route as a keyed single-build lookup.
			// Some releases reject an unkeyed listing or return one build; neither
			// proves all checks passed. Use the legacy paged list in those cases.
			endpoint = legacyEndpoint;
			preference?.set(origin, "legacy");
			response = await http.requestJson({ baseUrl, path: endpoint + query, auth, signal });
		}
		if (response.outcome !== "ok") return response;
		const page = buildPage.safeParse(response.data);
		if (!page.success) return { outcome: "error" };
		if (endpoint === repositoryEndpoint) preference?.set(origin, "repository");
		const { values, isLastPage, nextPageStart } = page.data;
		items.push(...values.slice(0, remaining).flatMap((value) => parseBuild(value) ?? []));
		count += values.length;
		truncated = values.length > remaining || !isLastPage;
		if (isLastPage || count >= RUNTIME_CHECK_ITEMS_MAX) break;
		if (nextPageStart === undefined || nextPageStart <= start) return { outcome: "error" };
		start = nextPageStart;
	}
	const summary = items.some((item) => item.state === "failed")
		? "failed"
		: items.some((item) => item.state === "pending")
			? "pending"
			: truncated || items.length !== count
				? "unavailable"
				: count > 0
					? "passed"
					: "none";
	return { outcome: "ok", data: { commitSha, items, summary, truncated } };
}

export async function fetchBitbucketServerPullRequest(
	http: IntegrationJsonClient,
	settings: RuntimeRepoHostSettings,
	auth: IntegrationAuth,
	link: RuntimeParsedPullRequestLink,
	signal?: AbortSignal,
	preference?: BitbucketBuildEndpointCache,
): Promise<IntegrationFetchResult<RuntimePullRequestStatusData>> {
	const origin = configuredIntegrationOrigin(settings.baseUrl, link.url, "bitbucket_server");
	if (!origin) return { outcome: "not_configured" };
	// Bitbucket's REST projects route accepts ~username for personal projects.
	const repository = `projects/${encodeURIComponent(link.namespace)}/repos/${encodeURIComponent(link.repo)}`;
	const path = `/rest/api/1.0/${repository}/pull-requests/${link.number}`;
	const response = await http.requestJson({ baseUrl: settings.baseUrl, path, auth, signal });
	if (response.outcome !== "ok") return response;
	const parsed = pullRequest.safeParse(response.data);
	if (!parsed.success || parsed.data.id !== link.number) return { outcome: "error" };
	const pr = parsed.data;
	const headCommitSha = pr.fromRef.latestCommit;
	const checks = await fetchChecks(
		http,
		settings.baseUrl,
		auth,
		repository,
		headCommitSha,
		origin,
		preference,
		signal,
	);
	// This observation is incomplete because Quarterdeck deferred work, not
	// because the host failed. Don't replace a previous good checks snapshot.
	if (checks.outcome !== "ok" && checks.deferred) return checks;
	const reviewerStates = pr.reviewers?.map((reviewer) => reviewer.status) ?? [];
	const approved = reviewerStates.filter((state) => state === "APPROVED").length;
	const changesRequested = reviewerStates.filter((state) => state === "NEEDS_WORK").length;
	const pending = reviewerStates.length - approved - changesRequested;
	const degraded: IntegrationFetchFailure["outcome"] | undefined =
		checks.outcome === "ok" ? undefined : checks.outcome;
	return {
		outcome: "ok",
		degraded,
		data: {
			state: pr.state === "MERGED" ? "merged" : pr.state === "DECLINED" ? "closed" : pr.draft ? "draft" : "open",
			number: pr.id,
			title: pr.title.slice(0, 1000),
			url: link.url,
			headCommitSha,
			headBranch: pr.fromRef.displayId?.slice(0, 500) ?? null,
			baseBranch: pr.toRef?.displayId?.slice(0, 500) ?? null,
			checks:
				checks.outcome === "ok"
					? checks.data
					: { commitSha: headCommitSha, summary: "unavailable", items: [], truncated: false },
			reviewers: { approved, changesRequested, pending },
			review: changesRequested ? "changes_requested" : pending ? "review_required" : approved ? "approved" : "none",
		},
	};
}

export async function testBitbucketServerConnection(
	http: IntegrationJsonClient,
	settings: RuntimeRepoHostSettings,
	auth: IntegrationAuth,
	signal?: AbortSignal,
): Promise<IntegrationFetchResult<string | null>> {
	const response = await http.requestJson({
		baseUrl: settings.baseUrl,
		path: "/rest/api/1.0/projects?limit=1",
		auth,
		signal,
	});
	if (response.outcome !== "ok") return response;
	const parsed = z.object({ values: z.array(z.unknown()), isLastPage: z.boolean() }).safeParse(response.data);
	return parsed.success ? { outcome: "ok", data: null } : { outcome: "error" };
}
