import type { WorkProfileSettings, WorkSlackChannelGroup } from "../../../core/api/work.js";
import {
	configuredIntegrationOrigin,
	integrationWebUrl,
	parseJiraLink,
	parsePullRequestLink,
} from "../../../integrations/link-parsing.js";

export function classifyMention(text: string, user: string, groups: readonly string[]): "direct" | "group" | null {
	if ([...text.matchAll(/<@([A-Z0-9]+)(?:\|[^>]+)?>/g)].some((match) => match[1] === user)) return "direct";
	if (
		[...text.matchAll(/<!subteam\^([A-Z0-9]+)(?:\|[^>]+)?>/g)].some((match) => match[1] && groups.includes(match[1]))
	)
		return "group";
	return null;
}

const webLink = /<(https?:\/\/[^\s<>|]+)(?:\|[^>]+)?>|(https?:\/\/[^\s<>]+)/gi;

export function questionLike(text: string): boolean {
	const plain = text.replace(webLink, " ").replace(/<@[^>]+>|<!subteam\^[^>]+>/g, " ");
	return (
		/\?\s*(?:[!?.]*|["')]+)\s*$/m.test(plain) ||
		/\b(?:can|could|would|will)\s+(?:you|someone|anyone|we)\b|\b(?:does|did|has|have)\s+(?:anyone|someone)\b|\b(?:please|any chance you can)\s+(?:check|review|confirm|send|help|take|look|approve|share)\b/i.test(
			plain,
		)
	);
}

export function groupMatches(
	rule: WorkSlackChannelGroup["rule"],
	text: string,
	mention: ReturnType<typeof classifyMention>,
): boolean {
	return rule === "all" || (rule === "questions" && questionLike(text)) || (rule === "mentions" && mention !== null);
}

export function groupingKeys(text: string, profile: WorkProfileSettings): string[] {
	const keys = new Set<string>();
	const jira = profile.connections.jira;
	const jiraConfigured = jira && integrationWebUrl(jira.baseUrl);
	const bareText = text.replace(webLink, (_match, marked: string | undefined, bare: string | undefined) => {
		const link = (marked ?? bare ?? "").replace(/[.,!?;:)\]}]+$/, "");
		for (const host of profile.connections.gitHosts) {
			if (!configuredIntegrationOrigin(host.baseUrl, link, host.provider)) continue;
			const pr = parsePullRequestLink(link);
			if (!pr) continue;
			const repo = profile.watch.pullRequests.repositories.find(
				(entry) =>
					entry.hostId === host.id &&
					entry.namespace.toLowerCase() === pr.namespace.toLowerCase() &&
					entry.repo.toLowerCase() === pr.repo.toLowerCase(),
			);
			const key = `pr:${host.id}:${repo?.namespace ?? pr.namespace}/${repo?.repo ?? pr.repo}#${pr.number}`;
			if (key.length <= 512) keys.add(key);
		}
		if (jiraConfigured && configuredIntegrationOrigin(jira.baseUrl, link, "jira")) {
			const issue = parseJiraLink(link);
			if (issue) keys.add(`jira:${issue.key}`);
		}
		return " ";
	});
	if (jiraConfigured) {
		for (const match of bareText.matchAll(/(?<![\w-])[A-Z][A-Z0-9_]*-[1-9][0-9]*(?![\w-])/g)) {
			if (match[0].length <= 64) keys.add(`jira:${match[0]}`);
		}
	}
	return [...keys].slice(0, 20);
}

export function workspaceOrigin(value: string): string | null {
	const url = integrationWebUrl(value);
	return url?.protocol === "https:" && url.pathname === "/" && !url.search && !url.hash ? url.origin : null;
}

export function slackPermalink(workspace: string, channel: string, ts: string): string {
	return `${workspace}/archives/${channel}/p${ts.replace(".", "")}`;
}
