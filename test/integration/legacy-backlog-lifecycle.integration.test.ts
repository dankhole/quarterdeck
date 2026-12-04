import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
	findCardInBoard,
	getTaskColumnId,
	type RuntimeProjectBoardCommand,
	type RuntimeTaskLifecycleCommand,
} from "../../src/core";
import { ProjectTaskLifecycleService } from "../../src/server";
import {
	loadProjectContext,
	loadProjectState,
	ProjectBoardCommandIdentityConflictError,
	ProjectBoardCommandService,
	ProjectTaskLifecycleOperationStore,
	saveProjectState,
} from "../../src/state";
import { getProjectLifecycleOperationsPath } from "../../src/state/project-state-utils";
import { initGitRepository } from "../utilities/git-env";
import { createTempDir, withTemporaryHome } from "../utilities/temp-dir";

function hash(value: unknown): string {
	return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

async function withProject(run: (fixture: Awaited<ReturnType<typeof makeFixture>>) => Promise<void>) {
	await withTemporaryHome(async () => {
		const { path, cleanup } = createTempDir("quarterdeck-retired-queue-");
		try {
			await run(await makeFixture(path));
		} finally {
			cleanup();
		}
	});
}

async function makeFixture(projectPath: string) {
	initGitRepository(projectPath);
	const { projectId, statePath } = await loadProjectContext(projectPath);
	const scope = { projectId, projectPath };
	const boardCommands = new ProjectBoardCommandService({ getAuthoritativeSessions: () => ({}) });
	const operationStore = new ProjectTaskLifecycleOperationStore();
	const startTaskSession = vi.fn();
	const stopTaskSession = vi.fn();
	return {
		scope,
		operationStore,
		boardCommands,
		startTaskSession,
		stopTaskSession,
		lifecycle: new ProjectTaskLifecycleService({ boardCommands, operationStore, startTaskSession, stopTaskSession }),
		metaPath: join(statePath, "meta.json"),
		journalPath: getProjectLifecycleOperationsPath(projectId),
	};
}

async function readMeta(metaPath: string) {
	return JSON.parse(await readFile(metaPath, "utf8")) as {
		revision: number;
		recentBoardCommands: { commandId: string; fingerprint: string; acceptedChange: boolean }[];
	};
}

async function setOldReceipts(metaPath: string, oldPayloads: Record<string, object>) {
	const meta = await readMeta(metaPath);
	for (const [commandId, payload] of Object.entries(oldPayloads)) {
		const receipt = meta.recentBoardCommands.find((item) => item.commandId === commandId);
		if (!receipt) throw new Error(`Missing receipt: ${commandId}`);
		receipt.fingerprint = hash([payload]);
	}
	await writeFile(metaPath, JSON.stringify(meta));
	return meta;
}

const CREATE_INTENT = {
	kind: "create_and_start",
	operationId: "legacy-create",
	expectedRevision: 0,
	startedAt: 200,
	task: { taskId: "task-a", prompt: "Test", baseRef: "main", useWorktree: false, createdAt: 100 },
} satisfies RuntimeTaskLifecycleCommand;

const CREATE = { kind: "create_task", columnId: "review", ...CREATE_INTENT.task } satisfies RuntimeProjectBoardCommand;

const MOVE = {
	kind: "move_task",
	taskId: CREATE.taskId,
	sourceColumnId: "review",
	targetColumnId: "in_progress",
	targetIndex: 0,
	updatedAt: CREATE_INTENT.startedAt,
} satisfies RuntimeProjectBoardCommand;

function oldStartMove(move: typeof MOVE, era: "backlog" | "protocol-13") {
	const { kind, taskId, sourceColumnId, targetColumnId, targetIndex, updatedAt } = move;
	return era === "backlog"
		? { ...move, sourceColumnId: "backlog" }
		: { kind, taskId, sourceColumnId, expectedUnstarted: true, targetColumnId, targetIndex, updatedAt };
}

describe("retired queue lifecycle recovery", { concurrent: false }, () => {
	it.each(["backlog", "protocol-13"] as const)(
		"replays a %s Start move and compensates without launching",
		async (era) =>
			await withProject(
				async ({ scope, operationStore, boardCommands, lifecycle, startTaskSession, metaPath, journalPath }) => {
					await boardCommands.execute(scope, { commandId: "create", expectedRevision: 0, command: CREATE });
					const command: RuntimeTaskLifecycleCommand = {
						kind: "start",
						operationId: "legacy-start",
						expectedRevision: 1,
						taskId: CREATE.taskId,
						taskCreatedAt: CREATE.createdAt,
					};
					const { operation } = await operationStore.begin(scope, command);
					const move = { ...MOVE, updatedAt: operation.requestedAt };
					await boardCommands.execute(scope, {
						commandId: "legacy-start:move",
						expectedRevision: 1,
						command: move,
					});
					const oldMove = oldStartMove(move, era);
					await setOldReceipts(metaPath, { "legacy-start:move": oldMove });
					if (era === "backlog") {
						await writeFile(
							journalPath,
							JSON.stringify({ version: 1, operations: [{ ...operation, sourceColumnId: "backlog" }] }),
						);
					}

					await lifecycle.recover(scope);
					expect(startTaskSession).not.toHaveBeenCalled();
					const state = await loadProjectState(scope.projectPath);
					expect(state.revision).toBe(3);
					expect(getTaskColumnId(state.board, CREATE.taskId)).toBe("review");
					expect(findCardInBoard(state.board, CREATE.taskId)).not.toHaveProperty("unstarted");
					expect(await operationStore.get(scope, command.operationId)).toMatchObject({
						status: "failed",
						outcomeCode: "superseded",
					});
					expect((await readMeta(metaPath)).recentBoardCommands).toContainEqual(
						expect.objectContaining({
							commandId: "legacy-start:move",
							fingerprint: hash([oldMove]),
						}),
					);
				},
			),
	);

	it.each([
		["backlog", "requestedAt"],
		["backlog", "startedAt"],
		["protocol-13", "requestedAt"],
		["protocol-13", "startedAt"],
		["protocol-13", "wrong timestamp"],
	] as const)(
		"checks the exact %s create/move/compensation receipts with %s",
		async (era, timestamp) =>
			await withProject(async ({ scope, operationStore, boardCommands, lifecycle, startTaskSession, metaPath }) => {
				const { operation } = await operationStore.begin(scope, CREATE_INTENT);
				await operationStore.update(scope, operation.operationId, (current) => ({
					...current,
					phase: "compensating",
					acceptedBoardRevision: 2,
				}));
				const create = { commandId: "legacy-create:create", expectedRevision: 0, command: CREATE };
				const move = { commandId: "legacy-create:move", expectedRevision: 1, command: MOVE };
				const updatedAt =
					timestamp === "startedAt"
						? CREATE_INTENT.startedAt
						: operation.requestedAt + (timestamp === "wrong timestamp" ? 1 : 0);
				const compensation = {
					kind: "move_task",
					taskId: MOVE.taskId,
					sourceColumnId: "in_progress",
					targetColumnId: "review",
					targetIndex: 0,
					updatedAt,
				} satisfies RuntimeProjectBoardCommand;
				await boardCommands.execute(scope, create);
				await boardCommands.execute(scope, move);
				await boardCommands.execute(scope, {
					commandId: "legacy-create:compensate",
					expectedRevision: 2,
					command: compensation,
				});
				const oldMeta = await setOldReceipts(metaPath, {
					"legacy-create:create": era === "backlog" ? { ...CREATE, columnId: "backlog" } : CREATE,
					"legacy-create:move": oldStartMove(MOVE, era),
					"legacy-create:compensate":
						era === "backlog"
							? { ...compensation, targetColumnId: "backlog" }
							: {
									kind: compensation.kind,
									taskId: compensation.taskId,
									sourceColumnId: compensation.sourceColumnId,
									unstarted: true,
									targetColumnId: compensation.targetColumnId,
									targetIndex: compensation.targetIndex,
									updatedAt,
								},
				});
				if (era === "backlog") {
					await expect(
						boardCommands.executeClientBatch(scope, {
							commandId: create.commandId,
							expectedRevision: create.expectedRevision,
							commands: [create.command],
						}),
					).rejects.toBeInstanceOf(ProjectBoardCommandIdentityConflictError);
				}
				await expect(boardCommands.execute(scope, move)).rejects.toBeInstanceOf(
					ProjectBoardCommandIdentityConflictError,
				);
				await expect(
					boardCommands.executeLifecycleStep(
						scope,
						{
							...move,
							command: { ...MOVE, updatedAt: MOVE.updatedAt + 1 },
						},
						operation,
						"move",
					),
				).rejects.toBeInstanceOf(ProjectBoardCommandIdentityConflictError);
				const replay = { acceptedChange: true, replayed: true, changed: false, state: { revision: 3 } };
				expect(await boardCommands.executeLifecycleStep(scope, create, operation, "create")).toMatchObject(replay);
				expect(await boardCommands.executeLifecycleStep(scope, move, operation, "move")).toMatchObject(replay);
				const compensationReplay = boardCommands.replayLifecycleStep(
					scope,
					{
						commandId: "legacy-create:compensate",
						expectedRevision: 2,
						command: { ...compensation, updatedAt: operation.requestedAt },
					},
					operation,
					"compensate",
				);
				const exact = timestamp !== "wrong timestamp";
				if (exact) {
					await expect(compensationReplay).resolves.toMatchObject(replay);
				} else {
					await expect(compensationReplay).rejects.toBeInstanceOf(ProjectBoardCommandIdentityConflictError);
				}

				await lifecycle.recover(scope);
				expect(startTaskSession).not.toHaveBeenCalled();
				expect(await operationStore.get(scope, operation.operationId)).toMatchObject({ status: "failed" });
				const outcome = (await operationStore.get(scope, operation.operationId))?.outcomeCode;
				if (exact) expect(outcome).toBe("superseded");
				else expect(["identity_conflict", "compensation_failed"]).toContain(outcome);
				expect(await readMeta(metaPath)).toEqual(oldMeta);
				expect(getTaskColumnId((await loadProjectState(scope.projectPath)).board, CREATE.taskId)).toBe("review");
			}),
	);

	it("does not let an exact old create receipt start a replacement card with the same ID", async () =>
		await withProject(async ({ scope, operationStore, boardCommands, lifecycle, startTaskSession, metaPath }) => {
			await operationStore.begin(scope, CREATE_INTENT);
			await boardCommands.execute(scope, {
				commandId: "legacy-create:create",
				expectedRevision: 0,
				command: CREATE,
			});
			await setOldReceipts(metaPath, { "legacy-create:create": { ...CREATE, columnId: "backlog" } });
			const state = await loadProjectState(scope.projectPath);
			await saveProjectState(scope.projectPath, {
				board: {
					columns: state.board.columns.map((column) => ({
						...column,
						cards: column.cards.map((card) => ({ ...card, createdAt: 300, updatedAt: 300 })),
					})),
				},
				sessions: {},
				expectedRevision: state.revision,
			});
			const before = await readMeta(metaPath);

			await lifecycle.recover(scope);
			expect(startTaskSession).not.toHaveBeenCalled();
			expect(await operationStore.get(scope, CREATE_INTENT.operationId)).toMatchObject({
				outcomeCode: "stale_task",
			});
			expect(await readMeta(metaPath)).toEqual(before);
			expect(getTaskColumnId((await loadProjectState(scope.projectPath)).board, CREATE.taskId)).toBe("review");
		}));

	it("checks creation time under the lock even for a first-seen lifecycle move at the latest revision", async () =>
		await withProject(async ({ scope, operationStore, boardCommands, metaPath }) => {
			const { operation } = await operationStore.begin(scope, CREATE_INTENT);
			await boardCommands.execute(scope, {
				commandId: "replacement-create",
				expectedRevision: 0,
				command: { ...CREATE, createdAt: 500 },
			});
			const move = { commandId: "legacy-create:move", expectedRevision: 1, command: MOVE };
			const before = await readMeta(metaPath);
			expect(await boardCommands.replayLifecycleStep(scope, move, operation, "move")).toBeNull();
			expect(await readMeta(metaPath)).toEqual(before);
			const result = await boardCommands.executeLifecycleStep(scope, move, operation, "move");
			expect(result).toMatchObject({ acceptedChange: false, changed: false, replayed: false });
			expect(getTaskColumnId(result.state.board, CREATE.taskId)).toBe("review");
			expect(findCardInBoard(result.state.board, CREATE.taskId)?.createdAt).toBe(500);
		}));

	it("replays old Backlog Trash and rollback receipts only for the Trash lifecycle step", async () =>
		await withProject(async ({ scope, operationStore, boardCommands, metaPath }) => {
			await boardCommands.execute(scope, { commandId: "create", expectedRevision: 0, command: CREATE });
			const { operation } = await operationStore.begin(scope, {
				kind: "trash",
				operationId: "trash-task",
				expectedRevision: 1,
				taskId: CREATE.taskId,
				taskCreatedAt: CREATE.createdAt,
				sourceColumnId: "review",
			});
			const move = {
				commandId: "trash-task:move",
				expectedRevision: 1,
				command: {
					...MOVE,
					targetColumnId: "trash",
					updatedAt: operation.requestedAt,
				},
			} as const;
			const compensate = {
				commandId: "trash-task:compensate",
				expectedRevision: 2,
				command: {
					...MOVE,
					sourceColumnId: "trash",
					targetColumnId: "review",
					updatedAt: operation.requestedAt,
				},
			} as const;
			await boardCommands.execute(scope, move);
			await boardCommands.execute(scope, compensate);
			const before = await setOldReceipts(metaPath, {
				[move.commandId]: { ...move.command, sourceColumnId: "backlog" },
				[compensate.commandId]: { ...compensate.command, targetColumnId: "backlog" },
			});
			const replay = { replayed: true, acceptedChange: true, changed: false, state: { revision: 3 } };
			await expect(boardCommands.executeLifecycleStep(scope, move, operation, "move")).resolves.toMatchObject(
				replay,
			);
			await expect(
				boardCommands.replayLifecycleStep(scope, compensate, operation, "compensate"),
			).resolves.toMatchObject(replay);
			await expect(boardCommands.execute(scope, compensate)).rejects.toBeInstanceOf(
				ProjectBoardCommandIdentityConflictError,
			);
			expect(await readMeta(metaPath)).toEqual(before);
		}));

	it("decodes a v1 Backlog Trash command without rewriting its exact fingerprint", async () =>
		await withProject(async ({ scope, operationStore, journalPath }) => {
			const command: RuntimeTaskLifecycleCommand = {
				kind: "trash",
				operationId: "legacy-trash",
				expectedRevision: 0,
				taskId: CREATE.taskId,
				taskCreatedAt: CREATE.createdAt,
				sourceColumnId: "review",
			};
			const { operation } = await operationStore.begin(scope, command);
			const legacyCommand = { ...operation.command, sourceColumnId: "backlog" };
			const fingerprint = hash(legacyCommand);
			await writeFile(
				journalPath,
				JSON.stringify({
					version: 1,
					operations: [
						{
							...operation,
							command: legacyCommand,
							sourceColumnId: "backlog",
							fingerprint,
							phase: "finished",
							status: "completed",
						},
					],
				}),
			);
			expect(await operationStore.begin(scope, command)).toMatchObject({
				replayed: true,
				operation: { command: { sourceColumnId: "review" }, fingerprint },
			});
			await operationStore.update(scope, command.operationId, (current) => current);
			expect(JSON.parse(await readFile(journalPath, "utf8"))).toMatchObject({
				operations: [{ command: { sourceColumnId: "review" }, fingerprint }],
			});
			await expect(operationStore.begin(scope, { ...command, expectedRevision: 1 })).rejects.toThrow(
				"different content",
			);
		}));

	it("preserves a terminal v1 create fingerprint after its inline attachment was compacted", async () =>
		await withProject(async ({ scope, operationStore, journalPath }) => {
			const image = { id: "img", data: "aGk=", mimeType: "image/png", name: "test" };
			// v1 hashed the parsed command, in schema order, without terminal geometry or image compaction.
			const command = {
				kind: "create_and_start",
				operationId: "legacy-attachment",
				expectedRevision: 0,
				startedAt: 200,
				task: {
					taskId: "task-a",
					prompt: "Test",
					images: [image],
					baseRef: "main",
					useWorktree: false,
					createdAt: 100,
				},
			} satisfies RuntimeTaskLifecycleCommand;
			const fingerprint = hash(command);
			const { operation } = await operationStore.begin(scope, { ...command, cols: 80, rows: 24 });
			expect(operation.fingerprint).toBe(fingerprint);
			await operationStore.update(scope, operation.operationId, (current) => ({
				...current,
				status: "completed",
				phase: "finished",
			}));
			const journal = JSON.parse(await readFile(journalPath, "utf8"));
			expect(journal).toMatchObject({
				version: 1,
				operations: [
					{
						fingerprint,
						command: {
							task: {
								images: [expect.objectContaining({ id: image.id, sha256: expect.any(String), byteLength: 2 })],
							},
						},
					},
				],
			});
			expect(journal.operations[0].command.task.images[0]).not.toHaveProperty("data");
			expect(await operationStore.begin(scope, command)).toMatchObject({
				replayed: true,
				operation: { fingerprint },
			});
			await expect(
				operationStore.begin(scope, {
					...command,
					task: { ...command.task, images: [{ ...image, data: "Ynll" }] },
				}),
			).rejects.toThrow("different content");
		}));
});
