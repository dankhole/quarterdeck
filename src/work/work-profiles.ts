import { randomUUID } from "node:crypto";
import type { WorkCredentialSlot, WorkProfileSettings, WorkProfileTemplate, WorkSourceKind } from "../core/api/work.js";
import { workCredentialSlotSchema, workProfileSettingsSchema } from "../core/api/work.js";
import { isIntegrationAuthUrlAllowed, normalizeIntegrationBaseUrl } from "../integrations/host-normalization.js";
import { WorkError } from "./work-errors.js";

export function configuredSlots(profile: WorkProfileSettings): WorkCredentialSlot[] {
	return [
		...(profile.connections.slack ? ["slack"] : []),
		...(profile.connections.jira ? ["jira"] : []),
		...profile.connections.gitHosts.map(({ id }) => `git_host:${id}`),
		...profile.connections.jenkins.map(({ id }) => `jenkins:${id}`),
		...(profile.connections.pagerduty ? ["pagerduty"] : []),
		...(profile.connections.datadog ? ["datadog_api", "datadog_app"] : []),
		...(profile.connections.outlook ? ["outlook"] : []),
	];
}

export function slotSource(slot: WorkCredentialSlot): WorkSourceKind {
	switch (slot) {
		case "slack":
		case "jira":
		case "pagerduty":
		case "outlook":
			return slot;
		case "datadog_api":
		case "datadog_app":
			return "datadog";
		default:
			return slot.startsWith("jenkins:") ? "jenkins" : "pull_request";
	}
}

function jenkinsHost(profile: WorkProfileSettings, slot: WorkCredentialSlot) {
	return profile.connections.jenkins.find(({ id }) => `jenkins:${id}` === slot);
}

export function connectionIdentity(profile: WorkProfileSettings, slot: WorkCredentialSlot) {
	if (slot === "slack")
		return (
			profile.connections.slack &&
			JSON.stringify([profile.connections.slack.workspaceUrl, profile.connections.slack.userId])
		);
	if (slot === "jira") return profile.connections.jira && JSON.stringify(profile.connections.jira);
	if (slot.startsWith("jenkins:")) {
		const host = jenkinsHost(profile, slot);
		return host ? JSON.stringify([host.id, host.baseUrl, host.username]) : null;
	}
	if (slot === "pagerduty") {
		const pagerduty = profile.connections.pagerduty;
		return pagerduty && JSON.stringify([pagerduty.apiBaseUrl, pagerduty.email]);
	}
	if (slot === "outlook") {
		const outlook = profile.connections.outlook;
		return (
			outlook && JSON.stringify([outlook.tenantId, outlook.clientId, outlook.account, outlook.verifiedAccountId])
		);
	}
	if (slotSource(slot) === "datadog") return credentialScope(profile, slot);
	const host = profile.connections.gitHosts.find((entry) => `git_host:${entry.id}` === slot);
	return host ? JSON.stringify(host) : null;
}

export function credentialScope(profile: WorkProfileSettings, slot: WorkCredentialSlot) {
	if (slot === "slack") return profile.connections.slack?.workspaceUrl ?? null;
	if (slot === "jira") return profile.connections.jira?.baseUrl ?? null;
	if (slot.startsWith("jenkins:")) return jenkinsHost(profile, slot)?.baseUrl ?? null;
	if (slot === "pagerduty") return profile.connections.pagerduty?.apiBaseUrl ?? null;
	if (slotSource(slot) === "datadog") return profile.connections.datadog?.site ?? null;
	if (slot === "outlook") {
		const outlook = profile.connections.outlook;
		return outlook && JSON.stringify([outlook.tenantId, outlook.clientId]);
	}
	const host = profile.connections.gitHosts.find((entry) => `git_host:${entry.id}` === slot);
	return host ? `${host.provider}:${host.baseUrl}` : null;
}

