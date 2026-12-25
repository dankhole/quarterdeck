import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createConversationReadService } from "../../../src/conversation/index";
import { createRuntimeConversationTaskSessionResolver } from "../../../src/server/runtime-server";
import { createTestTaskSessionSummary } from "../../utilities/task-session-factory";
import { createTempDir } from "../../utilities/temp-dir";

const launchPath = join(process.cwd(), "synthetic-checkout");

describe("mobile conversation session identity", () => {
	it("supplies Pi's verified current-launch identity to the default title reader without widening historical Claude/Codex", async () => {
		const temp = createTempDir("runtime-pi-title-history-");
		try {
			const checkout = join(temp.path, "checkout");
			const storage = join(temp.path, "sessions");
			await Promise.all([mkdir(checkout), mkdir(storage)]);
			const sourcePath = join(storage, "selected.jsonl");
			const header = JSON.stringify({
				type: "session",
				version: 3,
				id: "provider-session",
				cwd: checkout,
				timestamp: "2026-08-24T12:00:00Z",
			});
			const message = JSON.stringify({
				type: "message",
				id: "user-1",
				parentId: null,
				timestamp: "2026-08-24T12:00:01Z",
				message: { role: "user", content: "Public prompt", timestamp: 1 },
			});
			await writeFile(sourcePath, `${header}\n${message}\n`);
			const summary = createTestTaskSessionSummary({
				taskId: "task",
				agentId: "pi",
				sessionInstanceId: "current-launch",
				pid: 42,
				resumeSessionId: "provider-session",
				sessionLaunchPath: checkout,
			});
			const active = { sessionInstanceId: "current-launch", pid: 42, agentId: "pi" };
			const registry = {
				resolveTaskSessionSummary: async () => summary,
				getTerminalManagerForProject: () => ({ getTaskSessionProcessIdentity: () => active }),
			} as unknown as Parameters<typeof createRuntimeConversationTaskSessionResolver>[0];
			const resolver = createRuntimeConversationTaskSessionResolver(registry);
			const reads = createConversationReadService({
				sessions: resolver,
				hints: {
					getHint: () => ({
						providerId: "pi",
						providerSessionId: "provider-session",
						sessionInstanceId: "current-launch",
						sourcePath,
					}),
				},
			});
			const request = { projectId: "project", taskId: "task", maxMessages: 24 };
			expect(await resolver.resolveTaskSession("project", "task")).toMatchObject({
				sessionInstanceId: "current-launch",
				sessionLaunchPath: checkout,
			});
			expect(await reads.readRecent(request)).toMatchObject({
				status: "available",
				entries: [{ type: "message", role: "user", text: "Public prompt" }],
			});
			active.sessionInstanceId = "replacement";
			expect(await reads.readRecent(request)).toMatchObject({
				status: "unavailable",
				reason: "session_identity_unavailable",
				entries: [],
			});
			// An ended launch remains intentionally unavailable even though its saved
			// provider ID and file still exist; mobile must not re-open historical Pi
			// paths after the native identity fence has gone away.
			active.sessionInstanceId = "current-launch";
			summary.pid = null;
			expect(await reads.readRecent(request)).toMatchObject({
				status: "unavailable",
				reason: "session_identity_unavailable",
				entries: [],
			});
			summary.agentId = "codex";
			expect(await resolver.resolveTaskSession("project", "task")).toEqual({
				projectId: "project",
				taskId: "task",
				agentId: "codex",
				providerSessionId: "provider-session",
			});
		} finally {
			temp.cleanup();
		}
	});
	it.each(["claude", "codex", "pi"] as const)("binds %s reads to the current native launch", async (agentId) => {
		const summary = createTestTaskSessionSummary({
			taskId: "task",
			agentId,
			taskCreatedAt: 5,
			sessionInstanceId: "current-launch",
			pid: 42,
			resumeSessionId: "provider-session",
			sessionLaunchPath: launchPath,
		});
		const processIdentity = {
			sessionInstanceId: "current-launch",
			pid: 42,
			agentId,
			profileEnvironment: {
				HOME: join(process.cwd(), "synthetic-home"),
				CLAUDE_CONFIG_DIR: join(process.cwd(), "synthetic-claude-profile"),
				CODEX_HOME: join(process.cwd(), "synthetic-codex-profile"),
			},
		};
		const registry = {
			resolveTaskSessionSummary: async () => summary,
			getTerminalManagerForProject: () => ({ getTaskSessionProcessIdentity: () => processIdentity }),
		} as unknown as Parameters<typeof createRuntimeConversationTaskSessionResolver>[0];
		const resolver = createRuntimeConversationTaskSessionResolver(registry, { requireTrustedLaunch: true });
		const current = await resolver.resolveTaskSession("project", "task");
		expect(current).toMatchObject({
			projectId: "project",
			taskId: "task",
			agentId,
			providerSessionId: "provider-session",
			sessionInstanceId: "current-launch",
			sessionLaunchPath: launchPath,
		});
		if (agentId === "claude")
			expect(current?.trustedHistoryRoots).toEqual([join(process.cwd(), "synthetic-claude-profile", "projects")]);
		if (agentId === "codex")
			expect(current?.trustedHistoryRoots).toEqual([
				join(process.cwd(), "synthetic-codex-profile", "sessions"),
				join(process.cwd(), "synthetic-codex-profile", "archived_sessions"),
			]);
		if (agentId === "pi") expect(current?.trustedHistoryRoots).toEqual([]);
		summary.pid = null;
		const inactive = await resolver.resolveTaskSession("project", "task");
		expect(inactive).toMatchObject({ sessionInstanceId: null, sessionLaunchPath: null, trustedHistoryRoots: [] });
		// A persisted provider ID alone never authorizes mobile access to a different profile.
		expect(inactive?.providerSessionId).toBe("provider-session");
	});
});
