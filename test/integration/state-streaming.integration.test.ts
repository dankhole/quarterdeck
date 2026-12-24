import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";

import { describe, expect, it } from "vitest";
import { readFakeInvocationReceipt } from "../../scripts/agent-lab/fake-invocation-receipt";
import type {
	RuntimeBoardData,
	RuntimeHookIngestResponse,
	RuntimeProjectAddResponse,
	RuntimeProjectBoardCommandExecutionResult,
	RuntimeProjectStateResponse,
	RuntimeProjectsResponse,
	RuntimeStateStreamProjectStateMessage,
	RuntimeStateStreamProjectsMessage,
	RuntimeStateStreamSnapshotMessage,
	RuntimeStateStreamTaskNotificationMessage,
	RuntimeTaskLifecycleResult,
	RuntimeTaskSessionInputResponse,
	RuntimeWorktreeEnsureResponse,
} from "../../src/core";
import { deriveTaskIndicatorState, QUARTERDECK_BUILD_ID, QUARTERDECK_RUNTIME_PROTOCOL_VERSION } from "../../src/core";
import { loadProjectContext, saveProjectState } from "../../src/state";
import { createBoard, createReviewBoard } from "../utilities/board-factory";
import { commitAll, initGitRepository, runGit } from "../utilities/git-env";
import {
	getAvailablePort,
	resolveTsxLoaderImportSpecifier,
	startQuarterdeckServer,
} from "../utilities/integration-server";
import { createBoardSeedCommandBatch } from "../utilities/project-board-command";
import { connectRuntimeStream, type RuntimeStreamClient } from "../utilities/runtime-stream-client";
import { createTestTaskSessionSummary } from "../utilities/task-session-factory";
import { createTempDir } from "../utilities/temp-dir";
import { requestJson } from "../utilities/trpc-request";

async function seedPersistedBoard(
	stateHome: string,
	projectPath: string,
	board: RuntimeBoardData,
	expectedRevision: number,
): Promise<number> {
	// Seed exact board/workspace data in the isolated state home.
	const previousStateHome = process.env.QUARTERDECK_STATE_HOME;
	process.env.QUARTERDECK_STATE_HOME = join(stateHome, ".quarterdeck");
	try {
		return (await saveProjectState(projectPath, { board, sessions: {}, expectedRevision })).revision;
	} finally {
		if (previousStateHome === undefined) delete process.env.QUARTERDECK_STATE_HOME;
		else process.env.QUARTERDECK_STATE_HOME = previousStateHome;
	}
}

function installDeterministicFakeCodex(binDir: string): void {
	mkdirSync(binDir, { recursive: true });
	const nodePath = process.execPath;
	const tsxLoader = resolveTsxLoaderImportSpecifier();
	const fakeCodexPath = resolve(process.cwd(), "scripts/agent-lab/fake-codex.ts");
	if (process.platform === "win32") {
		writeFileSync(
			join(binDir, "codex.cmd"),
			`@echo off\r\n"${nodePath}" --import "${tsxLoader}" "${fakeCodexPath}" %*\r\n`,
			"utf8",
		);
		const quotePowerShellLiteral = (value: string): string => `'${value.replaceAll("'", "''")}'`;
		writeFileSync(
			join(binDir, "codex.ps1"),
			`& ${quotePowerShellLiteral(nodePath)} --import ${quotePowerShellLiteral(tsxLoader)} ${quotePowerShellLiteral(fakeCodexPath)} @args\r\nexit $LASTEXITCODE\r\n`,
			"utf8",
		);
		return;
	}
	const launcherPath = join(binDir, "codex");
	writeFileSync(
		launcherPath,
		`#!/bin/sh\nexec ${JSON.stringify(nodePath)} --import ${JSON.stringify(tsxLoader)} ${JSON.stringify(fakeCodexPath)} "$@"\n`,
		"utf8",
	);
	chmodSync(launcherPath, 0o755);
}

