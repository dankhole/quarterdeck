import { describe, expect, it } from "vitest";

import type { RuntimeTaskSessionSummary } from "../../../src/core";
import { LEGACY_STARTUP_SEMANTIC_STATE_WARNING } from "../../../src/terminal/session-startup-recovery-policy";
import { reduceSessionTransition } from "../../../src/terminal/session-state-machine";
import {
	createTestProviderHookEvent,
	createTestTaskHookActivity,
	createTestTaskOutstandingInteraction,
	createTestTaskSessionSummary,
} from "../../utilities/task-session-factory";

function createSummary(overrides: Partial<RuntimeTaskSessionSummary> = {}): RuntimeTaskSessionSummary {
	return createTestTaskSessionSummary({
		state: "running",
		agentId: "claude",
		sessionLaunchPath: "/tmp/worktree",
		pid: 1234,
		startedAt: Date.now(),
		updatedAt: Date.now(),
		lastOutputAt: Date.now(),
		...overrides,
	});
}

describe("reduceSessionTransition", () => {
	describe.each(["codex", "pi"] as const)("native %s Interrupt", (provider) => {
		const interrupt = createTestProviderHookEvent("to_review", {
			source: provider,
			hookEventName: "Interrupt",
			occurredAt: 200,
			metadata: { sessionId: "session-1", turnId: "turn-1" },
		});

		it.each(["live", "startup_replay", "exited_replay"] as const)(
			"retires an unresolved permission with %s evidence",
			(sessionEvidence) => {
				for (const status of ["waiting", "response_submitted", "resolution_unknown"] as const) {
					const summary = createSummary({
						agentId: provider,
						state: "awaiting_review",
						reviewReason: "hook",
						outstandingInteraction: createTestTaskOutstandingInteraction({
							provider,
							kind: "permission",
							status,
							turnId: "turn-1",
							updatedAt: 100,
						}),
					});
					const result = reduceSessionTransition(summary, { ...interrupt, sessionEvidence });
					expect(result).toMatchObject({
						changed: true,
						hookMetadataMode: "identity_only",
						hookOrderingMode: "advance",
						patch: {
							state: "awaiting_review",
							reviewReason: "interrupted",
							outstandingInteraction: null,
							nativeWorkEvidence: null,
							latestHookActivity: null,
						},
					});
					if (sessionEvidence !== "live") {
						expect(result.patch).toMatchObject({ pid: null, startupRecoveryRequired: false });
					}
				}
			},
		);

		it.each([
			["startup_replay", true, true],
			["startup_replay", false, false],
			["exited_replay", true, false],
		] as const)(
			"%s with handoff %s leaves recovery %s without resuming the turn",
			(sessionEvidence, required, expected) => {
				const summary = createSummary({
					agentId: provider,
					state: "awaiting_review",
					reviewReason: "interrupted",
					pid: null,
					resumeSessionId: "session-1",
					startupRecoveryRequired: required,
				});
				const result = reduceSessionTransition(summary, { ...interrupt, sessionEvidence });
				expect(result.patch).toMatchObject({
					state: "awaiting_review",
					reviewReason: "interrupted",
					pid: null,
					nativeWorkEvidence: null,
					startupRecoveryRequired: expected,
				});
			},
		);

		it("ends Running without requiring an outstanding interaction", () => {
			const result = reduceSessionTransition(createSummary({ agentId: provider }), interrupt);
			expect(result.patch).toMatchObject({
				state: "awaiting_review",
				reviewReason: "interrupted",
				nativeWorkEvidence: null,
			});
		});

		it.each([
			{ turnId: null },
			{ sessionId: null },
			{ sessionId: "side-session" },
			{ providerAgentId: "child" },
			{ source: "claude" },
		])("rejects malformed or non-foreground interruption %j", (metadata) => {
			const result = reduceSessionTransition(createSummary({ agentId: provider, resumeSessionId: "session-1" }), {
				...interrupt,
				metadata: { ...interrupt.metadata, ...metadata },
			});
			expect(result).toMatchObject({ changed: false, hookMetadataMode: "preserve" });
		});

		it("preserves a newer or background interaction and rejects unconfirmed evidence", () => {
			for (const interaction of [
				createTestTaskOutstandingInteraction({ provider, openedAt: 201, updatedAt: 201 }),
				createTestTaskOutstandingInteraction({ provider, providerAgentId: "child" }),
				createTestTaskOutstandingInteraction({ provider: "claude" }),
			]) {
				expect(
					reduceSessionTransition(
						createSummary({ agentId: provider, outstandingInteraction: interaction }),
						interrupt,
					).changed,
				).toBe(false);
			}
			expect(
				reduceSessionTransition(createSummary({ agentId: provider }), {
					...interrupt,
					sessionEvidence: "unconfirmed",
				}).changed,
			).toBe(false);
		});
	});

	describe("agent.permission-prompt", () => {
		it("projects a visible Codex approval into an actionable review wait", () => {
			const summary = createSummary({ agentId: "codex" });

			const result = reduceSessionTransition(summary, { type: "agent.permission-prompt" });

			expect(result.changed).toBe(true);
			expect(result.patch).toMatchObject({
				state: "awaiting_review",
				reviewReason: "hook",
				latestHookActivity: {
					activityText: "Waiting for approval",
					hookEventName: "RenderedApprovalOverlay",
					notificationType: "permission.asked",
					source: "codex",
				},
			});
			expect(result.clearAttentionBuffer).toBe(true);
		});

		it("opens a later rendered approval after the prior response was submitted", () => {
			const summary = createSummary({
				agentId: "codex",
				state: "awaiting_review",
				reviewReason: "hook",
				outstandingInteraction: {
					provider: "codex",
					kind: "permission",
					status: "response_submitted",
					requestEventName: "RenderedApprovalOverlay",
					openedAt: 100,
					updatedAt: 110,
					responseSubmittedAt: 110,
					responseKind: "cancel",
					sessionInstanceId: "process-1",
					providerSessionId: null,
					turnId: null,
					promptId: null,
					toolUseId: null,
					elicitationId: null,
					providerAgentId: null,
					toolName: null,
				},
			});

			const result = reduceSessionTransition(summary, {
				type: "agent.permission-prompt",
				occurredAt: 120,
			});

			expect(result.patch.outstandingInteraction).toMatchObject({
				status: "waiting",
				openedAt: 120,
				responseSubmittedAt: null,
			});
		});

		it("does not infer approval state for another agent", () => {
			const result = reduceSessionTransition(createSummary({ agentId: "claude" }), {
				type: "agent.permission-prompt",
			});

			expect(result).toEqual({ changed: false, patch: {}, clearAttentionBuffer: false });
		});
	});

	describe("reconciliation.launch_path_missing", () => {
		it("moves an active session to error review without claiming the process exited", () => {
			const summary = createSummary({
				state: "running",
				pid: 1234,
				latestHookActivity: {
					activityText: "Working",
					toolName: null,
					toolInputSummary: null,
					finalMessage: null,
					hookEventName: "PreToolUse",
					notificationType: null,
					source: "codex",
				},
			});

			const result = reduceSessionTransition(summary, {
				type: "reconciliation.launch_path_missing",
				warningMessage: "Launch folder missing.",
			});

			expect(result.patch).toMatchObject({
				state: "awaiting_review",
				reviewReason: "error",
				latestHookActivity: null,
				outstandingInteraction: null,
				warningMessage: "Launch folder missing.",
			});
			expect(result.patch).not.toHaveProperty("pid");
		});
	});

	describe("provider.hook to_review", () => {
		it("lets new hook evidence classify a semantically uncertain legacy recovery", () => {
			const summary = createSummary({
				state: "awaiting_review",
				reviewReason: "interrupted",
				startupRecoverySemanticStateUncertain: true,
				warningMessage: LEGACY_STARTUP_SEMANTIC_STATE_WARNING,
			});
			const result = reduceSessionTransition(summary, createTestProviderHookEvent("to_review"));

			expect(result.patch).toMatchObject({
				state: "awaiting_review",
				reviewReason: "hook",
				startupRecoverySemanticStateUncertain: false,
				warningMessage: null,
			});
		});

		it("transitions from running to awaiting_review with reason 'hook'", () => {
			const summary = createSummary({ state: "running" });
			const result = reduceSessionTransition(summary, createTestProviderHookEvent("to_review"));

			expect(result.changed).toBe(true);
			expect(result.patch).toMatchObject({
				state: "awaiting_review",
				reviewReason: "hook",
				outstandingInteraction: null,
			});
			expect(result.clearAttentionBuffer).toBe(true);
		});

		it("derives attention from a real Claude question event", () => {
			const summary = createSummary({ state: "running" });
			const result = reduceSessionTransition(
				summary,
				createTestProviderHookEvent("to_review", {
					hookEventName: "PreToolUse",
					metadata: { toolName: "AskUserQuestion", toolUseId: "tool-1", promptId: "prompt-1" },
				}),
			);

			expect(result.changed).toBe(true);
			expect(result.patch).toMatchObject({
				state: "awaiting_review",
				reviewReason: "attention",
				outstandingInteraction: { kind: "question", status: "waiting", toolUseId: "tool-1" },
			});
			expect(result.clearAttentionBuffer).toBe(true);
		});

		it.each([
			{ sessionEvidence: "startup_replay", handoff: true, retain: true },
			{ sessionEvidence: "startup_replay", handoff: false, retain: false },
			{ sessionEvidence: "exited_replay", handoff: true, retain: false },
		] as const)("retains only existing Pi StopFailure handoffs: %j", ({ sessionEvidence, handoff, retain }) => {
			for (const waiting of [false, true]) {
				const summary = createSummary({
					agentId: "pi",
					state: "awaiting_review",
					reviewReason: waiting ? "attention" : "interrupted",
					pid: null,
					startupRecoveryRequired: handoff,
					outstandingInteraction: waiting
						? createTestTaskOutstandingInteraction({ provider: "pi", turnId: "turn-1" })
						: null,
				});
				const event = createTestProviderHookEvent("to_review", {
					source: "pi",
					hookEventName: "StopFailure",
					occurredAt: 100,
					metadata: { sessionId: "session-1", turnId: "turn-1" },
					sessionEvidence,
				});
				expect(reduceSessionTransition(summary, event).patch).toMatchObject({
					reviewReason: "error",
					outstandingInteraction: null,
					pid: null,
					startupRecoveryRequired: retain,
				});
			}
		});

		it("derives error from a real Claude StopFailure event", () => {
			const summary = createSummary({ state: "running" });
			const result = reduceSessionTransition(
				summary,
				createTestProviderHookEvent("to_review", { hookEventName: "StopFailure" }),
			);

			expect(result.changed).toBe(true);
			expect(result.patch).toMatchObject({ state: "awaiting_review", reviewReason: "error" });
			expect(result.clearAttentionBuffer).toBe(true);
		});

		it("no-op from awaiting_review", () => {
			const summary = createSummary({ state: "awaiting_review", reviewReason: "hook" });
			const result = reduceSessionTransition(summary, createTestProviderHookEvent("to_review"));

			expect(result.changed).toBe(false);
			expect(result.patch).toEqual({});
			expect(result.clearAttentionBuffer).toBe(false);
		});

		it("lets a confirmed current completion replace an interrupted review", () => {
			const summary = createSummary({ state: "awaiting_review", reviewReason: "interrupted" });
			const unconfirmed = reduceSessionTransition(
				summary,
				createTestProviderHookEvent("to_review", { sessionEvidence: "unconfirmed" }),
			);
			const confirmed = reduceSessionTransition(summary, createTestProviderHookEvent("to_review"));

			expect(unconfirmed.changed).toBe(false);
			expect(confirmed).toMatchObject({
				changed: true,
				patch: { state: "awaiting_review", reviewReason: "hook" },
			});
		});

		it("no-op from idle", () => {
			const summary = createSummary({ state: "idle", pid: null });
			const result = reduceSessionTransition(summary, createTestProviderHookEvent("to_review"));

			expect(result.changed).toBe(false);
			expect(result.patch).toEqual({});
			expect(result.clearAttentionBuffer).toBe(false);
		});

		it("does not complete Interrupted without current live-session evidence", () => {
			const summary = createSummary({ state: "awaiting_review", reviewReason: "interrupted", pid: null });
			const result = reduceSessionTransition(
				summary,
				createTestProviderHookEvent("to_review", { sessionEvidence: "unconfirmed" }),
			);

			expect(result.changed).toBe(false);
			expect(result.patch).toEqual({});
			expect(result.clearAttentionBuffer).toBe(false);
		});

		it("no-op from error Review", () => {
			const summary = createSummary({ state: "awaiting_review", reviewReason: "error", pid: null });
			const result = reduceSessionTransition(summary, createTestProviderHookEvent("to_review"));

			expect(result.changed).toBe(false);
			expect(result.patch).toEqual({});
			expect(result.clearAttentionBuffer).toBe(false);
		});
	});

	describe("provider.hook to_in_progress", () => {
		it.each([
			["codex", "UserPromptSubmit", { turnId: "turn-1" }],
			["claude", "UserPromptSubmit", { promptId: "prompt-1" }],
			["pi", "AgentStart", { turnId: "run-1" }],
		] as const)("uses the initial %s %s hook to enter Running", (source, hookEventName, metadata) => {
			const summary = createSummary({
				agentId: source,
				state: "awaiting_review",
				reviewReason: "unconfirmed",
			});
			const result = reduceSessionTransition(
				summary,
				createTestProviderHookEvent("to_in_progress", {
					source,
					hookEventName,
					metadata,
				}),
			);

			expect(result).toMatchObject({
				changed: true,
				patch: {
					state: "running",
					reviewReason: null,
					nativeWorkEvidence: {
						provider: source,
						sessionInstanceId: "process-1",
						hookEventName,
					},
				},
			});
			expect(result.patch.nativeWorkEvidence).toMatchObject(metadata);
		});

		it.each(["running", "awaiting_review"] as const)(
			"does not treat legacy Pi Input hooks as work from %s",
			(state) => {
				const summary = createSummary({
					agentId: "pi",
					state,
					reviewReason: state === "running" ? null : "unconfirmed",
				});
				const result = reduceSessionTransition(
					summary,
					createTestProviderHookEvent("to_in_progress", {
						source: "pi",
						hookEventName: "Input",
					}),
				);
				expect(result).toMatchObject({ changed: false, patch: {}, hookMetadataMode: "identity_only" });
			},
		);

		it("lets new running evidence classify a semantically uncertain legacy recovery", () => {
			const summary = createSummary({
				state: "awaiting_review",
				reviewReason: "interrupted",
				startupRecoverySemanticStateUncertain: true,
				warningMessage: LEGACY_STARTUP_SEMANTIC_STATE_WARNING,
			});
			const result = reduceSessionTransition(summary, createTestProviderHookEvent("to_in_progress"));

			expect(result.patch).toMatchObject({
				state: "running",
				reviewReason: null,
				startupRecoverySemanticStateUncertain: false,
				warningMessage: null,
			});
		});

		it("transitions from awaiting_review (reason 'hook') to running", () => {
			const summary = createSummary({ state: "awaiting_review", reviewReason: "hook" });
			const result = reduceSessionTransition(summary, createTestProviderHookEvent("to_in_progress"));

			expect(result.changed).toBe(true);
			expect(result.patch).toMatchObject({
				state: "running",
				reviewReason: null,
				outstandingInteraction: null,
				stalledSince: null,
			});
			expect(result.clearAttentionBuffer).toBe(true);
		});

		it("transitions from awaiting_review (reason 'attention') to running", () => {
			const summary = createSummary({ state: "awaiting_review", reviewReason: "attention" });
			const result = reduceSessionTransition(summary, createTestProviderHookEvent("to_in_progress"));

			expect(result.changed).toBe(true);
			expect(result.patch).toMatchObject({
				state: "running",
				reviewReason: null,
				outstandingInteraction: null,
				stalledSince: null,
			});
			expect(result.clearAttentionBuffer).toBe(true);
		});

		it("transitions from awaiting_review (reason 'error') to running", () => {
			const summary = createSummary({ state: "awaiting_review", reviewReason: "error" });
			const result = reduceSessionTransition(summary, createTestProviderHookEvent("to_in_progress"));

			expect(result.changed).toBe(true);
			expect(result.patch).toMatchObject({
				state: "running",
				reviewReason: null,
				outstandingInteraction: null,
				stalledSince: null,
			});
			expect(result.clearAttentionBuffer).toBe(true);
		});

		it("transitions from awaiting_review (reason 'exit') to running", () => {
			const summary = createSummary({ state: "awaiting_review", reviewReason: "exit" });
			const result = reduceSessionTransition(summary, createTestProviderHookEvent("to_in_progress"));

			expect(result.changed).toBe(true);
			expect(result.patch).toMatchObject({
				state: "running",
				reviewReason: null,
				outstandingInteraction: null,
				stalledSince: null,
			});
			expect(result.clearAttentionBuffer).toBe(true);
		});

		it("refreshes current foreground execution evidence while already running", () => {
			const summary = createSummary({ state: "running" });
			const result = reduceSessionTransition(summary, createTestProviderHookEvent("to_in_progress"));

			expect(result.changed).toBe(true);
			expect(result.patch.nativeWorkEvidence).toMatchObject({
				provider: "claude",
				sessionInstanceId: "process-1",
			});
			expect(result.clearAttentionBuffer).toBe(false);
		});

		it("requires current live-session evidence for an interrupted review", () => {
			const summary = createSummary({ state: "awaiting_review", reviewReason: "interrupted" });
			const unconfirmed = reduceSessionTransition(
				summary,
				createTestProviderHookEvent("to_in_progress", { sessionEvidence: "unconfirmed" }),
			);
			const confirmed = reduceSessionTransition(summary, createTestProviderHookEvent("to_in_progress"));

			expect(unconfirmed.changed).toBe(false);
			expect(unconfirmed.patch).toEqual({});
			expect(confirmed.changed).toBe(true);
			expect(confirmed.patch).toMatchObject({ state: "running", reviewReason: null });
		});
	});

	describe("interrupt.recovery", () => {
		it("transitions from running to an interrupted review without fabricating attention", () => {
			const summary = createSummary({ state: "running" });
			const result = reduceSessionTransition(summary, { type: "interrupt.recovery" });

			expect(result.changed).toBe(true);
			expect(result.patch).toEqual({
				state: "awaiting_review",
				reviewReason: "interrupted",
				latestHookActivity: null,
				outstandingInteraction: null,
				nativeWorkEvidence: null,
				stalledSince: null,
			});
			expect(result.clearAttentionBuffer).toBe(true);
		});

		it("no-op from awaiting_review", () => {
			const summary = createSummary({ state: "awaiting_review", reviewReason: "hook" });
			const result = reduceSessionTransition(summary, { type: "interrupt.recovery" });

			expect(result.changed).toBe(false);
			expect(result.patch).toEqual({});
			expect(result.clearAttentionBuffer).toBe(false);
		});

		it("no-op from idle", () => {
			const summary = createSummary({ state: "idle", pid: null });
			const result = reduceSessionTransition(summary, { type: "interrupt.recovery" });

			expect(result.changed).toBe(false);
			expect(result.patch).toEqual({});
			expect(result.clearAttentionBuffer).toBe(false);
		});
	});

	describe("agent.rendered-turn-interrupted", () => {
		it("conservatively moves Running to interrupted Review", () => {
			const summary = createSummary({ state: "running", agentId: "codex", reviewReason: null });
			const result = reduceSessionTransition(summary, {
				type: "agent.rendered-turn-interrupted",
				provider: "codex",
			});

			expect(result).toMatchObject({
				changed: true,
				patch: {
					state: "awaiting_review",
					reviewReason: "interrupted",
					outstandingInteraction: null,
				},
			});
		});

		it.each(["waiting", "response_submitted"] as const)(
			"retires a current Codex permission in %s into interrupted Review",
			(status) => {
				const summary = createSummary({
					state: "awaiting_review",
					agentId: "codex",
					reviewReason: "hook",
					latestHookActivity: createTestTaskHookActivity({
						hookEventName: "PermissionRequest",
						notificationType: "permission.asked",
						source: "codex",
					}),
					outstandingInteraction: createTestTaskOutstandingInteraction({
						provider: "codex",
						kind: "permission",
						status,
						providerAgentId: null,
						responseSubmittedAt: status === "response_submitted" ? 2 : null,
						responseKind: status === "response_submitted" ? "cancel" : null,
					}),
				});

				expect(
					reduceSessionTransition(summary, { type: "agent.rendered-turn-interrupted", provider: "codex" }),
				).toMatchObject({
					changed: true,
					patch: {
						state: "awaiting_review",
						reviewReason: "interrupted",
						latestHookActivity: null,
						outstandingInteraction: null,
						nativeWorkEvidence: null,
						stalledSince: null,
					},
					clearAttentionBuffer: true,
				});
			},
		);

		it("cannot rewrite ordinary Review", () => {
			const summary = createSummary({ state: "awaiting_review", reviewReason: "hook" });
			expect(
				reduceSessionTransition(summary, { type: "agent.rendered-turn-interrupted", provider: "codex" }).changed,
			).toBe(false);
		});

		it("cannot retire another provider's interaction", () => {
			const summary = createSummary({
				state: "awaiting_review",
				reviewReason: "hook",
				outstandingInteraction: createTestTaskOutstandingInteraction(),
			});
			expect(
				reduceSessionTransition(summary, { type: "agent.rendered-turn-interrupted", provider: "codex" }).changed,
			).toBe(false);
		});

		it("cannot rewrite another provider's Running session", () => {
			const summary = createSummary({ state: "running", agentId: "claude" });
			expect(
				reduceSessionTransition(summary, { type: "agent.rendered-turn-interrupted", provider: "codex" }).changed,
			).toBe(false);
			const codexSummary = createSummary({ state: "running", agentId: "codex" });
			expect(
				reduceSessionTransition(codexSummary, { type: "agent.rendered-turn-interrupted", provider: "claude" })
					.changed,
			).toBe(false);
		});

		it("moves a Running Claude turn to interrupted Review", () => {
			const summary = createSummary({ state: "running", agentId: "claude", reviewReason: null });
			expect(
				reduceSessionTransition(summary, { type: "agent.rendered-turn-interrupted", provider: "claude" }),
			).toMatchObject({
				changed: true,
				patch: {
					state: "awaiting_review",
					reviewReason: "interrupted",
					latestHookActivity: null,
					outstandingInteraction: null,
					nativeWorkEvidence: null,
					stalledSince: null,
				},
				clearAttentionBuffer: true,
			});
		});

		it.each(["waiting", "response_submitted"] as const)(
			"retires a current foreground Claude permission in %s",
			(status) => {
				const summary = createSummary({
					state: "awaiting_review",
					agentId: "claude",
					reviewReason: "hook",
					outstandingInteraction: createTestTaskOutstandingInteraction({ kind: "permission", status }),
				});
				expect(
					reduceSessionTransition(summary, { type: "agent.rendered-turn-interrupted", provider: "claude" }),
				).toMatchObject({
					changed: true,
					patch: { state: "awaiting_review", reviewReason: "interrupted", outstandingInteraction: null },
				});
			},
		);

		it("cannot retire a Claude subagent permission", () => {
			const summary = createSummary({
				state: "awaiting_review",
				agentId: "claude",
				reviewReason: "hook",
				outstandingInteraction: createTestTaskOutstandingInteraction({
					kind: "permission",
					providerAgentId: "agent-1",
				}),
			});
			expect(
				reduceSessionTransition(summary, { type: "agent.rendered-turn-interrupted", provider: "claude" }).changed,
			).toBe(false);
		});

		it("cannot retire a Claude wait or rewrite Claude Review", () => {
			const waiting = createSummary({
				state: "awaiting_review",
				agentId: "claude",
				reviewReason: "hook",
				outstandingInteraction: createTestTaskOutstandingInteraction(),
			});
			expect(
				reduceSessionTransition(waiting, { type: "agent.rendered-turn-interrupted", provider: "claude" }).changed,
			).toBe(false);
			const review = createSummary({ state: "awaiting_review", agentId: "claude", reviewReason: "hook" });
			expect(
				reduceSessionTransition(review, { type: "agent.rendered-turn-interrupted", provider: "claude" }).changed,
			).toBe(false);
		});
	});

	describe("user.stop", () => {
		it("marks running sessions as interrupted review and clears hook activity", () => {
			const summary = createSummary({
				state: "running",
				latestHookActivity: {
					activityText: "Waiting for approval",
					toolName: null,
					toolInputSummary: null,
					finalMessage: null,
					hookEventName: "PermissionRequest",
					notificationType: "permission.asked",
					source: "claude",
				},
			});
			const result = reduceSessionTransition(summary, { type: "user.stop" });

			expect(result.changed).toBe(true);
			expect(result.patch).toEqual({
				state: "awaiting_review",
				reviewReason: "interrupted",
				latestHookActivity: null,
				outstandingInteraction: null,
				nativeWorkEvidence: null,
				stalledSince: null,
			});
			expect(result.patch.pid).toBeUndefined();
			expect(result.clearAttentionBuffer).toBe(true);
		});

		it("preserves completed awaiting review sessions", () => {
			const summary = createSummary({ state: "awaiting_review", reviewReason: "hook" });
			const result = reduceSessionTransition(summary, { type: "user.stop" });

			expect(result.changed).toBe(false);
			expect(result.patch).toEqual({});
		});

		it("marks awaiting input review sessions as interrupted review", () => {
			const summary = createSummary({
				state: "awaiting_review",
				reviewReason: "attention",
				outstandingInteraction: {
					provider: "claude",
					kind: "question",
					status: "waiting",
					requestEventName: "PreToolUse",
					openedAt: 1,
					updatedAt: 1,
					responseSubmittedAt: null,
					responseKind: null,
					sessionInstanceId: "process-1",
					providerSessionId: "session-1",
					turnId: null,
					promptId: null,
					toolUseId: "tool-1",
					elicitationId: null,
					providerAgentId: null,
					toolName: "AskUserQuestion",
				},
			});
			const result = reduceSessionTransition(summary, { type: "user.stop" });

			expect(result.changed).toBe(true);
			expect(result.patch.state).toBe("awaiting_review");
			expect(result.patch.reviewReason).toBe("interrupted");
		});
	});

	describe("provider.hook from legacy stalled review", () => {
		it("transitions from awaiting_review (reason 'stalled') to running", () => {
			const summary = createSummary({ state: "awaiting_review", reviewReason: "stalled", stalledSince: Date.now() });
			const result = reduceSessionTransition(summary, createTestProviderHookEvent("to_in_progress"));

			expect(result.changed).toBe(true);
			expect(result.patch).toMatchObject({
				state: "running",
				reviewReason: null,
				outstandingInteraction: null,
				stalledSince: null,
			});
			expect(result.clearAttentionBuffer).toBe(true);
		});
	});

	describe("process.exit", () => {
		it.each([
			{ launchWorkConfirmed: undefined, exitCode: 0, reason: "error" },
			{ launchWorkConfirmed: false, exitCode: 0, reason: "error" },
			{ launchWorkConfirmed: true, exitCode: 1, reason: "error" },
			{ launchWorkConfirmed: true, exitCode: 0, reason: "exit" },
		])("maps an unconfirmed Review exit with %j", ({ launchWorkConfirmed, exitCode, reason }) => {
			const summary = createSummary({ state: "awaiting_review", reviewReason: "unconfirmed", pid: 1234 });
			const result = reduceSessionTransition(summary, {
				type: "process.exit",
				exitCode,
				interrupted: false,
				launchWorkConfirmed,
			});

			expect(result.patch.reviewReason).toBe(reason);
			expect(result.patch.pid).toBeNull();
		});

		it("exit code 0 produces state awaiting_review with reason 'exit'", () => {
			const summary = createSummary({ state: "running" });
			const result = reduceSessionTransition(summary, { type: "process.exit", exitCode: 0, interrupted: false });

			expect(result.changed).toBe(true);
			expect(result.patch.state).toBe("awaiting_review");
			expect(result.patch.reviewReason).toBe("exit");
			expect(result.clearAttentionBuffer).toBe(false);
		});

		it("exit code 1 produces state awaiting_review with reason 'error'", () => {
			const summary = createSummary({ state: "running" });
			const result = reduceSessionTransition(summary, { type: "process.exit", exitCode: 1, interrupted: false });

			expect(result.changed).toBe(true);
			expect(result.patch.state).toBe("awaiting_review");
			expect(result.patch.reviewReason).toBe("error");
		});

		it("exit code null produces state awaiting_review with reason 'error'", () => {
			const summary = createSummary({ state: "running" });
			const result = reduceSessionTransition(summary, { type: "process.exit", exitCode: null, interrupted: false });

			expect(result.changed).toBe(true);
			expect(result.patch.state).toBe("awaiting_review");
			expect(result.patch.reviewReason).toBe("error");
		});

		it("interrupted flag produces Review with reason 'interrupted'", () => {
			const summary = createSummary({ state: "running" });
			const result = reduceSessionTransition(summary, { type: "process.exit", exitCode: 1, interrupted: true });

			expect(result.changed).toBe(true);
			expect(result.patch.state).toBe("awaiting_review");
			expect(result.patch.reviewReason).toBe("interrupted");
		});

		it("interrupted flag overrides exit code 0", () => {
			const summary = createSummary({ state: "running" });
			const result = reduceSessionTransition(summary, { type: "process.exit", exitCode: 0, interrupted: true });

			expect(result.changed).toBe(true);
			expect(result.patch.state).toBe("awaiting_review");
			expect(result.patch.reviewReason).toBe("interrupted");
		});

		it("always sets pid to null in patch", () => {
			const summary = createSummary({ state: "running", pid: 9999 });
			const result = reduceSessionTransition(summary, { type: "process.exit", exitCode: 0, interrupted: false });

			expect(result.patch.pid).toBeNull();
		});

		it("preserves review reason when already in awaiting_review", () => {
			const summary = createSummary({ state: "awaiting_review", reviewReason: "hook" });
			const result = reduceSessionTransition(summary, { type: "process.exit", exitCode: 0, interrupted: false });

			expect(result.changed).toBe(true);
			// Process dying after the agent already handed off is cleanup noise —
			// the review reason should stay as "hook", not flip to "exit".
			expect(result.patch.state).toBeUndefined();
			expect(result.patch.reviewReason).toBeUndefined();
			expect(result.patch.pid).toBeNull();
			expect(result.patch.exitCode).toBe(0);
		});

		it("preserves interrupted Review after an explicit stop", () => {
			const summary = createSummary({ state: "awaiting_review", reviewReason: "interrupted", pid: null });
			const result = reduceSessionTransition(summary, { type: "process.exit", exitCode: 0, interrupted: false });

			expect(result.changed).toBe(true);
			expect(result.patch.state).toBeUndefined();
			expect(result.patch.reviewReason).toBeUndefined();
			expect(result.patch.pid).toBeNull();
			expect(result.patch.exitCode).toBe(0);
		});

		it("preserves interrupted review after an explicit stop", () => {
			const summary = createSummary({ state: "awaiting_review", reviewReason: "interrupted", pid: 1234 });
			const result = reduceSessionTransition(summary, { type: "process.exit", exitCode: 0, interrupted: true });

			expect(result.changed).toBe(true);
			expect(result.patch.state).toBeUndefined();
			expect(result.patch.reviewReason).toBeUndefined();
			expect(result.patch.pid).toBeNull();
			expect(result.patch.exitCode).toBe(0);
		});
	});

	describe("startup_recovery.exhausted", () => {
		it("marks an unconfirmed final process as an error while leaving it available for manual restart", () => {
			const summary = createSummary({
				state: "awaiting_review",
				reviewReason: "attention",
				pid: 4321,
				resumeSessionId: "session-1",
			});
			const result = reduceSessionTransition(summary, {
				type: "startup_recovery.exhausted",
				processStillRunning: true,
				warningMessage: "Recovery remains unconfirmed.",
				fallbackReviewState: null,
			});

			expect(result.patch).toEqual({
				state: "awaiting_review",
				reviewReason: "error",
				latestHookActivity: null,
				outstandingInteraction: null,
				nativeWorkEvidence: null,
				stalledSince: null,
				startupRecoveryRequired: false,
				warningMessage: "Recovery remains unconfirmed.",
			});
			expect(result.clearAttentionBuffer).toBe(true);
		});

		it("moves a stopped launch to error review without discarding the exact target", () => {
			const summary = createSummary({
				state: "awaiting_review",
				reviewReason: "error",
				pid: null,
				resumeSessionId: "missing-session",
			});
			const result = reduceSessionTransition(summary, {
				type: "startup_recovery.exhausted",
				processStillRunning: false,
				warningMessage: "Recovery failed.",
				fallbackReviewState: null,
			});

			expect(result.patch).toEqual({
				state: "awaiting_review",
				reviewReason: "error",
				pid: null,
				latestHookActivity: null,
				outstandingInteraction: null,
				nativeWorkEvidence: null,
				stalledSince: null,
				startupRecoveryRequired: false,
				warningMessage: "Recovery failed.",
			});
			expect(result.clearAttentionBuffer).toBe(true);
		});

		it("preserves completed review meaning when only the interactive chat failed to restore", () => {
			const activity = {
				activityText: "Completed",
				toolName: null,
				toolInputSummary: null,
				finalMessage: "Implemented and verified.",
				hookEventName: "Stop",
				notificationType: null,
				source: "codex",
			};
			const result = reduceSessionTransition(
				createSummary({
					state: "awaiting_review",
					reviewReason: "hook",
					pid: 4321,
					lastHookAt: 500,
					latestHookActivity: activity,
					startupRecoveryRequired: true,
				}),
				{
					type: "startup_recovery.exhausted",
					processStillRunning: true,
					warningMessage: "Chat restoration failed.",
					fallbackReviewState: {
						reviewReason: "hook",
						lastHookAt: 500,
						latestHookActivity: activity,
					},
				},
			);

			expect(result.patch).toEqual({
				state: "awaiting_review",
				reviewReason: "hook",
				lastHookAt: 500,
				latestHookActivity: activity,
				outstandingInteraction: null,
				nativeWorkEvidence: null,
				stalledSince: null,
				startupRecoveryRequired: false,
				warningMessage: "Chat restoration failed.",
			});
			expect(result.clearAttentionBuffer).toBe(true);
		});
	});

	describe("structured interactions", () => {
		it("returns the same structured turn to Running after its blocking answer is submitted", () => {
			const summary = createSummary({
				agentId: "claude",
				state: "awaiting_review",
				reviewReason: "attention",
				outstandingInteraction: {
					provider: "claude",
					kind: "question",
					status: "waiting",
					requestEventName: "StructuredQuestion",
					openedAt: 100,
					updatedAt: 100,
					responseSubmittedAt: null,
					responseKind: null,
					sessionInstanceId: "structured-owner-1",
					providerSessionId: "claude-session-1",
					turnId: null,
					promptId: "request-1",
					toolUseId: "tool-1",
					elicitationId: null,
					providerAgentId: null,
					toolName: null,
				},
				nativeWorkEvidence: null,
			});

			const result = reduceSessionTransition(summary, {
				type: "structured.interaction_resolved",
				interactionId: "request-1",
				resolvedAt: 200,
			});

			expect(result.patch).toMatchObject({
				state: "running",
				reviewReason: null,
				outstandingInteraction: {
					status: "response_submitted",
					responseSubmittedAt: 200,
				},
				nativeWorkEvidence: {
					provider: "claude",
					sessionInstanceId: "structured-owner-1",
					providerSessionId: "claude-session-1",
					turnId: null,
					hookEventName: "StructuredInteractionResolved",
					confirmedAt: 200,
				},
			});
		});

		it("clears a provider-cancelled structured wait without asserting Running", () => {
			const summary = createSummary({
				agentId: "claude",
				state: "awaiting_review",
				reviewReason: "attention",
				outstandingInteraction: {
					provider: "claude",
					kind: "question",
					status: "waiting",
					requestEventName: "StructuredQuestion",
					openedAt: 100,
					updatedAt: 100,
					responseSubmittedAt: null,
					responseKind: null,
					sessionInstanceId: "structured-owner-1",
					providerSessionId: "claude-session-1",
					turnId: null,
					promptId: "request-1",
					toolUseId: "tool-1",
					elicitationId: null,
					providerAgentId: null,
					toolName: null,
				},
			});

			const result = reduceSessionTransition(summary, {
				type: "structured.interaction_cancelled",
				interactionId: "request-1",
			});

			expect(result.patch).toEqual({
				state: "awaiting_review",
				reviewReason: "unconfirmed",
				latestHookActivity: null,
				outstandingInteraction: null,
				nativeWorkEvidence: null,
				stalledSince: null,
				warningMessage: null,
			});
		});
	});
});
