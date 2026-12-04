import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { type IncomingHttpHeaders, request } from "node:http";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { snapshotResponse } from "../../src/companion/gateway-http";
import { createCompanionRuntime } from "../../src/companion/runtime";
import { getTaskColumnId, type RuntimeProjectStateResponse } from "../../src/core";
import { ProjectTaskLifecycleService } from "../../src/server/project-task-lifecycle-service";
import {
	loadProjectContext,
	loadProjectScopeById,
	loadProjectStateById,
	ProjectBoardCommandService,
	ProjectTaskLifecycleOperationStore,
} from "../../src/state";
import { initGitRepository } from "../utilities/git-env";
import { getAvailablePort, startQuarterdeckServer } from "../utilities/integration-server";
import { useProcessTestBudget } from "../utilities/process-test-budget";
import { createTestTaskSessionSummary } from "../utilities/task-session-factory";
import { createTempDir, withTemporaryHome } from "../utilities/temp-dir";
import { requestJson } from "../utilities/trpc-request";

useProcessTestBudget();

// Model Serve preserving the HTTPS host and browser Origin without using a live tailnet.
const origin = "https://test-pc.example-tailnet.ts.net";
function phone(port: number, path: string, cookie?: string, body?: unknown) {
	return new Promise<{ status?: number; headers: IncomingHttpHeaders; text: string }>((resolve, reject) => {
		const req = request(
			{
				hostname: "127.0.0.1",
				port,
				path,
				agent: false,
				method: body === undefined ? "GET" : "POST",
				headers: {
					host: new URL(origin).host,
					...(cookie ? { cookie } : {}),
					...(body === undefined ? {} : { origin, "content-type": "application/json" }),
				},
			},
			(res) => {
				let text = "";
				res.setEncoding("utf8");
				res.on("data", (chunk) => {
					text += chunk;
				});
				res.on("error", reject);
				res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, text }));
			},
		);
		req.on("error", reject);
		req.end(JSON.stringify(body));
	});
}

