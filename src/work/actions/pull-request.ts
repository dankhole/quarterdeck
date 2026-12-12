import type { WorkActionPayload, WorkProfileSettings } from "../../core/api/work.js";
import { githubApiOrigin } from "../../integrations/providers/github.js";
import type { WorkActionExecutor } from "../types.js";
import type { PullRequestActionPayload as PullRequestPayload } from "../work-action-targets.js";
import { executeBitbucket } from "./bitbucket.js";
import { type InlineAnchor, isCommit } from "./git-target.js";
import { executeGitHub, GITHUB_REQUEST_CHANGES_BODY } from "./github.js";
import { actionHttp, blocked, credential, failed, record, safeBase } from "./http.js";
import { githubMentionWarning, previewWithText } from "./mention-warnings.js";

function isPullRequest(payload: WorkActionPayload): payload is PullRequestPayload {
	return payload.kind.startsWith("pr_");
}

function validRepoSegment(segment: string): boolean {
	return /^[a-z\d_.~-]+$/i.test(segment) && segment !== "." && segment !== "..";
}

function anchorFor(payload: PullRequestPayload): InlineAnchor | null | false {
	if (payload.kind !== "pr_comment" || payload.path === null) {
		return payload.kind === "pr_comment" && (payload.line !== null || payload.commit !== null) ? false : null;
	}
	const { path, line, commit } = payload;
	if (
		line === null ||
		line > 2_147_483_647 ||
		commit === null ||
		!isCommit(commit) ||
		/[\p{Cc}\\]/u.test(path) ||
		path.split("/").some((part) => !part || part === "." || part === "..")
	)
		return false;
	return { path, line, commit };
}

function describe(payload: WorkActionPayload, profile: WorkProfileSettings): string {
	if (!isPullRequest(payload)) return "This is not a pull request action.";
	const host = profile.connections.gitHosts.find((entry) => entry.id === payload.hostId);
	const location = host && safeBase(host.baseUrl);
	const target = `${location || `Git host ${JSON.stringify(payload.hostId)}`} · ${payload.namespace}/${payload.repo} PR #${payload.number}`;
	const actor = host?.username.trim() || "the connected account";
	const destination = `${target} as ${actor}`;
	const warning =
		host?.provider === "github" && "text" in payload
			? githubMentionWarning(payload.text, profile.practiceMode)
			: null;
	switch (payload.kind) {
		case "pr_comment": {
			const inline =
				payload.path === null
					? ""
					: ` on ${JSON.stringify(payload.path)}:${payload.line} at commit ${payload.commit}`;
			const heading = `${profile.practiceMode ? "Save a pending review comment" : "Post a comment"} on ${destination}${inline}.`;
			return previewWithText(heading, payload.text, warning);
		}
		case "pr_reply":
			return previewWithText(
				`Reply to comment ${payload.parentCommentId} on ${destination}.`,
				payload.text,
				warning,
			);
		case "pr_task":
			return `Add a blocking review task${payload.parentCommentId === null ? "" : ` under comment ${payload.parentCommentId}`} on ${destination}.\n\n${payload.text}`;
		case "pr_review_status": {
			const verb = {
				approved: "Approve",
				needs_work: "Request changes on",
				unapproved: "Clear the review status on",
			}[payload.status];
			const body =
				host?.provider === "github" && payload.status === "needs_work" ? `\n\n${GITHUB_REQUEST_CHANGES_BODY}` : "";
			return `${verb} ${destination} at commit ${payload.commit}.${body}`;
		}
		case "pr_resolve_thread":
			return `Resolve the thread for comment ${payload.commentId} on ${destination}.`;
	}
}

function practiceVariant(payload: WorkActionPayload): "draft" | null {
	// Both providers support pending review comments. Bitbucket verifies the installed server's capability before writing.
	return payload.kind === "pr_comment" ? "draft" : null;
}

