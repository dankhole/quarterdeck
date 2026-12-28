import { describe, expect, it } from "vitest";

import {
	activityEntryTiming,
	didEnterTaskReviewReady,
	getTaskReviewCompletion,
	runtimeTaskSessionSummarySchema,
} from "../../../src/core";
import { hasMeaningfulSessionSummaryChange, InMemorySessionSummaryStore } from "../../../src/terminal";
import {
	createTestProviderHookEvent,
	createTestTaskNativeWorkEvidence,
	createTestTaskOutstandingInteraction,
	createTestTaskSessionSummary,
} from "../../utilities/task-session-factory";

describe("InMemorySessionSummaryStore interaction persistence", () => {
	it("returns only detached, current output inspection fields", () => {
		const store = new InMemorySessionSummaryStore();
		expect(store.getOutputInspectionSummary("task-1")).toBeNull();
		store.ensureEntry("task-1");
		const interaction = createTestTaskOutstandingInteraction({ provider: "codex", kind: "permission" });
		store.update("task-1", {
			agentId: "codex",
			sessionInstanceId: "process-1",
			pid: 123,
			state: "awaiting_review",
			reviewReason: "hook",
			outstandingInteraction: interaction,
		});
		const inspection = store.getOutputInspectionSummary("task-1");
		expect(inspection).toEqual({
			agentId: "codex",
			sessionInstanceId: "process-1",
			state: "awaiting_review",
			reviewReason: "hook",
			outstandingInteraction: interaction,
		});
		if (!inspection?.outstandingInteraction) throw new Error("Missing interaction");
		inspection.outstandingInteraction.status = "response_submitted";
		expect(store.getSummary("task-1")?.outstandingInteraction?.status).toBe("waiting");
		store.removeEntry("task-1");
		expect(store.getOutputInspectionSummary("task-1")).toBeNull();
	});

	it("projects only current-launch Pi worker counts without changing foreground lifecycle", () => {
		const store = new InMemorySessionSummaryStore();
		store.ensureEntry("task-1");
		store.update("task-1", {
			state: "running",
			latestHookActivity: {
				activityText: "Root is working",
				toolName: null,
				toolInputSummary: null,
				finalMessage: "Root answer",
				hookEventName: "AgentSettledBackgroundPending",
				notificationType: null,
				source: "pi",
			},
			agentId: "pi",
			pid: 123,
			sessionInstanceId: "process-1",
			resumeSessionId: "session-1",
			nativeWorkEvidence: createTestTaskNativeWorkEvidence({ provider: "pi" }),
		});
		const observe = (count: number, sessionInstanceId = "process-1", source = "pi") =>
			store.applySessionEvent("task-1", {
				type: "provider.hook",
				event: "activity",
				sessionEvidence: "live",
				occurredAt: Date.now(),
				metadata: {
					source,
					sessionInstanceId,
					sessionId: "session-1",
					hookEventName: "BackgroundSubagentCount",
					backgroundSubagentCount: count,
				},
			});
		observe(2);
		expect(store.getSummary("task-1")).toMatchObject({
			state: "running",
			backgroundSubagentCount: 2,
			latestHookActivity: {
				activityText: "Root is working",
				finalMessage: "Root answer",
				hookEventName: "AgentSettledBackgroundPending",
			},
		});
		observe(3, "old-process");
		observe(3, "process-1", "claude");
		expect(store.getSummary("task-1")?.backgroundSubagentCount).toBe(2);
		observe(0);
		expect(store.getSummary("task-1")).toMatchObject({ state: "running", backgroundSubagentCount: null });
		observe(2);
		store.applySessionEvent("task-1", {
			type: "provider.hook",
			event: "activity",
			sessionEvidence: "live",
			occurredAt: Date.now(),
			metadata: {
				source: "pi",
				sessionInstanceId: "process-1",
				sessionId: "replacement",
				hookEventName: "session_meta",
				backgroundSubagentCount: 0,
			},
		});
		expect(store.getSummary("task-1")?.backgroundSubagentCount).toBeNull();
		store.update("task-1", { state: "awaiting_review", nativeWorkEvidence: null });
		expect(store.getSummary("task-1")?.backgroundSubagentCount).toBeNull();
		observe(4);
		expect(store.getSummary("task-1")?.backgroundSubagentCount).toBeNull();
		store.update("task-1", {
			state: "running",
			nativeWorkEvidence: createTestTaskNativeWorkEvidence({ provider: "pi" }),
		});
		observe(1);
		store.update("task-1", { sessionInstanceId: "process-2", nativeWorkEvidence: null });
		expect(store.getSummary("task-1")?.backgroundSubagentCount).toBeNull();
		const hydrated = new InMemorySessionSummaryStore();
		hydrated.hydrateFromRecord({
			"task-1": createTestTaskSessionSummary({
				state: "running",
				agentId: "pi",
				pid: 123,
				sessionInstanceId: "process-1",
				backgroundSubagentCount: 2,
				nativeWorkEvidence: createTestTaskNativeWorkEvidence({ provider: "pi" }),
			}),
		});
		expect(hydrated.getSummary("task-1")?.backgroundSubagentCount).toBeNull();
	});
	it("normalizes contradictory direct writes instead of exposing false Running", () => {
		const store = new InMemorySessionSummaryStore();
		store.hydrateFromRecord({
			"task-1": createTestTaskSessionSummary({ taskId: "task-1" }),
		});

		const unproved = store.update("task-1", {
			state: "running",
			agentId: "codex",
			sessionInstanceId: "process-1",
			pid: 123,
		});
		expect(unproved).toMatchObject({ state: "awaiting_review", reviewReason: "unconfirmed" });

		const contradictory = store.update("task-1", {
			state: "running",
			nativeWorkEvidence: createTestTaskNativeWorkEvidence(),
			outstandingInteraction: createTestTaskOutstandingInteraction({
				provider: "codex",
				kind: "permission",
			}),
		});
		expect(contradictory).toMatchObject({
			state: "awaiting_review",
			reviewReason: "hook",
			nativeWorkEvidence: null,
			outstandingInteraction: { status: "waiting" },
		});
	});

	it.each(["codex", "pi"] as const)(
		"invalidates persisted %s foreground execution evidence during cold hydration",
		(agentId) => {
			const store = new InMemorySessionSummaryStore();
			store.hydrateFromRecord({
				"task-1": createTestTaskSessionSummary({
					taskId: "task-1",
					state: "running",
					agentId,
					sessionInstanceId: "process-1",
					pid: 123,
					nativeWorkEvidence: createTestTaskNativeWorkEvidence({ provider: agentId }),
				}),
			});

			expect(store.getSummary("task-1")).toMatchObject({
				state: "awaiting_review",
				reviewReason: "interrupted",
				pid: null,
				nativeWorkEvidence: null,
				startupRecoveryRequired: true,
			});
		},
	);

	it("migrates a legacy persisted permission wait into durable interaction state", () => {
		const store = new InMemorySessionSummaryStore();
		store.hydrateFromRecord({
			"task-1": createTestTaskSessionSummary({
				taskId: "task-1",
				state: "awaiting_review",
				reviewReason: "hook",
				agentId: "codex",
				sessionInstanceId: "process-1",
				resumeSessionId: "session-1",
				lastHookAt: 100,
				outstandingInteraction: null,
				latestHookActivity: {
					source: "codex",
					hookEventName: "PermissionRequest",
					notificationType: "permission.asked",
					activityText: "Waiting for approval",
				},
			}),
		});

		expect(store.getSummary("task-1")?.outstandingInteraction).toMatchObject({
			provider: "codex",
			kind: "permission",
			status: "waiting",
			openedAt: 100,
			sessionInstanceId: "process-1",
			providerSessionId: "session-1",
		});
	});

	it("does not migrate a global Claude notification into task interaction authority", () => {
		const store = new InMemorySessionSummaryStore();
		store.hydrateFromRecord({
			"task-1": createTestTaskSessionSummary({
				taskId: "task-1",
				state: "awaiting_review",
				reviewReason: "hook",
				agentId: "claude",
				outstandingInteraction: null,
				latestHookActivity: {
					source: "claude",
					hookEventName: "Notification",
					notificationType: "permission_prompt",
					activityText: "Waiting for approval",
				},
			}),
		});

		expect(store.getSummary("task-1")?.outstandingInteraction).toBeNull();
	});

	it("applies provider semantics and matching activity atomically while preserving an active wait from unrelated hooks", () => {
		const store = new InMemorySessionSummaryStore();
		store.hydrateFromRecord({
			"task-1": createTestTaskSessionSummary({
				taskId: "task-1",
				state: "running",
				agentId: "claude",
				sessionInstanceId: "process-1",
			}),
		});
		const emissions: string[] = [];
		store.onChange((summary) => {
			emissions.push(
				`${summary.state}:${summary.outstandingInteraction?.status ?? "none"}:${summary.latestHookActivity?.hookEventName ?? "none"}`,
			);
		});

		store.applySessionEvent("task-1", {
			type: "provider.hook",
			event: "to_review",
			sessionEvidence: "live",
			occurredAt: 100,
			correlatedToolUseId: "tool-1",
			metadata: {
				source: "claude",
				sessionInstanceId: "process-1",
				promptId: "prompt-1",
				hookEventName: "PermissionRequest",
				toolName: "Bash",
			},
		});
		expect(emissions).toEqual(["awaiting_review:waiting:PermissionRequest"]);

		store.applySessionEvent("task-1", {
			type: "provider.hook",
			event: "activity",
			sessionEvidence: "live",
			occurredAt: 110,
			metadata: {
				source: "claude",
				sessionInstanceId: "process-1",
				promptId: "prompt-1",
				hookEventName: "PreToolUse",
				toolName: "Read",
				toolUseId: "tool-2",
			},
		});

		const summary = store.getSummary("task-1");
		expect(summary?.outstandingInteraction).toMatchObject({ status: "waiting", toolUseId: "tool-1" });
		expect(summary?.latestHookActivity?.hookEventName).toBe("PermissionRequest");
		// Provider ordering is committed separately by TerminalSessionManager.
		// The semantic reducer therefore emits nothing for this unrelated hook.
		expect(emissions).toHaveLength(1);
	});

	it("records anonymous legacy Stops once per foreground activation with the review transition", () => {
		const store = new InMemorySessionSummaryStore();
		store.ensureEntry("task-1");
		store.update("task-1", {
			agentId: "claude",
			pid: 123,
			sessionInstanceId: "process-1",
			state: "awaiting_review",
			reviewReason: "hook",
		});
		const start = createTestProviderHookEvent("to_in_progress", { hookEventName: "UserPromptSubmit" });
		const stop = createTestProviderHookEvent("to_review");
		store.applySessionEvent("task-1", stop);
		expect(store.getSummary("task-1")?.foregroundCompletion).toBeUndefined();
		const completions: (string | undefined)[] = [];
		store.onChange((summary) => {
			if (summary.reviewReason === "hook") completions.push(summary.foregroundCompletion?.id);
		});
		store.applySessionEvent("task-1", start);
		const first = store.applySessionEvent("task-1", stop)?.summary.foregroundCompletion;
		if (!first) throw new Error("Expected a completion");
		const id = first.id;
		first.id = "mutated snapshot";
		store.applySessionEvent("task-1", stop);
		expect(store.getSummary("task-1")?.foregroundCompletion?.id).toBe(id);
		store.applySessionEvent("task-1", start);
		const second = store.applySessionEvent("task-1", stop)?.summary.foregroundCompletion;
		expect(second).toBeDefined();
		expect(second?.id).not.toBe(id);
		expect(completions).toEqual([id, second?.id]);
	});

	it("unlinks a replayed exit completion when later work from that same launch arrives", () => {
		const store = new InMemorySessionSummaryStore();
		const exited = createTestTaskSessionSummary({
			agentId: "claude",
			state: "awaiting_review",
			reviewReason: "exit",
			exitCode: 0,
			sessionInstanceId: "process-1",
			foregroundCompletion: { id: "earlier", completedAt: 1, exitSessionInstanceId: "process-1" },
		});
		store.hydrateFromRecord({ [exited.taskId]: exited });
		expect(getTaskReviewCompletion(exited)?.id).toBe("earlier");
		expect(getTaskReviewCompletion({ ...exited, sessionInstanceId: "replacement" })).toBeUndefined();
		expect(getTaskReviewCompletion({ ...exited, exitCode: 1 })).toBeUndefined();
		store.applySessionEvent(
			exited.taskId,
			createTestProviderHookEvent("to_in_progress", {
				sessionEvidence: "exited_replay",
				hookEventName: "UserPromptSubmit",
			}),
		);
		const later = store.ensureEntry(exited.taskId);
		expect(later).toMatchObject({ state: "awaiting_review", reviewReason: "exit", pid: null });
		expect(getTaskReviewCompletion(later)).toBeUndefined();
	});

	it("does not reuse a Seen native review for a structured turn or duplicate a structured completion", () => {
		const store = new InMemorySessionSummaryStore();
		const taskId = "task-1";
		store.ensureEntry(taskId);
		store.update(taskId, {
			agentId: "claude",
			state: "awaiting_review",
			reviewReason: "hook",
			foregroundCompletion: { id: "native", completedAt: 1 },
			completedResponses: [{ text: "Done", sessionIndex: 0, capturedAt: 1 }],
		});
		const owner = { pid: 456, sessionInstanceId: "structured-owner" };
		store.applySessionEvent(taskId, { type: "structured.owner_activated", ...owner });
		let previous = store.ensureEntry(taskId);
		expect(getTaskReviewCompletion(previous)?.id).toBe("native");
		for (let index = 0; index < 2; index++) {
			store.applySessionEvent(taskId, { type: "structured.turn_started", ...owner });
			store.applySessionEvent(taskId, { type: "structured.turn_completed" });
			const completed = runtimeTaskSessionSummarySchema.parse(store.getSummary(taskId));
			expect(getTaskReviewCompletion(completed)).toBeDefined();
			expect(completed.completedResponses).toEqual(previous.completedResponses);
			expect(didEnterTaskReviewReady(previous, completed)).toBe(true);
			expect(activityEntryTiming("review", completed, 0).reviewMarker).not.toBe(
				activityEntryTiming("review", previous, 0).reviewMarker,
			);
			store.hydrateFromRecord({ [taskId]: completed });
			store.applySessionEvent(taskId, { type: "structured.turn_completed" });
			expect(store.getSummary(taskId)?.foregroundCompletion).toEqual(completed.foregroundCompletion);
			previous = completed;
		}
	});

	it("persists provider occurrence order separately from the local hook activity clock", () => {
		const store = new InMemorySessionSummaryStore();
		store.hydrateFromRecord({
			"task-1": createTestTaskSessionSummary({
				taskId: "task-1",
				state: "running",
				agentId: "codex",
				sessionInstanceId: "process-1",
			}),
		});

		store.applySessionEvent("task-1", {
			type: "provider.hook",
			event: "activity",
			sessionEvidence: "live",
			occurredAt: 100,
			deliveryId: "00000000-0000-4000-8000-000000000001",
			metadata: {
				source: "codex",
				sessionInstanceId: "process-1",
				hookEventName: "PreToolUse",
				turnId: "turn-1",
				toolName: "Read",
			},
		});
		store.recordProviderHookReceipt("task-1", {
			event: "activity",
			deliveryId: "00000000-0000-4000-8000-000000000001",
			occurredAt: 100,
			source: "codex",
			sessionInstanceId: "process-1",
			hookEventName: "PreToolUse",
			notificationType: null,
			turnId: "turn-1",
			promptId: null,
			toolUseId: null,
			elicitationId: null,
			toolName: "Read",
		});

		const summary = store.getSummary("task-1");
		expect(summary?.lastProviderHookOccurredAt).toBe(100);
		expect(summary?.recentProviderHookDeliveryIds).toEqual(["00000000-0000-4000-8000-000000000001"]);
		expect(summary?.recentProviderHookOrderObservations).toHaveLength(1);
		expect(summary?.lastHookAt).toEqual(expect.any(Number));
		expect(summary?.lastHookAt).not.toBe(100);
	});

	it("compacts completed tool receipts on record and legacy receipts on hydrate", () => {
		const receipt = (index: number, hookEventName: string, event: "activity" | "to_review" = "activity") => ({
			event,
			deliveryId: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
			occurredAt: index * 100,
			source: "claude" as const,
			sessionInstanceId: "process-1",
			hookEventName,
			notificationType: null,
			turnId: null,
			promptId: "prompt-1",
			toolUseId: hookEventName === "Stop" ? null : `tool-${Math.ceil(index / 2)}`,
			elicitationId: null,
			toolName: hookEventName === "Stop" ? null : "Bash",
		});
		const toolReceipts = Array.from({ length: 300 }, (_, index) =>
			receipt(index + 1, index % 2 === 0 ? "PreToolUse" : "PostToolUse"),
		);
		const store = new InMemorySessionSummaryStore();
		store.hydrateFromRecord({
			"task-1": createTestTaskSessionSummary({
				taskId: "task-1",
				state: "running",
				agentId: "claude",
				sessionInstanceId: "process-1",
				recentProviderHookOrderObservations: toolReceipts,
			}),
			"task-2": createTestTaskSessionSummary({
				taskId: "task-2",
				state: "awaiting_review",
				agentId: "claude",
				sessionInstanceId: "process-1",
				recentProviderHookOrderObservations: [...toolReceipts, receipt(301, "Stop", "to_review")],
			}),
		});

		expect(store.getSummary("task-1")?.recentProviderHookOrderObservations).toEqual(toolReceipts);
		const retainedTools = toolReceipts.filter((entry) => entry.hookEventName === "PostToolUse");
		expect(store.getSummary("task-2")?.recentProviderHookOrderObservations).toEqual([
			...retainedTools,
			receipt(301, "Stop", "to_review"),
		]);

		// Claude can omit prompt identity on a later tool hook. Retain one
		// content-free receipt per tool, including after a prompt-less Stop.
		store.recordProviderHookReceipt("task-1", { ...receipt(301, "Stop", "to_review"), promptId: null });
		expect(store.getSummary("task-1")?.recentProviderHookOrderObservations.map((entry) => entry.deliveryId)).toEqual([
			...retainedTools.map((entry) => entry.deliveryId),
			receipt(301, "Stop").deliveryId,
		]);
	});

	it("returns deep snapshots so callers cannot mutate persisted interaction identity", () => {
		const store = new InMemorySessionSummaryStore();
		store.hydrateFromRecord({
			"task-1": createTestTaskSessionSummary({
				taskId: "task-1",
				state: "awaiting_review",
				reviewReason: "hook",
				outstandingInteraction: {
					provider: "codex",
					kind: "permission",
					status: "waiting",
					requestEventName: "PermissionRequest",
					openedAt: 1,
					updatedAt: 1,
					responseSubmittedAt: null,
					responseKind: null,
					sessionInstanceId: "process-1",
					providerSessionId: "session-1",
					turnId: "turn-1",
					promptId: null,
					toolUseId: "tool-1",
					elicitationId: null,
					providerAgentId: null,
					toolName: "Bash",
				},
			}),
		});

		const snapshot = store.getSummary("task-1");
		if (!snapshot?.outstandingInteraction) throw new Error("Expected interaction snapshot.");
		snapshot.outstandingInteraction.status = "resolution_unknown";
		snapshot.recentProviderHookDeliveryIds.push("00000000-0000-4000-8000-000000000099");
		snapshot.recentProviderHookOrderObservations.push({
			event: "activity",
			deliveryId: "00000000-0000-4000-8000-000000000098",
			occurredAt: 2,
			source: "codex",
			sessionInstanceId: "process-1",
			hookEventName: "PostToolUse",
			notificationType: null,
			turnId: "turn-1",
			promptId: null,
			toolUseId: null,
			elicitationId: null,
			toolName: "Bash",
		});

		expect(store.getSummary("task-1")?.outstandingInteraction?.status).toBe("waiting");
		expect(store.getSummary("task-1")?.recentProviderHookDeliveryIds).toEqual([]);
		expect(store.getSummary("task-1")?.recentProviderHookOrderObservations).toEqual([]);
	});
});

