import { describe, expect, it } from "vitest";
import { channelId, pr, setup, threadTs } from "./fixtures.js";

describe("broadcast warnings in Work action previews", () => {
	it.each([
		["<!channel>", "everyone in the conversation"],
		["<!everyone>", "everyone in the conversation"],
		["<!here>", "active members in the conversation"],
		["@channel", "everyone in the conversation"],
		["@here", "active members in the conversation"],
		["<!subteam^S1234|@example-team>", "the mentioned Slack user groups"],
	])("flags Slack mention %s and retains the raw text", (mention, recipients) => {
		const text = `  ${"a".repeat(2_100)}\n\n${mention}\n `;
		const { action } = setup({ kind: "slack_reply", channelId, threadTs, text }, []);
		expect(action.preview.startsWith(`Warning: This message may notify ${recipients}.`)).toBe(true);
		expect(action.preview.endsWith(`\n\n${text}`)).toBe(true);
	});

	it("distinguishes a literal Slack mention from a similar email address or name", () => {
		const text = "alice@channel.example.com, @herewego, example@here";
		const { action } = setup({ kind: "slack_reply", channelId, threadTs, text }, []);
		expect(action.preview).not.toContain("Warning:");
		expect(action.preview.endsWith(`\n\n${text}`)).toBe(true);
	});

	it.each([false, true])("flags GitHub team mentions and preserves the authored text (draft %s)", (practice) => {
		const text = "  cc @ACME/team-one and @acme/team_two\n\nThanks!  ";
		const { action } = setup({ ...pr, kind: "pr_comment", text, path: null, line: null, commit: null }, [], {
			practice,
		});
		expect(
			action.preview.startsWith(
				`Warning: ${practice ? "After submission, this draft" : "This comment"} may notify members of GitHub teams (@acme/team-one, @acme/team_two).`,
			),
		).toBe(true);
		expect(action.preview.endsWith(`\n\n${text}`)).toBe(true);
	});

	it("flags a GitHub team mention in a thread reply", () => {
		const text = "Please review this, @acme/team-one.";
		const { action } = setup({ ...pr, kind: "pr_reply", parentCommentId: "20", text }, []);
		expect(action.preview.startsWith("Warning:")).toBe(true);
		expect(action.preview.endsWith(`\n\n${text}`)).toBe(true);
	});
});
