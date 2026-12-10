import { describe, expect, it } from "vitest";

import type { RuntimeHookEvent, RuntimeHookIngestRequest, RuntimeHookMetadata } from "../../../src/core";
import { runtimeTaskProviderHookOrderObservationSchema } from "../../../src/core";
import {
	canApplyClaudeRenderedInterruption,
	commitHookEventOrder,
	compactProviderHookOrderObservations,
	correlateClaudePermissionToolUseId,
	correlateCodexPermissionToolUseId,
	createHookEventOrderState,
	createProviderHookOrderObservation,
	evaluateHookEventOrder,
	recordClaudeInterruptKey,
	recordHookUserSubmission,
	restoreHookEventOrderState,
	retireInterruptedClaudePrompt,
} from "../../../src/terminal/hook-event-order";

const SESSION_INSTANCE_ID = "process-1";

function delivery(index: number, occurredAt: number): NonNullable<RuntimeHookIngestRequest["delivery"]> {
	return {
		id: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
		occurredAt,
	};
}

function hook(input: {
	event: RuntimeHookEvent;
	hookEventName: string;
	turnId?: string;
	toolName?: string;
	toolUseId?: string;
	promptId?: string;
	notificationType?: string;
	elicitationId?: string;
	providerAgentId?: string;
	source?: "codex" | "claude" | "pi";
	deliveryIndex?: number;
	occurredAt?: number;
	sessionInstanceId?: string;
	sessionId?: string;
	transcriptPath?: string;
	sessionStartSource?: RuntimeHookMetadata["sessionStartSource"];
	unboundedBackgroundWorkPending?: boolean;
}): RuntimeHookIngestRequest {
	return {
		taskId: "task-1",
		projectId: "project-1",
		event: input.event,
		metadata: {
			source: input.source ?? "codex",
			hookEventName: input.hookEventName,
			sessionInstanceId: input.sessionInstanceId ?? SESSION_INSTANCE_ID,
			sessionId: input.sessionId,
			transcriptPath: input.transcriptPath,
			sessionStartSource: input.sessionStartSource,
			turnId: input.turnId,
			toolName: input.toolName,
			toolUseId: input.toolUseId,
			promptId: input.promptId,
			notificationType: input.notificationType,
			elicitationId: input.elicitationId,
			providerAgentId: input.providerAgentId,
			unboundedBackgroundWorkPending: input.unboundedBackgroundWorkPending,
		},
		delivery:
			input.deliveryIndex === undefined
				? undefined
				: delivery(input.deliveryIndex, input.occurredAt ?? input.deliveryIndex * 100),
	};
}

function acceptAndCommit(state: ReturnType<typeof createHookEventOrderState>, input: RuntimeHookIngestRequest): void {
	expect(evaluateHookEventOrder(state, input)).toEqual({ accepted: true });
	commitHookEventOrder(state, input, { advanceTurn: true });
}

function restoreCommittedOrder(
	inputs: readonly RuntimeHookIngestRequest[],
): ReturnType<typeof createHookEventOrderState> {
	const observations = inputs.flatMap((input) => {
		const observation = createProviderHookOrderObservation(input);
		return observation
			? [runtimeTaskProviderHookOrderObservationSchema.parse(JSON.parse(JSON.stringify(observation)))]
			: [];
	});
	return restoreHookEventOrderState({
		sessionInstanceId: SESSION_INSTANCE_ID,
		observations,
		recentDeliveryIds: observations.map((observation) => observation.deliveryId),
		outstandingInteraction: null,
	});
}