export function normalizeWorkProfile(value: WorkProfileSettings, prior?: WorkProfileSettings): WorkProfileSettings {
	const profile = workProfileSettingsSchema.parse(value);
	const base = (input: string) => {
		const parsed = normalizeIntegrationBaseUrl(input);
		if (!parsed || !isIntegrationAuthUrlAllowed(parsed.baseUrl))
			throw new WorkError(
				"BAD_REQUEST",
				"Use an HTTPS connection URL without credentials, queries or fragments. HTTP is allowed only for a local service.",
			);
		return parsed.baseUrl;
	};
	const seen = new Set<string>();
	const issuedIds = new Set(prior?.connections.gitHosts.map(({ id }) => id));
	const newIds = new Map<string, string>();
	for (const host of profile.connections.gitHosts) {
		if (seen.has(host.id) || !workCredentialSlotSchema.safeParse(`git_host:${host.id}`).success)
			throw new WorkError(
				"BAD_REQUEST",
				"Git host IDs must be unique and contain only letters, numbers, dashes or underscores.",
			);
		seen.add(host.id);
		host.baseUrl = base(host.baseUrl);
		if (!issuedIds.has(host.id)) {
			const id = randomUUID();
			newIds.set(host.id, id);
			host.id = id;
		}
	}
	for (const repository of profile.watch.pullRequests.repositories)
		repository.hostId = newIds.get(repository.hostId) ?? repository.hostId;
	const policyHosts = new Set<string>();
	for (const policy of profile.watch.pullRequests.reviewPolicies ?? []) {
		policy.hostId = newIds.get(policy.hostId) ?? policy.hostId;
		const host = profile.connections.gitHosts.find((entry) => entry.id === policy.hostId);
		if (host?.provider !== "bitbucket_server")
			throw new WorkError("BAD_REQUEST", "Choose a configured Bitbucket host for each review policy.");
		if (policyHosts.has(policy.hostId))
			throw new WorkError("BAD_REQUEST", "Set at most one review policy per Bitbucket host.");
		const previousHost = prior?.connections.gitHosts.find((entry) => entry.id === policy.hostId);
		if (
			!policy.codeOwnersBot ||
			!policy.codeOwnersRepositories.length ||
			(previousHost && (host.baseUrl !== previousHost.baseUrl || host.username !== previousHost.username))
		)
			delete policy.trustCodeOwnersFallback;
		policyHosts.add(policy.hostId);
	}
	if (profile.connections.jira) profile.connections.jira.baseUrl = base(profile.connections.jira.baseUrl);
	if (profile.connections.slack) profile.connections.slack.workspaceUrl = base(profile.connections.slack.workspaceUrl);
	const jenkinsIds = new Set<string>();
	for (const host of profile.connections.jenkins) {
		if (jenkinsIds.has(host.id)) throw new WorkError("BAD_REQUEST", "Jenkins controller IDs must be unique.");
		jenkinsIds.add(host.id);
		host.baseUrl = base(host.baseUrl);
	}
	for (const job of profile.watch.jenkins.jobs) {
		if (job.repository) job.repository.hostId = newIds.get(job.repository.hostId) ?? job.repository.hostId;
	}
	if (profile.connections.pagerduty) {
		profile.connections.pagerduty.apiBaseUrl = base(profile.connections.pagerduty.apiBaseUrl);
		profile.connections.pagerduty.webUrl = base(profile.connections.pagerduty.webUrl);
	}
	if (profile.connections.outlook) {
		// Only a verified Microsoft sign-in can set the account identity.
		const identity =
			prior && credentialScope(prior, "outlook") === credentialScope(profile, "outlook")
				? prior.connections.outlook
				: null;
		profile.connections.outlook.account = identity?.account ?? "";
		if (identity?.verifiedAccountId) profile.connections.outlook.verifiedAccountId = identity.verifiedAccountId;
		else delete profile.connections.outlook.verifiedAccountId;
	}
	return profile;
}

/** Project routing and automatic review settings do not affect the source's scan or decisions. */
export function pullRequestWatchChanges(old: WorkProfileSettings, profile: WorkProfileSettings) {
	const before = old.watch.pullRequests;
	const after = profile.watch.pullRequests;
	const reviewChanged = new Set(
		profile.connections.gitHosts
			.filter(({ id }) => {
				const prior = before.reviewPolicies?.find((entry) => entry.hostId === id);
				const next = after.reviewPolicies?.find((entry) => entry.hostId === id);
				return JSON.stringify(prior) !== JSON.stringify(next);
			})
			.map(({ id }) => id),
	);
	const scope = (watch: typeof before) =>
		watch.repositories.map(({ hostId, namespace, repo }) => [hostId, namespace, repo]);
	const resetPulls =
		reviewChanged.size > 0 ||
		before.includeDrafts !== after.includeDrafts ||
		JSON.stringify(scope(before)) !== JSON.stringify(scope(after));
	return { reviewChanged, resetPulls };
}

export function exportWorkProfile(profile: WorkProfileSettings): WorkProfileTemplate {
	const { id: _id, createdAt: _created, updatedAt: _updated, ...settings } = structuredClone(profile);
	settings.paused = true;
	for (const host of settings.connections.gitHosts) host.username = "";
	if (settings.connections.jira) {
		settings.connections.jira.email = "";
		delete settings.connections.jira.username;
	}
	if (settings.connections.slack) {
		settings.connections.slack.userId = "";
		settings.connections.slack.userGroupIds = [];
	}
	for (const host of settings.connections.jenkins) {
		host.username = "";
		host.commitAuthors = [];
	}
	if (settings.connections.pagerduty) settings.connections.pagerduty.email = "";
	if (settings.connections.outlook) {
		settings.connections.outlook.account = "";
		delete settings.connections.outlook.verifiedAccountId;
	}
	for (const rule of settings.watch.outlook.mailRules)
		rule.fromContains = rule.fromContains.map((from) => from.trim()).filter((from) => /^@[^\s@]+$/.test(from));
	for (const repo of settings.watch.pullRequests.repositories) repo.projectId = null;
	for (const job of settings.watch.jenkins.jobs) job.projectId = null;
	settings.watch.jira.routes = [];
	for (const template of settings.templates) template.projectId = null;
	settings.rules = settings.rules.filter((rule) => !["mute_person", "author", "sender"].includes(rule.kind));
	settings.watch.pullRequests.autoReviewAuthors = [];
	for (const policy of settings.watch.pullRequests.reviewPolicies ?? []) {
		policy.deploymentAuthors = [];
		policy.codeOwnersBot = "";
		delete policy.trustCodeOwnersFallback;
	}
	return { format: "quarterdeck-work-profile-template", version: 1, name: profile.name, settings };
}
