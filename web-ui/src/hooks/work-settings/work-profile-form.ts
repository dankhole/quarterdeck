import {
	type WorkConnections,
	type WorkCredentialSlot,
	type WorkGitHostConnection,
	type WorkProfileSettings,
	workProfileSettingsSchema,
} from "@runtime-contract";
import {
	isIntegrationAuthUrlAllowed,
	normalizeIntegrationBaseUrl,
} from "../../../../src/integrations/host-normalization.js";
import { validateReviewPolicyDraft } from "./review-policy-form";

const cleanList = (values: string[]) => [...new Set(values.map((value) => value.trim()).filter(Boolean))];

const fieldLabels: Record<string, string> = {
	name: "name",
	namespace: "owner or project key",
	repo: "repository name",
	boardId: "board ID",
	channelIds: "channel IDs",
	intervalMinutes: "channel group interval",
	jiraProjectKey: "Jira project key",
	projectId: "Quarterdeck project",
	slackMinutes: "Slack check interval",
	jiraMinutes: "Jira check interval",
	pullRequestMinutes: "pull request check interval",
	jenkinsMinutes: "Jenkins check interval",
	pagerdutyMinutes: "PagerDuty check interval",
	datadogMinutes: "Datadog check interval",
	outlookMinutes: "Outlook check interval",
	jobPath: "Jenkins job path",
	tenantId: "Outlook tenant ID",
	clientId: "Outlook client ID",
	site: "Datadog site hostname",
	calendarLookaheadHours: "calendar lookahead",
	prepMinutesBefore: "meeting preparation window",
	needsYouMaxPriority: "Datadog priority threshold",
	start: "quiet hours start time",
	end: "quiet hours end time",
	initialLookbackHours: "initial lookback",
	backgroundSlowdown: "background interval multiplier",
	dailyAutomaticRuns: "daily automatic run limit",
	dailyCostCapUsd: "daily cost cap",
	maxConcurrentRuns: "concurrent run limit",
	reviewWorktreeCap: "review worktree limit",
	reviewWorktreeIdleDays: "review worktree idle limit",
	closedRetentionDays: "item retention",
	autoReviewMaxChangedLines: "automatic review size limit",
	value: "noise rule value",
};