describe("Codex hook event ordering", () => {
	it("retires an interrupted permission and rejects late turn events after durable restoration", () => {
		const inputs = [
			hook({
				event: "activity",
				hookEventName: "PreToolUse",
				sessionId: "main",
				turnId: "aborted",
				toolName: "Bash",
				toolUseId: "tool",
				deliveryIndex: 1,
			}),
			hook({
				event: "to_review",
				hookEventName: "PermissionRequest",
				sessionId: "main",
				turnId: "aborted",
				toolName: "Bash",
				deliveryIndex: 2,
			}),
			hook({
				event: "to_review",
				hookEventName: "Interrupt",
				sessionId: "main",
				turnId: "aborted",
				deliveryIndex: 3,
			}),
		];
		const live = createHookEventOrderState(SESSION_INSTANCE_ID);
		for (const input of inputs) acceptAndCommit(live, input);
		for (const state of [live, restoreCommittedOrder(inputs)]) {
			expect(state.pendingPermission).toBeNull();
			expect(state.codexPendingToolUses.size).toBe(0);
			for (const [index, hookEventName] of ["PermissionRequest", "PreToolUse", "PostToolUse", "Stop"].entries()) {
				const event =
					hookEventName === "PreToolUse"
						? "activity"
						: hookEventName === "PostToolUse"
							? "to_in_progress"
							: "to_review";
				const late = hook({
					event,
					hookEventName,
					sessionId: "main",
					turnId: "aborted",
					toolName: "Bash",
					toolUseId: "tool",
					deliveryIndex: 4 + index,
				});
				expect(evaluateHookEventOrder(state, late)).toEqual({ accepted: false, reason: "completed_turn" });
				expect(evaluateHookEventOrder(state, { ...late, delivery: delivery(20 + index, 250) })).toEqual({
					accepted: false,
					reason: "stale_observation",
				});
			}
			acceptAndCommit(
				state,
				hook({
					event: "to_in_progress",
					hookEventName: "UserPromptSubmit",
					sessionId: "main",
					turnId: "next",
					deliveryIndex: 8,
				}),
			);
			expect(state.activeTurnCompleted).toBe(false);
			expect(state.activeTurnId).toBe("next");
		}
	});

	it("rejects an Interrupt older than the current permission or outside its launch and foreground owner", () => {
		const permission = hook({
			event: "to_review",
			hookEventName: "PermissionRequest",
			sessionId: "main",
			turnId: "current",
			toolName: "Bash",
			deliveryIndex: 2,
		});
		const live = createHookEventOrderState(SESSION_INSTANCE_ID);
		acceptAndCommit(live, permission);
		for (const state of [live, restoreCommittedOrder([permission])]) {
			const interrupt = hook({
				event: "to_review",
				hookEventName: "Interrupt",
				sessionId: "main",
				turnId: "current",
				deliveryIndex: 3,
			});
			expect(evaluateHookEventOrder(state, { ...interrupt, delivery: delivery(1, 100) })).toEqual({
				accepted: false,
				reason: "stale_observation",
			});
			for (const [metadata, reason] of [
				[{ sessionInstanceId: "old-process" }, "stale_session"],
				[{ sessionId: "side" }, "non_foreground_session"],
				[{ providerAgentId: "child" }, "non_foreground_session"],
			] as const) {
				expect(
					evaluateHookEventOrder(state, { ...interrupt, metadata: { ...interrupt.metadata, ...metadata } }),
				).toEqual({
					accepted: false,
					reason,
				});
			}
			expect(state.pendingPermission?.turnId).toBe("current");
			expect(state.activeTurnCompleted).toBe(false);
			acceptAndCommit(state, interrupt);
			expect(state.activeTurnCompleted).toBe(true);
		}
	});

	it.each(["Stop", "StopFailure", "Interrupt"])(
		"accepts current %s after reordered parallel tools and keeps completion durable",
		(hookEventName) => {
			const toolInputs = [
				hook({
					event: "activity",
					hookEventName: "PreToolUse",
					turnId: "current",
					toolUseId: "a",
					toolName: "Read",
					sessionId: "main",
					deliveryIndex: 1,
				}),
				hook({
					event: "activity",
					hookEventName: "PreToolUse",
					turnId: "current",
					toolUseId: "b",
					toolName: "Bash",
					sessionId: "main",
					deliveryIndex: 2,
				}),
				hook({
					event: "to_in_progress",
					hookEventName: "PostToolUse",
					turnId: "current",
					toolUseId: "b",
					toolName: "Bash",
					sessionId: "main",
					deliveryIndex: 4,
				}),
				hook({
					event: "to_in_progress",
					hookEventName: "PostToolUse",
					turnId: "current",
					toolUseId: "a",
					toolName: "Read",
					sessionId: "main",
					deliveryIndex: 3,
				}),
			] as const;
			const live = createHookEventOrderState(SESSION_INSTANCE_ID);
			for (const input of toolInputs) acceptAndCommit(live, input);
			const completed = hook({
				event: "to_review",
				hookEventName,
				turnId: "current",
				sessionId: "main",
				deliveryIndex: 5,
			});
			for (const state of [live, restoreCommittedOrder(toolInputs)]) {
				expect(evaluateHookEventOrder(state, toolInputs[3])).toEqual({
					accepted: false,
					reason: "duplicate_delivery",
				});
				acceptAndCommit(state, completed);
				expect(state.activeTurnCompleted).toBe(true);
			}
			for (const state of [live, restoreCommittedOrder([...toolInputs, completed])]) {
				expect(evaluateHookEventOrder(state, completed)).toEqual({ accepted: false, reason: "duplicate_delivery" });
				expect(
					evaluateHookEventOrder(
						state,
						hook({
							event: "to_in_progress",
							hookEventName: "PostToolUse",
							turnId: "current",
							toolUseId: "late",
							sessionId: "main",
							deliveryIndex: 6,
						}),
					),
				).toEqual({ accepted: false, reason: "completed_turn" });
				expect(state.activeTurnCompleted).toBe(true);
			}
		},
	);

	it.each(["Stop", "StopFailure", "Interrupt"])(
		"rejects an older %s retry without preventing the newer foreground turn from completing",
		(hookEventName) => {
			const starts = [
				hook({
					event: "to_in_progress",
					hookEventName: "UserPromptSubmit",
					sessionId: "main",
					turnId: "old",
					deliveryIndex: 1,
				}),
				hook({
					event: "to_in_progress",
					hookEventName: "UserPromptSubmit",
					sessionId: "main",
					turnId: "current",
					deliveryIndex: 3,
				}),
			];
			const live = createHookEventOrderState(SESSION_INSTANCE_ID);
			for (const input of starts) acceptAndCommit(live, input);
			for (const state of [live, restoreCommittedOrder(starts)]) {
				const delayed = hook({
					event: "to_review",
					hookEventName,
					sessionId: "main",
					turnId: "old",
					deliveryIndex: 2,
				});
				expect(evaluateHookEventOrder(state, delayed)).toEqual({ accepted: false, reason: "stale_turn" });
				commitHookEventOrder(state, delayed, { advanceTurn: false });
				expect(state.activeTurnCompleted).toBe(false);
				const completed = hook({
					event: "to_review",
					hookEventName,
					sessionId: "main",
					turnId: "current",
					deliveryIndex: 4,
				});
				acceptAndCommit(state, completed);
				expect(state.activeTurnCompleted).toBe(true);
				expect(state.activeTurnId).toBe("current");
			}
		},
	);

	it.each(["Stop", "StopFailure", "Interrupt"])(
		"preserves main %s regardless of which provider thread completes first",
		(hookEventName) => {
			for (const sideFirst of [true, false]) {
				const start = hook({
					event: "to_in_progress",
					hookEventName: "UserPromptSubmit",
					sessionId: "main",
					turnId: "turn",
					deliveryIndex: 1,
				});
				const live = createHookEventOrderState(SESSION_INSTANCE_ID);
				acceptAndCommit(live, start);
				for (let state of [live, restoreCommittedOrder([start])]) {
					const mainStop = hook({
						event: "to_review",
						hookEventName,
						sessionId: "main",
						turnId: "turn",
						deliveryIndex: sideFirst ? 3 : 2,
					});
					const sideStop = hook({
						event: "to_review",
						hookEventName: "Stop",
						sessionId: "side",
						turnId: "turn",
						deliveryIndex: sideFirst ? 2 : 3,
					});
					for (const input of sideFirst ? [sideStop, mainStop] : [mainStop, sideStop]) {
						if (input === sideStop) {
							expect(evaluateHookEventOrder(state, input)).toEqual({
								accepted: false,
								reason: "non_foreground_session",
							});
							commitHookEventOrder(state, input, { advanceTurn: false });
							expect(state.activeTurnCompleted).toBe(!sideFirst);
						} else {
							acceptAndCommit(state, input);
							state = restoreCommittedOrder([start, mainStop]);
						}
					}
					expect(state.codexSessionId).toBe("main");
					expect(state.activeTurnCompleted).toBe(true);
				}
			}
		},
	);

	it("keeps ephemeral side-thread hooks out of main ordering, including receipt restoration", () => {
		const observations = [
			hook({
				event: "activity",
				hookEventName: "SessionStart",
				sessionId: "main-session",
				transcriptPath: "/synthetic/main.jsonl",
				deliveryIndex: 1,
			}),
			hook({
				event: "to_in_progress",
				hookEventName: "UserPromptSubmit",
				sessionId: "main-session",
				turnId: "main",
				deliveryIndex: 2,
			}),
		];
		const live = createHookEventOrderState(SESSION_INSTANCE_ID);
		for (const input of observations) acceptAndCommit(live, input);
		const restored = restoreHookEventOrderState({
			sessionInstanceId: SESSION_INSTANCE_ID,
			observations: observations.flatMap((input) => {
				const observation = createProviderHookOrderObservation(input);
				return observation ? [observation] : [];
			}),
			recentDeliveryIds: [],
			outstandingInteraction: null,
		});
		for (const state of [live, restored]) {
			for (const [index, hookEventName] of [
				"SessionStart",
				"UserPromptSubmit",
				"PreToolUse",
				"PermissionRequest",
				"PostToolUse",
				"Stop",
				"Interrupt",
			].entries()) {
				expect(
					evaluateHookEventOrder(
						state,
						hook({
							event: "activity",
							hookEventName,
							sessionId: "side-session",
							turnId: "side",
							toolUseId: "side-tool",
							deliveryIndex: 3 + index,
						}),
					),
				).toEqual({ accepted: false, reason: "non_foreground_session" });
			}
			expect(state.activeTurnId).toBe("main");
			acceptAndCommit(
				state,
				hook({
					event: "activity",
					hookEventName: "PreToolUse",
					sessionId: "main-session",
					turnId: "main",
					toolUseId: "main-tool",
					deliveryIndex: 10,
				}),
			);
			acceptAndCommit(
				state,
				hook({
					event: "to_review",
					hookEventName: "Stop",
					sessionId: "main-session",
					turnId: "main",
					deliveryIndex: 11,
				}),
			);
			expect(state.activeTurnCompleted).toBe(true);
		}
	});

	it("admits native persistent thread navigation and rejects a delayed prior SessionStart", () => {
		const state = createHookEventOrderState(SESSION_INSTANCE_ID);
		acceptAndCommit(
			state,
			hook({
				event: "activity",
				hookEventName: "SessionStart",
				sessionId: "first",
				transcriptPath: "/first.jsonl",
				deliveryIndex: 1,
			}),
		);
		acceptAndCommit(
			state,
			hook({
				event: "to_review",
				hookEventName: "Stop",
				sessionId: "first",
				turnId: "first-turn",
				deliveryIndex: 2,
			}),
		);
		acceptAndCommit(
			state,
			hook({
				event: "activity",
				hookEventName: "SessionStart",
				sessionId: "resumed",
				transcriptPath: "/resumed.jsonl",
				deliveryIndex: 3,
			}),
		);
		expect(state.codexSessionId).toBe("resumed");
		expect(state.activeTurnId).toBeNull();
		expect(
			evaluateHookEventOrder(
				state,
				hook({
					event: "activity",
					hookEventName: "SessionStart",
					sessionId: "first",
					transcriptPath: "/first.jsonl",
					deliveryIndex: 4,
					occurredAt: 100,
				}),
			),
		).toEqual({ accepted: false, reason: "stale_observation" });
	});

	it.each(["startup", "resume", "clear"] as const)(
		"admits null-transcript %s navigation and restores its ordering owner",
		(sessionStartSource) => {
			const inputs = [
				hook({ event: "to_review", hookEventName: "Stop", sessionId: "original", turnId: "old", deliveryIndex: 1 }),
				hook({
					event: "activity",
					hookEventName: "SessionStart",
					sessionId: "replacement",
					sessionStartSource,
					deliveryIndex: 2,
				}),
			];
			const live = createHookEventOrderState(SESSION_INSTANCE_ID);
			for (const input of inputs) acceptAndCommit(live, input);
			for (const state of [live, restoreCommittedOrder(inputs)]) {
				expect(state.codexSessionId).toBe("replacement");
				expect(
					evaluateHookEventOrder(
						state,
						hook({
							event: "activity",
							hookEventName: "SessionStart",
							sessionId: "original",
							sessionStartSource: "resume",
							deliveryIndex: 3,
							occurredAt: 150,
						}),
					),
				).toEqual({ accepted: false, reason: "stale_observation" });
				for (const source of ["fork", "compact"] as const) {
					expect(
						evaluateHookEventOrder(
							state,
							hook({
								event: "activity",
								hookEventName: "SessionStart",
								sessionId: "side",
								sessionStartSource: source,
								deliveryIndex: 4,
							}),
						),
					).toEqual({ accepted: false, reason: "non_foreground_session" });
				}
				expect(
					evaluateHookEventOrder(
						state,
						hook({
							event: "activity",
							hookEventName: "SessionStart",
							sessionId: "child",
							sessionStartSource: "startup",
							providerAgentId: "child",
							deliveryIndex: 5,
						}),
					),
				).toEqual({ accepted: false, reason: "non_foreground_session" });
				acceptAndCommit(
					state,
					hook({
						event: "to_in_progress",
						hookEventName: "UserPromptSubmit",
						sessionId: "replacement",
						turnId: "new",
						deliveryIndex: 6,
					}),
				);
			}
		},
	);

	it("does not let a pathless fork seed the foreground session", () => {
		const state = createHookEventOrderState(SESSION_INSTANCE_ID);
		expect(
			evaluateHookEventOrder(
				state,
				hook({
					event: "activity",
					hookEventName: "SessionStart",
					sessionId: "side",
					sessionStartSource: "fork",
					deliveryIndex: 1,
				}),
			),
		).toEqual({ accepted: false, reason: "non_foreground_session" });
	});

	it("retains transcript-backed persistent forks as navigation", () => {
		const state = createHookEventOrderState(SESSION_INSTANCE_ID);
		acceptAndCommit(
			state,
			hook({ event: "to_review", hookEventName: "Stop", sessionId: "original", deliveryIndex: 1 }),
		);
		acceptAndCommit(
			state,
			hook({
				event: "activity",
				hookEventName: "SessionStart",
				sessionId: "forked",
				sessionStartSource: "fork",
				transcriptPath: "/synthetic/fork.jsonl",
				deliveryIndex: 2,
			}),
		);
		expect(state.codexSessionId).toBe("forked");
	});

	it("rejects explicit Codex subagent work even before main identity is known", () => {
		const state = createHookEventOrderState(SESSION_INSTANCE_ID);
		expect(
			evaluateHookEventOrder(
				state,
				hook({
					event: "activity",
					hookEventName: "PreToolUse",
					providerAgentId: "child",
					sessionId: "child",
					deliveryIndex: 1,
				}),
			),
		).toEqual({ accepted: false, reason: "non_foreground_session" });
	});

	it("correlates one open PreToolUse to Codex PermissionRequest and fences a parallel completion", () => {
		const state = createHookEventOrderState(SESSION_INSTANCE_ID);
		acceptAndCommit(
			state,
			hook({
				event: "activity",
				hookEventName: "PreToolUse",
				turnId: "turn-1",
				toolName: "Bash",
				toolUseId: "tool-approval",
				deliveryIndex: 1,
				occurredAt: 100,
			}),
		);
		const permission = hook({
			event: "to_review",
			hookEventName: "PermissionRequest",
			turnId: "turn-1",
			toolName: "Bash",
			deliveryIndex: 2,
			occurredAt: 110,
		});

		expect(correlateCodexPermissionToolUseId(state, permission)).toBe("tool-approval");
		acceptAndCommit(state, permission);
		expect(state.pendingPermission?.toolUseId).toBe("tool-approval");
		expect(
			evaluateHookEventOrder(
				state,
				hook({
					event: "to_in_progress",
					hookEventName: "PostToolUse",
					turnId: "turn-1",
					toolName: "Bash",
					toolUseId: "tool-parallel",
					deliveryIndex: 3,
					occurredAt: 120,
				}),
			),
		).toEqual({ accepted: false, reason: "unrelated_tool_completion" });
	});

	it("leaves parallel same-name Codex tools uncorrelated", () => {
		const state = createHookEventOrderState(SESSION_INSTANCE_ID);
		for (const [index, toolUseId] of ["tool-1", "tool-2"].entries()) {
			acceptAndCommit(
				state,
				hook({
					event: "activity",
					hookEventName: "PreToolUse",
					turnId: "turn-1",
					toolName: "Bash",
					toolUseId,
					deliveryIndex: index + 1,
					occurredAt: 100 + index,
				}),
			);
		}

		expect(
			correlateCodexPermissionToolUseId(
				state,
				hook({
					event: "to_review",
					hookEventName: "PermissionRequest",
					turnId: "turn-1",
					toolName: "Bash",
					deliveryIndex: 3,
					occurredAt: 110,
				}),
			),
		).toBeNull();
	});

	it("retires an answered Codex tool before correlating the next same-turn permission", () => {
		const state = createHookEventOrderState(SESSION_INSTANCE_ID);
		acceptAndCommit(
			state,
			hook({
				event: "activity",
				hookEventName: "PreToolUse",
				turnId: "turn-1",
				toolName: "Bash",
				toolUseId: "tool-1",
				deliveryIndex: 1,
				occurredAt: 100,
			}),
		);
		const firstPermission = hook({
			event: "to_review",
			hookEventName: "PermissionRequest",
			turnId: "turn-1",
			toolName: "Bash",
			deliveryIndex: 2,
			occurredAt: 110,
		});
		acceptAndCommit(state, firstPermission);
		recordHookUserSubmission(state, 120, {
			provider: "codex",
			kind: "permission",
			status: "waiting",
			requestEventName: "PermissionRequest",
			openedAt: 110,
			updatedAt: 110,
			responseSubmittedAt: null,
			responseKind: null,
			sessionInstanceId: SESSION_INSTANCE_ID,
			providerSessionId: "session-1",
			turnId: "turn-1",
			promptId: null,
			toolUseId: "tool-1",
			elicitationId: null,
			providerAgentId: null,
			toolName: "Bash",
		});
		acceptAndCommit(
			state,
			hook({
				event: "activity",
				hookEventName: "PreToolUse",
				turnId: "turn-1",
				toolName: "Bash",
				toolUseId: "tool-2",
				deliveryIndex: 3,
				occurredAt: 130,
			}),
		);

		expect(
			correlateCodexPermissionToolUseId(
				state,
				hook({
					event: "to_review",
					hookEventName: "PermissionRequest",
					turnId: "turn-1",
					toolName: "Bash",
					deliveryIndex: 4,
					occurredAt: 140,
				}),
			),
		).toBe("tool-2");
	});

	it("rebuilds Codex permission correlation from durable hook observations", () => {
		const preToolUse = hook({
			event: "activity",
			hookEventName: "PreToolUse",
			turnId: "turn-1",
			toolName: "Bash",
			toolUseId: "tool-1",
			deliveryIndex: 1,
			occurredAt: 100,
		});
		const permission = hook({
			event: "to_review",
			hookEventName: "PermissionRequest",
			turnId: "turn-1",
			toolName: "Bash",
			deliveryIndex: 2,
			occurredAt: 110,
		});
		const observations = [preToolUse, permission]
			.map(createProviderHookOrderObservation)
			.filter((observation) => observation !== null);

		const restored = restoreHookEventOrderState({
			sessionInstanceId: SESSION_INSTANCE_ID,
			observations,
			recentDeliveryIds: observations.map((observation) => observation.deliveryId),
			outstandingInteraction: null,
		});

		expect(restored.pendingPermission?.toolUseId).toBe("tool-1");
		expect(
			evaluateHookEventOrder(
				restored,
				hook({
					event: "to_in_progress",
					hookEventName: "PostToolUse",
					turnId: "turn-1",
					toolName: "Bash",
					toolUseId: "tool-1",
					deliveryIndex: 3,
					occurredAt: 120,
				}),
			),
		).toEqual({ accepted: true });
	});

	it("rebuilds intentionally retained parallel completions from durable hook observations", () => {
		const permission = hook({
			event: "to_review",
			hookEventName: "PermissionRequest",
			turnId: "turn-1",
			toolName: "Bash",
			deliveryIndex: 1,
			occurredAt: 100,
		});
		const parallelCompletion = hook({
			event: "to_in_progress",
			hookEventName: "PostToolUse",
			turnId: "turn-1",
			toolName: "apply_patch",
			toolUseId: "parallel-tool",
			deliveryIndex: 2,
			occurredAt: 120,
		});
		const observations = [permission, parallelCompletion]
			.map(createProviderHookOrderObservation)
			.filter((observation) => observation !== null);

		const restored = restoreHookEventOrderState({
			sessionInstanceId: SESSION_INSTANCE_ID,
			observations,
			recentDeliveryIds: observations.map((observation) => observation.deliveryId),
			outstandingInteraction: null,
		});

		expect(restored.pendingPermission?.toolName).toBe("bash");
		expect(
			evaluateHookEventOrder(
				restored,
				hook({
					event: "to_review",
					hookEventName: "PermissionRequest",
					turnId: "turn-1",
					toolName: "apply_patch",
					deliveryIndex: 3,
					occurredAt: 110,
				}),
			),
		).toEqual({ accepted: false, reason: "completed_tool" });
	});

	it("preserves legacy behavior when delivery identity is absent", () => {
		const state = createHookEventOrderState(SESSION_INSTANCE_ID);
		expect(
			evaluateHookEventOrder(state, {
				taskId: "task-1",
				projectId: "project-1",
				event: "to_review",
				metadata: { source: "codex", hookEventName: "PermissionRequest" },
			}),
		).toEqual({ accepted: true });
	});

	it("rejects events from a replaced task process", () => {
		const state = createHookEventOrderState(SESSION_INSTANCE_ID);
		expect(
			evaluateHookEventOrder(
				state,
				hook({
					event: "to_review",
					hookEventName: "Stop",
					turnId: "turn-1",
					deliveryIndex: 1,
					sessionInstanceId: "old-process",
				}),
			),
		).toEqual({ accepted: false, reason: "stale_session" });
	});

	it("deduplicates a retried delivery", () => {
		const state = createHookEventOrderState(SESSION_INSTANCE_ID);
		const input = hook({
			event: "to_review",
			hookEventName: "PermissionRequest",
			turnId: "turn-1",
			toolName: "Bash",
			deliveryIndex: 1,
		});
		acceptAndCommit(state, input);

		expect(evaluateHookEventOrder(state, input)).toEqual({ accepted: false, reason: "duplicate_delivery" });
	});

	it("does not let a delayed permission overwrite its later tool completion", () => {
		const state = createHookEventOrderState(SESSION_INSTANCE_ID);
		const permission = hook({
			event: "to_review",
			hookEventName: "PermissionRequest",
			turnId: "turn-1",
			toolName: "Bash",
			deliveryIndex: 1,
			occurredAt: 100,
		});
		acceptAndCommit(
			state,
			hook({
				event: "to_in_progress",
				hookEventName: "PostToolUse",
				turnId: "turn-1",
				toolName: "Bash",
				toolUseId: "tool-1",
				deliveryIndex: 2,
				occurredAt: 200,
			}),
		);

		expect(evaluateHookEventOrder(state, permission)).toEqual({ accepted: false, reason: "completed_tool" });
		expect(
			evaluateHookEventOrder(
				state,
				hook({
					event: "to_review",
					hookEventName: "PermissionRequest",
					turnId: "turn-1",
					toolName: "Bash",
					deliveryIndex: 3,
					occurredAt: 300,
				}),
			),
		).toEqual({ accepted: true });
	});

	it("still accepts a delayed permission after unrelated later activity in the same turn", () => {
		const state = createHookEventOrderState(SESSION_INSTANCE_ID);
		acceptAndCommit(
			state,
			hook({
				event: "activity",
				hookEventName: "PreToolUse",
				turnId: "turn-1",
				toolName: "apply_patch",
				deliveryIndex: 2,
				occurredAt: 200,
			}),
		);

		expect(
			evaluateHookEventOrder(
				state,
				hook({
					event: "to_review",
					hookEventName: "PermissionRequest",
					turnId: "turn-1",
					toolName: "Bash",
					deliveryIndex: 1,
					occurredAt: 100,
				}),
			),
		).toEqual({ accepted: true });
	});

	it("keeps an unrelated tool completion from resolving the active permission", () => {
		const state = createHookEventOrderState(SESSION_INSTANCE_ID);
		acceptAndCommit(
			state,
			hook({
				event: "to_review",
				hookEventName: "PermissionRequest",
				turnId: "turn-1",
				toolName: "Bash",
				deliveryIndex: 1,
			}),
		);
		const backgroundCompletion = hook({
			event: "to_in_progress",
			hookEventName: "PostToolUse",
			turnId: "turn-1",
			toolName: "apply_patch",
			toolUseId: "tool-background",
			deliveryIndex: 2,
		});

		expect(evaluateHookEventOrder(state, backgroundCompletion)).toEqual({
			accepted: false,
			reason: "unrelated_tool_completion",
		});
		// The UI transition is ignored, but the observation is retained so a
		// delayed permission for the completed tool cannot replace the real wait.
		commitHookEventOrder(state, backgroundCompletion, { advanceTurn: true });
		expect(state.pendingPermission?.toolName).toBe("bash");
		expect(
			evaluateHookEventOrder(
				state,
				hook({
					event: "to_review",
					hookEventName: "PermissionRequest",
					turnId: "turn-1",
					toolName: "apply_patch",
					deliveryIndex: 3,
					occurredAt: 150,
				}),
			),
		).toEqual({ accepted: false, reason: "completed_tool" });
	});

	it("does not let a delayed turn-start hook clear a newer permission wait", () => {
		const state = createHookEventOrderState(SESSION_INSTANCE_ID);
		acceptAndCommit(
			state,
			hook({
				event: "to_review",
				hookEventName: "PermissionRequest",
				turnId: "turn-1",
				toolName: "Bash",
				deliveryIndex: 2,
				occurredAt: 200,
			}),
		);

		expect(
			evaluateHookEventOrder(
				state,
				hook({
					event: "to_in_progress",
					hookEventName: "UserPromptSubmit",
					turnId: "turn-1",
					deliveryIndex: 1,
					occurredAt: 100,
				}),
			),
		).toEqual({ accepted: false, reason: "stale_observation" });
	});

	it("accepts later tool work after local input retires only the permission ordering guard", () => {
		const state = createHookEventOrderState(SESSION_INSTANCE_ID);
		acceptAndCommit(
			state,
			hook({
				event: "to_review",
				hookEventName: "PermissionRequest",
				turnId: "turn-1",
				toolName: "Bash",
				deliveryIndex: 1,
				occurredAt: 100,
			}),
		);

		recordHookUserSubmission(state, 200);
		expect(state.pendingPermission).toBeNull();
		expect(
			evaluateHookEventOrder(
				state,
				hook({
					event: "to_in_progress",
					hookEventName: "PostToolUse",
					turnId: "turn-1",
					toolName: "Read",
					toolUseId: "tool-2",
					deliveryIndex: 2,
					occurredAt: 250,
				}),
			),
		).toEqual({ accepted: true });
	});

	it("ignores a delayed Stop after a newer turn has started", () => {
		const state = createHookEventOrderState(SESSION_INSTANCE_ID);
		acceptAndCommit(
			state,
			hook({
				event: "activity",
				hookEventName: "PreToolUse",
				turnId: "turn-1",
				deliveryIndex: 1,
				occurredAt: 100,
			}),
		);
		const delayedStop = hook({
			event: "to_review",
			hookEventName: "Stop",
			turnId: "turn-1",
			deliveryIndex: 2,
			occurredAt: 200,
		});
		acceptAndCommit(
			state,
			hook({
				event: "to_in_progress",
				hookEventName: "UserPromptSubmit",
				turnId: "turn-2",
				deliveryIndex: 3,
				occurredAt: 300,
			}),
		);

		expect(evaluateHookEventOrder(state, delayedStop)).toEqual({ accepted: false, reason: "stale_turn" });
	});

	it("does not reopen a completed turn for a late tool event", () => {
		const state = createHookEventOrderState(SESSION_INSTANCE_ID);
		acceptAndCommit(state, hook({ event: "to_review", hookEventName: "Stop", turnId: "turn-1", deliveryIndex: 1 }));

		expect(
			evaluateHookEventOrder(
				state,
				hook({
					event: "to_in_progress",
					hookEventName: "PostToolUse",
					turnId: "turn-1",
					toolName: "Bash",
					deliveryIndex: 2,
				}),
			),
		).toEqual({ accepted: false, reason: "completed_turn" });
	});

	it("uses an identity-poor root Stop as a durable active-turn completion barrier", () => {
		const state = createHookEventOrderState(SESSION_INSTANCE_ID);
		const firstTool = hook({
			event: "activity",
			hookEventName: "PreToolUse",
			turnId: "turn-1",
			toolUseId: "tool-1",
			deliveryIndex: 10,
			occurredAt: 100,
		});
		const rootStop = hook({ event: "to_review", hookEventName: "Stop", deliveryIndex: 11, occurredAt: 200 });
		acceptAndCommit(state, firstTool);
		acceptAndCommit(state, rootStop);

		expect(
			evaluateHookEventOrder(
				state,
				hook({
					event: "activity",
					hookEventName: "PreToolUse",
					turnId: "turn-1",
					toolUseId: "delayed-tool",
					deliveryIndex: 12,
					occurredAt: 150,
				}),
			),
		).toEqual({ accepted: false, reason: "stale_observation" });
		expect(
			evaluateHookEventOrder(
				state,
				hook({
					event: "activity",
					hookEventName: "PreToolUse",
					turnId: "turn-2",
					toolUseId: "new-tool",
					deliveryIndex: 13,
					occurredAt: 300,
				}),
			),
		).toEqual({ accepted: true });

		const observations = [firstTool, rootStop]
			.map(createProviderHookOrderObservation)
			.filter((observation) => observation !== null);
		const restored = restoreHookEventOrderState({
			sessionInstanceId: SESSION_INSTANCE_ID,
			observations,
			recentDeliveryIds: observations.map((observation) => observation.deliveryId),
			outstandingInteraction: null,
		});
		expect(
			evaluateHookEventOrder(
				restored,
				hook({
					event: "activity",
					hookEventName: "PreToolUse",
					turnId: "turn-1",
					toolUseId: "restored-delayed-tool",
					deliveryIndex: 14,
					occurredAt: 150,
				}),
			),
		).toEqual({ accepted: false, reason: "stale_observation" });
	});

	it("rejects an identity-poor Stop that does not follow the active turn", () => {
		const state = createHookEventOrderState(SESSION_INSTANCE_ID);
		acceptAndCommit(
			state,
			hook({
				event: "activity",
				hookEventName: "PreToolUse",
				turnId: "turn-1",
				deliveryIndex: 20,
				occurredAt: 200,
			}),
		);

		expect(
			evaluateHookEventOrder(
				state,
				hook({ event: "to_review", hookEventName: "Stop", deliveryIndex: 21, occurredAt: 200 }),
			),
		).toEqual({ accepted: false, reason: "stale_observation" });
	});

	it("does not let a delayed compact start arrive after compact completion", () => {
		const state = createHookEventOrderState(SESSION_INSTANCE_ID);
		acceptAndCommit(
			state,
			hook({
				event: "to_review",
				hookEventName: "PostCompact",
				turnId: "turn-1",
				deliveryIndex: 2,
				occurredAt: 200,
			}),
		);

		expect(
			evaluateHookEventOrder(
				state,
				hook({
					event: "to_in_progress",
					hookEventName: "PreCompact",
					turnId: "turn-1",
					deliveryIndex: 1,
					occurredAt: 100,
				}),
			),
		).toEqual({ accepted: false, reason: "stale_observation" });
	});

	it("accepts the normal manual compact lifecycle", () => {
		const state = createHookEventOrderState(SESSION_INSTANCE_ID);
		acceptAndCommit(
			state,
			hook({
				event: "to_in_progress",
				hookEventName: "PreCompact",
				turnId: "turn-1",
				deliveryIndex: 1,
				occurredAt: 100,
			}),
		);
		acceptAndCommit(
			state,
			hook({
				event: "to_review",
				hookEventName: "PostCompact",
				turnId: "turn-1",
				deliveryIndex: 2,
				occurredAt: 200,
			}),
		);

		expect(state.activeTurnLatestCompactOccurredAt).toBe(200);
	});

	it("accepts the normal permission, completion, and Stop sequence", () => {
		const state = createHookEventOrderState(SESSION_INSTANCE_ID);
		acceptAndCommit(
			state,
			hook({
				event: "to_review",
				hookEventName: "PermissionRequest",
				turnId: "turn-1",
				toolName: "Bash",
				deliveryIndex: 1,
			}),
		);
		acceptAndCommit(
			state,
			hook({
				event: "to_in_progress",
				hookEventName: "PostToolUse",
				turnId: "turn-1",
				toolName: "Bash",
				toolUseId: "tool-1",
				deliveryIndex: 2,
			}),
		);
		acceptAndCommit(state, hook({ event: "to_review", hookEventName: "Stop", turnId: "turn-1", deliveryIndex: 3 }));

		expect(state.activeTurnCompleted).toBe(true);
		expect(state.pendingPermission).toBeNull();
	});
});

