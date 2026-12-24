import { z } from "zod";
import type { WorkItem, WorkProfileSettings, WorkPullRequestFacet } from "../../core/api/work.js";
import { integrationWebUrl } from "../../integrations/link-parsing.js";
import { githubApiOrigin } from "../../integrations/providers/github.js";
import type { WorkCredentialAccess, WorkHttpClient, WorkHttpResult } from "../types.js";
import { MAX_REVIEW_DIFF_BYTES } from "./prompts/index.js";
import { reviewHead, reviewPullRequest } from "./review-identity.js";

const DIFF_TIMEOUT_MS = 15_000;
const githubHead = z.object({ head: z.object({ sha: z.string() }) });
const bitbucketHead = z.object({ fromRef: z.object({ latestCommit: z.string() }) });

function getHead(pr: WorkPullRequestFacet, body: unknown): string | null {
	if (pr.provider === "github") {
		const parsed = githubHead.safeParse(body);
		return parsed.success ? reviewHead(parsed.data.head.sha) : null;
	}
	const parsed = bitbucketHead.safeParse(body);
	return parsed.success ? reviewHead(parsed.data.fromRef.latestCommit) : null;
}

function pullRequestEndpoint(baseUrl: string, pr: WorkPullRequestFacet): string | null {
	const base = integrationWebUrl(baseUrl);
	if (base?.protocol !== "https:" || base.search || base.hash) return null;
	const path = base.pathname.replace(/\/+$/, "");
	const repo = encodeURIComponent(pr.repo);
	const namespace = encodeURIComponent(pr.namespace);
	if (pr.provider === "bitbucket_server") {
		return `${base.origin}${path}/rest/api/latest/projects/${namespace}/repos/${repo}/pull-requests/${pr.number}`;
	}
	const apiOrigin = githubApiOrigin(baseUrl);
	const apiBase =
		apiOrigin !== base.origin
			? apiOrigin
			: base.origin === "https://api.github.com" || path.endsWith("/api/v3")
				? base.origin + path
				: `${base.origin}${path}/api/v3`;
	return `${apiBase}/repos/${namespace}/${repo}/pulls/${pr.number}`;
}

function httpError(response: Exclude<WorkHttpResult, { kind: "ok" }>): string {
	if (response.kind === "aborted") return "Pull request diff request cancelled.";
	if (response.kind === "timeout") return "Pull request diff request timed out.";
	if (response.kind === "http_error") return `Could not fetch the pull request diff (HTTP ${response.status}).`;
	return "Could not reach the pull request host to fetch the diff.";
}

export interface ReviewDiffDependencies {
	http: WorkHttpClient;
	credentialsFor: (profileId: string) => WorkCredentialAccess;
}

export async function fetchReviewDiff(
	deps: ReviewDiffDependencies,
	profile: WorkProfileSettings,
	item: WorkItem,
	signal: AbortSignal,
): Promise<{ ok: true; diff: string } | { ok: false; error: string }> {
	const fail = (error: string) => ({ ok: false as const, error });
	const pr = reviewPullRequest(profile, item);
	if (!pr) return fail("This item does not identify a pull request for this profile.");
	const expected = reviewHead(pr.headCommit);
	if (!expected) return fail("The pull request does not have a known head commit. Refresh the source and try again.");
	const host = profile.connections.gitHosts.find((entry) => entry.id === pr.hostId && entry.provider === pr.provider);
	if (!host || !/^[A-Za-z0-9_-]{1,64}$/.test(host.id)) return fail("The pull request host is not configured.");
	const url = pullRequestEndpoint(host.baseUrl, pr);
	if (!url) return fail("The configured pull request host needs a valid HTTPS base URL.");
	if (signal.aborted) return fail("Pull request diff request cancelled.");
	const deadline = AbortSignal.timeout(DIFF_TIMEOUT_MS);
	const requestSignal = AbortSignal.any([signal, deadline]);
	try {
		const auth = await deps.credentialsFor(profile.id).read(`git_host:${host.id}`, { signal: requestSignal });
		requestSignal.throwIfAborted();
		if (auth.status !== "found") return fail("Set the pull request host credential before fetching a diff.");
		const request = (target: string, accept: string) =>
			deps.http.request({
				method: "GET",
				url: target,
				headers: { Accept: accept, Authorization: `Bearer ${auth.secret}`, "Cache-Control": "no-cache" },
				signal: requestSignal,
				timeoutMs: DIFF_TIMEOUT_MS,
			});
		// These host endpoints refer to a moving PR, not a pinned commit. Check both sides
		// of the diff request so a force-push during review preparation isn't silently accepted.
		const before = await request(url, "application/json");
		requestSignal.throwIfAborted();
		if (before.kind !== "ok") return fail(httpError(before));
		if (getHead(pr, before.body) !== expected)
			return fail("The pull request head changed or could not be verified. Refresh the item and retry.");
		requestSignal.throwIfAborted();
		const diffResponse =
			pr.provider === "github"
				? await request(url, "application/vnd.github.v3.diff")
				: await request(`${url}.diff`, "text/plain");
		requestSignal.throwIfAborted();
		if (diffResponse.kind !== "ok") return fail(httpError(diffResponse));
		if (
			typeof diffResponse.body !== "string" ||
			(diffResponse.body.trim() && !/^(?:diff --(?:git|cc|combined) |--- )/.test(diffResponse.body))
		) {
			return fail("The pull request host did not return a unified diff.");
		}
		if (Buffer.byteLength(diffResponse.body) > MAX_REVIEW_DIFF_BYTES)
			return fail("The pull request diff is too large for a Work review.");
		requestSignal.throwIfAborted();
		const after = await request(url, "application/json");
		requestSignal.throwIfAborted();
		if (after.kind !== "ok") return fail(httpError(after));
		if (getHead(pr, after.body) !== expected)
			return fail("The pull request head changed or could not be verified. Refresh the item and retry.");
		return { ok: true, diff: diffResponse.body };
	} catch {
		return fail(
			signal.aborted
				? "Pull request diff request cancelled."
				: deadline.aborted
					? "Pull request diff request timed out."
					: "Could not fetch the pull request diff.",
		);
	}
}
