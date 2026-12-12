import { describe, expect, it } from "vitest";
import type { ConversationEntry, ConversationMessageEntry } from "../../src/conversation/contracts";
import {
	buildTitleThreadContext,
	limitTitleContext,
	MAX_TITLE_CONTEXT_LENGTH,
} from "../../src/title/title-thread-context";

function message(role: "user" | "assistant", text: string, id = text): ConversationMessageEntry {
	return { type: "message", id, role, text };
}

describe("buildTitleThreadContext", () => {
	it("puts evolving user direction and its replies ahead of the brief original request", () => {
		const entries: ConversationEntry[] = [
			message("user", "Check the sorting options"),
			message("assistant", "The larger issue is the search and recommendation layout"),
			{ type: "boundary", id: "restart", kind: "restarted" },
			message("user", "Yes, improve the whole search and recommendation experience"),
			message("assistant", "Updated the result cards and recommendation navigation"),
			message("user", "Run the tests too"),
		];
		const context = buildTitleThreadContext({ prompt: "Check the sorting options", entries });
		expect(context).toContain("User:\nYes, improve the whole search and recommendation experience");
		expect(context).toContain("Assistant:\nThe larger issue is the search and recommendation layout");
		expect(context).toContain(
			"layout\n\n[History gap]\n\nUser:\nYes, improve the whole search and recommendation experience",
		);
		expect(context).not.toContain("restarted");
		expect(context?.indexOf("Yes, improve")).toBeLessThan(context?.indexOf("Run the tests") ?? 0);
		expect(context?.endsWith("Original request (background only):\nCheck the sorting options")).toBe(true);
	});

	it("bounds long transcripts while preserving recent user steering and both ends of long replies", () => {
		const entries: ConversationEntry[] = [];
		for (let index = 0; index < 20; index++) {
			entries.push(message("user", `Request ${index}: ${"detail ".repeat(400)} Closing correction ${index}`));
			entries.push(message("assistant", `Reply ${index}: ${"output ".repeat(2_000)} Actual outcome ${index}`));
		}
		const context = buildTitleThreadContext({ prompt: "background ".repeat(1_000), entries });
		expect(context?.length).toBeLessThanOrEqual(MAX_TITLE_CONTEXT_LENGTH);
		expect(context).toContain("Request 19:");
		expect(context).toContain("Closing correction 19");
		expect(context).toContain("Request 18:");
		expect(context).toContain("Actual outcome 19");
		expect(context).not.toContain("Request 0:");
	});

	it("keeps short acceptances with preceding proposals even after dense commentary", () => {
		const entries: ConversationEntry[] = [
			message("user", "Review the dashboard"),
			message("assistant", `Suggested approach: ${"setup ".repeat(500)} Group cards by project health.`),
			message("user", "Yes, do that"),
			message("assistant", `Follow-on idea: ${"detail ".repeat(500)} Show rollout progress separately.`),
			message("user", "Agreed"),
			...Array.from({ length: 18 }, (_, index) =>
				message("assistant", `Checking files ${index}: ${"output ".repeat(500)}`),
			),
			message("user", `Keep the original names. ${"detail ".repeat(500)} Only reorganize the rollout dashboard.`),
		];
		const context = buildTitleThreadContext({ prompt: "background ".repeat(1_000), entries });
		expect(context?.length).toBeLessThanOrEqual(MAX_TITLE_CONTEXT_LENGTH);
		expect(context).toContain("Group cards by project health.\n\nUser:\nYes, do that");
		expect(context).toContain("Show rollout progress separately.\n\nUser:\nAgreed");
		expect(context).toContain("Keep the original names.");
		expect(context).toContain("Only reorganize the rollout dashboard.");
		expect(context).toContain("Checking files 17:");
		expect(context).not.toContain("Checking files 0:");
	});

	it("does not let an unmatched completion displace recent assistant transcript text", () => {
		const context = buildTitleThreadContext({
			prompt: "Improve the dashboard",
			entries: [
				message("assistant", `Suggested: ${"detail ".repeat(500)} Group by health.`),
				message("user", "Yes, do that"),
				message("assistant", `Next suggestion: ${"detail ".repeat(500)} Show rollout progress."`),
				message("user", "Agreed"),
				message("assistant", `Actual newest turn: ${"detail ".repeat(500)} Kept existing labels.`),
			],
			finalMessage: `Unmatched earlier completion: ${"detail ".repeat(500)}`,
		});
		expect(context).toContain("Group by health.");
		expect(context).toContain("Show rollout progress.");
		expect(context).toContain("Actual newest turn:");
		expect(context).toContain("Kept existing labels.");
		expect(context).not.toContain("Unmatched earlier completion:");
	});

	it("keeps one marker for a run of boundaries between retained turns within the context budget", () => {
		const entries: ConversationEntry[] = [];
		for (let i = 0; i < 16; i++) {
			const role = i % 2 ? "assistant" : "user";
			entries.push(message(role, `Turn ${i} ${"detail ".repeat(role === "user" ? 56 : 28)}`));
			entries.push({ type: "boundary", id: `gap-${i}`, kind: "history_gap" });
			entries.push({ type: "boundary", id: `restart-${i}`, kind: "restarted" });
		}
		const context = buildTitleThreadContext({ prompt: "background ".repeat(200), entries });
		expect(`Current title:\n${"t".repeat(200)}\n\n${context}`.length).toBeLessThanOrEqual(MAX_TITLE_CONTEXT_LENGTH);
		expect(context?.match(/\[History gap\]/g)).toHaveLength(15);
		expect(context).toContain("[History gap]\n\nAssistant:\nTurn 15");
		expect(context).not.toContain("[History gap]\n\n[History gap]");
		expect(context).not.toContain("[History gap]\n\nOriginal request");
	});

	it("labels a hook completion as supplemental when it cannot be placed in the transcript", () => {
		const context = buildTitleThreadContext({
			prompt: "Inspect the integration",
			entries: [message("assistant", "Earlier investigation"), message("user", "Wait, don't implement it yet")],
			finalMessage: "Implemented the integration",
		});
		expect(context).toContain(
			"User:\nWait, don't implement it yet\n\nRecorded assistant completion (turn not matched to transcript):\nImplemented the integration",
		);
		expect(context).not.toContain("Assistant:\nImplemented the integration");
	});

	it("shares the assistant budget among proposals and bounds any out-of-band completion", () => {
		const entries = Array.from({ length: 8 }, (_, index) => [
			message("assistant", `Proposal ${index}: ${"detail ".repeat(500)} Outcome ${index}`),
			message("user", "Approved", `approval-${index}`),
		]).flat();
		const context = buildTitleThreadContext({
			prompt: "background ".repeat(500),
			entries,
			finalMessage: `Previous work ${"output ".repeat(500)}`,
		});
		expect(context?.length).toBeLessThanOrEqual(MAX_TITLE_CONTEXT_LENGTH);
		for (let index = 0; index < 8; index++) {
			expect(context).toContain(`Proposal ${index}:`);
			expect(context).toContain(`Outcome ${index}\n\nUser:\nApproved`);
		}
	});

	it("does not repeat a completion already present in the transcript", () => {
		const context = buildTitleThreadContext({
			prompt: "Inspect the integration",
			entries: [message("assistant", "Implemented the integration")],
			finalMessage: "Implemented  the integration\n",
		});
		expect(context).not.toContain("Recorded assistant completion");
		expect(context?.match(/Implemented/g)).toHaveLength(1);
	});

	it("keeps both truncation boundaries outside UTF-16 surrogate pairs", () => {
		const truncated = limitTitleContext("aaa😀middle😀ccc", 13);
		expect(truncated).toBe("aaa\n[…]\nccc");
		expect(truncated.length).toBeLessThanOrEqual(13);
	});

	it("preserves both ends of the initial request when no conversation is available", () => {
		const context = buildTitleThreadContext({
			prompt: `Opening subject ${"background ".repeat(1_000)} Actual closing request`,
			entries: [],
		});
		expect(context).toHaveLength(MAX_TITLE_CONTEXT_LENGTH);
		expect(context?.startsWith("Opening subject")).toBe(true);
		expect(context?.endsWith("Actual closing request")).toBe(true);
		expect(buildTitleThreadContext({ prompt: " ", entries: [] })).toBeNull();
	});
});