it("commits phone start and exact-session stop once each through the lifecycle service", async () => {
	await withTemporaryHome(async () => {
		const fixture = createTempDir("quarterdeck-phone-start-");
		try {
			const { projectId, repoPath } = await loadProjectContext(fixture.path, { folderOnly: true });
			const scope = { projectId, projectPath: repoPath };
			const taskId = "synthetic-task";
			const sessions: RuntimeProjectStateResponse["sessions"] = {};
			const boardCommands = new ProjectBoardCommandService({ getAuthoritativeSessions: () => sessions });
			await boardCommands.execute(scope, {
				commandId: "seed",
				expectedRevision: 0,
				command: {
					kind: "create_task",
					columnId: "review",
					taskId,
					title: "Example",
					prompt: "Example",
					baseRef: "",
					useWorktree: false,
					createdAt: 1,
				},
			});
			const operationStore = new ProjectTaskLifecycleOperationStore();
			const syntheticSession = (instance: string, launchOperationId?: string) =>
				createTestTaskSessionSummary({
					taskId,
					taskCreatedAt: 1,
					state: "running",
					sessionInstanceId: instance,
					pid: 12345,
					startedAt: 2,
					launchOperationId,
					initialWorkConfirmation: { sessionInstanceId: instance, deadlineAt: Date.now() + 45_000 },
				});
			const startTaskSession = vi.fn(async (_scope: typeof scope, input: { launchOperationId?: string }) => {
				sessions[taskId] = syntheticSession("runtime-first-instance", input.launchOperationId);
				return { ok: true, summary: sessions[taskId] };
			});
			const stopTaskSession = vi.fn(async (_scope: typeof scope, id: string, instance?: string | null) => {
				if (!instance || instance !== sessions[id]?.sessionInstanceId) throw new Error("Wrong stop target");
				delete sessions[id];
				return { summary: null, requestedSessionInstanceId: instance, didExit: true, outcome: "exited" as const };
			});
			const lifecycle = new ProjectTaskLifecycleService({
				boardCommands,
				operationStore,
				startTaskSession,
				stopTaskSession,
				getTaskSessionSummary: (_scope, id) => sessions[id] ?? null,
			});
			const execute = vi.spyOn(lifecycle, "execute");
			const { management, shutdown } = createCompanionRuntime({
				loadProject: loadProjectScopeById,
				lifecycle,
				operationStore,
				isClosing: () => false,
				runProjectOperation: (_scope, operation) => operation(),
				loadState: async (id) => {
					const state = await loadProjectStateById(id);
					if (!state) throw new Error("Missing fixture project.");
					return { ...state, sessions: { ...sessions }, availability: { status: "available" } };
				},
			});
			try {
				const port = await getAvailablePort();
				await management.enable({ origin, projectId, port, generation: management.status().generation });
				const invite = await management.pair({ generation: management.status().generation });
				expect(new URL(invite.url).origin).toBe(origin);
				const token = new URLSearchParams(new URL(invite.url).hash.slice(1)).get("pair");
				const redeemed = await phone(port, "/pair", undefined, { token });
				const cookie = redeemed.headers["set-cookie"]?.[0]?.split(";")[0];
				const currentTask = async () => {
					const listed = await phone(port, "/tasks", cookie);
					expect(listed.status).toBe(200);
					const [task] = snapshotResponse.parse(JSON.parse(listed.text)).tasks;
					if (!task) throw new Error("Missing synthetic task");
					return task;
				};
				const task = await currentTask();
				expect(task).toMatchObject({ columnId: "review", indicator: null, canStart: true });
				const command = { kind: "start", taskId: task?.id, sessionInstanceId: null, operationId: randomUUID() };
				for (let attempt = 0; attempt < 2; attempt++) {
					const result = await phone(port, "/action", cookie, command);
					expect(result.status).toBe(200);
					expect(JSON.parse(result.text)).toEqual({ ok: true });
				}
				expect(startTaskSession).toHaveBeenCalledTimes(1);
				expect(startTaskSession).toHaveBeenCalledWith(
					scope,
					expect.objectContaining({ taskId, resumeConversation: false, prompt: "Example" }),
					1,
					expect.objectContaining({ id: taskId, createdAt: 1 }),
				);
				const saved = await loadProjectStateById(projectId);
				expect(saved && getTaskColumnId(saved.board, taskId)).toBe("in_progress");
				const first = await currentTask();
				expect(first).toMatchObject({
					columnId: "in_progress",
					indicator: "running",
					canStop: true,
					sessionInstanceId: expect.any(String),
				});
				expect(first.sessionInstanceId).not.toBe("runtime-first-instance");
				// Replace the synthetic owner between listing and tapping Stop: an old phone alias cannot target its successor.
				const replacement = "runtime-replacement-instance";
				sessions[taskId] = syntheticSession(replacement);
				const stop = {
					kind: "stop",
					taskId: first.id,
					sessionInstanceId: first.sessionInstanceId,
					operationId: randomUUID(),
				};
				expect((await phone(port, "/action", cookie, stop)).status).toBe(409);
				expect(stopTaskSession).not.toHaveBeenCalled();
				const current = await currentTask();
				expect(current.sessionInstanceId).not.toBe(first.sessionInstanceId);
				expect(current.sessionInstanceId).not.toBe(replacement);
				const validStop = {
					...stop,
					taskId: current.id,
					sessionInstanceId: current.sessionInstanceId,
					operationId: randomUUID(),
				};
				for (let attempt = 0; attempt < 2; attempt++) {
					const result = await phone(port, "/action", cookie, validStop);
					expect(result.status).toBe(200);
					expect(JSON.parse(result.text)).toEqual({ ok: true });
				}
				expect(stopTaskSession).toHaveBeenCalledExactlyOnceWith(scope, taskId, replacement);
				expect((await currentTask()).canStop).toBe(false);
				const stopCommand = execute.mock.calls.find(([, command]) => command.kind === "stop")?.[1];
				if (!stopCommand) throw new Error("Missing stop lifecycle command");
				expect(await new ProjectTaskLifecycleOperationStore().get(scope, stopCommand.operationId)).toMatchObject({
					status: "completed",
					outcomeCode: "completed",
					command: { kind: "stop", taskId, sessionInstanceId: replacement },
				});
			} finally {
				await shutdown();
			}
		} finally {
			fixture.cleanup();
		}
	});
});

