// @vitest-environment node

import { describe, expect, it } from "vitest";
import type { RuntimeTaskSessionSummary } from "@/runtime/types";
import { createTestTaskOutstandingInteraction, createTestTaskSessionSummary } from "@/test-utils/task-session-factory";
import { presentTaskStatus } from "./task-status-presentation";

function summary(overrides: Parameters<typeof createTestTaskSessionSummary>[0] = {}): RuntimeTaskSessionSummary {
	return createTestTaskSessionSummary({ updatedAt: 10, ...overrides });
}

function review(reviewReason: RuntimeTaskSessionSummary["reviewReason"], exitCode: number | null = null) {
	return summary({ state: "awaiting_review", reviewReason, exitCode });
}

describe("presentTaskStatus", () => {
	it("treats a task without a session as not started", () => {
		expect(presentTaskStatus(null)).toEqual({ visual: "not_started", label: "Not started" });
	});

	it.each([
		["idle session", summary(), "idle", "Idle"],
		["hook review", review("hook"), "review", "Ready for review"],
		["clean exit", review("exit", 0), "review", "Ready for review"],
		["failing exit", review("exit", 1), "review", "Ready for review · Exited with code 1"],
		["stalled", review("stalled"), "review", "Ready for review · Stalled"],
		["error", review("error"), "failed", "Failed"],
		["interrupted by a restart", review("interrupted"), "idle", "Interrupted"],
		["attention", review("attention"), "idle", "Interrupted"],
		["unconfirmed resume", review("unconfirmed"), "idle", "Not confirmed running"],
	] as const)("%s", (_name, value, visual, label) => {
		expect(presentTaskStatus(value)).toEqual({ visual, label });
	});

	it("uses one needs-input state for questions and permission requests", () => {
		for (const kind of ["question", "permission"] as const) {
			const value = summary({
				state: "awaiting_review",
				reviewReason: "hook",
				outstandingInteraction: createTestTaskOutstandingInteraction({ kind }),
			});
			expect(presentTaskStatus(value)).toEqual({ visual: "needs_input", label: "Needs input" });
		}
	});

	it("keeps a submitted response neutral and an unknown outcome failed", () => {
		const submitted = summary({
			state: "awaiting_review",
			reviewReason: "hook",
			outstandingInteraction: createTestTaskOutstandingInteraction({
				status: "response_submitted",
				responseSubmittedAt: 2,
			}),
		});
		expect(presentTaskStatus(submitted)).toEqual({ visual: "idle", label: "Response sent" });
		const unknown = summary({
			state: "awaiting_review",
			reviewReason: "error",
			outstandingInteraction: createTestTaskOutstandingInteraction({
				status: "resolution_unknown",
				responseSubmittedAt: 2,
			}),
		});
		expect(presentTaskStatus(unknown)).toEqual({ visual: "failed", label: "Failed · Response outcome unknown" });
	});
});