export function validateWorkProfile(draft: WorkProfileSettings): { profile: WorkProfileSettings } | { error: string } {
	const input = structuredClone(draft);
	const { gitHosts, jira, slack, jenkins, pagerduty } = input.connections;
	const endpoints = [
		...gitHosts.map((host, index) => ({ label: `Git host ${index + 1}`, url: host.baseUrl })),
		...(jira ? [{ label: "Jira", url: jira.baseUrl }] : []),
		...(slack ? [{ label: "Slack", url: slack.workspaceUrl }] : []),
		...jenkins.map((host, index) => ({ label: `Jenkins controller ${index + 1}`, url: host.baseUrl })),
		...(pagerduty
			? [
					{ label: "PagerDuty API", url: pagerduty.apiBaseUrl },
					{ label: "PagerDuty web", url: pagerduty.webUrl },
				]
			: []),
	];
	for (const { label, url } of endpoints) {
		const normalized = normalizeIntegrationBaseUrl(url);
		if (!normalized || !isIntegrationAuthUrlAllowed(normalized.baseUrl)) {
			return {
				error: `${label}: enter an HTTPS URL without credentials, a query, or a fragment. HTTP is only allowed for local services.`,
			};
		}
	}
	if (slack) {
		slack.userId = slack.userId.trim();
		slack.userGroupIds = cleanList(slack.userGroupIds);
	}
	if (jira) {
		jira.email = jira.email.trim();
		jira.username = jira.authKind === "bearer" ? jira.username?.trim() || undefined : undefined;
	}
	for (const host of gitHosts) host.username = host.username.trim();
	if (jenkins.some((host) => !host.username.trim()))
		return { error: "Connections: enter your Jenkins user ID for each controller." };
	if (pagerduty) {
		pagerduty.email = pagerduty.email.trim();
		if (!pagerduty.email) return { error: "Connections: enter your PagerDuty login email." };
	}
	for (const host of jenkins) host.commitAuthors = cleanList(host.commitAuthors);
	const { pullRequests } = input.watch;
	for (const repository of pullRequests.repositories) {
		if (!gitHosts.some((host) => host.id === repository.hostId))
			return { error: "What to watch: choose a configured Git host for every tracked repository." };
	}
	const policies = pullRequests.reviewPolicies ?? [];
	const policyHosts = new Set<string>();
	for (const [index, draftPolicy] of policies.entries()) {
		const hostIndex = gitHosts.findIndex(
			(host) => host.id === draftPolicy.hostId && host.provider === "bitbucket_server",
		);
		if (hostIndex === -1)
			return { error: "What to watch: each review policy must belong to a configured Bitbucket host." };
		if (policyHosts.has(draftPolicy.hostId))
			return { error: "What to watch: use only one review policy per Bitbucket host." };
		policyHosts.add(draftPolicy.hostId);
		const result = validateReviewPolicyDraft(draftPolicy);
		if ("error" in result) return { error: `Review policy for Git host ${hostIndex + 1} — ${result.error}` };
		policies[index] = result.policy;
	}
	for (const board of input.watch.jira.boards) {
		if (board.kind === "board" && board.boardId === null)
			return { error: "What to watch: enter a board ID for each Jira board." };
		if (board.kind === "filter" && !board.jql?.trim())
			return { error: "What to watch: enter a JQL query for each Jira filter." };
	}
	for (const route of input.watch.jira.routes) route.jiraProjectKey = route.jiraProjectKey.trim().toUpperCase();
	for (const group of input.watch.slack.channelGroups) group.channelIds = cleanList(group.channelIds);
	pullRequests.autoReviewAuthors = cleanList(pullRequests.autoReviewAuthors);
	const {
		jenkins: jenkinsWatch,
		pagerduty: pagerdutyWatch,
		datadog: datadogWatch,
		outlook: outlookWatch,
	} = input.watch;
	for (const job of jenkinsWatch.jobs) {
		if (!jenkins.some((host) => host.id === job.hostId))
			return { error: "What to watch: choose a configured Jenkins controller for each job." };
		job.branches = cleanList(job.branches);
		if (job.repository) {
			if (!gitHosts.some((host) => host.id === job.repository?.hostId))
				return { error: "What to watch: choose a configured Git host for each Jenkins job’s repository." };
			job.repository.namespace = job.repository.namespace.trim();
			job.repository.repo = job.repository.repo.trim();
			if (!job.repository.namespace || !job.repository.repo)
				return { error: "What to watch: enter the owner and name of the Git repository for the Jenkins job." };
		}
	}
	pagerdutyWatch.teamIds = cleanList(pagerdutyWatch.teamIds);
	pagerdutyWatch.serviceIds = cleanList(pagerdutyWatch.serviceIds);
	datadogWatch.monitorTags = cleanList(datadogWatch.monitorTags);
	datadogWatch.query = datadogWatch.query?.trim() || null;
	for (const rule of outlookWatch.mailRules) {
		rule.fromContains = cleanList(rule.fromContains);
		rule.subjectContains = cleanList(rule.subjectContains);
		if (!rule.fromContains.length && !rule.subjectContains.length)
			return { error: "What to watch: enter a sender or subject for each Outlook mail rule." };
	}
	if (input.schedule.quietHours?.days.length === 0)
		return { error: "Schedule & limits: select at least one day for quiet hours." };

	const result = workProfileSettingsSchema.safeParse(input);
	if (result.success) return { profile: result.data };
	const issue = result.error.issues[0];
	const field = String(issue?.path.at(-1));
	return {
		error: `Check ${fieldLabels[field] ?? "the profile fields"}. ${issue?.message ?? "Some values are invalid."}`,
	};
}

