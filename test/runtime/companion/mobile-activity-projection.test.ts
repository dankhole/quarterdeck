import { describe, expect, it } from "vitest";
import { projectMobileActivity } from "../../../src/companion/mobile-activity-projection";
import { MOBILE_MAX_SNAPSHOT_BYTES, parseMobileResponse } from "../../../src/companion/mobile-protocol";
import { runtimeProjectStateResponseSchema } from "../../../src/core";
import {
	createTestTaskOutstandingInteraction,
	createTestTaskSessionSummary,
} from "../../utilities/task-session-factory";

function fixture() {
	return runtimeProjectStateResponseSchema.parse({
		repoPath: "/private/test",
		statePath: "/private/state",
		revision: 1,
		availability: { status: "available" },
		git: { currentBranch: null, defaultBranch: null, branches: [] },
		board: {
			columns: [
				{ id: "in_progress", title: "In Progress", cards: [] },
				{ id: "review", title: "Review", cards: [] },
			],
		},
		sessions: {},
	});
}

describe("mobile Activity projection", () => {
	it("uses runtime work column over physical column and prioritizes review attention deterministically", () => {
		const state = fixture();
		const review = state.board.columns[1];
		if (!review) throw new Error("Missing Review");
		for (const [id, createdAt, reason] of [
			["ready", 1, "hook"],
			["failed", 2, "error"],
		] as const) {
			review.cards.push({ id, title: id, prompt: "", baseRef: "", createdAt, updatedAt: createdAt });
			state.sessions[id] = createTestTaskSessionSummary({
				taskId: id,
				taskCreatedAt: createdAt,
				state: "awaiting_review",
				reviewReason: reason,
			});
		}
		const run = state.sessions.ready;
		if (!run) throw new Error("Missing session");
		run.state = "running";
		const input = { projectId: "p", projectToken: "token", projectName: "Test", state };
		const result = projectMobileActivity([input]);
		expect(result.tasks.map((task) => [task.taskId, task.columnId])).toEqual([
			["ready", "in_progress"],
			["failed", "review"],
		]);
		expect(parseMobileResponse(result)).toEqual(result);
	});

	it("orders Review input before errors before ordinary reviews, with stable ties", () => {
		const state = fixture();
		const review = state.board.columns[1];
		if (!review) throw new Error("Missing Review");
		for (const [id, reason] of [
			["ready", "hook"],
			["error", "error"],
			["input", "hook"],
		] as const) {
			review.cards.push({ id, title: id, prompt: "", baseRef: "", createdAt: 1, updatedAt: 1 });
			state.sessions[id] = createTestTaskSessionSummary({
				taskId: id,
				taskCreatedAt: 1,
				state: "awaiting_review",
				reviewReason: reason,
			});
		}
		const input = state.sessions.input;
		if (!input) throw new Error("Missing input summary");
		input.outstandingInteraction = createTestTaskOutstandingInteraction();
		const scope = { projectId: "p", projectToken: "token", projectName: "Test", state };
		expect(projectMobileActivity([scope]).tasks.map((task) => task.taskId)).toEqual(["input", "error", "ready"]);
		expect(projectMobileActivity([scope])).toEqual(projectMobileActivity([scope]));
	});

	it("truncates oversized UTF-8 and escaped JSON responses, marking omissions partial", () => {
		const state = fixture();
		const review = state.board.columns[1];
		if (!review) throw new Error("Missing Review");
		for (let i = 0; i < 80; i++) {
			const id = `task-${i}-${"\\".repeat(90)}`;
			review.cards.push({ id, title: "\\".repeat(200), prompt: "", baseRef: "", createdAt: i, updatedAt: i });
			const session = createTestTaskSessionSummary({
				taskId: id,
				taskCreatedAt: i,
				state: "awaiting_review",
				reviewReason: "hook",
			});
			session.completedResponses = [{ text: "🙂".repeat(500), capturedAt: i, sessionIndex: 0 }];
			state.sessions[id] = session;
		}
		const result = projectMobileActivity([
			{ projectId: "p", projectToken: "\\".repeat(128), projectName: "\\".repeat(120), state },
		]);
		expect(result.partial).toBe(true);
		expect(result.tasks.length).toBeLessThanOrEqual(64);
		expect(Buffer.byteLength(JSON.stringify(result), "utf8")).toBeLessThanOrEqual(MOBILE_MAX_SNAPSHOT_BYTES);
		expect(parseMobileResponse(result)).toEqual(result);
	});
});
