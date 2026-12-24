import { z } from "zod";
import {
	RUNTIME_CHECK_ITEMS_MAX,
	type RuntimeCheckItem,
	type RuntimeParsedPullRequestLink,
	type RuntimePullRequestChecks,
	type RuntimePullRequestStatusData,
	type RuntimeRepoHostSettings,
	type RuntimeReviewState,
} from "../../core/api/integrations.js";
import type { IntegrationAuth } from "../contracts.js";
import type { IntegrationFetchFailure, IntegrationFetchResult, IntegrationJsonClient } from "../http-client.js";
import { configuredIntegrationOrigin, integrationWebUrl, safeIntegrationNavigationUrl } from "../link-parsing.js";

const PULL_REQUEST_QUERY = `query QuarterdeckPullRequest($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      isDraft state merged number title url headRefOid headRefName baseRefName reviewDecision
      headRef { target { ...QuarterdeckCommitChecks } }
      commits(last: 1) { nodes { commit { ...QuarterdeckCommitChecks } } }
    }
  }
}
fragment QuarterdeckCommitChecks on Commit {
  oid statusCheckRollup {
    state contexts(first: ${RUNTIME_CHECK_ITEMS_MAX}) { totalCount nodes {
      __typename
      ... on CheckRun { name status conclusion detailsUrl }
      ... on StatusContext { context state targetUrl }
    } }
  }
}`;

const graphQlError = z.object({
	type: z.string().optional(),
	path: z.array(z.union([z.string(), z.number()])).optional(),
	extensions: z.object({ code: z.string().optional() }).optional(),
});
const graphQlEnvelope = z.object({ errors: z.array(graphQlError).optional() });
const githubPullRequest = z.object({
	isDraft: z.boolean(),
	state: z.enum(["OPEN", "CLOSED", "MERGED"]),
	number: z.number().int().positive(),
	title: z.string(),
	url: z.string(),
	headRefOid: z.string().min(1).max(64),
	headRefName: z.string(),
	baseRefName: z.string(),
	reviewDecision: z.string().nullable(),
	// Decode the independent paths separately so malformed check data cannot erase a valid PR.
	headRef: z.unknown().optional(),
	commits: z.unknown().optional(),
});
const githubCommit = z.object({
	oid: z.string(),
	statusCheckRollup: z
		.object({
			state: z.string(),
			contexts: z.object({ totalCount: z.number().int().nonnegative(), nodes: z.array(z.unknown()) }),
		})
		.nullable(),
});
const pullRequestEnvelope = z.object({
	data: z.object({ repository: z.object({ pullRequest: githubPullRequest.nullable() }).nullable() }),
});
const headRef = z.object({ target: githubCommit });
const lastCommit = z.object({ nodes: z.array(z.object({ commit: githubCommit }).nullable()) });
const checkRun = z.object({
	name: z.string(),
	status: z.string(),
	conclusion: z.string().nullable(),
	detailsUrl: z.string().nullish(),
});
const statusContext = z.object({ context: z.string(), state: z.string(), targetUrl: z.string().nullish() });
const contextType = z.object({ __typename: z.string() });
const reviewStates: Record<string, RuntimeReviewState> = {
	APPROVED: "approved",
	CHANGES_REQUESTED: "changes_requested",
	REVIEW_REQUIRED: "review_required",
};

function checkState(value: string): RuntimeCheckItem["state"] | undefined {
	switch (value) {
		case "FAILURE":
		case "ERROR":
		case "CANCELLED":
		case "TIMED_OUT":
		case "ACTION_REQUIRED":
		case "STARTUP_FAILURE":
			return "failed";
		case "QUEUED":
		case "IN_PROGRESS":
		case "PENDING":
		case "EXPECTED":
		case "REQUESTED":
		case "WAITING":
			return "pending";
		case "SUCCESS":
			return "passed";
		case "NEUTRAL":
			return "neutral";
		case "SKIPPED":
			return "skipped";
	}
}