export function gitHostSettingsLabel(host: WorkGitHostConnection, index: number): string {
	const url = normalizeIntegrationBaseUrl(host.baseUrl)?.baseUrl;
	return `Git host ${index + 1}${url ? ` · ${url}` : ""}`;
}

const normalizedBaseUrl = (value: string) => normalizeIntegrationBaseUrl(value)?.baseUrl ?? value;
const gitHostForSlot = (connections: WorkConnections, slot: WorkCredentialSlot) =>
	connections.gitHosts.find((entry) => `git_host:${entry.id}` === slot);
const jenkinsHostForSlot = (connections: WorkConnections, slot: WorkCredentialSlot) =>
	connections.jenkins.find((entry) => `jenkins:${entry.id}` === slot);

export function workConnectionLabel(connections: WorkConnections, slot: WorkCredentialSlot): string {
	if (slot === "jira") return "Jira";
	if (slot === "slack") return "Slack";
	if (slot === "pagerduty") return "PagerDuty";
	if (slot === "datadog_api") return "Datadog API key";
	if (slot === "datadog_app") return "Datadog application key";
	if (slot === "outlook") return "Outlook";
	return jenkinsHostForSlot(connections, slot)?.baseUrl ?? gitHostForSlot(connections, slot)?.baseUrl ?? "Connection";
}

/** Match the runtime's credential-removal boundary when previewing a connection edit. */
export function getCredentialScope(connections: WorkConnections, slot: WorkCredentialSlot): string | null {
	if (slot === "jira") return connections.jira ? normalizedBaseUrl(connections.jira.baseUrl) : null;
	if (slot === "slack") return connections.slack ? normalizedBaseUrl(connections.slack.workspaceUrl) : null;
	if (slot === "pagerduty") {
		const account = connections.pagerduty;
		return account ? normalizedBaseUrl(account.apiBaseUrl) : null;
	}
	if (slot === "datadog_api" || slot === "datadog_app") return connections.datadog?.site.trim().toLowerCase() ?? null;
	if (slot === "outlook") {
		const account = connections.outlook;
		return account ? JSON.stringify([account.tenantId.trim(), account.clientId.trim()]) : null;
	}
	const jenkins = jenkinsHostForSlot(connections, slot);
	if (jenkins) return normalizedBaseUrl(jenkins.baseUrl);
	const host = gitHostForSlot(connections, slot);
	return host ? `${host.provider}:${normalizedBaseUrl(host.baseUrl)}` : null;
}

/** A connection test checks the saved account as well as the saved endpoint. */
export function getConnectionKey(connections: WorkConnections, slot: WorkCredentialSlot): string | null {
	const scope = getCredentialScope(connections, slot);
	if (scope === null) return null;
	if (slot === "jira") {
		const jira = connections.jira;
		return JSON.stringify([
			scope,
			jira?.authKind,
			jira?.authKind === "bearer" ? jira.username?.trim() || "" : jira?.email.trim(),
		]);
	}
	if (slot === "slack") return JSON.stringify([scope, connections.slack?.userId.trim()]);
	if (slot === "pagerduty") return JSON.stringify([scope, connections.pagerduty?.email.trim()]);
	if (slot === "datadog_api" || slot === "datadog_app" || slot === "outlook") return scope;
	const jenkins = jenkinsHostForSlot(connections, slot);
	if (jenkins) return JSON.stringify([scope, jenkins.username.trim()]);
	return JSON.stringify([scope, gitHostForSlot(connections, slot)?.username.trim()]);
}

export function updateRow<T>(rows: T[], index: number, value: T): T[] {
	return rows.map((row, rowIndex) => (index === rowIndex ? value : row));
}

export function removeRow<T>(rows: T[], index: number): T[] {
	return rows.filter((_, rowIndex) => index !== rowIndex);
}
