import { describe, expect, it, vi } from "vitest";
import {
	type CodexAccountQuota,
	type PiTaskUsage,
	runtimeTaskUsageRequestSchema,
} from "../../../src/core/api/task-usage";
import type { NativeTaskSessionProcessIdentity } from "../../../src/terminal/session-manager-types";
import { handleReadTaskUsage } from "../../../src/trpc/handlers/read-task-usage";
import { createTestTaskSessionSummary } from "../../utilities/task-session-factory";

const scope = { projectId: "project-a", projectPath: "/test/project" };
const input = { taskId: "task-1", sessionInstanceId: "launch-1" };
const quota: CodexAccountQuota = {
	state: "available",
	observedAt: 1_000,
	windows: [{ usedPercent: 28, durationMinutes: 300, resetsAt: 2_000 }],
};
const usage: PiTaskUsage = {
	agent: "pi",
	context: { tokens: 82_000, window: 200_000 },
	tokens: null,
	observedAt: 1000,
};

function fixture(agentId: "pi" | "codex" | "claude") {
	const summary = createTestTaskSessionSummary({ ...input, agentId, pid: 42, sessionLaunchPath: "/test/worktree" });
	const identity: NativeTaskSessionProcessIdentity = {
		pid: 42,
		sessionInstanceId: input.sessionInstanceId,
		launchOperationId: null,
		agentId,
		binary: `/test/bin/${agentId}`,
		profileEnvironment: { CODEX_HOME: "profile-a" },
	};
	const getSummary = vi.fn(() => summary);
	const getTaskSessionProcessIdentity = vi.fn<() => NativeTaskSessionProcessIdentity | null>(() => identity);
	const manager = { store: { getSummary }, getTaskSessionProcessIdentity };
	const deps = {
		getTerminalManager: vi.fn((projectId: string) => (projectId === scope.projectId ? manager : null)),
		readPi: vi.fn(() => usage),
		readCodex: vi.fn(async () => quota),
	};
	return { deps, summary, getSummary, identity, getTaskSessionProcessIdentity };
}

describe("read task usage", () => {
	it("does not read the account unless this request explicitly opts in", async () => {
		const { deps } = fixture("codex");
		for (const request of [input, { ...input, includeCodexQuota: false }]) {
			await expect(handleReadTaskUsage(scope, request, deps)).resolves.toEqual({ agent: "codex", quota: null });
		}
		expect(deps.readCodex).not.toHaveBeenCalled();
	});

	it("reads Codex quota using only the selected launch's frozen profile and worktree", async () => {
		const { deps, identity, summary } = fixture("codex");
		await expect(handleReadTaskUsage(scope, { ...input, includeCodexQuota: true }, deps)).resolves.toEqual({
			agent: "codex",
			quota,
		});
		expect(deps.readCodex).toHaveBeenCalledWith(identity, summary.sessionLaunchPath);
		expect(
			runtimeTaskUsageRequestSchema.safeParse({ ...input, includeCodexQuota: true, profile: "other" }).success,
		).toBe(false);
	});

	it("refuses wrong-project and old-launch reads without a provider request", async () => {
		const { deps } = fixture("codex");
		const request = { ...input, includeCodexQuota: true };
		await expect(handleReadTaskUsage({ ...scope, projectId: "project-b" }, request, deps)).resolves.toEqual({
			agent: null,
		});
		await expect(handleReadTaskUsage(scope, { ...request, sessionInstanceId: "old-launch" }, deps)).resolves.toEqual({
			agent: null,
		});
		expect(deps.readCodex).not.toHaveBeenCalled();
	});

	it("discards quota if the current process is replaced while refreshing", async () => {
		const { deps, identity, getTaskSessionProcessIdentity } = fixture("codex");
		deps.readCodex.mockImplementation(async () => {
			getTaskSessionProcessIdentity.mockReturnValue({ ...identity, pid: 111 });
			return quota;
		});
		await expect(handleReadTaskUsage(scope, { ...input, includeCodexQuota: true }, deps)).resolves.toEqual({
			agent: null,
		});
	});

	it("returns Unavailable without exposing the provider error", async () => {
		const { deps } = fixture("codex");
		deps.readCodex.mockRejectedValue(new Error("not for the renderer"));
		await expect(handleReadTaskUsage(scope, { ...input, includeCodexQuota: true }, deps)).resolves.toEqual({
			agent: "codex",
			quota: { state: "unavailable", observedAt: null, windows: [] },
		});
	});

	it("reads the current Pi snapshot and no account quota even if requested", async () => {
		const { deps, getTaskSessionProcessIdentity } = fixture("pi");
		const request = { ...input, includeCodexQuota: true };
		await expect(handleReadTaskUsage(scope, request, deps)).resolves.toEqual(usage);
		expect(deps.readPi).toHaveBeenCalledWith({ projectId: scope.projectId, ...input });
		getTaskSessionProcessIdentity.mockReturnValue(null);
		await expect(handleReadTaskUsage(scope, request, deps)).resolves.toEqual({
			agent: "pi",
			context: null,
			tokens: null,
			observedAt: null,
		});
		expect(deps.readPi).toHaveBeenCalledTimes(1);
		expect(deps.readCodex).not.toHaveBeenCalled();
	});

	it("leaves Claude metrics unsupported without trying another provider", async () => {
		const { deps } = fixture("claude");
		await expect(handleReadTaskUsage(scope, { ...input, includeCodexQuota: true }, deps)).resolves.toEqual({
			agent: "claude",
		});
		expect(deps.readPi).not.toHaveBeenCalled();
		expect(deps.readCodex).not.toHaveBeenCalled();
	});
});
