import type { WorkActionPayload, WorkCredentialSlot, WorkItem } from "../core/api/work.js";

export type PullRequestActionPayload = Extract<WorkActionPayload, { kind: `pr_${string}` }>;

export function actionCredentialSlot(payload: WorkActionPayload): WorkCredentialSlot {
	if (payload.kind === "jenkins_rebuild") return `jenkins:${payload.hostId}`;
	if ("incidentId" in payload) return "pagerduty";
	if ("hostId" in payload) return `git_host:${payload.hostId}`;
	return "key" in payload ? "jira" : "slack";
}

export function workItemCredentialSlot(item: WorkItem): WorkCredentialSlot | null {
	const { facet } = item;
	switch (facet.source) {
		case "pull_request":
			return `git_host:${facet.hostId}`;
		case "jenkins":
			return `jenkins:${facet.hostId}`;
		case "datadog":
			return "datadog_api";
		case "jira":
		case "slack":
		case "pagerduty":
		case "outlook":
			return facet.source;
		case "waiting":
		case "manual":
			return null;
	}
}
