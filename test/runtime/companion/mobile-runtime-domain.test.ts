import { describe, expect, it, vi } from "vitest";
import { parseMobileRequest } from "../../../src/companion/mobile-protocol";
import { MobileRuntimeDomain } from "../../../src/companion/mobile-runtime-domain";
import { type RuntimeTaskLifecycleResult, runtimeProjectStateResponseSchema } from "../../../src/core";
import type { ProjectBoardCommandService } from "../../../src/state";
import type { TerminalSessionManager } from "../../../src/terminal";
import { createTestTaskSessionSummary } from "../../utilities/task-session-factory";

function fixture() {
	const project = { projectId: "project-a", repoPath: "/private/a", displayName: "Project A" };
	const state = runtimeProjectStateResponseSchema.parse({
		repoPath: project.repoPath,
		statePath: "/private/state",
		git: { currentBranch: null, defaultBranch: null, branches: [] },
		availability: { status: "available" },
		revision: 4,
		board: {
			columns: [
				{ id: "review", title: "Review", cards: [] },
				{ id: "trash", title: "Trash", cards: [] },
			],
		},
		sessions: {},
	});
	const execute = vi.fn(
		async () =>
			({
				ok: true,
				operation: { status: "completed", outcomeCode: "completed" },
			}) as unknown as RuntimeTaskLifecycleResult,
	);
	const boardExecute = vi.fn(
		async (
			_scope: unknown,
			input: {
				command: { kind: "create_task"; taskId: string; title?: string | null; prompt: string; createdAt: number };
			},
		) => {
			state.board.columns[0]?.cards.push({
				id: input.command.taskId,
				title: input.command.title ?? "Untitled task",
				prompt: input.command.prompt,
				baseRef: "",
				createdAt: input.command.createdAt,
				updatedAt: input.command.createdAt,
			});
			state.revision++;
			return { acceptedChange: true, replayed: false };
		},
	);
	const loadState = vi.fn(async () => state);
	const loadProject = vi.fn(async (id: string) => (id === project.projectId ? project : null));
	const getOperation = vi.fn(async () => null as RuntimeTaskLifecycleResult | null);
	const findBoardReceipt = vi.fn(async () => null as { acceptedChange: boolean } | null);
	const sendInput = vi.fn(async () => ({ ok: true }));
	const identity = vi.fn((_taskId: string) => null as { sessionInstanceId: string } | null);
	const attach = vi.fn((_taskId: string, _listener: { onOutput: (chunk: Buffer) => void }) => () => {});
	const manager = { getTaskSessionProcessIdentity: identity, attach } as unknown as TerminalSessionManager;
	const getTerminalManager = vi.fn(async () => manager);
	const domain = new MobileRuntimeDomain({
		listProjects: async () => [project],
		loadProject,
		runProjectOperation: async (_scope, work) => await work(),
		loadState,
		boardCommands: { execute: boardExecute } as unknown as Pick<ProjectBoardCommandService, "execute">,
		findBoardReceipt,
		lifecycle: { execute, getOperation },
		getTerminalManager,
		sendInput,
		isClosing: () => false,
	});
	return {
		domain,
		project,
		state,
		execute,
		boardExecute,
		loadState,
		loadProject,
		getOperation,
		findBoardReceipt,
		sendInput,
		identity,
		attach,
		getTerminalManager,
	};
}

async function listedProject(f: ReturnType<typeof fixture>, grant: ReturnType<MobileRuntimeDomain["createGrant"]>) {
	const listed = await f.domain.dispatch(grant, parseMobileRequest({ kind: "projects" }));
	if (listed.kind !== "projects") throw new Error("Expected project list");
	return { projectId: f.project.projectId, projectToken: listed.projects[0]?.projectToken };
}

function activeTask(
	f: ReturnType<typeof fixture>,
	taskId = "active-task",
	createdAt = 4,
	sessionInstanceId = "session-1",
) {
	if (!f.state.board.columns[0]?.cards.some((card) => card.id === taskId)) {
		f.state.board.columns[0]?.cards.push({
			id: taskId,
			title: "Active",
			prompt: "Prompt",
			baseRef: "",
			createdAt,
			updatedAt: createdAt,
		});
	}
	f.state.sessions[taskId] = createTestTaskSessionSummary({
		taskId,
		taskCreatedAt: createdAt,
		sessionInstanceId,
		pid: 42,
		state: "running",
	});
	f.identity.mockImplementation(() => ({ sessionInstanceId }));
}

