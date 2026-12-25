import { describe, expect, it, vi } from "vitest";
import { RelayGateway } from "../../src/companion/relay-gateway";
import { RelayProjectionTooLarge } from "../../src/companion/relay-projection-budget";
import { createCompanionRuntime } from "../../src/companion/runtime";
import {
	type RuntimeTaskLifecycleCommand,
	runtimeProjectStateResponseSchema,
	runtimeTaskSessionSummarySchema,
} from "../../src/core";
import { createTestTaskOutstandingInteraction, createTestTaskSessionSummary } from "../utilities/task-session-factory";

function fixture(subscribeMobileChanges?: (notify: () => void) => () => void) {
	const project = { projectId: "saved", repoPath: "/private/project", displayName: "Shared project" };
	const card = {
		id: "board-id",
		title: "Review card",
		prompt: "secret prompt",
		baseRef: "private-branch",
		createdAt: 1,
		updatedAt: 1,
	};
	const state = runtimeProjectStateResponseSchema.parse({
		repoPath: project.repoPath,
		statePath: "/secret",
		git: { currentBranch: null, defaultBranch: null, branches: [] },
		availability: { status: "available" },
		revision: 3,
		board: {
			columns: [
				{ id: "review", title: "Review", cards: [card] },
				{ id: "trash", title: "Trash", cards: [{ ...card, id: "deleted" }] },
			],
		},
		sessions: {},
	});
	const execute = vi.fn(async () => ({ ok: true, warning: "private warning", state }));
	const get = vi.fn<Parameters<typeof createCompanionRuntime>[0]["operationStore"]["get"]>().mockResolvedValue(null);
	const loadProject = vi.fn(async (id: string) => (id === project.projectId ? project : null));
	const isClosing = vi.fn(() => false);
	const runtime = createCompanionRuntime({
		loadProject,
		runProjectOperation: async (_scope, work) => work(),
		loadState: async () => state,
		lifecycle: { execute },
		operationStore: { get },
		isClosing,
		subscribeMobileChanges,
	});
	const snapshot = () => runtime.adapter.snapshot(project.projectId);
	async function startRequest() {
		return {
			taskId: (await snapshot()).tasks[0].id,
			kind: "start" as const,
			operationId: "phone-op",
			sessionInstanceId: null,
		};
	}
	const assertPhone = vi.fn<() => void>();
	const adapter = {
		snapshot: runtime.adapter.snapshot,
		action: (id: string, req: Parameters<typeof runtime.adapter.action>[1]) =>
			runtime.adapter.action(id, req, assertPhone),
	};
	return {
		...runtime,
		adapter,
		assertPhone,
		state,
		project,
		execute,
		get,
		loadProject,
		isClosing,
		snapshot,
		startRequest,
	};
}