describe("Pi hook event ordering", () => {
	it.each(["AgentSettled", "Interrupt", "StopFailure"])("uses %s as the run settlement boundary", (hookEventName) => {
		const state = createHookEventOrderState(SESSION_INSTANCE_ID);
		acceptAndCommit(
			state,
			hook({
				source: "pi",
				event: "to_in_progress",
				hookEventName: "AgentStart",
				turnId: "run-1",
				deliveryIndex: 100,
				occurredAt: 100,
			}),
		);
		acceptAndCommit(
			state,
			hook({
				source: "pi",
				event: "activity",
				hookEventName: "AgentEnd",
				turnId: "run-1",
				deliveryIndex: 101,
				occurredAt: 200,
			}),
		);
		expect(state.activePiRunCompleted).toBe(false);

		acceptAndCommit(
			state,
			hook({
				source: "pi",
				event: "to_review",
				hookEventName,
				turnId: "run-1",
				deliveryIndex: 102,
				occurredAt: 300,
			}),
		);
		expect(state.activePiRunCompleted).toBe(true);
		expect(
			evaluateHookEventOrder(
				state,
				hook({
					source: "pi",
					event: "activity",
					hookEventName: "ToolExecutionEnd",
					turnId: "run-1",
					toolUseId: "tool-1",
					deliveryIndex: 103,
					occurredAt: 250,
				}),
			),
		).toEqual({ accepted: false, reason: "completed_turn" });
	});

	it("restores an interrupted run boundary and permits only a later run", () => {
		const inputs = [
			hook({
				source: "pi",
				event: "to_in_progress",
				hookEventName: "AgentStart",
				turnId: "run-1",
				deliveryIndex: 100,
			}),
			hook({ source: "pi", event: "to_review", hookEventName: "Interrupt", turnId: "run-1", deliveryIndex: 101 }),
		];
		const state = restoreCommittedOrder(inputs);
		expect(state.activePiRunCompleted).toBe(true);
		for (const hookEventName of ["AgentStart", "ToolExecutionStart", "AgentSettled"]) {
			expect(
				evaluateHookEventOrder(
					state,
					hook({ source: "pi", event: "activity", hookEventName, turnId: "run-1", deliveryIndex: 102 }),
				),
			).toEqual({ accepted: false, reason: "completed_turn" });
		}
		acceptAndCommit(
			state,
			hook({
				source: "pi",
				event: "to_in_progress",
				hookEventName: "AgentStart",
				turnId: "run-2",
				deliveryIndex: 103,
			}),
		);
		expect(state.activePiRunId).toBe("run-2");
		expect(state.activePiRunCompleted).toBe(false);
	});

	it("rejects stale Pi tool and run identities", () => {
		const state = createHookEventOrderState(SESSION_INSTANCE_ID);
		acceptAndCommit(
			state,
			hook({
				source: "pi",
				event: "to_in_progress",
				hookEventName: "PermissionResolved",
				turnId: "run-1",
				toolUseId: "tool-1",
				deliveryIndex: 110,
				occurredAt: 200,
			}),
		);
		expect(
			evaluateHookEventOrder(
				state,
				hook({
					source: "pi",
					event: "to_review",
					hookEventName: "PermissionRequest",
					turnId: "run-1",
					toolUseId: "tool-1",
					deliveryIndex: 111,
					occurredAt: 100,
				}),
			),
		).toEqual({ accepted: false, reason: "completed_tool" });

		acceptAndCommit(
			state,
			hook({
				source: "pi",
				event: "to_in_progress",
				hookEventName: "AgentStart",
				turnId: "run-2",
				deliveryIndex: 112,
				occurredAt: 300,
			}),
		);
		expect(
			evaluateHookEventOrder(
				state,
				hook({
					source: "pi",
					event: "to_review",
					hookEventName: "AgentSettled",
					turnId: "run-1",
					deliveryIndex: 113,
					occurredAt: 250,
				}),
			),
		).toEqual({ accepted: false, reason: "stale_turn" });
	});
});