it("pairs a phone through desktop admission and scopes it to the companion task surface", async () => {
	const root = createTempDir("quarterdeck-companion-");
	const cwd = join(root.path, "Synthetic-board");
	let server: Awaited<ReturnType<typeof startQuarterdeckServer>> | undefined;
	try {
		mkdirSync(cwd);
		initGitRepository(cwd);
		server = await startQuarterdeckServer({ cwd, homeDir: join(root.path, "home"), port: await getAvailablePort() });
		const url = new URL(server.runtimeUrl);
		const projectId = decodeURIComponent(url.pathname.slice(1));
		const desktop = { baseUrl: url.origin, headers: server.browserHeaders, projectId };
		const status = () =>
			requestJson<{ generation: string }>({ ...desktop, procedure: "runtime.companionStatus", type: "query" });
		const manage = async <T = unknown>(name: "Enable" | "Pair" | "Revoke" | "Disable", input = {}) => {
			const current = await status();
			expect(current.status).toBe(200);
			return requestJson<T>({
				...desktop,
				procedure: `runtime.companion${name}`,
				type: "mutation",
				payload: { ...input, generation: current.payload.generation },
			});
		};
		expect(await status()).toMatchObject({ status: 200, payload: { enabled: false } });
		const state = () =>
			requestJson<RuntimeProjectStateResponse>({ ...desktop, procedure: "project.getState", type: "query" });
		const initial = await state();
		expect(initial.status).toBe(200);
		const seeded = await requestJson({
			...desktop,
			procedure: "project.applyBoardCommands",
			type: "mutation",
			payload: {
				commandId: "seed-companion",
				expectedRevision: initial.payload.revision,
				commands: [
					{
						kind: "create_task",
						columnId: "review",
						taskId: "private-id",
						title: "Synthetic task",
						prompt: "Private task prompt",
						baseRef: "main",
						createdAt: 1,
					},
				],
			},
		});
		expect(seeded.status).toBe(200);
		const revision = (await state()).payload.revision;
		const port = await getAvailablePort();
		expect(await manage("Enable", { origin, port, projectId })).toMatchObject({
			status: 200,
			payload: { enabled: true, paired: false, port, projectId },
		});
		const invite = await manage<{ url: string; generation: string }>("Pair");
		expect(invite.status).toBe(200);
		expect(invite.payload.generation).toEqual(expect.any(String));
		expect((await status()).payload.generation).toBe(invite.payload.generation);
		const token = new URLSearchParams(new URL(invite.payload.url).hash.slice(1)).get("pair");
		const redeemed = await phone(port, "/pair", undefined, { token });
		expect(redeemed.status).toBe(200);
		const cookie = redeemed.headers["set-cookie"]?.[0]?.split(";")[0];
		if (!cookie) throw new Error("No phone cookie issued.");
		const paired = await status();
		expect(paired).toMatchObject({ status: 200, payload: { paired: true, generation: expect.any(String) } });
		expect(paired.payload.generation).not.toBe(invite.payload.generation);

		const listed = await phone(port, "/tasks", cookie);
		expect(listed.status).toBe(200);
		const board = snapshotResponse.parse(JSON.parse(listed.text));
		expect(board).toMatchObject({
			projectName: "Synthetic-board",
			tasks: [{ title: "Synthetic task", canStop: false }],
		});
		expect(listed.text).not.toContain("Private task prompt");
		expect(listed.text).not.toContain("private-id");
		// A well-formed stop for a card without that live session must not mutate the board or launch a provider.
		const stop = await phone(port, "/action", cookie, {
			taskId: board.tasks[0]?.id,
			operationId: randomUUID(),
			kind: "stop",
			sessionInstanceId: "obsolete-session",
		});
		expect(stop.status).toBe(409);
		expect((await state()).payload.revision).toBe(revision);
		expect((await phone(port, "/api/trpc/project.getState", cookie)).status).toBe(404);
		expect(
			(
				await requestJson({
					baseUrl: url.origin,
					headers: { cookie },
					procedure: "runtime.companionStatus",
					type: "query",
				})
			).status,
		).toBe(401);

		expect(await manage("Revoke")).toMatchObject({ status: 200, payload: { paired: false } });
		expect((await phone(port, "/tasks", cookie)).status).toBe(401);
		expect(await manage("Disable")).toMatchObject({ status: 200, payload: { enabled: false } });
		await expect(phone(port, "/tasks", cookie)).rejects.toMatchObject({ code: "ECONNREFUSED" });
	} finally {
		try {
			await server?.stop();
		} finally {
			root.cleanup();
		}
	}
});