describe("state streaming integration", { concurrent: false }, () => {
	it("streams per-project snapshots and isolates project updates", async () => {
		const { path: tempHome, cleanupAsync: cleanupHome } = createTempDir("quarterdeck-home-stream-");
		const { path: tempRoot, cleanupAsync: cleanupRoot } = createTempDir("quarterdeck-projects-stream-");

		const projectAPath = join(tempRoot, "project-a");
		const projectBPath = join(tempRoot, "project-b");
		mkdirSync(projectAPath, { recursive: true });
		mkdirSync(projectBPath, { recursive: true });
		initGitRepository(projectAPath);
		initGitRepository(projectBPath);

		const port = await getAvailablePort();
		const server = await startQuarterdeckServer({
			cwd: projectAPath,
			homeDir: tempHome,
			port,
		});

		let streamA: RuntimeStreamClient | null = null;
		let streamB: RuntimeStreamClient | null = null;

		try {
			const runtimeUrl = new URL(server.runtimeUrl);
			const projectAId = decodeURIComponent(runtimeUrl.pathname.slice(1));
			expect(projectAId).not.toBe("");
			const expectedProjectAPath = await realpath(projectAPath).catch(() => resolve(projectAPath));
			const expectedProjectBPath = await realpath(projectBPath).catch(() => resolve(projectBPath));

			const addProjectResponse = await requestJson<RuntimeProjectAddResponse>({
				baseUrl: `http://127.0.0.1:${port}`,
				headers: server.browserHeaders,
				procedure: "projects.add",
				type: "mutation",
				projectId: projectAId,
				payload: {
					path: projectBPath,
				},
			});
			expect(addProjectResponse.status).toBe(200);
			expect(addProjectResponse.payload.ok).toBe(true);
			const projectBId = addProjectResponse.payload.project?.id ?? null;
			expect(projectBId).not.toBeNull();
			if (!projectBId) {
				throw new Error("Missing project id for added project.");
			}

			streamA = await connectRuntimeStream(
				`ws://127.0.0.1:${port}/api/runtime/ws?projectId=${encodeURIComponent(projectAId)}`,
				server.browserHeaders,
			);
			const snapshotA = (await streamA.waitForMessage(
				(message): message is RuntimeStateStreamSnapshotMessage => message.type === "snapshot",
			)) as RuntimeStateStreamSnapshotMessage;
			expect(snapshotA.runtimeBuildId).toBe(QUARTERDECK_BUILD_ID);
			expect(snapshotA.runtimeProtocolVersion).toBe(QUARTERDECK_RUNTIME_PROTOCOL_VERSION);
			expect(snapshotA.currentProjectId).toBe(projectAId);
			expect(snapshotA.projectState?.repoPath).toBe(expectedProjectAPath);
			expect(snapshotA.projects.map((project) => project.id).sort()).toEqual([projectAId, projectBId].sort());

			streamB = await connectRuntimeStream(
				`ws://127.0.0.1:${port}/api/runtime/ws?projectId=${encodeURIComponent(projectBId)}`,
				server.browserHeaders,
			);
			const snapshotB = (await streamB.waitForMessage(
				(message): message is RuntimeStateStreamSnapshotMessage => message.type === "snapshot",
			)) as RuntimeStateStreamSnapshotMessage;
			expect(snapshotB.currentProjectId).toBe(projectBId);
			expect(snapshotB.projectState?.repoPath).toBe(expectedProjectBPath);

			const currentProjectBState = await requestJson<RuntimeProjectStateResponse>({
				baseUrl: `http://127.0.0.1:${port}`,
				headers: server.browserHeaders,
				procedure: "project.getState",
				type: "query",
				projectId: projectBId,
			});
			const previousRevision = currentProjectBState.payload.revision;
			const saveProjectBResponse = await requestJson<RuntimeProjectBoardCommandExecutionResult>({
				baseUrl: `http://127.0.0.1:${port}`,
				headers: server.browserHeaders,
				procedure: "project.applyBoardCommands",
				type: "mutation",
				projectId: projectBId,
				payload: createBoardSeedCommandBatch(createBoard("Realtime Task"), previousRevision, "seed-realtime-task"),
			});
			expect(saveProjectBResponse.status).toBe(200);
			expect(saveProjectBResponse.payload.state.revision).toBe(previousRevision + 1);

			const projectUpdateB = (await streamB.waitForMessage(
				(message): message is RuntimeStateStreamProjectStateMessage =>
					message.type === "project_state_updated" &&
					message.projectId === projectBId &&
					message.projectState.revision === previousRevision + 1,
			)) as RuntimeStateStreamProjectStateMessage;
			expect(projectUpdateB.projectState.revision).toBe(previousRevision + 1);
			expect(
				projectUpdateB.projectState.board.columns.find((column) => column.id === "review")?.cards[0]?.prompt,
			).toBe("Realtime Task");

			// Cross-project summaries await registry reads after the project state is
			// sent. Wait for delivery before checking the separate isolation window.
			const projectsUpdateForB = await streamA.waitForMessage(
				(message): message is RuntimeStateStreamProjectsMessage =>
					message.type === "projects_updated" &&
					message.projects.some(
						(project) => project.id === projectBId && project.boardRevision === previousRevision + 1,
					),
			);
			expect(projectsUpdateForB).toMatchObject({
				type: "projects_updated",
				projects: expect.arrayContaining([
					expect.objectContaining({
						id: projectBId,
						boardRevision: previousRevision + 1,
						taskCounts: { in_progress: 0, review: 1, trash: 0 },
					}),
				]),
			});
			const streamAMessages = await streamA.collectFor(500);
			expect(
				streamAMessages.some(
					(message) => message.type === "project_state_updated" && message.projectId === projectBId,
				),
			).toBe(false);

			const projectsAfterUpdate = await requestJson<RuntimeProjectsResponse>({
				baseUrl: `http://127.0.0.1:${port}`,
				headers: server.browserHeaders,
				procedure: "projects.list",
				type: "query",
				projectId: projectAId,
			});
			expect(projectsAfterUpdate.status).toBe(200);
			const projectB = projectsAfterUpdate.payload.projects.find((project) => project.id === projectBId) ?? null;
			expect(projectB?.taskCounts.review).toBe(1);
			// The accepted browser command is exactly +1 (asserted above), but the
			// runtime may subsequently persist task Git/worktree metadata through the
			// same board authority before this later list query.
			expect(projectB?.boardRevision).toBeGreaterThanOrEqual(previousRevision + 1);

			const projectsWhileBIsPreferred = await requestJson<RuntimeProjectsResponse>({
				baseUrl: `http://127.0.0.1:${port}`,
				headers: server.browserHeaders,
				procedure: "projects.list",
				type: "query",
				projectId: projectBId,
			});
			const projectBAfterPreferenceChange =
				projectsWhileBIsPreferred.payload.projects.find((project) => project.id === projectBId) ?? null;
			expect(projectBAfterPreferenceChange?.taskCounts).toEqual(projectB?.taskCounts);
			expect(projectBAfterPreferenceChange?.boardRevision).toBe(projectB?.boardRevision);
		} finally {
			if (streamA) {
				await streamA.close();
			}
			if (streamB) {
				await streamB.close();
			}
			await server.stop();
			await cleanupRoot();
			await cleanupHome();
		}
	}, 30_000);

	it("seeds cross-project notification state when a browser stream connects", async () => {
		const { path: tempHome, cleanupAsync: cleanupHome } = createTempDir("quarterdeck-home-notification-seed-");
		const { path: tempRoot, cleanupAsync: cleanupRoot } = createTempDir("quarterdeck-projects-notification-seed-");

		const projectAPath = join(tempRoot, "project-a");
		const projectBPath = join(tempRoot, "project-b");
		mkdirSync(projectAPath, { recursive: true });
		mkdirSync(projectBPath, { recursive: true });
		initGitRepository(projectAPath);
		initGitRepository(projectBPath);
		const fakeBinPath = join(tempHome, "bin");
		installDeterministicFakeCodex(fakeBinPath);

		const port = await getAvailablePort();
		const server = await startQuarterdeckServer({
			cwd: projectAPath,
			homeDir: tempHome,
			port,
			extraEnv: {
				PATH: [fakeBinPath, process.env.PATH].filter(Boolean).join(delimiter),
				QUARTERDECK_AGENT_LAB: "1",
				QUARTERDECK_AGENT_LAB_ALLOWED_AGENT_IDS: "codex",
				QUARTERDECK_AGENT_LAB_SCENARIO: "idle",
				TMPDIR: tmpdir(),
				TEMP: tmpdir(),
				CODEX_HOME: join(tempHome, ".codex"),
			},
		});

		let streamA: RuntimeStreamClient | null = null;
		let startedTaskId: string | null = null;
		let projectBId: string | null = null;

		try {
			const runtimeUrl = new URL(server.runtimeUrl);
			const projectAId = decodeURIComponent(runtimeUrl.pathname.slice(1));
			expect(projectAId).not.toBe("");

			const addProjectResponse = await requestJson<RuntimeProjectAddResponse>({
				baseUrl: `http://127.0.0.1:${port}`,
				headers: server.browserHeaders,
				procedure: "projects.add",
				type: "mutation",
				projectId: projectAId,
				payload: {
					path: projectBPath,
				},
			});
			expect(addProjectResponse.status).toBe(200);
			expect(addProjectResponse.payload.ok).toBe(true);
			projectBId = addProjectResponse.payload.project?.id ?? null;
			expect(projectBId).not.toBeNull();
			if (!projectBId) {
				throw new Error("Missing project id for added project.");
			}

			startedTaskId = "task-1";
			const projectBState = await requestJson<RuntimeProjectStateResponse>({
				baseUrl: `http://127.0.0.1:${port}`,
				headers: server.browserHeaders,
				procedure: "project.getState",
				type: "query",
				projectId: projectBId,
			});
			expect(projectBState.status).toBe(200);
			const rawStart = await requestJson<unknown>({
				baseUrl: `http://127.0.0.1:${port}`,
				headers: server.browserHeaders,
				procedure: "runtime.startTaskSession",
				type: "mutation",
				projectId: projectBId,
				payload: { taskId: startedTaskId, prompt: "Do not launch", useWorktree: false },
			});
			expect(rawStart.status).toBe(404);

			// Notifications describe board-linked agent tasks, not manual shells.
			const taskCreatedAt = Date.now();
			const startTaskResponse = await requestJson<RuntimeTaskLifecycleResult>({
				baseUrl: `http://127.0.0.1:${port}`,
				headers: server.browserHeaders,
				procedure: "runtime.executeTaskLifecycle",
				type: "mutation",
				projectId: projectBId,
				payload: {
					kind: "create_and_start",
					operationId: "cross-project-notification-start",
					expectedRevision: projectBState.payload.revision,
					startedAt: taskCreatedAt,
					task: {
						taskId: startedTaskId,
						prompt: "Exercise cross-project notification snapshots [agent-lab:idle]",
						agentId: "codex",
						baseRef: "HEAD",
						useWorktree: false,
						createdAt: taskCreatedAt,
					},
				},
			});
			expect(startTaskResponse.status).toBe(200);
			expect(startTaskResponse.payload.ok, startTaskResponse.payload.error).toBe(true);
			expect(startTaskResponse.payload.summary).toMatchObject({
				taskId: startedTaskId,
				agentId: "codex",
				state: "running",
			});

			streamA = await connectRuntimeStream(
				`ws://127.0.0.1:${port}/api/runtime/ws?projectId=${encodeURIComponent(projectAId)}`,
				server.browserHeaders,
			);
			const snapshot = (await streamA.waitForMessage(
				(message): message is RuntimeStateStreamSnapshotMessage => message.type === "snapshot",
			)) as RuntimeStateStreamSnapshotMessage;
			expect(
				snapshot.notificationSummariesByProject?.[projectBId]?.some(
					(summary) =>
						summary.taskId === startedTaskId && summary.agentId === "codex" && summary.state === "running",
				),
			).toBe(true);
			expect(snapshot.currentProjectId).toBe(projectAId);
			expect(
				snapshot.notificationSummariesByProject?.[projectAId]?.some(
					(summary) => summary.taskId === startedTaskId,
				) ?? false,
			).toBe(false);
		} finally {
			if (streamA) {
				await streamA.close();
			}
			if (projectBId && startedTaskId) {
				await requestJson({
					baseUrl: `http://127.0.0.1:${port}`,
					headers: server.browserHeaders,
					procedure: "runtime.stopTaskSession",
					type: "mutation",
					projectId: projectBId,
					payload: { taskId: startedTaskId, waitForExit: true },
				});
			}
			await server.stop();
			await cleanupRoot();
			await cleanupHome();
		}
	}, 30_000);

	it("retains unreadable process evidence and refuses startup recovery", async () => {
		const { path: tempHome, cleanupAsync: cleanupHome } = createTempDir("quarterdeck-home-stream-corrupt-");
		const { path: projectPath, cleanupAsync: cleanupProject } = createTempDir("quarterdeck-project-stream-corrupt-");
		initGitRepository(projectPath);

		const previousHome = process.env.HOME;
		const previousUserProfile = process.env.USERPROFILE;
		let sessionsPath = "";
		let boardPath = "";
		const sessionsEvidence = JSON.stringify(["not", "an", "object"]);
		const boardEvidence = JSON.stringify(createBoard("Valid board"), null, 2);
		process.env.HOME = tempHome;
		process.env.USERPROFILE = tempHome;
		try {
			const context = await loadProjectContext(projectPath);
			mkdirSync(context.statePath, { recursive: true });
			sessionsPath = join(context.statePath, "sessions.json");
			boardPath = join(context.statePath, "board.json");
			writeFileSync(boardPath, boardEvidence, "utf8");
			writeFileSync(sessionsPath, sessionsEvidence, "utf8");
		} finally {
			if (previousHome === undefined) delete process.env.HOME;
			else process.env.HOME = previousHome;
			if (previousUserProfile === undefined) delete process.env.USERPROFILE;
			else process.env.USERPROFILE = previousUserProfile;
		}

		try {
			await expect(
				startQuarterdeckServer({ cwd: projectPath, homeDir: tempHome, port: await getAvailablePort() }),
			).rejects.toThrow("could not verify prior process evidence");
			expect(readFileSync(sessionsPath, "utf8")).toBe(sessionsEvidence);
			expect(readFileSync(boardPath, "utf8")).toBe(boardEvidence);
		} finally {
			await cleanupProject();
			await cleanupHome();
		}
	}, 30_000);

	it("keeps session repair warnings visible when startup hydration repairs the file first", async () => {
		const { path: tempHome, cleanupAsync: cleanupHome } = createTempDir("quarterdeck-home-startup-repair-");
		const { path: projectPath, cleanupAsync: cleanupProject } = createTempDir("quarterdeck-project-startup-repair-");

		mkdirSync(projectPath, { recursive: true });
		initGitRepository(projectPath);

		const previousHome = process.env.HOME;
		const previousUserProfile = process.env.USERPROFILE;
		let projectId = "";
		let sessionsPath = "";
		process.env.HOME = tempHome;
		process.env.USERPROFILE = tempHome;
		try {
			const context = await loadProjectContext(projectPath);
			projectId = context.projectId;
			sessionsPath = join(context.statePath, "sessions.json");
			mkdirSync(context.statePath, { recursive: true });
			const board = createBoard("Valid board");
			const card = board.columns.find((column) => column.id === "review")?.cards[0];
			if (!card) throw new Error("Missing Review card.");
			writeFileSync(join(context.statePath, "board.json"), JSON.stringify(board, null, 2), "utf8");
			writeFileSync(
				sessionsPath,
				JSON.stringify(
					{
						// task-1 matches the card created by createBoard so it survives
						// the board-linked prune applied to the broadcast snapshot.
						"task-1": createTestTaskSessionSummary({
							taskId: "task-1",
							taskCreatedAt: card.createdAt,
							updatedAt: card.createdAt,
						}),
						"task-bad": {
							...createTestTaskSessionSummary({
								taskId: "task-bad",
								updatedAt: 200,
							}),
							agentId: "old-agent",
						},
					},
					null,
					2,
				),
				"utf8",
			);
		} finally {
			if (previousHome === undefined) {
				delete process.env.HOME;
			} else {
				process.env.HOME = previousHome;
			}
			if (previousUserProfile === undefined) {
				delete process.env.USERPROFILE;
			} else {
				process.env.USERPROFILE = previousUserProfile;
			}
		}

		const port = await getAvailablePort();
		const server = await startQuarterdeckServer({
			cwd: projectPath,
			homeDir: tempHome,
			port,
		});

		let stream: RuntimeStreamClient | null = null;
		try {
			stream = await connectRuntimeStream(
				`ws://127.0.0.1:${port}/api/runtime/ws?projectId=${encodeURIComponent(projectId)}`,
				server.browserHeaders,
			);
			const snapshot = (await stream.waitForMessage(
				(message): message is RuntimeStateStreamSnapshotMessage => message.type === "snapshot",
			)) as RuntimeStateStreamSnapshotMessage;
			expect(snapshot.projectState?.warnings).toEqual([
				expect.objectContaining({
					kind: "sessions_corruption",
					droppedCount: 1,
				}),
			]);
			expect(Object.keys(snapshot.projectState?.sessions ?? {})).toEqual(["task-1"]);

			const repairedSessions = JSON.parse(readFileSync(sessionsPath, "utf8")) as Record<string, unknown>;
			expect(Object.keys(repairedSessions)).toEqual(["task-1"]);
		} finally {
			if (stream) {
				await stream.close();
			}
			await server.stop();
			await cleanupProject();
			await cleanupHome();
		}
	}, 30_000);

	it("keeps board counts and notification semantics aligned across review, response, and interrupt transitions", async () => {
		const { path: tempHome, cleanupAsync: cleanupHome } = createTempDir("quarterdeck-home-hook-stream-");
		const { path: projectPath, cleanupAsync: cleanupProject } = createTempDir("quarterdeck-project-hook-stream-");

		mkdirSync(projectPath, { recursive: true });
		initGitRepository(projectPath);
		const fakeBinPath = join(tempHome, "bin");
		installDeterministicFakeCodex(fakeBinPath);
		mkdirSync(join(tempHome, ".quarterdeck"), { recursive: true });
		// A native Codex PermissionRequest is actionable only for an explicitly
		// human-reviewed launch. Inherited policy may select automatic review.
		writeFileSync(join(tempHome, ".quarterdeck", "config.json"), JSON.stringify({ codexApprovalsReviewer: "user" }));

		const port = await getAvailablePort();
		const server = await startQuarterdeckServer({
			cwd: projectPath,
			homeDir: tempHome,
			port,
			extraEnv: {
				PATH: [fakeBinPath, process.env.PATH].filter(Boolean).join(delimiter),
				QUARTERDECK_AGENT_LAB: "1",
				QUARTERDECK_AGENT_LAB_ALLOWED_AGENT_IDS: "codex",
				QUARTERDECK_AGENT_LAB_SCENARIO: "idle",
				TMPDIR: tmpdir(),
				TEMP: tmpdir(),
				CODEX_HOME: join(tempHome, ".codex"),
			},
		});

		let stream: RuntimeStreamClient | null = null;

		try {
			const runtimeUrl = new URL(server.runtimeUrl);
			const projectId = decodeURIComponent(runtimeUrl.pathname.slice(1));
			expect(projectId).not.toBe("");
			const taskId = "hook-review-task";
			const providerSessionId = "synthetic-hook-stream-session";

			stream = await connectRuntimeStream(
				`ws://127.0.0.1:${port}/api/runtime/ws?projectId=${encodeURIComponent(projectId)}`,
				server.browserHeaders,
			);
			await stream.waitForMessage(
				(message): message is RuntimeStateStreamSnapshotMessage => message.type === "snapshot",
			);

			const initialState = await requestJson<RuntimeProjectStateResponse>({
				baseUrl: `http://127.0.0.1:${port}`,
				headers: server.browserHeaders,
				procedure: "project.getState",
				type: "query",
				projectId,
			});
			const savedBoard = createReviewBoard(taskId, "Exercise canonical state-stream transitions [agent-lab:idle]");
			const savedTask = savedBoard.columns.find((column) => column.id === "review")?.cards[0];
			if (!savedTask) throw new Error("Missing test task.");
			savedTask.agentId = "codex";
			savedTask.useWorktree = false;
			const seededRevision = await seedPersistedBoard(
				tempHome,
				projectPath,
				savedBoard,
				initialState.payload.revision,
			);
			const published = await requestJson<RuntimeProjectBoardCommandExecutionResult>({
				baseUrl: `http://127.0.0.1:${port}`,
				headers: server.browserHeaders,
				procedure: "project.applyBoardCommands",
				type: "mutation",
				projectId,
				payload: {
					commandId: "publish-started-review-fixture",
					expectedRevision: seededRevision,
					commands: [{ kind: "reorder_task", taskId, columnId: "review", targetIndex: 0 }],
				},
			});

			// Publication may coalesce pending revisions. Observe Review before Start moves the card.
			const savedReviewStateMessage = (await stream.waitForMessage(
				(message): message is RuntimeStateStreamProjectStateMessage =>
					message.type === "project_state_updated" &&
					message.projectId === projectId &&
					message.projectState.board.columns.some(
						(column) => column.id === "review" && column.cards.some((card) => card.id === taskId),
					),
				10_000,
			)) as RuntimeStateStreamProjectStateMessage;
			await stream.waitForMessage(
				(message): message is RuntimeStateStreamProjectsMessage =>
					message.type === "projects_updated" &&
					message.projects.some(
						(project) =>
							project.id === projectId &&
							project.boardRevision >= savedReviewStateMessage.projectState.revision &&
							project.taskCounts.in_progress === 0 &&
							project.taskCounts.review === 1,
					),
				10_000,
			);

			const startTaskResponse = await requestJson<RuntimeTaskLifecycleResult>({
				baseUrl: `http://127.0.0.1:${port}`,
				headers: server.browserHeaders,
				procedure: "runtime.executeTaskLifecycle",
				type: "mutation",
				projectId,
				payload: {
					kind: "start",
					operationId: "start-saved-review-task",
					expectedRevision: published.payload.state.revision,
					taskId,
					taskCreatedAt: savedTask.createdAt,
				},
			});
			expect(startTaskResponse.status).toBe(200);
			expect(startTaskResponse.payload.ok, startTaskResponse.payload.error).toBe(true);
			const sessionInstanceId = startTaskResponse.payload.summary?.sessionInstanceId;
			expect(sessionInstanceId).toBeTruthy();
			if (!sessionInstanceId) throw new Error("Missing live Codex session identity.");
			// Starting a PTY precedes provider initialization. Wait for the exact
			// fake launch to finish its isolation checks before supplying hooks.
			await expect
				.poll(() => readFakeInvocationReceipt({ stateHome: join(tempHome, ".quarterdeck"), sessionInstanceId }), {
					timeout: 10_000,
				})
				.toMatchObject({ taskId, sessionInstanceId, historyPresent: true });

			const startedBoardMessage = (await stream.waitForMessage(
				(message): message is RuntimeStateStreamProjectStateMessage =>
					message.type === "project_state_updated" &&
					message.projectId === projectId &&
					message.projectState.revision > savedReviewStateMessage.projectState.revision &&
					message.projectState.board.columns.some(
						(column) => column.id === "in_progress" && column.cards.some((card) => card.id === taskId),
					),
				10_000,
			)) as RuntimeStateStreamProjectStateMessage;

			const startWorkResponse = await requestJson<RuntimeHookIngestResponse>({
				baseUrl: `http://127.0.0.1:${port}`,
				headers: server.browserHeaders,
				procedure: "hooks.ingest",
				type: "mutation",
				payload: {
					taskId,
					projectId,
					event: "to_in_progress",
					metadata: {
						source: "codex",
						hookEventName: "UserPromptSubmit",
						sessionInstanceId,
						sessionId: providerSessionId,
						turnId: "turn-1",
					},
					delivery: {
						id: "00000000-0000-4000-8000-000000000099",
						occurredAt: Date.now(),
					},
				},
			});
			expect(startWorkResponse.status).toBe(200);
			expect(startWorkResponse.payload.ok).toBe(true);
			// Start already moved the card. Confirming work updates the session without another board revision.
			await stream.waitForMessage(
				(message) =>
					message.type === "task_sessions_updated" &&
					message.projectId === projectId &&
					message.summaries.some(
						(summary) =>
							summary.taskId === taskId &&
							summary.state === "running" &&
							summary.nativeWorkEvidence?.sessionInstanceId === sessionInstanceId,
					),
				10_000,
			);

			const permissionOccurredAt = Date.now();
			const preToolUseResponse = await requestJson<RuntimeHookIngestResponse>({
				baseUrl: `http://127.0.0.1:${port}`,
				headers: server.browserHeaders,
				procedure: "hooks.ingest",
				type: "mutation",
				payload: {
					taskId,
					projectId,
					event: "activity",
					metadata: {
						source: "codex",
						hookEventName: "PreToolUse",
						sessionInstanceId,
						sessionId: providerSessionId,
						turnId: "turn-1",
						toolUseId: "tool-1",
						toolName: "Bash",
					},
					delivery: {
						id: "00000000-0000-4000-8000-000000000000",
						occurredAt: permissionOccurredAt - 1,
					},
				},
			});
			expect(preToolUseResponse.status).toBe(200);
			expect(preToolUseResponse.payload.ok).toBe(true);

			const hookResponse = await requestJson<RuntimeHookIngestResponse>({
				baseUrl: `http://127.0.0.1:${port}`,
				headers: server.browserHeaders,
				procedure: "hooks.ingest",
				type: "mutation",
				payload: {
					taskId,
					projectId,
					event: "to_review",
					metadata: {
						source: "codex",
						hookEventName: "PermissionRequest",
						sessionInstanceId,
						sessionId: providerSessionId,
						turnId: "turn-1",
						toolName: "Bash",
						notificationType: "permission_prompt",
						activityText: "Waiting for approval",
					},
					delivery: {
						id: "00000000-0000-4000-8000-000000000001",
						occurredAt: permissionOccurredAt,
					},
				},
			});
			expect(hookResponse.status).toBe(200);
			expect(hookResponse.payload.ok).toBe(true);
			const permissionState = await requestJson<RuntimeProjectStateResponse>({
				baseUrl: `http://127.0.0.1:${port}`,
				headers: server.browserHeaders,
				procedure: "project.getState",
				type: "query",
				projectId,
			});
			expect(permissionState.payload.sessions[taskId]?.outstandingInteraction).toMatchObject({
				status: "waiting",
				turnId: "turn-1",
				toolUseId: "tool-1",
			});

			const needsInputNotification = (await stream.waitForMessage(
				(message): message is RuntimeStateStreamTaskNotificationMessage =>
					message.type === "task_notification" &&
					message.projectId === projectId &&
					message.summaries.some(
						(summary) => summary.taskId === taskId && deriveTaskIndicatorState(summary).needsInput,
					),
				10_000,
			)) as RuntimeStateStreamTaskNotificationMessage;
			expect(needsInputNotification.summaries).toContainEqual(
				expect.objectContaining({ taskId, state: "awaiting_review", reviewReason: "hook" }),
			);

			const reviewStateMessage = (await stream.waitForMessage(
				(message): message is RuntimeStateStreamProjectStateMessage =>
					message.type === "project_state_updated" &&
					message.projectId === projectId &&
					message.projectState.revision > startedBoardMessage.projectState.revision &&
					message.projectState.board.columns.some(
						(column) => column.id === "review" && column.cards.some((card) => card.id === taskId),
					),
				10_000,
			)) as RuntimeStateStreamProjectStateMessage;
			const reviewProjectMessage = (await stream.waitForMessage(
				(message): message is RuntimeStateStreamProjectsMessage =>
					message.type === "projects_updated" &&
					message.projects.some(
						(project) =>
							project.id === projectId &&
							project.boardRevision >= reviewStateMessage.projectState.revision &&
							project.taskCounts.in_progress === 0 &&
							project.taskCounts.review === 1,
					),
				10_000,
			)) as RuntimeStateStreamProjectsMessage;
			const reviewProject = reviewProjectMessage.projects.find((project) => project.id === projectId);
			// Automatic title or runtime metadata persistence may legitimately advance
			// the durable board between the project-state and project-list frames. The
			// list must never lag the observed state and its semantic counts must agree.
			expect(reviewProject?.boardRevision).toBeGreaterThanOrEqual(reviewStateMessage.projectState.revision);

			const inputResponse = await requestJson<RuntimeTaskSessionInputResponse>({
				baseUrl: `http://127.0.0.1:${port}`,
				headers: server.browserHeaders,
				procedure: "runtime.sendTaskSessionInput",
				type: "mutation",
				projectId,
				payload: {
					taskId,
					text: "y",
					appendNewline: true,
					intent: "submit",
				},
			});
			expect(inputResponse.status).toBe(200);
			expect(inputResponse.payload).toMatchObject({
				ok: true,
				summary: { taskId, state: "awaiting_review", reviewReason: "hook" },
			});
			const resumeHookResponse = await requestJson<RuntimeHookIngestResponse>({
				baseUrl: `http://127.0.0.1:${port}`,
				headers: server.browserHeaders,
				procedure: "hooks.ingest",
				type: "mutation",
				payload: {
					taskId,
					projectId,
					event: "activity",
					metadata: {
						source: "codex",
						hookEventName: "PreToolUse",
						sessionInstanceId,
						sessionId: providerSessionId,
						turnId: "turn-1",
						toolUseId: "tool-2",
						toolName: "Read",
					},
					delivery: {
						id: "00000000-0000-4000-8000-000000000002",
						occurredAt: Date.now() + 1,
					},
				},
			});
			expect(resumeHookResponse.status).toBe(200);
			expect(resumeHookResponse.payload.ok).toBe(true);
			const resumedState = await requestJson<RuntimeProjectStateResponse>({
				baseUrl: `http://127.0.0.1:${port}`,
				headers: server.browserHeaders,
				procedure: "project.getState",
				type: "query",
				projectId,
			});
			expect(resumedState.payload.sessions[taskId]).toMatchObject({
				state: "running",
				reviewReason: null,
				outstandingInteraction: null,
			});
			const runningNotification = (await stream.waitForMessage(
				(message): message is RuntimeStateStreamTaskNotificationMessage =>
					message.type === "task_notification" &&
					message.projectId === projectId &&
					message.notificationRevision > needsInputNotification.notificationRevision &&
					message.summaries.some(
						(summary) =>
							summary.taskId === taskId &&
							summary.state === "running" &&
							!deriveTaskIndicatorState(summary).needsInput,
					),
				10_000,
			)) as RuntimeStateStreamTaskNotificationMessage;
			expect(runningNotification.notificationRevision).toBeGreaterThan(needsInputNotification.notificationRevision);

			const runningStateMessage = (await stream.waitForMessage(
				(message): message is RuntimeStateStreamProjectStateMessage =>
					message.type === "project_state_updated" &&
					message.projectId === projectId &&
					message.projectState.revision > reviewStateMessage.projectState.revision &&
					message.projectState.board.columns.some(
						(column) => column.id === "in_progress" && column.cards.some((card) => card.id === taskId),
					),
				10_000,
			)) as RuntimeStateStreamProjectStateMessage;
			const runningProjectMessage = (await stream.waitForMessage(
				(message): message is RuntimeStateStreamProjectsMessage =>
					message.type === "projects_updated" &&
					message.projects.some(
						(project) =>
							project.id === projectId &&
							project.boardRevision >= runningStateMessage.projectState.revision &&
							project.taskCounts.in_progress === 1 &&
							project.taskCounts.review === 0,
					),
				10_000,
			)) as RuntimeStateStreamProjectsMessage;
			const runningProject = runningProjectMessage.projects.find((project) => project.id === projectId);
			expect(runningProject?.boardRevision).toBeGreaterThanOrEqual(runningStateMessage.projectState.revision);

			const interruptResponse = await requestJson<RuntimeTaskSessionInputResponse>({
				baseUrl: `http://127.0.0.1:${port}`,
				headers: server.browserHeaders,
				procedure: "runtime.sendTaskSessionInput",
				type: "mutation",
				projectId,
				payload: {
					taskId,
					text: "\u001b",
					appendNewline: false,
					intent: "write",
				},
			});
			expect(interruptResponse.status).toBe(200);
			expect(interruptResponse.payload.ok).toBe(true);
			// Escape records input intent. The idle fake does not emit an Interrupt
			// hook, so supply the provider confirmation just as for the earlier turns.
			expect(interruptResponse.payload.summary).toMatchObject({ state: "running", reviewReason: null });
			const interruptHookResponse = await requestJson<RuntimeHookIngestResponse>({
				baseUrl: `http://127.0.0.1:${port}`,
				headers: server.browserHeaders,
				procedure: "hooks.ingest",
				type: "mutation",
				payload: {
					taskId,
					projectId,
					event: "to_review",
					metadata: {
						source: "codex",
						hookEventName: "Interrupt",
						sessionInstanceId,
						sessionId: providerSessionId,
						turnId: "turn-1",
					},
					delivery: {
						id: "00000000-0000-4000-8000-000000000003",
						occurredAt: Date.now() + 2,
					},
				},
			});
			expect(interruptHookResponse.status).toBe(200);
			expect(interruptHookResponse.payload.ok).toBe(true);

			const interruptedNotification = (await stream.waitForMessage(
				(message): message is RuntimeStateStreamTaskNotificationMessage =>
					message.type === "task_notification" &&
					message.projectId === projectId &&
					message.notificationRevision > runningNotification.notificationRevision &&
					message.summaries.some(
						(summary) =>
							summary.taskId === taskId &&
							summary.state === "awaiting_review" &&
							summary.reviewReason === "interrupted" &&
							!deriveTaskIndicatorState(summary).needsInput,
					),
				10_000,
			)) as RuntimeStateStreamTaskNotificationMessage;
			expect(interruptedNotification.notificationRevision).toBeGreaterThan(runningNotification.notificationRevision);

			const interruptedStateMessage = (await stream.waitForMessage(
				(message): message is RuntimeStateStreamProjectStateMessage =>
					message.type === "project_state_updated" &&
					message.projectId === projectId &&
					message.projectState.revision > runningStateMessage.projectState.revision &&
					message.projectState.board.columns.some(
						(column) => column.id === "review" && column.cards.some((card) => card.id === taskId),
					),
				10_000,
			)) as RuntimeStateStreamProjectStateMessage;
			await stream.waitForMessage(
				(message): message is RuntimeStateStreamProjectsMessage =>
					message.type === "projects_updated" &&
					message.projects.some(
						(project) =>
							project.id === projectId &&
							project.boardRevision >= interruptedStateMessage.projectState.revision &&
							project.taskCounts.in_progress === 0 &&
							project.taskCounts.review === 1,
					),
				10_000,
			);

			const finalState = await requestJson<RuntimeProjectStateResponse>({
				baseUrl: `http://127.0.0.1:${port}`,
				headers: server.browserHeaders,
				procedure: "project.getState",
				type: "query",
				projectId,
			});
			expect(finalState.payload.board.columns.find((column) => column.id === "in_progress")?.cards).toHaveLength(0);
			expect(finalState.payload.board.columns.find((column) => column.id === "review")?.cards).toContainEqual(
				expect.objectContaining({ id: taskId }),
			);

			await requestJson({
				baseUrl: `http://127.0.0.1:${port}`,
				headers: server.browserHeaders,
				procedure: "runtime.stopTaskSession",
				type: "mutation",
				projectId,
				payload: { taskId, waitForExit: true },
			});
		} finally {
			if (stream) {
				await stream.close();
			}
			await server.stop();
			await cleanupProject();
			await cleanupHome();
		}
	}, 30_000);

	it("streams centralized project metadata updates for task worktrees", async () => {
		const { path: tempHome, cleanupAsync: cleanupHome } = createTempDir("quarterdeck-home-metadata-stream-");
		const { path: projectPath, cleanupAsync: cleanupProject } = createTempDir("quarterdeck-project-metadata-stream-");

		mkdirSync(projectPath, { recursive: true });
		initGitRepository(projectPath);
		runGit(projectPath, ["config", "user.name", "Test User"]);
		runGit(projectPath, ["config", "user.email", "test@example.com"]);
		writeFileSync(join(projectPath, "README.md"), "seed\n", "utf8");
		commitAll(projectPath, "seed project");

		const port = await getAvailablePort();
		const server = await startQuarterdeckServer({
			cwd: projectPath,
			homeDir: tempHome,
			port,
		});

		let stream: RuntimeStreamClient | null = null;

		try {
			const runtimeUrl = new URL(server.runtimeUrl);
			const projectId = decodeURIComponent(runtimeUrl.pathname.slice(1));
			expect(projectId).not.toBe("");

			const stateResponse = await requestJson<RuntimeProjectStateResponse>({
				baseUrl: `http://127.0.0.1:${port}`,
				headers: server.browserHeaders,
				procedure: "project.getState",
				type: "query",
				projectId,
			});
			expect(stateResponse.status).toBe(200);

			const taskId = "metadata-stream-task";
			const trashTaskId = "metadata-trash-task";
			const baseRef = runGit(projectPath, ["rev-parse", "--abbrev-ref", "HEAD"]);
			const board = createReviewBoard(taskId, "Metadata stream task", trashTaskId);
			const reviewColumn = board.columns.find((column) => column.id === "review");
			const trashColumn = board.columns.find((column) => column.id === "trash");
			if (!reviewColumn?.cards[0]) {
				throw new Error("Expected seeded review card.");
			}
			reviewColumn.cards[0].baseRef = baseRef;
			if (!trashColumn?.cards[0]) {
				throw new Error("Expected seeded trash card.");
			}
			trashColumn.cards[0].baseRef = baseRef;

			await seedPersistedBoard(tempHome, projectPath, board, stateResponse.payload.revision);

			const ensureResponse = await requestJson<RuntimeWorktreeEnsureResponse>({
				baseUrl: `http://127.0.0.1:${port}`,
				headers: server.browserHeaders,
				procedure: "project.ensureWorktree",
				type: "mutation",
				projectId,
				payload: {
					taskId,
					baseRef,
				},
			});
			expect(ensureResponse.status).toBe(200);
			expect(ensureResponse.payload.ok).toBe(true);
			if (!ensureResponse.payload.ok) {
				throw new Error(ensureResponse.payload.error ?? "ensureWorktree failed");
			}

			stream = await connectRuntimeStream(
				`ws://127.0.0.1:${port}/api/runtime/ws?projectId=${encodeURIComponent(projectId)}`,
				server.browserHeaders,
			);
			const snapshot = (await stream.waitForMessage(
				(message): message is RuntimeStateStreamSnapshotMessage => message.type === "snapshot",
			)) as RuntimeStateStreamSnapshotMessage;
			expect(snapshot.projectMetadata).toBeNull();
			const initialMetadataMessage = await stream.waitForMessage(
				(message) =>
					message.type === "project_metadata_updated" &&
					message.projectId === projectId &&
					message.projectMetadata.taskWorktrees.some((task) => task.taskId === taskId),
				10_000,
			);
			expect(initialMetadataMessage.type).toBe("project_metadata_updated");
			if (initialMetadataMessage.type !== "project_metadata_updated") {
				throw new Error("Expected initial project metadata update message.");
			}
			const initialTaskMetadata =
				initialMetadataMessage.projectMetadata.taskWorktrees.find((task) => task.taskId === taskId) ?? null;
			expect(initialTaskMetadata).not.toBeNull();
			expect(initialTaskMetadata?.changedFiles ?? 0).toBe(0);
			expect(initialMetadataMessage.projectMetadata.taskWorktrees.some((task) => task.taskId === trashTaskId)).toBe(
				false,
			);

			writeFileSync(join(ensureResponse.payload.path, "task-change.txt"), "updated\n", "utf8");
			const focusResponse = await requestJson({
				baseUrl: `http://127.0.0.1:${port}`,
				headers: server.browserHeaders,
				procedure: "project.setFocusedTask",
				type: "mutation",
				projectId,
				payload: {
					taskId,
				},
			});
			expect(focusResponse.status).toBe(200);

			const metadataMessage = await stream.waitForMessage(
				(message) =>
					message.type === "project_metadata_updated" &&
					message.projectId === projectId &&
					message.projectMetadata.taskWorktrees.some(
						(task) => task.taskId === taskId && (task.changedFiles ?? 0) > 0,
					),
				10_000,
			);
			expect(metadataMessage.type).toBe("project_metadata_updated");
			if (metadataMessage.type !== "project_metadata_updated") {
				throw new Error("Expected project metadata update message.");
			}
			const updatedTaskMetadata = metadataMessage.projectMetadata.taskWorktrees.find(
				(task) => task.taskId === taskId,
			);
			expect(updatedTaskMetadata?.changedFiles).toBeGreaterThan(0);
			expect(updatedTaskMetadata?.stateVersion).toBeGreaterThan(initialTaskMetadata?.stateVersion ?? 0);
		} finally {
			if (stream) {
				await stream.close();
			}
			await server.stop();
			await cleanupProject();
			await cleanupHome();
		}
	}, 45_000);
});
