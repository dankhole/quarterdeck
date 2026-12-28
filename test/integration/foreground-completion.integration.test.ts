import { describe, expect, it } from "vitest";

import { activityEntryTiming, type RuntimeHookIngestRequest } from "../../src/core";
import { loadProjectContext, loadSavedProjectStateById, saveProjectSessionsById } from "../../src/state";
import { InMemorySessionSummaryStore, TerminalSessionManager } from "../../src/terminal";
import { createHooksApi } from "../../src/trpc";
import { createTestTaskSessionSummary } from "../utilities/task-session-factory";
import { createTempDir, withTemporaryHome } from "../utilities/temp-dir";

describe("durable foreground completion", { concurrent: false }, () => {
	it("keeps one Pi completion across a textless pending settlement, cold hydration, and final delivery", async () => {
		await withTemporaryHome(async () => {
			const project = createTempDir("quarterdeck-completion-");
			try {
				const { projectId } = await loadProjectContext(project.path, { folderOnly: true });
				const taskId = "task-1";
				const sessionInstanceId = "pi-launch";
				let manager = new TerminalSessionManager(new InMemorySessionSummaryStore());
				manager.hydrateFromRecord({
					[taskId]: createTestTaskSessionSummary({ taskId, agentId: "pi", sessionInstanceId, state: "running" }),
				});
				const api = createHooksApi({
					projects: { getProjectPathById: () => project.path },
					terminals: {
						getTerminalManagerForProject: () => manager,
						ensureTerminalManagerForProject: async () => manager,
					},
					persistSessionState: async () => {
						await saveProjectSessionsById(projectId, { [taskId]: manager.store.ensureEntry(taskId) });
					},
					awaitSessionStateDurable: async () => undefined,
				});
				const pending: RuntimeHookIngestRequest = {
					projectId,
					taskId,
					event: "activity",
					metadata: {
						source: "pi",
						sessionInstanceId,
						turnId: "run-1",
						hookEventName: "AgentSettledBackgroundPending",
					},
					delivery: { id: "00000000-0000-4000-8000-000000000001", occurredAt: 100 },
				};
				await expect(api.ingest(pending)).resolves.toEqual({ ok: true });
				const saved = await loadSavedProjectStateById(projectId);
				const completion = saved?.sessions[taskId]?.foregroundCompletion;
				if (!saved || !completion) throw new Error("Pending completion was not durable at acknowledgement");
				manager = new TerminalSessionManager(new InMemorySessionSummaryStore());
				manager.hydrateFromRecord(saved.sessions);
				await expect(api.ingest(pending)).resolves.toEqual({ ok: true });
				const final: RuntimeHookIngestRequest = {
					...pending,
					event: "to_review",
					metadata: { ...pending.metadata, hookEventName: "AgentSettled", sessionId: "saved-chat" },
					delivery: { id: "00000000-0000-4000-8000-000000000002", occurredAt: 200 },
				};
				await expect(api.ingest(final)).resolves.toEqual({ ok: true });
				const settled = (await loadSavedProjectStateById(projectId))?.sessions[taskId];
				if (!settled) throw new Error("Expected a persisted review");
				expect(settled).toMatchObject({
					reviewReason: "hook",
					foregroundCompletion: completion,
					completedResponses: [],
				});
				const seen = activityEntryTiming("review", settled, 0);
				manager = new TerminalSessionManager(new InMemorySessionSummaryStore());
				manager.hydrateFromRecord({ [taskId]: settled });
				await expect(api.ingest(final)).resolves.toEqual({ ok: true });
				expect(activityEntryTiming("review", manager.store.ensureEntry(taskId), 0)).toEqual(seen);
			} finally {
				project.cleanup();
			}
		});
	});
});
