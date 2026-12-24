import type { WorkProfileSettings } from "../../../core/api/work.js";
import type { WorkSourceConnector, WorkSourceContext, WorkSourceFailure } from "../../types.js";
import { connectJira, hasJiraConnection, type JiraClient, jiraIdentity, jiraUserId } from "./client.js";
import {
	JIRA_ISSUE_FIELDS,
	type JiraIssue,
	jiraBoardColumnsSchema,
	jiraIssueSchema,
	jiraIssueStateSchema,
	jiraKeyFromSourceKey,
	jiraStatusCategory,
	serverFieldSchema,
	toJiraObservation,
} from "./issues.js";
import { readJiraPages, searchEndpoint } from "./pages.js";

const AGILE_BOARD_PATH = "/rest/agile/1.0/board";
const SERVER_EPIC_LINK_TYPE = "com.pyxis.greenhopper.jira:gh-epic-link";
const CLOSURE_BATCH_SIZE = 50;
const MAX_CLOSURE_KEYS = 1000;

type Watch = { id: string } & ({ kind: "board"; boardId: number } | { kind: "filter"; jql: string });
type IssueMembership = { issue: JiraIssue; watches: Map<string, Map<string, string>> };

function usableWatches(profile: WorkProfileSettings): Watch[] {
	return profile.watch.jira.boards.flatMap<Watch>((watch) => {
		if (watch.kind === "board" && watch.boardId !== null) {
			return [{ id: watch.id, kind: "board", boardId: watch.boardId }];
		}
		if (watch.kind === "filter" && watch.jql?.trim()) return [{ id: watch.id, kind: "filter", jql: watch.jql }];
		return [];
	});
}

function mustStop(
	failure: WorkSourceFailure | null,
): failure is Extract<WorkSourceFailure, { kind: "auth_required" | "rate_limited" }> {
	return failure?.kind === "auth_required" || failure?.kind === "rate_limited";
}

async function readWatch(client: JiraClient, watch: Watch, fields: string) {
	const columns = new Map<string, string>();
	if (watch.kind === "filter") {
		return { columns, scan: await readJiraPages(client, searchEndpoint(client, watch.jql, fields), jiraIssueSchema) };
	}
	const boardPath = `${AGILE_BOARD_PATH}/${watch.boardId}`;
	const response = await client.get(`${boardPath}/configuration`);
	if (!response.ok && mustStop(response.failure)) {
		return { columns, scan: { rows: [], pagesRead: 0, failure: response.failure } };
	}
	let columnWarning: string | null = null;
	if (response.ok) {
		const configuration = jiraBoardColumnsSchema.safeParse(response.data);
		if (configuration.success) {
			for (const { name, statuses } of configuration.data.columnConfig.columns) {
				for (const status of statuses) columns.set(status.id, name);
			}
		} else columnWarning = "Jira returned an invalid board column configuration.";
	} else columnWarning = `Jira board columns could not be read. ${response.failure.message}`;
	const scan = await readJiraPages(
		client,
		{ path: `${boardPath}/issue`, params: { fields: `${fields},epic` }, pagination: "offset" },
		jiraIssueSchema,
	);
	if (columnWarning) scan.failure ??= { kind: "error", message: columnWarning };
	return { columns, scan };
}

