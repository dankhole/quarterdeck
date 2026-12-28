import { createHash } from "node:crypto";
import type { WorkActionPayload, WorkCredentialSlot, WorkItem } from "../core/api/work.js";
import type { WorkProfileFiles } from "./work-store.js";

export function actionTarget(data: WorkProfileFiles, item: WorkItem): WorkItem | null {
	if (item.facet.source !== "waiting") return item;
	const origin = item.facet.originItemId;
	return data.items.records.find(({ item: candidate }) => candidate.id === origin)?.item ?? null;
}

/** A later sync can fill in missing discussion without moving the provider's activity clock.
 * Hash the hydrated source, excluding local read state, links and other organizational changes. */
export function actionReviewVersion(item: WorkItem): string {
	const { sourceKey, sourceVersion, title, url, body, messages, facet, changeNote, sourceClosed } = item;
	return createHash("sha256")
		.update(JSON.stringify({ sourceKey, sourceVersion, title, url, body, messages, facet, changeNote, sourceClosed }))
		.digest("hex");
}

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
