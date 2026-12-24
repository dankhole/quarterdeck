import type { WorkActionPayload } from "../../core/api/work.js";
import type { WorkActionExecutor } from "../types.js";
import { actionHttp, blocked, credential, failed, record, safeBase, succeeded, unknown } from "./http.js";
import { previewWithText, slackMentionWarning } from "./mention-warnings.js";

type SlackPayload = Extract<WorkActionPayload, { channelId: string }>;
const slackApi = "https://slack.com/api";
const unavailableDestination = new Set([
	"channel_not_found",
	"message_not_found",
	"thread_not_found",
	"is_archived",
	"restricted_action_thread_only_channel",
]);
const definitelyRejected = new Set([
	"account_inactive",
	"invalid_auth",
	"not_authed",
	"token_expired",
	"token_revoked",
	"missing_scope",
	"no_permission",
	"not_allowed_token_type",
	"not_in_channel",
	"cant_post_general",
	"restricted_action",
	"invalid_arguments",
	"invalid_arg_name",
	"invalid_array_arg",
	"invalid_charset",
	"invalid_form_data",
	"invalid_post_type",
	"missing_post_type",
	"invalid_name",
	"bad_timestamp",
	"invalid_blocks",
	"invalid_blocks_format",
	"metadata_too_large",
	"msg_too_long",
	"no_text",
	"rate_limited",
	"ratelimited",
	"too_many_emoji",
	"too_many_reactions",
	"not_reactable",
	"posting_to_general_channel_denied",
	"ekm_access_denied",
]);

function isSlack(payload: WorkActionPayload): payload is SlackPayload {
	return "channelId" in payload;
}

function validId(value: string): boolean {
	return /^[A-Z][A-Z0-9]+$/.test(value);
}

function validTimestamp(value: unknown): value is string {
	return typeof value === "string" && /^\d+\.\d{6}$/.test(value);
}

function permalink(base: string, channel: string, ts: string | null): string {
	const path = `${base}/archives/${channel}`;
	return ts === null ? path : `${path}/p${ts.replace(".", "")}`;
}

export const slackExecutor: WorkActionExecutor = {
	kinds: ["slack_reply", "slack_react"],
	describe(payload, profile) {
		if (!isSlack(payload)) return "This is not a Slack action.";
		const connection = profile.connections.slack;
		const site = connection && safeBase(connection.workspaceUrl);
		const target = `${site || "Slack"} · conversation ${payload.channelId}`;
		const identity = connection?.userId.trim() || "the connected Slack account";
		if (payload.kind === "slack_reply") {
			const heading = `${payload.threadTs === null ? "Send a message" : `Reply to thread ${payload.threadTs}`} in ${target} as ${identity}.`;
			return previewWithText(heading, payload.text, slackMentionWarning(payload.text));
		}
		return `Add :${payload.emoji}: to message ${payload.messageTs} in ${target} as ${identity}.`;
	},
	practiceVariant: () => null,
	async execute(action, context) {
		const { payload } = action;
		if (!isSlack(payload)) return failed("This is not a Slack action.");
		if (action.practice || context.profile.practiceMode)
			return blocked("Slack does not support drafts for this action.");
		const connection = context.profile.connections.slack;
		const site = connection && safeBase(connection.workspaceUrl);
		if (!site || !connection || !validId(connection.userId))
			return blocked("Set up the Slack connection in Work Settings first.");
		if (!validId(payload.channelId)) return failed("The Slack conversation ID is invalid.");
		const timestamp = payload.kind === "slack_reply" ? payload.threadTs : payload.messageTs;
		if (timestamp !== null && !validTimestamp(timestamp)) return failed("The Slack message timestamp is invalid.");
		const token = await credential(context, "slack");
		if (!token.ok) return token.result;
		const http = actionHttp(context, `Bearer ${token.value}`);
		const authentication = await http("read", { method: "POST", url: `${slackApi}/auth.test`, form: {} });
		if (!authentication.ok) return authentication.result;
		const identity = record(authentication.value);
		if (identity.ok === false) return failed("Slack rejected the credential. Test the connection in Work Settings.");
		if (
			identity.ok !== true ||
			identity.user_id !== connection.userId ||
			identity.bot_id ||
			typeof identity.url !== "string" ||
			safeBase(identity.url) !== site
		)
			return blocked(
				"Slack did not confirm the approved user and workspace. Check the connection in Work Settings.",
			);
		const { channelId } = payload;
		const response = await http(
			"write",
			payload.kind === "slack_reply"
				? {
						method: "POST",
						url: `${slackApi}/chat.postMessage`,
						form: {
							channel: channelId,
							text: payload.text,
							unfurl_links: "false",
							unfurl_media: "false",
							...(payload.threadTs === null ? {} : { thread_ts: payload.threadTs }),
						},
					}
				: {
						method: "POST",
						url: `${slackApi}/reactions.add`,
						form: { channel: channelId, timestamp: payload.messageTs, name: payload.emoji },
					},
		);
		if (!response.ok) return response.result;
		const envelope = record(response.value);
		if (envelope.ok === true) {
			const ts = payload.kind === "slack_reply" && validTimestamp(envelope.ts) ? envelope.ts : timestamp;
			return succeeded(permalink(site, channelId, ts));
		}
		if (envelope.ok === false && typeof envelope.error === "string") {
			const code = envelope.error;
			if (code === "already_reacted" && payload.kind === "slack_react") {
				return succeeded(permalink(site, channelId, timestamp), "Your reaction was already present.");
			}
			if (unavailableDestination.has(code))
				return blocked(
					"The Slack destination is no longer available. Check the conversation before approving again.",
				);
			if (definitelyRejected.has(code)) return failed(`Slack rejected the request (${code}).`);
		}
		// Some Slack errors (for example internal_error and fatal_error) may follow partial writes.
		return unknown("Slack did not confirm the action. Check the conversation before trying again.");
	},
};