describe("companion runtime adapter", () => {
	it("wires runtime-owned changes to the relay and detaches on shutdown", async () => {
		let notify: (() => void) | undefined;
		const unsubscribe = vi.fn();
		const subscribe = vi.fn((callback: () => void) => {
			notify = callback;
			return unsubscribe;
		});
		const relayNotify = vi.spyOn(RelayGateway.prototype, "notifyMobileChange");
		try {
			const f = fixture(subscribe);
			expect(subscribe).toHaveBeenCalledOnce();
			notify?.();
			expect(relayNotify).toHaveBeenCalledOnce();
			await f.shutdown();
			expect(unsubscribe).toHaveBeenCalledOnce();
		} finally {
			relayNotify.mockRestore();
		}
	});
	it("projects only the mobile allowlist, excludes Trash, never falls back to the prompt", async () => {
		const f = fixture();
		const dto = await f.snapshot();
		expect(dto).toEqual({
			projectName: "Shared project",
			tasks: [
				{
					id: expect.any(String),
					title: "Review card",
					columnId: "review",
					indicator: null,
					state: "review",
					preview: null,
					sessionInstanceId: null,
					canStart: true,
					canStop: false,
				},
			],
		});
		expect(JSON.stringify(dto)).not.toContain("board-id");
	});
	it.each(["count", "bytes"])(
		"stops relay projection at its %s budget before accessing more cards; Serve has no relay limit",
		async (limit) => {
			const f = fixture();
			const column = f.state.board.columns[0];
			const count = limit === "count" ? 513 : 512;
			// JSON escaping makes this byte-heavy without exceeding the existing 200-character title schema.
			const card = { ...column.cards[0], title: limit === "bytes" ? "\u0001".repeat(200) : "t" };
			column.cards = Array.from({ length: count }, () => card);
			const tracked = { ...card };
			const accessed = vi.fn(() => card.title);
			Object.defineProperty(tracked, "title", { get: accessed });
			column.cards[limit === "count" ? 0 : count - 1] = tracked;
			await expect(f.adapter.snapshot("saved", undefined, "relay")).rejects.toBeInstanceOf(RelayProjectionTooLarge);
			expect(accessed).not.toHaveBeenCalled();
			expect((await f.snapshot()).tasks).toHaveLength(count);
			expect(accessed).toHaveBeenCalled();
		},
	);
	it("keeps the board column independent of the desktop session indicator", async () => {
		const f = fixture();
		const column = f.state.board.columns[0];
		const card = column.cards[0];
		const summary = createTestTaskSessionSummary({
			taskId: card.id,
			state: "awaiting_review",
			outstandingInteraction: createTestTaskOutstandingInteraction({ kind: "permission" }),
		});
		f.state.sessions[card.id] = summary;
		const task = async () => (await f.snapshot()).tasks[0];
		expect(await task()).toMatchObject({
			columnId: "review",
			state: "needs_input",
			indicator: "approval_required",
			canStart: false,
		});
		column.id = "in_progress";
		expect(await task()).toMatchObject({ columnId: "in_progress", indicator: "approval_required" });
		delete f.state.sessions[card.id];
		expect(await task()).toMatchObject({ columnId: "in_progress", state: "in_progress", indicator: null });
	});
	it("uses current progress then the latest completed response, bounded to 500 characters", async () => {
		const f = fixture();
		const summary = runtimeTaskSessionSummarySchema.parse({
			taskId: "board-id",
			sessionInstanceId: "instance",
			state: "awaiting_review",
			reviewReason: "hook",
			agentId: "codex",
			pid: 12,
			startedAt: 1,
			updatedAt: 1,
			lastOutputAt: null,
			exitCode: null,
			progressMessage: "not running",
			completedResponses: [
				{ text: "older", sessionIndex: 0, capturedAt: 1 },
				{ text: "x".repeat(550), sessionIndex: 1, capturedAt: 2 },
			],
		});
		f.state.sessions["board-id"] = summary;
		expect((await f.snapshot()).tasks[0]).toMatchObject({ preview: "x".repeat(500), canStop: true });
		summary.state = "running";
		summary.initialWorkConfirmation = { sessionInstanceId: "instance", deadlineAt: Date.now() + 30_000 };
		summary.progressMessage = "progress";
		const task = (await f.snapshot()).tasks[0];
		expect(task.preview).toBe("progress");
		expect(task.sessionInstanceId).not.toBe("instance");
		const req = {
			kind: "stop" as const,
			taskId: task.id,
			operationId: "stop-op",
			sessionInstanceId: task.sessionInstanceId,
		};
		await expect(f.adapter.action("saved", { ...req, sessionInstanceId: "instance" })).rejects.toThrow();
		await f.adapter.action("saved", req);
		expect(f.execute).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({ kind: "stop", sessionInstanceId: "instance" }),
		);
		summary.sessionInstanceId = "replacement";
		await expect(f.adapter.action("saved", req)).rejects.toThrow();
		expect(f.execute).toHaveBeenCalledTimes(1);
	});
	it("never restarts an existing chat or exposes the previous incarnation of a card", async () => {
		const f = fixture();
		const req = await f.startRequest();
		const card = f.state.board.columns[0].cards[0];
		f.state.sessions[card.id] = createTestTaskSessionSummary({
			taskId: card.id,
			taskCreatedAt: card.createdAt,
			resumeSessionId: "saved-chat",
			completedResponses: [{ text: "Earlier response", sessionIndex: 0, capturedAt: 1 }],
		});
		expect((await f.snapshot()).tasks[0]).toMatchObject({ canStart: false, preview: "Earlier response" });
		await expect(f.adapter.action("saved", req)).rejects.toThrow();
		expect(f.execute).not.toHaveBeenCalled();
		card.createdAt++;
		expect((await f.snapshot()).tasks[0]).toMatchObject({ canStart: true, preview: null, sessionInstanceId: null });
	});
	it("routes an exact-revision start and replays only matching durable commands without leaking service output", async () => {
		const f = fixture();
		const req = await f.startRequest();
		expect(await f.adapter.action("saved", req)).toEqual({ ok: true });
		const command: RuntimeTaskLifecycleCommand = {
			kind: "start",
			operationId: expect.stringMatching(/^companion:/),
			taskId: "board-id",
			taskCreatedAt: 1,
			expectedRevision: 3,
			requireExactRevision: true,
		};
		expect(f.execute).toHaveBeenCalledExactlyOnceWith(
			{ projectId: "saved", projectPath: f.project.repoPath },
			command,
		);
		f.get.mockResolvedValue({ command, status: "completed" });
		f.state.revision++;
		expect(await f.adapter.action("saved", req)).toEqual({ ok: true });
		await expect(f.adapter.action("saved", { ...req, kind: "stop" })).rejects.toThrow();
		expect(f.execute).toHaveBeenCalledTimes(1);
		f.get.mockResolvedValue({ command, status: "pending" });
		await f.adapter.action("saved", req);
		expect(f.execute).toHaveBeenCalledTimes(2);
		f.assertPhone.mockImplementation(() => {
			throw new Error("phone expired");
		});
		await expect(f.adapter.action("saved", req)).rejects.toThrow("phone expired");
		expect(f.execute).toHaveBeenCalledTimes(2);
	});
	it("fences stale revisions, replacement cards, migrated scope, missing projects and shutdown", async () => {
		const f = fixture();
		const req = await f.startRequest();
		f.loadProject.mockResolvedValueOnce({ ...f.project, projectId: "other" });
		await expect(f.adapter.action("other", req)).rejects.toThrow();
		f.state.revision++;
		await expect(f.adapter.action("saved", req)).rejects.toThrow();
		f.state.revision--;
		f.state.board.columns[0].cards[0].createdAt++;
		await expect(f.adapter.action("saved", req)).rejects.toThrow();
		await expect(f.adapter.snapshot("saved", { ...f.project, repoPath: "/old" })).rejects.toThrow();
		await expect(f.adapter.snapshot("unknown")).rejects.toThrow();
		f.state.availability = { status: "unavailable", reason: "missing" };
		await expect(f.snapshot()).rejects.toThrow();
		f.isClosing.mockReturnValue(true);
		await expect(f.snapshot()).rejects.toThrow();
		expect(f.execute).not.toHaveBeenCalled();
	});
	it("serializes competing enables before loading scope or binding and rejects stale generations", async () => {
		const f = fixture();
		const input = {
			projectId: "saved",
			port: 0,
			origin: "https://first.example.com",
			generation: f.management.status().generation,
		};
		try {
			const results = await Promise.allSettled([
				f.management.enable(input),
				f.management.enable({ ...input, origin: "https://other.example.com", projectId: "other" }),
			]);
			expect(results.map((r) => r.status)).toEqual(["fulfilled", "rejected"]);
			expect(f.loadProject).toHaveBeenCalledExactlyOnceWith("saved");
			const status = f.management.status();
			expect(status.origin).toBe(input.origin);
			await expect(f.management.pair(status)).resolves.toMatchObject({ url: expect.stringContaining(input.origin) });
			const pairedGeneration = f.management.status().generation;
			await f.withProjectChange("saved", async () => {
				expect(f.management.status().enabled).toBe(false);
			});
			await expect(f.management.pair({ generation: pairedGeneration })).rejects.toThrow();
		} finally {
			await f.shutdown();
		}
	});
	it("switches transports without leaving a Serve listener, and fences project removal and old management intents", async () => {
		vi.stubEnv("QUARTERDECK_PHONE_ORIGIN", "https://phone.example");
		vi.stubEnv("QUARTERDECK_RELAY_ORIGIN", "https://relay.example");
		const f = fixture();
		const config = { port: 0, origin: "https://operator-input.example", projectId: "saved" };
		try {
			const serve = await f.management.enable({ ...config, generation: f.management.status().generation });
			const relay = await f.management.enable({ ...config, transport: "relay", generation: serve.generation });
			expect(relay).toMatchObject({
				enabled: true,
				transport: "relay",
				port: null,
				origin: "https://phone.example",
				relayAvailable: true,
			});
			await expect(fetch(`http://127.0.0.1:${serve.port}/`)).rejects.toThrow();
			await expect(f.management.revoke(serve)).rejects.toThrow();
			const next = await f.management.enable({ ...config, generation: relay.generation });
			await expect(f.management.disable(relay)).rejects.toThrow();
			const final = await f.management.enable({ ...config, generation: next.generation, transport: "relay" });
			await f.withProjectChange("saved", async () => {
				expect(f.management.status().enabled).toBe(false);
			});
			await expect(f.management.pair(final)).rejects.toThrow();
		} finally {
			await f.shutdown();
			vi.unstubAllEnvs();
		}
	});
	it.each([
		"https://phone.example/",
		"http://relay.example",
		"https://relay.example/not-an-origin",
		"https://user@relay.example",
	])("rejects an invalid or shared operator relay origin %s", async (origin) => {
		vi.stubEnv("QUARTERDECK_PHONE_ORIGIN", "https://phone.example");
		vi.stubEnv("QUARTERDECK_RELAY_ORIGIN", origin);
		const f = fixture();
		try {
			expect(f.management.status().relayAvailable).toBe(false);
			await expect(
				f.management.enable({
					generation: f.management.status().generation,
					projectId: "saved",
					origin: "https://valid-but-untrusted.example",
					port: 0,
					transport: "relay",
				}),
			).rejects.toThrow();
		} finally {
			await f.shutdown();
			vi.unstubAllEnvs();
		}
	});
	it("rejects actions that were waiting for the board when the desktop revoked access", async () => {
		const f = fixture();
		const req = await f.startRequest();
		f.get.mockImplementationOnce(async () => {
			await f.management.revoke({ generation: f.management.status().generation });
			return null;
		});
		await expect(f.adapter.action("saved", req)).rejects.toThrow();
		expect(f.execute).not.toHaveBeenCalled();
	});
});