function parseCheck(value: unknown): RuntimeCheckItem | null {
	const type = contextType.safeParse(value);
	if (!type.success) return null;
	if (type.data.__typename === "CheckRun") {
		const parsed = checkRun.safeParse(value);
		if (!parsed.success) return null;
		const { name, status, conclusion, detailsUrl } = parsed.data;
		const state =
			status === "COMPLETED"
				? conclusion && checkState(conclusion)
				: checkState(status) === "pending"
					? "pending"
					: null;
		return state ? { name: name.slice(0, 300), state, url: safeIntegrationNavigationUrl(detailsUrl, true) } : null;
	}
	if (type.data.__typename === "StatusContext") {
		const parsed = statusContext.safeParse(value);
		if (!parsed.success) return null;
		const { context, state: rawState, targetUrl } = parsed.data;
		const state = checkState(rawState);
		return state ? { name: context.slice(0, 300), state, url: safeIntegrationNavigationUrl(targetUrl, true) } : null;
	}
	return null;
}

function getChecks(pr: z.infer<typeof githubPullRequest>, failed: boolean): RuntimePullRequestChecks {
	const commitSha = pr.headRefOid;
	const checks: RuntimePullRequestChecks = { summary: "unavailable", commitSha, items: [], truncated: false };
	if (failed) return checks;
	const ref = headRef.safeParse(pr.headRef);
	const commits = lastCommit.safeParse(pr.commits);
	const candidates = [ref.data?.target, ...(commits.data?.nodes.map((node) => node?.commit) ?? [])];
	const commit = candidates.find((candidate) => candidate?.oid === commitSha);
	if (!commit) return checks; // Do not use checks from a different (even previously current) commit.
	const rollup = commit.statusCheckRollup;
	if (!rollup || rollup.contexts.totalCount === 0) return { ...checks, summary: "none" };
	const { totalCount, nodes } = rollup.contexts;
	const items = nodes.slice(0, RUNTIME_CHECK_ITEMS_MAX).flatMap((node) => parseCheck(node) ?? []);
	const truncated = totalCount > RUNTIME_CHECK_ITEMS_MAX || nodes.length > RUNTIME_CHECK_ITEMS_MAX;
	const complete = items.length === totalCount && nodes.length === totalCount && !truncated;
	const aggregate = complete ? undefined : checkState(rollup.state);
	const summary =
		items.some((item) => item.state === "failed") || aggregate === "failed"
			? "failed"
			: items.some((item) => item.state === "pending") || aggregate === "pending"
				? "pending"
				: complete
					? "passed"
					: "unavailable";
	return { ...checks, items, truncated, summary };
}

function githubGraphQlFailure(errors: z.infer<typeof graphQlError>[]): IntegrationFetchFailure["outcome"] | undefined {
	if (!errors.length) return;
	const codes = errors.map((error) => error.type ?? error.extensions?.code);
	if (codes.includes("RATE_LIMITED")) return "rate_limited";
	if (codes.includes("FORBIDDEN") || codes.includes("UNAUTHORIZED")) return "auth_rejected";
	if (codes.every((code) => code === "NOT_FOUND")) return "not_found";
	return "error";
}

function isChecksError({ path }: z.infer<typeof graphQlError>): boolean {
	return (
		path?.[0] === "repository" &&
		path[1] === "pullRequest" &&
		(path[2] === "headRef" || path[2] === "commits") &&
		path.includes("statusCheckRollup")
	);
}

export function githubApiOrigin(baseUrl: string): string {
	const base = integrationWebUrl(baseUrl);
	if (base?.origin === "https://github.com") return "https://api.github.com";
	if (base?.protocol === "https:" && !base.port && /^[a-z0-9-]+\.ghe\.com$/.test(base.hostname)) {
		return `https://api.${base.hostname}`;
	}
	return base?.origin ?? "";
}

