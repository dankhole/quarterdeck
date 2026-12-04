import { createHash } from "node:crypto";
import type { RuntimeProjectBoardCommand } from "../core";
import type { PersistedTaskLifecycleOperation } from "./project-task-lifecycle-operation-store";

export type LifecycleBoardStep = "create" | "move" | "compensate" | "delete" | "workspace";

export function getLifecycleBoardStepCommandId(operationId: string, step: LifecycleBoardStep): string {
	const candidate = `${operationId}:${step}`;
	if (candidate.length <= 128) return candidate;
	const digest = createHash("sha256").update(operationId).digest("hex").slice(0, 32);
	return `lifecycle:${digest}:${step}`;
}

export function fingerprintBoardCommandPayload(commands: readonly unknown[]): string {
	return createHash("sha256").update(JSON.stringify(commands)).digest("hex");
}

/** Reconstruct exact historic payloads only for the affected pending lifecycle steps. */
export function getLegacyLifecycleBoardFingerprints(
	command: RuntimeProjectBoardCommand,
	operation: PersistedTaskLifecycleOperation,
	step: LifecycleBoardStep,
): string[] {
	if (operation.status !== "pending") return [];
	const intent = operation.command;
	if (step === "create" && intent.kind === "create_and_start" && command.kind === "create_task") {
		return command.columnId === "review" &&
			command.taskId === operation.taskId &&
			command.createdAt === operation.taskCreatedAt
			? [fingerprintBoardCommandPayload([{ ...command, columnId: "backlog" }])]
			: [];
	}
	if (command.kind !== "move_task" || command.taskId !== operation.taskId || command.targetIndex !== 0) return [];

	const { kind, taskId, sourceColumnId, targetColumnId, targetIndex, updatedAt } = command;
	if (intent.kind === "start" || intent.kind === "create_and_start") {
		if (step === "move" && sourceColumnId === "review" && targetColumnId === "in_progress") {
			const expectedAt = intent.kind === "start" ? operation.requestedAt : intent.startedAt;
			if (updatedAt !== expectedAt) return [];
			// Property positions matter: the former Zod shape emitted the flag before targetColumnId.
			return [
				fingerprintBoardCommandPayload([
					{ kind, taskId, sourceColumnId, expectedUnstarted: true, targetColumnId, targetIndex, updatedAt },
				]),
				fingerprintBoardCommandPayload([{ ...command, sourceColumnId: "backlog" }]),
			];
		}
		if (step === "compensate" && sourceColumnId === "in_progress" && targetColumnId === "review") {
			// Create-and-start used requestedAt after a failed launch and startedAt after
			// recovering an interrupted move. Both are recorded in the same operation.
			const timestamps = new Set([
				operation.requestedAt,
				...(intent.kind === "create_and_start" ? [intent.startedAt] : []),
			]);
			if (!timestamps.has(updatedAt)) return [];
			return [...timestamps].flatMap((at) => [
				fingerprintBoardCommandPayload([
					{ kind, taskId, sourceColumnId, unstarted: true, targetColumnId, targetIndex, updatedAt: at },
				]),
				fingerprintBoardCommandPayload([{ ...command, targetColumnId: "backlog", updatedAt: at }]),
			]);
		}
	}
	if (intent.kind === "trash" && intent.sourceColumnId === "review" && updatedAt === operation.requestedAt) {
		if (step === "move" && sourceColumnId === "review" && targetColumnId === "trash") {
			return [fingerprintBoardCommandPayload([{ ...command, sourceColumnId: "backlog" }])];
		}
		if (step === "compensate" && sourceColumnId === "trash" && targetColumnId === "review") {
			return [fingerprintBoardCommandPayload([{ ...command, targetColumnId: "backlog" }])];
		}
	}
	return [];
}