describe("hasMeaningfulSessionSummaryChange", () => {
	const evidence = {
		provider: "claude" as const,
		sessionInstanceId: "process-1",
		providerSessionId: "session-1",
		turnId: null,
		promptId: "prompt-1",
		hookEventName: "PreToolUse",
		confirmedAt: 100,
	};
	const base = createTestTaskSessionSummary({
		taskId: "task-1",
		state: "running",
		agentId: "claude",
		sessionInstanceId: "process-1",
		nativeWorkEvidence: evidence,
	});

	it("ignores hook bookkeeping and native evidence refreshes", () => {
		expect(
			hasMeaningfulSessionSummaryChange(base, {
				...base,
				updatedAt: base.updatedAt + 1,
				lastHookAt: 200,
				lastProviderHookOccurredAt: 200,
				recentProviderHookDeliveryIds: ["00000000-0000-4000-8000-000000000001"],
				latestHookActivity: createTestTaskSessionSummary({ taskId: "x" }).latestHookActivity,
				progressMessage: "working",
				nativeWorkEvidence: { ...evidence, hookEventName: "PostToolUse", confirmedAt: 200 },
			}),
		).toBe(false);
	});

	it("treats lifecycle, interaction, identity, and response changes as meaningful", () => {
		expect(hasMeaningfulSessionSummaryChange(base, { ...base, state: "awaiting_review" })).toBe(true);
		expect(hasMeaningfulSessionSummaryChange(base, { ...base, resumeSessionId: "session-2" })).toBe(true);
		expect(
			hasMeaningfulSessionSummaryChange(base, {
				...base,
				nativeWorkEvidence: { ...evidence, promptId: "prompt-2" },
			}),
		).toBe(true);
		expect(
			hasMeaningfulSessionSummaryChange(base, {
				...base,
				completedResponses: [{ text: "done", capturedAt: 1, sessionIndex: 0 }],
			}),
		).toBe(true);
		expect(
			hasMeaningfulSessionSummaryChange(base, {
				...base,
				outstandingInteraction: createTestTaskOutstandingInteraction(),
			}),
		).toBe(true);
	});
});