export const pullRequestExecutor: WorkActionExecutor = {
	kinds: ["pr_comment", "pr_reply", "pr_task", "pr_review_status", "pr_resolve_thread"],
	describe,
	practiceVariant,
	async execute(action, context) {
		const { payload } = action;
		if (!isPullRequest(payload)) return failed("This is not a pull request action.");
		if (action.practice !== context.profile.practiceMode || (action.practice && !practiceVariant(payload))) {
			return blocked("This action cannot be sent in practice mode.");
		}
		const anchor = anchorFor(payload);
		if (anchor === false) return failed("An inline comment requires a valid file path, line, and full commit hash.");
		if (payload.kind === "pr_review_status" && !isCommit(payload.commit)) {
			return failed("A review decision requires the full commit hash.");
		}
		const host = context.profile.connections.gitHosts.find((entry) => entry.id === payload.hostId);
		const base = host && safeBase(host.baseUrl);
		if (!host || !base || !/^[A-Za-z0-9_-]{1,64}$/.test(host.id) || !host.username.trim()) {
			return blocked("Set up this Git host and username in Work Settings before approving again.");
		}
		if (
			!validRepoSegment(payload.namespace) ||
			!validRepoSegment(payload.repo) ||
			!Number.isSafeInteger(payload.number) ||
			payload.number < 1
		) {
			return failed("The pull request destination is invalid.");
		}
		const { provider } = host;
		if (provider === "github" && payload.kind === "pr_task")
			return blocked("GitHub has no pull request blocking tasks.");
		if (provider === "github" && payload.kind === "pr_review_status" && payload.status === "unapproved") {
			return blocked("GitHub does not support clearing your review status this way. Use GitHub to manage reviews.");
		}
		if (provider === "github" && payload.kind === "pr_reply" && payload.parentCommentId.startsWith("issue:")) {
			return blocked(
				"GitHub conversation comments do not have threaded replies. Propose a new conversation comment instead.",
			);
		}
		if (provider === "github" && payload.kind === "pr_resolve_thread" && payload.commentId.startsWith("issue:")) {
			return blocked("GitHub conversation comments do not have resolvable review threads.");
		}
		const token = await credential(context, `git_host:${host.id}`);
		if (!token.ok) return token.result;
		const namespace = encodeURIComponent(payload.namespace);
		const repo = encodeURIComponent(payload.repo);
		const http = actionHttp(
			context,
			`Bearer ${token.value}`,
			provider === "github" ? "application/vnd.github+json" : undefined,
		);
		const expectedUser = host.username.trim().toLowerCase();
		if (provider === "bitbucket_server") {
			const identity = await http("read", { method: "GET", url: `${base}/rest/api/1.0/projects?limit=1` });
			if (!identity.ok) return identity.result;
			const login = Object.entries(identity.headers).find(([name]) => name.toLowerCase() === "x-ausername")?.[1];
			if (!login || login.toLowerCase() === "anonymous" || login.trim().toLowerCase() !== expectedUser) {
				return blocked(
					"Bitbucket did not confirm the approved account. Check the username and token in Work Settings.",
				);
			}
			const repository = `/repos/${repo}/pull-requests/${payload.number}`;
			const project = namespace.startsWith("~") ? `users/${namespace.slice(1)}` : `projects/${namespace}`;
			const target = {
				host,
				http,
				rest: `${base}/rest/api/latest/projects/${namespace}${repository}`,
				web: `${base}/${project}${repository}/overview`,
			};
			return executeBitbucket(target, payload, anchor, action.practice);
		}
		const origin = new URL(base).origin;
		const apiOrigin = githubApiOrigin(base);
		// Keep Enterprise context paths while accepting either the web base or the REST API base in settings.
		const publicApi = origin === "https://api.github.com";
		const web = publicApi ? "https://github.com" : base.replace(/\/api(?:\/v3)?$/, "");
		const api = publicApi ? origin : origin === apiOrigin ? `${web}/api` : apiOrigin;
		const rest = origin === apiOrigin && !publicApi ? `${api}/v3` : api;
		const identity = await http("read", { method: "GET", url: `${rest}/user` });
		if (!identity.ok) return identity.result;
		const login = record(identity.value).login;
		if (typeof login !== "string" || login.toLowerCase() !== expectedUser) {
			return blocked("GitHub did not confirm the approved account. Check the username and token in Work Settings.");
		}
		return executeGitHub(
			{
				host,
				http,
				rest: `${rest}/repos/${namespace}/${repo}`,
				graphql: `${api}/graphql`,
				web: `${web}/${namespace}/${repo}/pull/${payload.number}`,
			},
			payload,
			anchor,
			action.practice,
		);
	},
};