describe("mobile runtime domain", () => {
	it("lists only current available projects and saves Create to Review without starting an agent", async () => {
		const f = fixture();
		const grant = f.domain.createGrant();
		const projects = await f.domain.dispatch(grant, parseMobileRequest({ kind: "projects" }));
		expect(projects).toMatchObject({
			kind: "projects",
			projects: [{ projectId: f.project.projectId, name: "Project A" }],
		});
		if (projects.kind !== "projects") throw new Error("Expected project list");
		const createdAt = 20;
		const response = await f.domain.dispatch(
			grant,
			parseMobileRequest({
				kind: "create",
				projectId: f.project.projectId,
				projectToken: projects.projects[0]?.projectToken,
				operationId: "b4a341e1-21d5-4a6a-b01a-d7c8b020c8d3",
				taskId: "967a8f88-4871-4547-9530-a4c42cc51120",
				taskCreatedAt: createdAt,
				expectedRevision: 4,
				title: "Saved from phone",
				prompt: "Do not start yet",
			}),
		);
		expect(response).toMatchObject({
			kind: "mutation",
			operation: { status: "completed", outcomeCode: "completed" },
		});
		expect(f.boardExecute).toHaveBeenCalledOnce();
		expect(f.execute).not.toHaveBeenCalled();
		expect(f.state.board.columns[0]?.cards[0]).toMatchObject({ id: "967a8f88-4871-4547-9530-a4c42cc51120" });
	});

	it("retains grant-scoped operation receipts without replaying an accepted mutation", async () => {
		const f = fixture();
		const grant = f.domain.createGrant();
		const listed = await f.domain.dispatch(grant, parseMobileRequest({ kind: "projects" }));
		if (listed.kind !== "projects") throw new Error("Expected project list");
		const request = parseMobileRequest({
			kind: "create",
			projectId: f.project.projectId,
			projectToken: listed.projects[0]?.projectToken,
			operationId: "3f995a9e-1dc5-4d7d-8f48-796421b8fd9d",
			taskId: "688461c7-6410-4c20-9633-97da42ac3416",
			taskCreatedAt: 30,
			expectedRevision: 4,
			title: null,
			prompt: "Save exactly once",
		});
		if (request.kind !== "create") throw new Error("Expected create request");
		await f.domain.dispatch(grant, request);
		await f.domain.dispatch(grant, request);
		expect(f.boardExecute).toHaveBeenCalledOnce();
		const status = await f.domain.dispatch(
			grant,
			parseMobileRequest({
				kind: "operation",
				projectId: f.project.projectId,
				projectToken: listed.projects[0]?.projectToken,
				operationId: request.operationId,
			}),
		);
		expect(status).toMatchObject({ kind: "operation", operation: { status: "completed" } });
		const conflict = await f.domain.dispatch(grant, { ...request, prompt: "Different payload" });
		expect(conflict).toEqual({ kind: "error", code: "operation_conflict" });
	});

	it("returns a retained pending status to a concurrent retry instead of replaying the operation", async () => {
		const f = fixture();
		const grant = f.domain.createGrant();
		const listed = await f.domain.dispatch(grant, parseMobileRequest({ kind: "projects" }));
		if (listed.kind !== "projects") throw new Error("Expected project list");
		let release: (() => void) | undefined;
		const blocked = new Promise<void>((resolve) => {
			release = resolve;
		});
		f.boardExecute.mockImplementationOnce(async () => {
			await blocked;
			return { acceptedChange: true, replayed: false };
		});
		const request = parseMobileRequest({
			kind: "create",
			projectId: f.project.projectId,
			projectToken: listed.projects[0]?.projectToken,
			operationId: "ddfc5a89-1582-4393-84c2-e0e82c9425a7",
			taskId: "cf9bc20d-b253-45ce-a843-ca8292b87459",
			taskCreatedAt: 50,
			expectedRevision: 4,
			title: null,
			prompt: "One active save",
		});
		if (request.kind !== "create") throw new Error("Expected create request");
		const first = f.domain.dispatch(grant, request);
		await vi.waitFor(() => expect(f.boardExecute).toHaveBeenCalledOnce());
		expect(await f.domain.dispatch(grant, request)).toMatchObject({
			kind: "mutation",
			operation: { status: "pending", outcomeCode: null },
		});
		release?.();
		expect(await first).toMatchObject({ kind: "mutation", operation: { status: "completed" } });
		expect(f.boardExecute).toHaveBeenCalledOnce();
	});

	it("starts only the observed Review card through the authoritative lifecycle service", async () => {
		const f = fixture();
		f.state.board.columns[0]?.cards.push({
			id: "saved-card",
			title: "Saved",
			prompt: "Saved prompt",
			baseRef: "",
			createdAt: 4,
			updatedAt: 4,
		});
		const grant = f.domain.createGrant();
		const listed = await f.domain.dispatch(grant, parseMobileRequest({ kind: "projects" }));
		if (listed.kind !== "projects") throw new Error("Expected project list");
		const response = await f.domain.dispatch(
			grant,
			parseMobileRequest({
				kind: "start",
				projectId: f.project.projectId,
				projectToken: listed.projects[0]?.projectToken,
				operationId: "b5e6324f-1f7c-4ee0-9ed8-6dcef15a54bd",
				taskId: "saved-card",
				taskCreatedAt: 4,
				expectedRevision: 4,
			}),
		);
		expect(response).toMatchObject({ kind: "mutation", operation: { status: "completed" } });
		expect(f.execute).toHaveBeenCalledWith(
			{ projectId: f.project.projectId, projectPath: f.project.repoPath },
			expect.objectContaining({ kind: "start", taskId: "saved-card", taskCreatedAt: 4, requireExactRevision: true }),
		);
	});

	it("invalidates grants on close instead of retaining a replay-capable receipt cache across restart", async () => {
		const f = fixture();
		const grant = f.domain.createGrant();
		f.domain.close();
		expect(await f.domain.dispatch(grant, parseMobileRequest({ kind: "projects" }))).toEqual({
			kind: "error",
			code: "not_paired",
		});
	});

	it("does not create after revocation during a blocked state read", async () => {
		const f = fixture();
		const grant = f.domain.createGrant();
		const project = await listedProject(f, grant);
		let release: (() => void) | undefined;
		const blocked = new Promise<void>((resolve) => {
			release = resolve;
		});
		f.loadState.mockImplementationOnce(async () => {
			await blocked;
			return f.state;
		});
		const request = parseMobileRequest({
			kind: "create",
			...project,
			operationId: crypto.randomUUID(),
			taskId: crypto.randomUUID(),
			taskCreatedAt: 7,
			expectedRevision: 4,
			title: null,
			prompt: "Never save",
		});
		const pending = f.domain.dispatch(grant, request);
		await vi.waitFor(() => expect(f.loadState).toHaveBeenCalledTimes(2));
		f.domain.revokeGrant(grant);
		release?.();
		expect(await pending).toEqual({ kind: "error", code: "not_paired" });
		expect(f.boardExecute).not.toHaveBeenCalled();
	});

	it("does not create after relay admission expires during a blocked state read", async () => {
		const f = fixture();
		const grant = f.domain.createGrant();
		const project = await listedProject(f, grant);
		let release: (() => void) | undefined;
		const blocked = new Promise<void>((resolve) => {
			release = resolve;
		});
		f.loadState.mockImplementationOnce(async () => {
			await blocked;
			return f.state;
		});
		let admitted = true;
		const request = parseMobileRequest({
			kind: "create",
			...project,
			operationId: crypto.randomUUID(),
			taskId: crypto.randomUUID(),
			taskCreatedAt: 7,
			expectedRevision: 4,
			title: null,
			prompt: "Never save",
		});
		const pending = f.domain.dispatch(
			{
				...grant,
				assertAdmission: () => {
					if (!admitted) throw new Error("Companion request expired.");
				},
			},
			request,
		);
		await vi.waitFor(() => expect(f.loadState).toHaveBeenCalledTimes(2));
		admitted = false;
		release?.();
		expect(await pending).toEqual({ kind: "error", code: "unavailable" });
		expect(f.boardExecute).not.toHaveBeenCalled();
	});

	it("reconciles a postcommit Create throw from the exact board receipt without replay", async () => {
		const f = fixture();
		const grant = f.domain.createGrant();
		const project = await listedProject(f, grant);
		f.boardExecute.mockImplementationOnce(async () => {
			throw new Error("publication after commit failed");
		});
		f.findBoardReceipt.mockResolvedValueOnce({ acceptedChange: true });
		const request = parseMobileRequest({
			kind: "create",
			...project,
			operationId: crypto.randomUUID(),
			taskId: crypto.randomUUID(),
			taskCreatedAt: 7,
			expectedRevision: 4,
			title: null,
			prompt: "Save once",
		});
		expect(await f.domain.dispatch(grant, request)).toMatchObject({
			kind: "mutation",
			operation: { status: "completed" },
		});
		expect(await f.domain.dispatch(grant, request)).toMatchObject({
			kind: "mutation",
			operation: { status: "completed" },
		});
		expect(f.boardExecute).toHaveBeenCalledTimes(1);
		expect(f.findBoardReceipt).toHaveBeenCalledOnce();
	});

	it("retains unknown lifecycle and input post-accept throws, reconciling lifecycle only when a receipt exists", async () => {
		const f = fixture();
		const grant = f.domain.createGrant();
		const project = await listedProject(f, grant);
		activeTask(f);
		const snapshot = await f.domain.dispatch(grant, parseMobileRequest({ kind: "snapshot", ...project }));
		if (snapshot.kind !== "snapshot") throw new Error("Expected snapshot");
		const observed = snapshot.tasks[0];
		if (!observed?.launchId || !observed.sessionInstanceId) throw new Error("Expected launch");
		const identity = {
			taskId: observed.taskId,
			taskCreatedAt: observed.taskCreatedAt,
			sessionInstanceId: observed.sessionInstanceId,
			launchId: observed.launchId,
		};
		f.execute.mockImplementation(async () => {
			throw new Error("after lifecycle acceptance");
		});
		const stop = parseMobileRequest({ kind: "stop", ...project, ...identity, operationId: crypto.randomUUID() });
		expect(await f.domain.dispatch(grant, stop)).toMatchObject({
			kind: "mutation",
			operation: { status: "unknown", outcomeCode: null },
		});
		f.getOperation.mockResolvedValueOnce({
			operation: { status: "completed", outcomeCode: "completed" },
		} as RuntimeTaskLifecycleResult);
		const second = parseMobileRequest({ ...stop, operationId: crypto.randomUUID() });
		expect(await f.domain.dispatch(grant, second)).toMatchObject({
			kind: "mutation",
			operation: { status: "completed" },
		});
		f.sendInput.mockImplementationOnce(async () => {
			throw new Error("after PTY delivery");
		});
		const input = parseMobileRequest({
			kind: "input",
			...project,
			...identity,
			operationId: crypto.randomUUID(),
			text: "hello",
			intent: "submit",
		});
		expect(await f.domain.dispatch(grant, input)).toMatchObject({
			kind: "mutation",
			operation: { status: "unknown", outcomeCode: null },
		});
		expect(await f.domain.dispatch(grant, input)).toMatchObject({
			kind: "mutation",
			operation: { status: "unknown" },
		});
		expect(f.sendInput).toHaveBeenCalledOnce();
	});

	it("stops release the active output subscription", async () => {
		const f = fixture();
		const grant = f.domain.createGrant();
		const project = await listedProject(f, grant);
		activeTask(f);
		const snapshot = await f.domain.dispatch(grant, parseMobileRequest({ kind: "snapshot", ...project }));
		if (snapshot.kind !== "snapshot") throw new Error("Expected snapshot");
		const task = snapshot.tasks[0];
		if (!task?.sessionInstanceId || !task.launchId) throw new Error("Expected launch");
		const exact = {
			taskId: task.taskId,
			taskCreatedAt: task.taskCreatedAt,
			sessionInstanceId: task.sessionInstanceId,
			launchId: task.launchId,
		};
		const dispose = vi.fn();
		f.attach.mockImplementation(() => dispose);
		await f.domain.dispatch(grant, parseMobileRequest({ kind: "output", ...project, ...exact, cursor: null }));
		expect(
			await f.domain.dispatch(
				grant,
				parseMobileRequest({ kind: "stop", ...project, ...exact, operationId: crypto.randomUUID() }),
			),
		).toMatchObject({ kind: "mutation", operation: { status: "completed" } });
		expect(dispose).toHaveBeenCalledOnce();
	});

	it("retains the newest UTF-8 output bytes, disposes replaced selections and expires idle tails", async () => {
		const f = fixture();
		const grant = f.domain.createGrant();
		const project = await listedProject(f, grant);
		activeTask(f);
		const snapshot = await f.domain.dispatch(grant, parseMobileRequest({ kind: "snapshot", ...project }));
		if (snapshot.kind !== "snapshot") throw new Error("Expected snapshot");
		const first = snapshot.tasks[0];
		if (!first?.launchId || !first.sessionInstanceId) throw new Error("Expected launch");
		const dispose = vi.fn();
		f.attach.mockImplementation((_id, listener) => {
			listener.onOutput(Buffer.from(`${"💡".repeat(1500)}TAIL`));
			return dispose;
		});
		const poll = (task: typeof first) =>
			parseMobileRequest({
				kind: "output",
				...project,
				taskId: task.taskId,
				taskCreatedAt: task.taskCreatedAt,
				sessionInstanceId: task.sessionInstanceId,
				launchId: task.launchId,
				cursor: null,
			});
		const output = await f.domain.dispatch(grant, poll(first));
		if (output.kind !== "output") throw new Error("Expected output");
		expect(output.chunks.join("").endsWith("TAIL")).toBe(true);
		expect(Buffer.byteLength(output.chunks.join(""), "utf8")).toBeLessThanOrEqual(4096);
		const listener = f.attach.mock.lastCall?.[1];
		if (!listener) throw new Error("Expected output listener");
		for (let index = 0; index < 40; index++) listener.onOutput(Buffer.from(`${"🚀".repeat(300)}${index}`));
		const bounded = await f.domain.dispatch(grant, poll(first));
		if (bounded.kind !== "output") throw new Error("Expected bounded output");
		expect(Buffer.byteLength(bounded.chunks.join(""), "utf8")).toBeLessThanOrEqual(32 * 1024);
		expect(bounded.chunks.length).toBeLessThanOrEqual(32);
		expect(bounded.chunks.join("").endsWith("39")).toBe(true);
		for (let index = 2; index <= 5; index++) {
			activeTask(f, "active-task", 4, `session-${index}`);
			const current = await f.domain.dispatch(grant, parseMobileRequest({ kind: "snapshot", ...project }));
			if (current.kind !== "snapshot") throw new Error("Expected snapshot");
			const selected = current.tasks[0];
			if (!selected) throw new Error("Expected selected task");
			await f.domain.dispatch(grant, poll(selected));
			expect(dispose).toHaveBeenCalledTimes(index - 1);
		}
		activeTask(f, "another-task");
		vi.useFakeTimers();
		const another = await f.domain.dispatch(grant, parseMobileRequest({ kind: "snapshot", ...project }));
		if (another.kind !== "snapshot") throw new Error("Expected snapshot");
		const selected = another.tasks.find((task) => task.taskId === "another-task");
		if (!selected) throw new Error("Expected selected task");
		await f.domain.dispatch(grant, poll(selected));
		expect(dispose).toHaveBeenCalledTimes(5);
		try {
			await vi.advanceTimersByTimeAsync(30_001);
			expect(dispose).toHaveBeenCalledTimes(6);
			await f.domain.dispatch(grant, poll(selected));
			f.domain.revokeGrant(grant);
			expect(dispose).toHaveBeenCalledTimes(7);
		} finally {
			vi.useRealTimers();
			f.domain.close();
		}
	});
});