describe("Claude hook event ordering", () => {
	it("retires an answered permission identity and rejects older delayed requests", () => {
		const state = createHookEventOrderState(SESSION_INSTANCE_ID);
		acceptAndCommit(
			state,
			hook({
				source: "claude",
				event: "activity",
				hookEventName: "PreToolUse",
				promptId: "prompt-1",
				toolUseId: "tool-1",
				toolName: "Bash",
				deliveryIndex: 1,
				occurredAt: 100,
			}),
		);
		recordHookUserSubmission(state, 200, {
			provider: "claude",
			kind: "permission",
			status: "waiting",
			requestEventName: "PermissionRequest",
			openedAt: 110,
			updatedAt: 110,
			responseSubmittedAt: null,
			responseKind: null,
			sessionInstanceId: SESSION_INSTANCE_ID,
			providerSessionId: "session-1",
			turnId: null,
			promptId: "prompt-1",
			toolUseId: "tool-1",
			elicitationId: null,
			providerAgentId: null,
			toolName: "Bash",
		});

		expect(
			correlateClaudePermissionToolUseId(
				state,
				hook({
					source: "claude",
					event: "to_review",
					hookEventName: "PermissionRequest",
					promptId: "prompt-1",
					toolName: "Bash",
					deliveryIndex: 2,
					occurredAt: 210,
				}),
			),
		).toBeNull();
		expect(
			evaluateHookEventOrder(
				state,
				hook({
					source: "claude",
					event: "to_review",
					hookEventName: "PermissionRequest",
					promptId: "prompt-1",
					toolName: "Bash",
					deliveryIndex: 3,
					occurredAt: 150,
				}),
			),
		).toEqual({ accepted: false, reason: "resolved_by_user_input" });
	});
	it("correlates PermissionRequest with exactly one preceding PreToolUse", () => {
		const state = createHookEventOrderState(SESSION_INSTANCE_ID);
		acceptAndCommit(
			state,
			hook({
				source: "claude",
				event: "activity",
				hookEventName: "PreToolUse",
				promptId: "prompt-1",
				toolName: "Bash",
				toolUseId: "tool-1",
				deliveryIndex: 1,
				occurredAt: 100,
			}),
		);
		const permission = hook({
			source: "claude",
			event: "to_review",
			hookEventName: "PermissionRequest",
			promptId: "prompt-1",
			toolName: "Bash",
			deliveryIndex: 2,
			occurredAt: 110,
		});

		expect(correlateClaudePermissionToolUseId(state, permission)).toBe("tool-1");
	});

	it("fails closed when parallel matching tool uses make permission correlation ambiguous", () => {
		const state = createHookEventOrderState(SESSION_INSTANCE_ID);
		for (const [index, toolUseId] of ["tool-1", "tool-2"].entries()) {
			acceptAndCommit(
				state,
				hook({
					source: "claude",
					event: "activity",
					hookEventName: "PreToolUse",
					promptId: "prompt-1",
					toolName: "Bash",
					toolUseId,
					deliveryIndex: 10 + index,
					occurredAt: 100 + index,
				}),
			);
		}
		const permission = hook({
			source: "claude",
			event: "to_review",
			hookEventName: "PermissionRequest",
			promptId: "prompt-1",
			toolName: "Bash",
			deliveryIndex: 12,
			occurredAt: 110,
		});

		expect(correlateClaudePermissionToolUseId(state, permission)).toBeNull();
	});

	it("rejects a delayed permission after the matching Claude tool completed", () => {
		const state = createHookEventOrderState(SESSION_INSTANCE_ID);
		acceptAndCommit(
			state,
			hook({
				source: "claude",
				event: "activity",
				hookEventName: "PreToolUse",
				promptId: "prompt-1",
				toolName: "Bash",
				toolUseId: "tool-1",
				deliveryIndex: 20,
				occurredAt: 100,
			}),
		);
		acceptAndCommit(
			state,
			hook({
				source: "claude",
				event: "to_in_progress",
				hookEventName: "PostToolUse",
				promptId: "prompt-1",
				toolName: "Bash",
				toolUseId: "tool-1",
				deliveryIndex: 21,
				occurredAt: 200,
			}),
		);

		expect(
			evaluateHookEventOrder(
				state,
				hook({
					source: "claude",
					event: "to_review",
					hookEventName: "PermissionRequest",
					promptId: "prompt-1",
					toolName: "Bash",
					deliveryIndex: 22,
					occurredAt: 150,
				}),
			),
		).toEqual({ accepted: false, reason: "completed_tool" });
	});

	it("rejects hooks from a prior Claude prompt after a newer prompt begins", () => {
		const state = createHookEventOrderState(SESSION_INSTANCE_ID);
		acceptAndCommit(
			state,
			hook({
				source: "claude",
				event: "to_in_progress",
				hookEventName: "UserPromptSubmit",
				promptId: "prompt-2",
				deliveryIndex: 30,
				occurredAt: 300,
			}),
		);

		expect(
			evaluateHookEventOrder(
				state,
				hook({
					source: "claude",
					event: "to_review",
					hookEventName: "Stop",
					promptId: "prompt-1",
					deliveryIndex: 31,
					occurredAt: 200,
				}),
			),
		).toEqual({ accepted: false, reason: "stale_prompt" });
	});

	it("uses an identity-poor root Stop as a durable active-prompt completion barrier", () => {
		const state = createHookEventOrderState(SESSION_INSTANCE_ID);
		const firstTool = hook({
			source: "claude",
			event: "activity",
			hookEventName: "PreToolUse",
			promptId: "prompt-1",
			toolUseId: "tool-1",
			deliveryIndex: 35,
			occurredAt: 100,
		});
		const rootStop = hook({
			source: "claude",
			event: "to_review",
			hookEventName: "Stop",
			deliveryIndex: 36,
			occurredAt: 200,
		});
		acceptAndCommit(state, firstTool);
		acceptAndCommit(state, rootStop);

		expect(
			evaluateHookEventOrder(
				state,
				hook({
					source: "claude",
					event: "activity",
					hookEventName: "PreToolUse",
					promptId: "prompt-1",
					toolUseId: "delayed-tool",
					deliveryIndex: 37,
					occurredAt: 150,
				}),
			),
		).toEqual({ accepted: false, reason: "stale_observation" });
		expect(
			evaluateHookEventOrder(
				state,
				hook({
					source: "claude",
					event: "activity",
					hookEventName: "PreToolUse",
					promptId: "prompt-2",
					toolUseId: "new-tool",
					deliveryIndex: 38,
					occurredAt: 300,
				}),
			),
		).toEqual({ accepted: true });

		const observations = [firstTool, rootStop]
			.map(createProviderHookOrderObservation)
			.filter((observation) => observation !== null);
		const restored = restoreHookEventOrderState({
			sessionInstanceId: SESSION_INSTANCE_ID,
			observations,
			recentDeliveryIds: observations.map((observation) => observation.deliveryId),
			outstandingInteraction: null,
		});
		expect(
			evaluateHookEventOrder(
				restored,
				hook({
					source: "claude",
					event: "activity",
					hookEventName: "PreToolUse",
					promptId: "prompt-1",
					toolUseId: "restored-delayed-tool",
					deliveryIndex: 39,
					occurredAt: 150,
				}),
			),
		).toEqual({ accepted: false, reason: "stale_observation" });
	});

	it("does not retire a Claude prompt for a root Stop still waiting on background work", () => {
		const state = createHookEventOrderState(SESSION_INSTANCE_ID);
		const promptStart = hook({
			source: "claude",
			event: "to_in_progress",
			hookEventName: "UserPromptSubmit",
			promptId: "prompt-1",
			deliveryIndex: 60,
			occurredAt: 100,
		});
		const pendingBackgroundStop = hook({
			source: "claude",
			event: "activity",
			hookEventName: "Stop",
			promptId: "prompt-1",
			deliveryIndex: 61,
			occurredAt: 200,
		});
		const subagentStop = hook({
			source: "claude",
			event: "activity",
			hookEventName: "SubagentStop",
			promptId: "prompt-1",
			providerAgentId: "background-1",
			deliveryIndex: 62,
			occurredAt: 300,
		});
		const completedStop = hook({
			source: "claude",
			event: "to_review",
			hookEventName: "Stop",
			promptId: "prompt-1",
			deliveryIndex: 63,
			occurredAt: 400,
		});

		for (const input of [promptStart, pendingBackgroundStop, subagentStop, completedStop]) {
			acceptAndCommit(state, input);
		}
		expect(state.retiredClaudePromptIds.has("prompt-1")).toBe(true);
		expect(state.latestClaudeRootCompletionOccurredAt).toBe(400);
	});

	it("keeps a Claude prompt admissible after a root Stop that left only unbounded background work", () => {
		const promptStart = hook({
			source: "claude",
			event: "to_in_progress",
			hookEventName: "UserPromptSubmit",
			promptId: "prompt-1",
			deliveryIndex: 70,
			occurredAt: 100,
		});
		const shellOnlyStop = hook({
			source: "claude",
			event: "to_review",
			hookEventName: "Stop",
			promptId: "prompt-1",
			unboundedBackgroundWorkPending: true,
			deliveryIndex: 71,
			occurredAt: 200,
		});
		const wokenTool = hook({
			source: "claude",
			event: "to_in_progress",
			hookEventName: "PreToolUse",
			promptId: "prompt-1",
			toolUseId: "woken-tool",
			deliveryIndex: 72,
			occurredAt: 300,
		});
		const completedStop = hook({
			source: "claude",
			event: "to_review",
			hookEventName: "Stop",
			promptId: "prompt-1",
			deliveryIndex: 73,
			occurredAt: 400,
		});

		const state = createHookEventOrderState(SESSION_INSTANCE_ID);
		acceptAndCommit(state, promptStart);
		acceptAndCommit(state, shellOnlyStop);
		expect(state.retiredClaudePromptIds.has("prompt-1")).toBe(false);

		const observations = [promptStart, shellOnlyStop]
			.map(createProviderHookOrderObservation)
			.filter((observation) => observation !== null);
		const restored = restoreHookEventOrderState({
			sessionInstanceId: SESSION_INSTANCE_ID,
			observations,
			recentDeliveryIds: observations.map((observation) => observation.deliveryId),
			outstandingInteraction: null,
		});
		expect(restored.retiredClaudePromptIds.has("prompt-1")).toBe(false);

		acceptAndCommit(state, wokenTool);
		acceptAndCommit(state, completedStop);
		expect(state.retiredClaudePromptIds.has("prompt-1")).toBe(true);
	});

	it("rejects delayed elicitation requests after their native result", () => {
		const state = createHookEventOrderState(SESSION_INSTANCE_ID);
		acceptAndCommit(
			state,
			hook({
				source: "claude",
				event: "to_in_progress",
				hookEventName: "ElicitationResult",
				promptId: "prompt-1",
				elicitationId: "elicitation-1",
				deliveryIndex: 40,
				occurredAt: 200,
			}),
		);

		expect(
			evaluateHookEventOrder(
				state,
				hook({
					source: "claude",
					event: "to_review",
					hookEventName: "Elicitation",
					promptId: "prompt-1",
					elicitationId: "elicitation-1",
					deliveryIndex: 41,
					occurredAt: 100,
				}),
			),
		).toEqual({ accepted: false, reason: "completed_interaction" });
		expect(
			evaluateHookEventOrder(
				state,
				hook({
					source: "claude",
					event: "to_review",
					hookEventName: "Notification",
					notificationType: "elicitation_dialog",
					promptId: "prompt-1",
					deliveryIndex: 42,
					occurredAt: 150,
				}),
			),
		).toEqual({ accepted: false, reason: "completed_interaction" });
	});

	it("rejects a delayed unscoped elicitation after its native result", () => {
		const state = createHookEventOrderState(SESSION_INSTANCE_ID);
		acceptAndCommit(
			state,
			hook({
				source: "claude",
				event: "to_in_progress",
				hookEventName: "ElicitationResult",
				deliveryIndex: 50,
				occurredAt: 200,
			}),
		);

		expect(
			evaluateHookEventOrder(
				state,
				hook({
					source: "claude",
					event: "to_review",
					hookEventName: "Elicitation",
					deliveryIndex: 51,
					occurredAt: 100,
				}),
			),
		).toEqual({ accepted: false, reason: "completed_interaction" });
	});
});

