import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { createConversationProgressCursor } from "../../src/conversation";
import { createRuntimeConversationReaders } from "../../src/server/runtime-server";
import { createTaskProgressPreview } from "../../src/server/task-progress-preview";
import {
	InMemorySessionSummaryStore,
	type NativeTaskSessionProcessIdentity,
	TerminalSessionManager,
} from "../../src/terminal";
import { createTestTaskNativeWorkEvidence, createTestTaskSessionSummary } from "../utilities/task-session-factory";
import { createTempDir } from "../utilities/temp-dir";

const projectId = "project-1";
const taskId = "task-1";
const sessionId = "session-1";
const sessionInstanceId = "launch-1";
const timestamp = new Date(200).toISOString();

async function transcript(agentId: "claude" | "codex", profile: string, text: string) {
	const directory = join(profile, agentId === "claude" ? "projects" : "sessions");
	await mkdir(directory, { recursive: true });
	const path = join(directory, `${sessionId}.jsonl`);
	const records =
		agentId === "claude"
			? [
					{
						type: "assistant",
						sessionId,
						timestamp,
						uuid: "reply",
						parentUuid: null,
						message: { role: "assistant", content: [{ type: "text", text }] },
					},
				]
			: [
					{ type: "session_meta", payload: { id: sessionId, history_mode: "paginated", cli_version: "0.175.0" } },
					{
						type: "response_item",
						timestamp,
						payload: { type: "message", role: "assistant", content: [{ type: "output_text", text }] },
					},
				];
	await writeFile(path, `${records.map((record) => JSON.stringify(record)).join("\n")}\n`);
	return path;
}

it.each([
	["claude", "CLAUDE_CONFIG_DIR"],
	["codex", "CODEX_HOME"],
	["claude", "HOME"],
	["codex", "HOME"],
] as const)("uses the live %s relative %s for history and preview, not the runtime profile", async (agentId, key) => {
	const temp = createTempDir("conversation-launch-profile-");
	const launchPath = join(temp.path, "checkout");
	const runtimeProfile = join(temp.path, "runtime");
	const launchProfile = join(launchPath, "profile", key === "HOME" ? `.${agentId}` : "");
	const store = new InMemorySessionSummaryStore();
	const manager = new TerminalSessionManager(store);
	const active: NativeTaskSessionProcessIdentity = {
		agentId,
		pid: 42,
		sessionInstanceId,
		launchOperationId: null,
		binary: agentId,
		profileEnvironment: { [key]: "profile" },
	};
	const getProcessIdentity = vi.spyOn(manager, "getTaskSessionProcessIdentity").mockReturnValue(active);
	const summary = createTestTaskSessionSummary({
		taskId,
		agentId,
		pid: 42,
		sessionInstanceId,
		sessionLaunchPath: launchPath,
		resumeSessionId: sessionId,
		state: "running",
		nativeWorkEvidence: createTestTaskNativeWorkEvidence({
			provider: agentId,
			sessionInstanceId,
			providerSessionId: sessionId,
		}),
	});
	store.ensureEntry(taskId);
	store.update(taskId, summary);
	vi.stubEnv(agentId === "claude" ? "CLAUDE_CONFIG_DIR" : "CODEX_HOME", runtimeProfile);
	const { hints, conversationReads, mobileConversationReads } = createRuntimeConversationReaders({
		resolveTaskSessionSummary: async () => store.getSummary(taskId),
		getTerminalManagerForProject: () => manager,
	});
	const preview = createTaskProgressPreview({
		hints,
		isCurrentStore: (_, candidate) => candidate === store,
		getProcessIdentity: (_, task) => manager.getTaskSessionProcessIdentity(task),
		createCursor: (input) => createConversationProgressCursor({ ...input, limits: { deadlineMs: 5_000 } }),
		now: () => 100,
	});
	const request = { projectId, taskId };
	try {
		await transcript(agentId, runtimeProfile, "Runtime reply");
		const transcriptPath = await transcript(agentId, launchProfile, "Launch reply");
		hints.recordProviderHookHint({
			...request,
			expectedProviderSessionId: sessionId,
			metadata: { source: agentId, sessionId, sessionInstanceId, transcriptPath },
		});
		preview.observe({ ...request, previous: summary, store });
		await preview.refresh();
		expect(store.getSummary(taskId)?.progressMessage).toBe("Launch reply");
		for (const reader of [conversationReads, mobileConversationReads]) {
			const result = await reader.readRecent(request);
			expect(result.status).toBe("available");
			expect(result.entries.filter((entry) => entry.type === "message")).toMatchObject([{ text: "Launch reply" }]);
		}
		getProcessIdentity.mockReturnValue({ ...active, pid: 99 });
		for (const reader of [conversationReads, mobileConversationReads]) {
			expect(await reader.readRecent(request)).toMatchObject({ status: "unavailable", entries: [] });
		}
		getProcessIdentity.mockReturnValue(null);
		store.update(taskId, { pid: null, state: "awaiting_review", nativeWorkEvidence: null });
		const history = await conversationReads.readRecent(request);
		expect(history.status).toBe("available");
		expect(history.entries.filter((entry) => entry.type === "message")).toMatchObject([{ text: "Runtime reply" }]);
		expect(await mobileConversationReads.readRecent(request)).toMatchObject({ status: "unavailable", entries: [] });
	} finally {
		vi.unstubAllEnvs();
		await preview.close();
		manager.stopReconciliation();
		temp.cleanup();
	}
});
