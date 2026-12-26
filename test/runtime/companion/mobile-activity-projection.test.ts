import { describe, expect, it } from "vitest";
import { projectMobileActivity } from "../../../src/companion/mobile-activity-projection";
import { MOBILE_MAX_SNAPSHOT_BYTES, parseMobileResponse } from "../../../src/companion/mobile-protocol";
import { fitMobileTaskIdentityBudget } from "../../../src/companion/mobile-task-identity-projection";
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

	it("orders interrupted public reviews by the latest response or hook, not a later redraw", () => {
		const state = fixture();
		const review = state.board.columns[1];
		if (!review) throw new Error("Missing Review");
		for (const [id, reason, lastHookAt, updatedAt] of [
			["redraw", "interrupted", 10, 100],
			["reply", "hook", 20, 60],
			["hook", "hook", 50, 50],
		] as const) {
			review.cards.push({ id, title: id, prompt: "", baseRef: "", createdAt: 1, updatedAt });
			state.sessions[id] = createTestTaskSessionSummary({
				taskId: id,
				taskCreatedAt: 1,
				state: "awaiting_review",
				reviewReason: reason,
				updatedAt,
				lastHookAt,
				completedResponses: (id === "reply" ? [40, 5] : [30]).map((capturedAt) => ({
					text: "reply",
					capturedAt,
					sessionIndex: 0,
				})),
			});
		}
		const scope = { projectId: "p", projectToken: "token", projectName: "Test", state };
		expect(projectMobileActivity([scope]).tasks.map((task) => task.taskId)).toEqual(["hook", "reply", "redraw"]);
	});

	it("drops only the tint when the response otherwise fits with Git evidence and workspace labels", () => {
		const core = {
			tasks: [{ branch: "feature/saved", shared: true as const, hasUncommittedChanges: true as const }],
		};
		const baseline = { ...core, padding: "" };
		baseline.padding = "x".repeat(MOBILE_MAX_SNAPSHOT_BYTES - Buffer.byteLength(JSON.stringify(baseline)));
		const decorated = { ...baseline, tasks: core.tasks.map((task) => ({ ...task, taskColor: "#6EDBBF" })) };
		expect(fitMobileTaskIdentityBudget(decorated)).toEqual(baseline);
	});

	it("drops colors and Git hints before identity labels, without sacrificing Activity previews or rows", () => {
		const state = fixture();
		const review = state.board.columns[1];
		if (!review) throw new Error("Missing Review");
		for (let i = 0; i < 64; i++) {
			const id = `task-${i}`;
			review.cards.push({ id, title: "Title", prompt: "", baseRef: "", createdAt: i, updatedAt: i });
			state.sessions[id] = createTestTaskSessionSummary({
				taskId: id,
				taskCreatedAt: i,
				state: "awaiting_review",
				reviewReason: "hook",
				completedResponses: [{ text: "\0".repeat(365) + "🙂".repeat(63), capturedAt: i, sessionIndex: 0 }],
			});
		}
		const scope = { projectId: "p", projectToken: "t".repeat(43), projectName: "Test", state };
		const baseline = projectMobileActivity([scope]);
		expect(baseline).toMatchObject({ partial: false });
		const branch = "界".repeat(128);
		const oversized = { ...baseline, tasks: baseline.tasks.map((task) => ({ ...task, branch })) };
		expect(Buffer.byteLength(JSON.stringify(oversized))).toBeGreaterThan(MOBILE_MAX_SNAPSHOT_BYTES);
		for (const card of review.cards) card.branch = branch;
		const decorated = projectMobileActivity([scope]);
		expect(parseMobileResponse(decorated)).toEqual(decorated);
		expect(decorated.partial).toBe(false);
		expect(decorated.tasks[0]?.branch).toBe(branch);
		expect(decorated.tasks.at(-1)).not.toHaveProperty("branch");
		expect(decorated.tasks.every((task) => task.taskColor === undefined)).toBe(true);
		expect(decorated.tasks.map(({ branch: _branch, ...task }) => task)).toEqual(
			baseline.tasks.map(({ taskColor: _taskColor, ...task }) => task),
		);
		expect(projectMobileActivity([scope], false, () => true)).toEqual(decorated);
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