describe("Claude rendered interruption ordering", () => {
	const claude = (input: Omit<Parameters<typeof hook>[0], "source">) => hook({ source: "claude", ...input });

	it("closes interrupted tools and refuses identity-free work until a new prompt", () => {
		const state = createHookEventOrderState(SESSION_INSTANCE_ID);
		acceptAndCommit(state, claude({ event: "to_in_progress", hookEventName: "UserPromptSubmit", deliveryIndex: 1 }));
		acceptAndCommit(
			state,
			claude({ event: "activity", hookEventName: "PreToolUse", toolUseId: "tool-1", deliveryIndex: 2 }),
		);
		recordClaudeInterruptKey(state, 250);
		expect(canApplyClaudeRenderedInterruption(state)).toBe(true);
		retireInterruptedClaudePrompt(state, 300);

		expect(
			evaluateHookEventOrder(
				state,
				claude({
					event: "to_in_progress",
					hookEventName: "PostToolUseFailure",
					toolUseId: "tool-1",
					deliveryIndex: 3,
				}),
			),
		).toEqual({ accepted: false, reason: "interrupted_prompt" });
		expect(
			evaluateHookEventOrder(
				state,
				claude({ event: "to_in_progress", hookEventName: "PostToolUse", toolUseId: "tool-9", deliveryIndex: 4 }),
			),
		).toEqual({ accepted: false, reason: "interrupted_prompt" });
		expect(
			evaluateHookEventOrder(
				state,
				claude({
					event: "to_in_progress",
					hookEventName: "PreToolUse",
					providerAgentId: "agent-1",
					deliveryIndex: 5,
				}),
			),
		).toEqual({ accepted: true });

		acceptAndCommit(state, claude({ event: "to_in_progress", hookEventName: "UserPromptSubmit", deliveryIndex: 6 }));
		// The interrupted tool stays closed after the next prompt begins.
		expect(
			evaluateHookEventOrder(
				state,
				claude({
					event: "to_in_progress",
					hookEventName: "PostToolUseFailure",
					toolUseId: "tool-1",
					deliveryIndex: 8,
				}),
			),
		).toEqual({ accepted: false, reason: "completed_tool" });
		expect(
			evaluateHookEventOrder(
				state,
				claude({ event: "to_in_progress", hookEventName: "PostToolUse", toolUseId: "tool-10", deliveryIndex: 7 }),
			),
		).toEqual({ accepted: true });
	});

	it("retires the interrupted prompt and admits a newer one", () => {
		const state = createHookEventOrderState(SESSION_INSTANCE_ID);
		acceptAndCommit(
			state,
			claude({ event: "to_in_progress", hookEventName: "UserPromptSubmit", promptId: "prompt-1", deliveryIndex: 1 }),
		);
		recordClaudeInterruptKey(state, 150);
		retireInterruptedClaudePrompt(state, 200);
		expect(
			evaluateHookEventOrder(
				state,
				claude({
					event: "to_in_progress",
					hookEventName: "PostToolUseFailure",
					promptId: "prompt-1",
					deliveryIndex: 2,
				}),
			),
		).toEqual({ accepted: false, reason: "completed_prompt" });
		expect(
			evaluateHookEventOrder(
				state,
				claude({
					event: "to_in_progress",
					hookEventName: "UserPromptSubmit",
					promptId: "prompt-2",
					deliveryIndex: 3,
				}),
			),
		).toEqual({ accepted: true });
	});

	it("drops an interruption when a newer foreground prompt follows the Escape", () => {
		const state = createHookEventOrderState(SESSION_INSTANCE_ID);
		acceptAndCommit(
			state,
			claude({ event: "to_in_progress", hookEventName: "UserPromptSubmit", promptId: "prompt-1", deliveryIndex: 1 }),
		);
		recordClaudeInterruptKey(state, 150);
		acceptAndCommit(
			state,
			claude({ event: "to_in_progress", hookEventName: "UserPromptSubmit", promptId: "prompt-2", deliveryIndex: 2 }),
		);
		expect(canApplyClaudeRenderedInterruption(state)).toBe(false);

		const withoutIds = createHookEventOrderState(SESSION_INSTANCE_ID);
		recordClaudeInterruptKey(withoutIds, 100);
		acceptAndCommit(
			withoutIds,
			claude({ event: "to_in_progress", hookEventName: "UserPromptSubmit", deliveryIndex: 3 }),
		);
		expect(canApplyClaudeRenderedInterruption(withoutIds)).toBe(false);
		expect(canApplyClaudeRenderedInterruption(createHookEventOrderState(SESSION_INSTANCE_ID))).toBe(false);
	});

	it("keeps a prompt with unbounded background work wakeable after an interruption", () => {
		const state = createHookEventOrderState(SESSION_INSTANCE_ID);
		acceptAndCommit(
			state,
			claude({ event: "to_in_progress", hookEventName: "UserPromptSubmit", promptId: "prompt-1", deliveryIndex: 1 }),
		);
		acceptAndCommit(
			state,
			claude({
				event: "to_review",
				hookEventName: "Stop",
				promptId: "prompt-1",
				unboundedBackgroundWorkPending: true,
				deliveryIndex: 2,
			}),
		);
		acceptAndCommit(
			state,
			claude({
				event: "activity",
				hookEventName: "PreToolUse",
				promptId: "prompt-1",
				toolUseId: "tool-1",
				deliveryIndex: 3,
			}),
		);
		recordClaudeInterruptKey(state, 350);
		retireInterruptedClaudePrompt(state, 400);

		expect(
			evaluateHookEventOrder(
				state,
				claude({
					event: "to_in_progress",
					hookEventName: "PostToolUse",
					promptId: "prompt-1",
					toolUseId: "tool-1",
					deliveryIndex: 4,
				}),
			),
		).toEqual({ accepted: false, reason: "completed_tool" });
		expect(
			evaluateHookEventOrder(
				state,
				claude({
					event: "to_in_progress",
					hookEventName: "PreToolUse",
					promptId: "prompt-1",
					toolUseId: "tool-2",
					deliveryIndex: 5,
				}),
			),
		).toEqual({ accepted: true });
	});
});