async function syncJira(context: WorkSourceContext): ReturnType<WorkSourceConnector["sync"]> {
	const startedAt = context.now();
	const connection = await connectJira(context);
	if (!connection.ok) return connection;
	const client = connection.data;
	const identity = await jiraIdentity(client);
	if (!identity.ok) return identity;
	const watches = usableWatches(context.profile);
	if (!watches.length)
		return { ok: false, failure: { kind: "error", message: "Add a Jira board or JQL filter to watch." } };

	let warning =
		watches.length === context.profile.watch.jira.boards.length
			? null
			: "Some Jira watches have no board ID or JQL query.";
	let serverEpicField: string | null = null;
	if (client.flavor === "server" && watches.some((watch) => watch.kind === "filter")) {
		const response = await client.get(`${client.restPath}/field`);
		if (!response.ok && mustStop(response.failure)) return response;
		const fields = response.ok ? serverFieldSchema.safeParse(response.data) : null;
		if (fields?.success) {
			serverEpicField =
				fields.data.find(
					({ id, schema }) => /^customfield_\d+$/.test(id) && schema?.custom === SERVER_EPIC_LINK_TYPE,
				)?.id ?? null;
		} else warning ??= "Jira filter epic links could not be read.";
	}

	const requestedFields = serverEpicField ? `${JIRA_ISSUE_FIELDS},${serverEpicField}` : JIRA_ISSUE_FIELDS;
	const memberships = new Map<string, IssueMembership>();
	let firstIssueFailure: WorkSourceFailure | null = null;
	let pagesRead = 0;
	for (const watch of watches) {
		const { columns, scan } = await readWatch(client, watch, requestedFields);
		if (mustStop(scan.failure)) return { ok: false, failure: scan.failure };
		pagesRead += scan.pagesRead;
		if (scan.failure) {
			firstIssueFailure ??= scan.failure;
			warning ??= scan.failure.message;
		}
		for (const issue of scan.rows) {
			const existing = memberships.get(issue.key);
			if (existing) {
				if (Date.parse(issue.fields.updated) > Date.parse(existing.issue.fields.updated)) existing.issue = issue;
				existing.watches.set(watch.id, columns);
			} else memberships.set(issue.key, { issue, watches: new Map([[watch.id, columns]]) });
		}
	}
	if (!pagesRead && firstIssueFailure) return { ok: false, failure: firstIssueFailure };

	const openKeys = new Map<string, string>();
	for (const sourceKey of context.openSourceKeys) {
		const key = jiraKeyFromSourceKey(sourceKey);
		if (key) openKeys.set(key, sourceKey);
	}
	const closedKeys = new Set<string>();
	const observations = [];
	for (const [key, { issue, watches: issueWatches }] of memberships) {
		const openSourceKey = openKeys.get(key);
		if (openSourceKey && jiraStatusCategory(issue.fields.status.statusCategory?.key) === "done") {
			closedKeys.add(openSourceKey);
			continue;
		}
		if (!openSourceKey && Date.parse(issue.fields.updated) < context.lookbackSince) continue;
		const statusId = issue.fields.status.id;
		// The facet has one column; use the first configured board that maps this status.
		let column: string | null = null;
		for (const columns of issueWatches.values()) {
			column = statusId === undefined ? null : (columns.get(statusId) ?? null);
			if (column !== null) break;
		}
		observations.push(
			toJiraObservation(client, identity.data, issue, [...issueWatches.keys()], column, serverEpicField),
		);
	}

	// A board/filter can exclude closed issues. Check missing keys explicitly;
	// a missing, deleted, or inaccessible issue is not evidence of completion.
	const missing = [...openKeys].filter(([key]) => !memberships.has(key));
	if (missing.length > MAX_CLOSURE_KEYS) warning ??= "Jira closure checks reached the safety limit.";
	const toCheck = missing.slice(0, MAX_CLOSURE_KEYS).map(([key]) => key);
	for (let offset = 0; offset < toCheck.length; offset += CLOSURE_BATCH_SIZE) {
		const batch = toCheck.slice(offset, offset + CLOSURE_BATCH_SIZE);
		const jql = `key in (${batch.map((key) => `"${key}"`).join(",")}) AND statusCategory = Done`;
		const scan = await readJiraPages(client, searchEndpoint(client, jql, "status"), jiraIssueStateSchema);
		if (mustStop(scan.failure)) return { ok: false, failure: scan.failure };
		if (scan.failure) warning ??= `Jira closure checks were incomplete. ${scan.failure.message}`;
		const requested = new Set(batch);
		for (const row of scan.rows) {
			const sourceKey = openKeys.get(row.key);
			if (
				sourceKey &&
				requested.has(row.key) &&
				jiraStatusCategory(row.fields.status.statusCategory?.key) === "done"
			) {
				closedKeys.add(sourceKey);
			}
		}
	}

	if (context.signal.aborted) return { ok: false, failure: { kind: "error", message: "Jira check was cancelled." } };
	const complete = warning === null;
	const outOfScopeKeys = complete
		? missing.map(([, sourceKey]) => sourceKey).filter((sourceKey) => !closedKeys.has(sourceKey))
		: [];
	return {
		ok: true,
		result: {
			observations,
			closedKeys: [...closedKeys],
			outOfScopeKeys,
			complete,
			warning,
			cursor: complete ? startedAt : context.cursor,
		},
	};
}

export function createJiraSourceConnector(): WorkSourceConnector {
	return {
		source: "jira",
		isConfigured(profile) {
			return hasJiraConnection(profile.connections.jira) && usableWatches(profile).length > 0;
		},
		sync: syncJira,
		async testConnection(context, slot) {
			if (slot !== "jira") return { ok: false, message: "Select the Jira credential to test.", identity: null };
			const connection = await connectJira(context);
			if (!connection.ok) return { ok: false, message: connection.failure.message, identity: null };
			const user = await jiraIdentity(connection.data);
			if (!user.ok) return { ok: false, message: user.failure.message, identity: null };
			const identity = user.data.displayName?.trim() || user.data.name || jiraUserId(connection.data, user.data);
			return { ok: true, message: "Connected to Jira.", identity: identity?.slice(0, 255) ?? null };
		},
	};
}
