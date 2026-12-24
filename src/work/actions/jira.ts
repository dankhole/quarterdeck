import { z } from "zod";
import type { WorkActionPayload, WorkJiraConnection } from "../../core/api/work.js";
import type { WorkActionContext, WorkActionExecutor } from "../types.js";
import {
	type ActionHttp,
	actionHttp,
	blocked,
	type Checked,
	credential,
	failed,
	numericId,
	record,
	safeBase,
	succeeded,
} from "./http.js";

type JiraPayload = Extract<WorkActionPayload, { key: string }>;
type JiraTarget = { http: ActionHttp; api: string; browser: string; cloud: boolean };
type JiraContext = Omit<WorkActionContext, "item">;
type Transition = { id: string; name: string; toStatus: string };
type Assignee = { accountId: string } | { name: string };
const transitions = z.object({
	transitions: z.array(
		z.object({
			id: z.string().min(1).max(64),
			name: z.string().min(1).max(255),
			to: z.object({ name: z.string().min(1).max(255) }),
		}),
	),
});

function isJira(payload: WorkActionPayload): payload is JiraPayload {
	return "key" in payload;
}

function validKey(key: string): boolean {
	return /^[A-Z][A-Z0-9_]*-[1-9][0-9]*$/.test(key);
}

async function connect(context: JiraContext): Promise<Checked<JiraTarget>> {
	const settings = context.profile.connections.jira;
	const base = settings && safeBase(settings.baseUrl);
	const cloud = settings?.authKind === "cloud_basic";
	const email = settings?.email.trim() ?? "";
	if (!base || (cloud && !/^[^:\s]+@[^:\s]+$/.test(email))) {
		return { ok: false, result: blocked("Set up the Jira connection in Work Settings first.") };
	}
	const token = await credential(context, "jira");
	if (!token.ok) return token;
	const authorization = cloud
		? `Basic ${Buffer.from(`${email}:${token.value}`, "utf8").toString("base64")}`
		: `Bearer ${token.value}`;
	return {
		ok: true,
		value: {
			http: actionHttp(context, authorization),
			api: `${base}/rest/api/${cloud ? "3" : "2"}`,
			browser: base,
			cloud,
		},
	};
}

function expectedIdentity(settings: WorkJiraConnection | null): string | null {
	return (settings?.authKind === "cloud_basic" ? settings.email : settings?.username)?.trim() || null;
}

async function verifyIdentity(target: JiraTarget, expected: string): Promise<Checked<Assignee | null>> {
	const response = await target.http("read", { method: "GET", url: `${target.api}/myself` });
	if (!response.ok) return response;
	const user = record(response.value);
	const identity = target.cloud ? user.emailAddress : user.name;
	if (typeof identity !== "string" || identity.trim().toLowerCase() !== expected.toLowerCase()) {
		const label = target.cloud ? "Cloud email" : "Server username";
		return {
			ok: false,
			result: blocked(
				`Jira did not confirm the approved account. Check the Jira ${label} and saved credential in Work Settings.`,
			),
		};
	}
	if (!target.cloud) return { ok: true, value: { name: identity } };
	const accountId = user.accountId;
	return { ok: true, value: typeof accountId === "string" && accountId.trim() ? { accountId } : null };
}

async function readTransitions(target: JiraTarget, key: string): Promise<Checked<Transition[]>> {
	const result = await target.http("read", { method: "GET", url: `${target.api}/issue/${key}/transitions` });
	if (!result.ok) return result;
	const parsed = transitions.safeParse(result.value);
	if (!parsed.success) return { ok: false, result: failed("Jira did not return a valid list of transitions.") };
	return { ok: true, value: parsed.data.transitions.map(({ id, name, to }) => ({ id, name, toStatus: to.name })) };
}

function cloudComment(text: string) {
	const content = text
		.split(/\r\n|\n|\r/)
		.flatMap((line, index) => [
			...(index ? [{ type: "hardBreak" }] : []),
			...(line ? [{ type: "text", text: line }] : []),
		]);
	return { type: "doc", version: 1, content: [{ type: "paragraph", content }] };
}

export const jiraExecutor: WorkActionExecutor = {
	kinds: ["jira_comment", "jira_transition", "jira_assign_self"],
	describe(payload, profile) {
		if (!isJira(payload)) return "This is not a Jira action.";
		const settings = profile.connections.jira;
		const site = settings && safeBase(settings.baseUrl);
		const identity = expectedIdentity(settings) ?? "an unconfirmed Jira account";
		const target = `${site || "Jira"} · ${payload.key}`;
		switch (payload.kind) {
			case "jira_comment":
				return `Post a comment on ${target} as ${identity}.\n\n${payload.text}`;
			case "jira_transition":
				return `Run transition ${JSON.stringify(payload.transitionName)} (ID ${payload.transitionId}) on ${target} as ${identity}.`;
			case "jira_assign_self":
				return `Assign ${target} to ${identity}, using that account's credentials.`;
		}
	},
	practiceVariant: () => null,
	async listJiraTransitions(key, context) {
		if (!validKey(key)) return { ok: false, message: "The Jira issue key is invalid." };
		const target = await connect(context);
		if (!target.ok) return { ok: false, message: target.result.message };
		const result = await readTransitions(target.value, key);
		return result.ok ? { ok: true, transitions: result.value } : { ok: false, message: result.result.message };
	},
	async execute(action, context) {
		const { payload } = action;
		if (!isJira(payload) || !validKey(payload.key)) return failed("The Jira issue destination is invalid.");
		if (action.practice || context.profile.practiceMode)
			return blocked("Jira does not support drafts for this action.");
		const settings = context.profile.connections.jira;
		const expected = expectedIdentity(settings);
		if (!expected) {
			const label = settings?.authKind === "bearer" ? "Server username" : "Cloud email";
			return blocked(
				`Jira cannot confirm the acting account without a configured Jira ${label}. Add it in Work Settings.`,
			);
		}
		const connection = await connect(context);
		if (!connection.ok) return connection.result;
		const target = connection.value;
		const assignee = await verifyIdentity(target, expected);
		if (!assignee.ok) return assignee.result;
		const { http, cloud } = target;
		const issue = `${target.api}/issue/${payload.key}`;
		const link = `${target.browser}/browse/${payload.key}`;
		switch (payload.kind) {
			case "jira_comment": {
				const response = await http("write", {
					method: "POST",
					url: `${issue}/comment`,
					body: { body: cloud ? cloudComment(payload.text) : payload.text },
				});
				if (!response.ok) return response.result;
				const id = numericId(record(response.value).id);
				return succeeded(id ? `${link}?focusedCommentId=${id}#comment-${id}` : link);
			}
			case "jira_transition": {
				const available = await readTransitions(target, payload.key);
				if (!available.ok) return available.result;
				const matching = available.value.filter((transition) => transition.id === payload.transitionId);
				if (matching.length !== 1 || matching[0]?.name !== payload.transitionName) {
					return blocked(
						"That Jira transition is no longer available with the approved name. Check the current issue before approving again.",
					);
				}
				const response = await http("write", {
					method: "POST",
					url: `${issue}/transitions`,
					body: { transition: { id: payload.transitionId } },
				});
				return response.ok ? succeeded(link) : response.result;
			}
			case "jira_assign_self": {
				if (!assignee.value) return blocked("Jira did not provide an account ID for the verified user.");
				const response = await http("write", { method: "PUT", url: `${issue}/assignee`, body: assignee.value });
				return response.ok ? succeeded(link) : response.result;
			}
		}
	},
};