describe("durable ordering compaction", () => {
	function observationsOf(inputs: readonly RuntimeHookIngestRequest[]) {
		return inputs.flatMap((input) => {
			const observation = createProviderHookOrderObservation(input);
			return observation ? [observation] : [];
		});
	}

	function restoreFrom(observations: ReturnType<typeof observationsOf>) {
		return restoreHookEventOrderState({
			sessionInstanceId: SESSION_INSTANCE_ID,
			observations,
			// Delivery dedupe is a separate window; probes use fresh delivery ids.
			recentDeliveryIds: [],
			outstandingInteraction: null,
		});
	}

	function expectEquivalentReplay(
		inputs: readonly RuntimeHookIngestRequest[],
		probes: readonly RuntimeHookIngestRequest[],
	): ReturnType<typeof observationsOf> {
		const full = observationsOf(inputs);
		const compacted = compactProviderHookOrderObservations(full, 512);
		const fullState = restoreFrom(full);
		const compactedState = restoreFrom(compacted);
		for (const probe of probes) {
			expect(evaluateHookEventOrder(compactedState, probe)).toEqual(evaluateHookEventOrder(fullState, probe));
		}
		return compacted;
	}

	it("keeps one Claude tool identity behind Stop so prompt-less replay decisions stay equivalent", () => {
		const claude = (input: Omit<Parameters<typeof hook>[0], "source">) => hook({ source: "claude", ...input });
		const inputs = [
			claude({ event: "to_in_progress", hookEventName: "UserPromptSubmit", promptId: "p1", deliveryIndex: 1 }),
			claude({
				event: "activity",
				hookEventName: "PreToolUse",
				promptId: "p1",
				toolUseId: "t1",
				toolName: "Bash",
				deliveryIndex: 2,
			}),
			claude({
				event: "activity",
				hookEventName: "PostToolUse",
				promptId: "p1",
				toolUseId: "t1",
				toolName: "Bash",
				deliveryIndex: 3,
			}),
			claude({
				event: "activity",
				hookEventName: "PreToolUse",
				promptId: "p1",
				toolUseId: "t2",
				toolName: "Read",
				deliveryIndex: 4,
			}),
			claude({
				event: "activity",
				hookEventName: "PostToolUse",
				promptId: "p1",
				toolUseId: "t2",
				toolName: "Read",
				deliveryIndex: 5,
			}),
			claude({ event: "to_review", hookEventName: "Stop", promptId: "p1", deliveryIndex: 6 }),
			claude({ event: "to_in_progress", hookEventName: "UserPromptSubmit", promptId: "p2", deliveryIndex: 7 }),
			claude({
				event: "activity",
				hookEventName: "PreToolUse",
				promptId: "p2",
				toolUseId: "t3",
				toolName: "Edit",
				deliveryIndex: 8,
			}),
			claude({
				event: "activity",
				hookEventName: "PostToolUse",
				promptId: "p2",
				toolUseId: "t3",
				toolName: "Edit",
				deliveryIndex: 9,
			}),
		];
		const compacted = expectEquivalentReplay(inputs, [
			claude({
				event: "activity",
				hookEventName: "PostToolUse",
				promptId: "p1",
				toolUseId: "t1",
				deliveryIndex: 20,
				occurredAt: 350,
			}),
			claude({
				event: "activity",
				hookEventName: "PreToolUse",
				promptId: "p1",
				toolUseId: "t9",
				deliveryIndex: 21,
				occurredAt: 1_000,
			}),
			claude({
				event: "activity",
				hookEventName: "PostToolUse",
				promptId: "p2",
				toolUseId: "t3",
				deliveryIndex: 22,
				occurredAt: 1_000,
			}),
			claude({
				event: "to_review",
				hookEventName: "PermissionRequest",
				promptId: "p2",
				toolName: "Edit",
				deliveryIndex: 23,
				occurredAt: 850,
			}),
			claude({
				event: "activity",
				hookEventName: "PreToolUse",
				promptId: "p2",
				toolUseId: "t4",
				deliveryIndex: 24,
				occurredAt: 1_000,
			}),
			claude({ event: "to_review", hookEventName: "Stop", deliveryIndex: 25, occurredAt: 1_000 }),
			claude({
				event: "activity",
				hookEventName: "PreToolUse",
				toolUseId: "t1",
				deliveryIndex: 26,
				occurredAt: 1_000,
			}),
			claude({
				event: "to_in_progress",
				hookEventName: "PostToolUse",
				toolUseId: "t2",
				deliveryIndex: 27,
				occurredAt: 1_000,
			}),
		]);
		expect(compacted.map((observation) => observation.deliveryId)).toEqual(
			[1, 3, 5, 6, 7, 8, 9].map((index) => delivery(index, 0).id),
		);
	});

	it("keeps Claude tool history when the Stop left unbounded background work", () => {
		const claude = (input: Omit<Parameters<typeof hook>[0], "source">) => hook({ source: "claude", ...input });
		const observations = observationsOf([
			claude({ event: "to_in_progress", hookEventName: "UserPromptSubmit", promptId: "p1", deliveryIndex: 1 }),
			claude({ event: "activity", hookEventName: "PreToolUse", promptId: "p1", toolUseId: "t1", deliveryIndex: 2 }),
			claude({ event: "activity", hookEventName: "PostToolUse", promptId: "p1", toolUseId: "t1", deliveryIndex: 3 }),
			claude({
				event: "to_review",
				hookEventName: "Stop",
				promptId: "p1",
				unboundedBackgroundWorkPending: true,
				deliveryIndex: 4,
			}),
		]);
		expect(compactProviderHookOrderObservations(observations, 512)).toHaveLength(4);
	});

	it("keeps one tool observation for a prompt identity no other observation carries", () => {
		const claude = (input: Omit<Parameters<typeof hook>[0], "source">) => hook({ source: "claude", ...input });
		const inputs = [
			claude({ event: "activity", hookEventName: "PreToolUse", promptId: "p1", toolUseId: "t1", deliveryIndex: 1 }),
			claude({ event: "activity", hookEventName: "PostToolUse", promptId: "p1", toolUseId: "t1", deliveryIndex: 2 }),
			claude({ event: "to_review", hookEventName: "Stop", deliveryIndex: 3 }),
		];
		const compacted = expectEquivalentReplay(inputs, [
			claude({
				event: "activity",
				hookEventName: "PreToolUse",
				promptId: "p1",
				toolUseId: "t5",
				deliveryIndex: 20,
				occurredAt: 1_000,
			}),
		]);
		expect(compacted.map((observation) => observation.deliveryId)).toEqual(
			[2, 3].map((index) => delivery(index, 0).id),
		);
	});

	it("keeps a background wake's re-activation so a later prompt-less Stop still retires the prompt", () => {
		const claude = (input: Omit<Parameters<typeof hook>[0], "source">) => hook({ source: "claude", ...input });
		const inputs = [
			claude({ event: "to_in_progress", hookEventName: "UserPromptSubmit", promptId: "p1", deliveryIndex: 1 }),
			claude({ event: "activity", hookEventName: "PreToolUse", promptId: "p1", toolUseId: "t1", deliveryIndex: 2 }),
			claude({ event: "activity", hookEventName: "PostToolUse", promptId: "p1", toolUseId: "t1", deliveryIndex: 3 }),
			claude({
				event: "to_review",
				hookEventName: "Stop",
				promptId: "p1",
				unboundedBackgroundWorkPending: true,
				deliveryIndex: 4,
			}),
			claude({ event: "activity", hookEventName: "PreToolUse", promptId: "p1", toolUseId: "t2", deliveryIndex: 5 }),
			claude({ event: "activity", hookEventName: "PostToolUse", promptId: "p1", toolUseId: "t2", deliveryIndex: 6 }),
			claude({ event: "to_review", hookEventName: "Stop", deliveryIndex: 7 }),
		];
		const compacted = expectEquivalentReplay(inputs, [
			claude({
				event: "activity",
				hookEventName: "PreToolUse",
				promptId: "p1",
				toolUseId: "t9",
				deliveryIndex: 20,
				occurredAt: 1_000,
			}),
		]);
		expect(compacted.map((observation) => observation.deliveryId)).toEqual(
			[1, 3, 4, 6, 7].map((index) => delivery(index, 0).id),
		);
	});

	it("drops Codex tool observations behind a turn end without changing replay decisions", () => {
		const inputs = [
			hook({ event: "to_in_progress", hookEventName: "UserPromptSubmit", turnId: "turn-1", deliveryIndex: 1 }),
			hook({
				event: "activity",
				hookEventName: "PreToolUse",
				turnId: "turn-1",
				toolUseId: "c1",
				toolName: "shell",
				deliveryIndex: 2,
			}),
			hook({
				event: "activity",
				hookEventName: "PostToolUse",
				turnId: "turn-1",
				toolUseId: "c1",
				toolName: "shell",
				deliveryIndex: 3,
			}),
			hook({ event: "to_review", hookEventName: "Stop", turnId: "turn-1", deliveryIndex: 4 }),
			hook({ event: "to_in_progress", hookEventName: "UserPromptSubmit", turnId: "turn-2", deliveryIndex: 5 }),
			hook({
				event: "activity",
				hookEventName: "PreToolUse",
				turnId: "turn-2",
				toolUseId: "c2",
				toolName: "shell",
				deliveryIndex: 6,
			}),
		];
		const compacted = expectEquivalentReplay(inputs, [
			hook({
				event: "activity",
				hookEventName: "PostToolUse",
				turnId: "turn-1",
				toolUseId: "c1",
				toolName: "shell",
				deliveryIndex: 20,
				occurredAt: 1_000,
			}),
			hook({
				event: "to_review",
				hookEventName: "PermissionRequest",
				turnId: "turn-2",
				toolName: "shell",
				deliveryIndex: 21,
				occurredAt: 700,
			}),
			hook({
				event: "activity",
				hookEventName: "PostToolUse",
				turnId: "turn-2",
				toolUseId: "c2",
				toolName: "shell",
				deliveryIndex: 22,
				occurredAt: 700,
			}),
			hook({ event: "to_review", hookEventName: "Stop", turnId: "turn-2", deliveryIndex: 23, occurredAt: 700 }),
		]);
		expect(compacted).toHaveLength(4);
	});

	it("drops tool observations inside a settled Pi run without changing replay decisions", () => {
		const pi = (input: Omit<Parameters<typeof hook>[0], "source">) => hook({ source: "pi", ...input });
		const inputs = [
			pi({ event: "to_in_progress", hookEventName: "AgentStart", turnId: "run-1", deliveryIndex: 1 }),
			pi({
				event: "activity",
				hookEventName: "ToolExecutionStart",
				turnId: "run-1",
				toolUseId: "x1",
				deliveryIndex: 2,
			}),
			pi({
				event: "activity",
				hookEventName: "ToolExecutionEnd",
				turnId: "run-1",
				toolUseId: "x1",
				deliveryIndex: 3,
			}),
			pi({ event: "to_review", hookEventName: "AgentSettled", turnId: "run-1", deliveryIndex: 4 }),
			pi({ event: "to_in_progress", hookEventName: "AgentStart", turnId: "run-2", deliveryIndex: 5 }),
			pi({
				event: "activity",
				hookEventName: "ToolExecutionStart",
				turnId: "run-2",
				toolUseId: "x2",
				deliveryIndex: 6,
			}),
			pi({
				event: "activity",
				hookEventName: "ToolExecutionEnd",
				turnId: "run-2",
				toolUseId: "x2",
				deliveryIndex: 7,
			}),
		];
		const compacted = expectEquivalentReplay(inputs, [
			pi({
				event: "activity",
				hookEventName: "ToolExecutionEnd",
				turnId: "run-1",
				toolUseId: "x1",
				deliveryIndex: 20,
				occurredAt: 1_000,
			}),
			pi({
				event: "activity",
				hookEventName: "ToolExecutionEnd",
				turnId: "run-2",
				toolUseId: "x2",
				deliveryIndex: 21,
				occurredAt: 1_000,
			}),
			pi({
				event: "activity",
				hookEventName: "ToolExecutionStart",
				turnId: "run-2",
				toolUseId: "x3",
				deliveryIndex: 22,
				occurredAt: 1_000,
			}),
		]);
		expect(compacted.map((observation) => observation.deliveryId)).toEqual(
			[1, 4, 5, 6, 7].map((index) => delivery(index, 0).id),
		);
	});

	it("caps open-turn history at the newest entries", () => {
		const claude = (input: Omit<Parameters<typeof hook>[0], "source">) => hook({ source: "claude", ...input });
		const observations = observationsOf(
			Array.from({ length: 10 }, (_, index) =>
				claude({
					event: "activity",
					hookEventName: "PreToolUse",
					promptId: "p1",
					toolUseId: `t${index}`,
					deliveryIndex: index + 1,
				}),
			),
		);
		expect(compactProviderHookOrderObservations(observations, 4)).toEqual(observations.slice(-4));
	});
});
