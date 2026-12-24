import {
	RUNTIME_INTEGRATION_URL_MAX_LENGTH,
	RUNTIME_JIRA_ISSUE_KEY_PATTERN,
	type RuntimeJiraSettings,
	type RuntimeParsedJiraLink,
	type RuntimeParsedPullRequestLink,
	type RuntimeRepoHostSettings,
	runtimeParsedJiraLinkSchema,
	runtimeParsedPullRequestLinkSchema,
} from "../core/api/integrations.js";

/** Settings and link URLs are independent inputs. Neither may carry credentials. */
export function integrationWebUrl(input: string): URL | null {
	const authority = /^https?:\/\/([^/?#\\]+)/i.exec(input)?.[1];
	if (!authority || authority.includes("@") || input.includes("\\")) return null;
	const url = URL.parse(input);
	return url && !url.username && !url.password ? url : null;
}

function parseLinkUrl(input: string, baseUrl?: string): URL | null {
	const url = integrationWebUrl(input);
	if (!url || (url.protocol === "http:" && url.origin !== integrationWebUrl(baseUrl ?? "")?.origin)) {
		return null;
	}
	return url;
}

function pathIdentifier(value: string): string | null {
	try {
		const decoded = decodeURIComponent(value);
		return /^[\w.~-]+$/.test(decoded) && decoded !== "." && decoded !== ".." ? decoded : null;
	} catch {
		return null;
	}
}

const githubPullPath = /^(\/(?:[^/]+\/)*)?([^/]+)\/([^/]+)\/pull\/([1-9]\d*)(?:\/(?:files|checks|commits))?\/?$/;
const bitbucketPullPath =
	/^(\/(?:[^/]+\/)*)?(projects|users)\/([^/]+)\/repos\/([^/]+)\/pull-requests\/([1-9]\d*)(?:\/(?:overview|diff|commits))?\/?$/;
const jiraBrowsePath = /^(.*)\/browse\/([^/]+)\/?$/;
const jiraCloudIssuePath =
	/^(.*?)\/jira\/(?:software\/(?:c\/)?projects\/[^/]+\/issues|servicedesk\/projects\/[^/]+\/queues(?:\/[^/]+)*)\/([^/]+)\/?$/;
const jiraAppPath = /^(.*?)\/(?:secure|projects|issues|jira\/(?:software|servicedesk))(?:\/|$)/;

function contextPath(pathname: string): string {
	return pathname.replace(/\/+$/, "");
}

export function parsePullRequestLink(
	input: string,
	configured?: RuntimeRepoHostSettings | null,
): RuntimeParsedPullRequestLink | null {
	const url = parseLinkUrl(input.trim(), configured?.baseUrl);
	if (!url) return null;
	const github = githubPullPath.exec(url.pathname);
	const bitbucket = bitbucketPullPath.exec(url.pathname);
	if (!github && !bitbucket) return null;
	const namespace = pathIdentifier(github?.[2] ?? bitbucket?.[3] ?? "");
	const repo = pathIdentifier(github?.[3] ?? bitbucket?.[4] ?? "");
	const number = Number(github?.[4] ?? bitbucket?.[5]);
	if (!namespace || !repo || !Number.isSafeInteger(number)) return null;
	const shape = github ? "github" : "bitbucket_server";
	const configuredHost = integrationWebUrl(configured?.baseUrl ?? "")?.host;
	const provider =
		github && url.host === "github.com"
			? "github"
			: configuredHost === url.host && configured?.kind === shape
				? shape
				: "unknown";
	const path = github
		? `${github[1] ?? "/"}${namespace}/${repo}/pull/${number}`
		: `${bitbucket?.[1] ?? "/"}${bitbucket?.[2]}/${namespace}/repos/${repo}/pull-requests/${number}`;
	const parsed = runtimeParsedPullRequestLinkSchema.safeParse({
		provider,
		url: `${url.origin}${path}`,
		host: url.host,
		namespace: bitbucket?.[2] === "users" ? `~${namespace}` : namespace,
		repo,
		number,
	});
	return parsed.success ? parsed.data : null;
}

export function parseJiraLink(input: string, configured?: RuntimeJiraSettings | null): RuntimeParsedJiraLink | null {
	const trimmed = input.trim();
	const bareKey = trimmed.toUpperCase();
	if (RUNTIME_JIRA_ISSUE_KEY_PATTERN.test(bareKey)) {
		const base = integrationWebUrl(configured?.baseUrl ?? "");
		if (!base) return null;
		return jiraLink(base, base.pathname.replace(/\/+$/, ""), bareKey);
	}
	const url = parseLinkUrl(trimmed, configured?.baseUrl);
	if (!url) return null;
	const browse = jiraBrowsePath.exec(url.pathname);
	const cloudIssue = jiraCloudIssuePath.exec(url.pathname);
	const key = (browse?.[2] ?? url.searchParams.get("selectedIssue") ?? cloudIssue?.[2])?.toUpperCase();
	if (!key) return null;
	if (browse) return jiraLink(url, browse[1] ?? "", key);
	if (key === cloudIssue?.[2]?.toUpperCase()) return validateJiraLink(url, contextPath(url.pathname), key);
	// Never rewrite a pasted link to another installation just because it shares
	// the configured origin. Preserve unclassified board URLs as link-only.
	const context = jiraAppPath.exec(url.pathname)?.[1] ?? contextPath(url.pathname);
	if (configuredIntegrationOrigin(configured?.baseUrl ?? "", url.toString(), "jira")) {
		return jiraLink(url, context, key);
	}
	return validateJiraLink(url, `${url.pathname}?selectedIssue=${encodeURIComponent(key)}`, key);
}

function jiraLink(url: URL, context: string, key: string): RuntimeParsedJiraLink | null {
	return validateJiraLink(url, `${context}/browse/${key}`, key);
}

function validateJiraLink(url: URL, path: string, key: string): RuntimeParsedJiraLink | null {
	const parsed = runtimeParsedJiraLinkSchema.safeParse({ url: `${url.origin}${path}`, host: url.host, key });
	return parsed.success ? parsed.data : null;
}

export function configuredIntegrationOrigin(
	baseUrl: string,
	linkUrl: string,
	kind: RuntimeRepoHostSettings["kind"] | "jira",
): string | null {
	const base = integrationWebUrl(baseUrl);
	const link = integrationWebUrl(linkUrl);
	if (!base || !link || link.origin !== base.origin) return null;
	const pull = kind === "jira" ? null : (kind === "github" ? githubPullPath : bitbucketPullPath).exec(link.pathname);
	const context =
		kind === "jira"
			? (jiraBrowsePath.exec(link.pathname)?.[1] ??
				jiraCloudIssuePath.exec(link.pathname)?.[1] ??
				(link.searchParams.has("selectedIssue")
					? (jiraAppPath.exec(link.pathname)?.[1] ?? contextPath(link.pathname))
					: undefined))
			: pull
				? (pull[1] ?? "")
				: undefined;
	return context !== undefined && contextPath(context) === contextPath(base.pathname) ? base.origin : null;
}

/** Only credential-free web URLs are safe to pass to the external opener. */
export function safeIntegrationNavigationUrl(value: string | null | undefined, preserveQuery = false): string | null {
	const url = value ? integrationWebUrl(value) : null;
	if (!url) return null;
	const canonical = `${url.origin}${url.pathname}${preserveQuery ? url.search : ""}`;
	return canonical.length <= RUNTIME_INTEGRATION_URL_MAX_LENGTH ? canonical : null;
}