function githubApiBase(settings: RuntimeRepoHostSettings): string {
	const origin = githubApiOrigin(settings.baseUrl);
	return origin === integrationWebUrl(settings.baseUrl)?.origin
		? `${origin}${integrationWebUrl(settings.baseUrl)?.pathname.replace(/\/+$/, "") ?? ""}/api`
		: origin;
}

export async function fetchGitHubPullRequest(
	http: IntegrationJsonClient,
	settings: RuntimeRepoHostSettings,
	auth: IntegrationAuth,
	link: RuntimeParsedPullRequestLink,
	signal?: AbortSignal,
): Promise<IntegrationFetchResult<RuntimePullRequestStatusData>> {
	if (!configuredIntegrationOrigin(settings.baseUrl, link.url, "github")) return { outcome: "not_configured" };
	const response = await http.requestJson({
		baseUrl: githubApiBase(settings),
		path: "/graphql",
		auth,
		signal,
		body: { query: PULL_REQUEST_QUERY, variables: { owner: link.namespace, repo: link.repo, number: link.number } },
	});
	if (response.outcome !== "ok") return response;
	const envelope = graphQlEnvelope.safeParse(response.data);
	if (!envelope.success) return { outcome: "error" };
	const errors = envelope.data.errors ?? [];
	const headErrors = errors.filter(isChecksError);
	const failure = githubGraphQlFailure(errors.filter((error) => !isChecksError(error)));
	const degraded = githubGraphQlFailure(headErrors);
	if (failure === "rate_limited" || degraded === "rate_limited") http.noteRateLimit(githubApiOrigin(settings.baseUrl));
	if (failure) return { outcome: failure };
	const parsed = pullRequestEnvelope.safeParse(response.data);
	if (!parsed.success) return { outcome: "error" };
	const pr = parsed.data.data.repository?.pullRequest;
	if (!pr) return { outcome: "not_found" };
	if (pr.number !== link.number) return { outcome: "error" };
	return {
		outcome: "ok",
		degraded,
		data: {
			state: pr.state === "MERGED" ? "merged" : pr.state === "CLOSED" ? "closed" : pr.isDraft ? "draft" : "open",
			number: pr.number,
			title: pr.title.slice(0, 1000),
			url:
				(configuredIntegrationOrigin(settings.baseUrl, pr.url, "github") && safeIntegrationNavigationUrl(pr.url)) ||
				link.url,
			headCommitSha: pr.headRefOid,
			headBranch: pr.headRefName.slice(0, 500),
			baseBranch: pr.baseRefName.slice(0, 500),
			checks: getChecks(pr, headErrors.length > 0),
			reviewers: null,
			review:
				pr.reviewDecision === null
					? "none"
					: Object.hasOwn(reviewStates, pr.reviewDecision)
						? reviewStates[pr.reviewDecision]
						: "unavailable",
		},
	};
}

export async function testGitHubConnection(
	http: IntegrationJsonClient,
	settings: RuntimeRepoHostSettings,
	auth: IntegrationAuth,
	signal?: AbortSignal,
): Promise<IntegrationFetchResult<string | null>> {
	const response = await http.requestJson({
		baseUrl: githubApiBase(settings),
		path: "/graphql",
		auth,
		signal,
		body: { query: "query QuarterdeckViewer { viewer { login } }" },
	});
	if (response.outcome !== "ok") return response;
	const envelope = graphQlEnvelope.safeParse(response.data);
	if (!envelope.success) return { outcome: "error" };
	const failure = githubGraphQlFailure(envelope.data.errors ?? []);
	if (failure === "rate_limited") http.noteRateLimit(githubApiOrigin(settings.baseUrl));
	if (failure) return { outcome: failure };
	const parsed = z
		.object({ data: z.object({ viewer: z.object({ login: z.string().min(1) }) }) })
		.safeParse(response.data);
	return parsed.success ? { outcome: "ok", data: parsed.data.data.viewer.login.slice(0, 320) } : { outcome: "error" };
}
