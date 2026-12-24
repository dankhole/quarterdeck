import { z } from "zod";
import type { WorkJiraFacet } from "../../../core/api/work.js";
import type { WorkSourceObservation } from "../../types.js";
import { type JiraClient, type JiraUser, jiraUserId, jiraUserSchema, sameJiraUser } from "./client.js";
import { jiraDescription } from "./description.js";

const issueKey = z
	.string()
	.max(64)
	.regex(/^[A-Z][A-Z0-9_]*-[1-9]\d*$/i)
	.transform((key) => key.toUpperCase());
const namedValue = z.object({ name: z.string() });
const statusId = z.union([z.string(), z.number().int().nonnegative()]).transform(String);
const statusCategory = z.object({ key: z.string() }).nullish();
const issueStatus = namedValue.extend({ id: statusId.optional(), statusCategory });

/** Minimal shape for confirming a missed, previously open issue is now done. */
export const jiraIssueStateSchema = z.object({
	key: issueKey,
	fields: z.object({ status: z.object({ statusCategory }) }),
});

export const jiraIssueSchema = z.object({
	key: issueKey,
	fields: z.looseObject({
		summary: z.string(),
		updated: z
			.string()
			.min(1)
			.max(128)
			.refine((value) => Number.isFinite(Date.parse(value)) && Date.parse(value) >= 0),
		description: z.unknown().optional(),
		project: z.object({ key: z.string() }).nullish(),
		issuetype: namedValue.nullish(),
		status: issueStatus,
		priority: namedValue.nullish(),
		assignee: jiraUserSchema.nullish(),
		reporter: jiraUserSchema.nullish(),
		labels: z.array(z.string()).nullish(),
		epic: z.object({ key: issueKey.optional() }).nullish(),
		parent: z
			.object({
				key: issueKey,
				fields: z
					.object({ issuetype: namedValue.extend({ hierarchyLevel: z.number().optional() }).nullish() })
					.nullish(),
			})
			.nullish(),
	}),
});
export type JiraIssue = z.infer<typeof jiraIssueSchema>;

export const jiraBoardColumnsSchema = z.object({
	columnConfig: z.object({
		columns: z.array(z.object({ name: z.string(), statuses: z.array(z.object({ id: statusId })) })),
	}),
});

export const serverFieldSchema = z.array(
	z.object({
		id: z.string(),
		schema: z.object({ custom: z.string().optional() }).nullish(),
	}),
);

export const JIRA_ISSUE_FIELDS =
	"summary,updated,description,project,issuetype,status,priority,assignee,reporter,labels,parent";

export function jiraKeyFromSourceKey(sourceKey: string): string | null {
	if (!sourceKey.startsWith("jira:")) return null;
	const parsed = issueKey.safeParse(sourceKey.slice("jira:".length));
	return parsed.success ? parsed.data : null;
}

export function jiraStatusCategory(key?: string): WorkJiraFacet["statusCategory"] {
	switch (key?.toLowerCase()) {
		case "new":
			return "todo";
		case "indeterminate":
			return "in_progress";
		case "done":
			return "done";
		default:
			return "unknown";
	}
}

function jiraEpicKey(issue: JiraIssue, serverEpicField: string | null): string | null {
	const { epic, parent } = issue.fields;
	if (epic?.key) return epic.key;
	const parentType = parent?.fields?.issuetype;
	if (parent && (parentType?.hierarchyLevel === 1 || parentType?.name.toLowerCase() === "epic")) return parent.key;
	const linkedKey = serverEpicField ? issueKey.safeParse(issue.fields[serverEpicField]) : null;
	return linkedKey?.success ? linkedKey.data : null;
}

export function toJiraObservation(
	client: JiraClient,
	me: JiraUser,
	issue: JiraIssue,
	boardIds: string[],
	column: string | null,
	serverEpicField: string | null,
): WorkSourceObservation {
	const { key, fields } = issue;
	const sourceKey = `jira:${key}`;
	const assignedToMe = sameJiraUser(client, fields.assignee, me);
	const category = jiraStatusCategory(fields.status.statusCategory?.key);
	const assigneeId = jiraUserId(client, fields.assignee);
	const reporterId = jiraUserId(client, fields.reporter);
	const url = `${client.baseUrl}/browse/${encodeURIComponent(key)}`;
	return {
		source: "jira",
		sourceKey,
		kind: assignedToMe ? "jira_assigned" : "jira_board",
		title: fields.summary.trim().slice(0, 1000) || key,
		reason: assignedToMe ? "Assigned to you in Jira" : "On a watched Jira board or filter",
		url: url.length <= 2048 ? url : null,
		suggestedState: assignedToMe && (category === "todo" || category === "in_progress") ? "needs_you" : "watching",
		sourceVersion: fields.updated,
		sourceUpdatedAt: Date.parse(fields.updated),
		attentionVersion: `${assignedToMe ? "assigned" : "not_assigned"}:${category}`,
		messages: [],
		body: jiraDescription(fields.description),
		facet: {
			source: "jira",
			key,
			projectKey: (fields.project?.key ?? key.split("-")[0]).slice(0, 32),
			issueType: (fields.issuetype?.name ?? "Unknown").slice(0, 120),
			status: fields.status.name.slice(0, 120),
			statusCategory: category,
			priority: fields.priority?.name.slice(0, 120) ?? null,
			assignee: (fields.assignee?.displayName || fields.assignee?.name || assigneeId)?.slice(0, 255) ?? null,
			assignedToMe,
			boardIds,
			column: column?.slice(0, 120) ?? null,
			labels: (fields.labels ?? []).slice(0, 50).map((label) => label.slice(0, 120)),
			epicKey: jiraEpicKey(issue, serverEpicField),
		},
		groupKeys: [sourceKey],
		ownGroupKey: sourceKey,
		changeNote: null,
		sourceClosed: category === "done",
		ruleSubjects: {
			people: [...new Set([assigneeId, reporterId].filter((id) => id !== null))],
			bots: [],
			channels: [],
			repository: null,
			author: reporterId,
		},
	};
}
