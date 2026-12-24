import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";
import { buildMobileJs, mobileCss, mobileHtml } from "../../src/companion/mobile.js";
import { buildMobileUiJs } from "../../src/companion/mobile-ui.js";

class NodeStub {
	textContent = "";
	className = "";
	hidden = false;
	disabled = false;
	value = "";
	children: NodeStub[] = [];
	dataset: Record<string, string> = {};
	onclick: (() => unknown) | null = null;
	onchange: (() => unknown) | null = null;
	oninput: (() => unknown) | null = null;
	onsubmit: ((event: { preventDefault(): void }) => unknown) | null = null;
	constructor(readonly tag = "") {}
	append(...nodes: NodeStub[]) {
		this.children.push(...nodes.flatMap((child) => (child.tag === "fragment" ? child.children : [child])));
	}
	replaceChildren(...nodes: NodeStub[]) {
		this.children = [];
		this.append(...nodes);
	}
	querySelectorAll(tag: string): NodeStub[] {
		return this.children.flatMap((child) => (child.tag === tag ? [child] : child.querySelectorAll(tag)));
	}
	setAttribute(name: string, value: string) {
		if (name.startsWith("data-")) this.dataset[name.slice(5)] = value;
	}
	focus = vi.fn();
	showModal = vi.fn();
	close = vi.fn();
	reset = vi.fn();
}

const project = { projectId: "project-1", projectToken: "token-1", name: "Demo" };
const saved = {
	taskId: "task-1",
	taskCreatedAt: 10,
	title: "Saved task",
	columnId: "review",
	indicator: null,
	state: "review",
	preview: null,
	sessionInstanceId: null,
	launchId: null,
	canStart: true,
	canStop: false,
	canInput: false,
};
const running = {
	...saved,
	columnId: "in_progress",
	state: "running",
	indicator: "running",
	sessionInstanceId: "session-1",
	launchId: "launch-1",
	canStart: false,
	canStop: true,
	canInput: true,
};
const reply = (body: unknown, status = 200) => ({ status, ok: status >= 200 && status < 300, json: async () => body });

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((next) => {
		resolve = next;
	});
	return { promise, resolve };
}

function relayPage(
	request: ReturnType<typeof vi.fn>,
	options: { pendingOperations?: unknown; formValues?: Record<string, string> } = {},
) {
	const nodes = Object.fromEntries(
		Array.from(mobileHtml.matchAll(/\bid="([^"]+)"/g), ([, id]) => [id, new NodeStub()]),
	) as Record<string, NodeStub>;
	const location = { hash: `#room=${"a".repeat(32)}&key=${"A".repeat(43)}`, pathname: "/", search: "" };
	const listeners = new Map<string, Array<() => void>>();
	const addListener = (name: string, callback: () => void) => listeners.set(name, [...(listeners.get(name) ?? []), callback]);
	const timers: Array<() => unknown> = [];
	const body = new NodeStub("body");
	const document = {
		hidden: false,
		activeElement: null,
		body,
		getElementById: (id: string) => nodes[id],
		createElement: (tag: string) => new NodeStub(tag),
		createTextNode: (_value: string) => new NodeStub("text"),
		createDocumentFragment: () => new NodeStub("fragment"),
		addEventListener: addListener,
	};
	const transport = { request, close: vi.fn(), disconnect: () => {} };
	const storage = {
		getItem: vi.fn(() => (options.pendingOperations ? JSON.stringify(options.pendingOperations) : null)),
		setItem: vi.fn(),
	};
	runInNewContext(buildMobileJs("relay"), {
		RELAY_ORIGIN: "https://relay.example",
		createPhoneTransport: vi.fn((_origin, onClose: () => void) => {
			transport.disconnect = onClose;
			return transport;
		}),
		location,
		history: { replaceState: vi.fn(() => (location.hash = "")) },
		document,
		window: {
			addEventListener: addListener,
			confirm: vi.fn(() => true),
		},
		setTimeout: (callback: () => unknown) => {
			timers.push(callback);
			return timers.length;
		},
		clearTimeout: vi.fn(),
		sessionStorage: storage,
		FormData: class { get(name: string) { return options.formValues?.[name] ?? null; } },
		AbortController,
		AbortSignal,
		crypto,
	});
	return {
		nodes,
		request,
		timers,
		location,
		listeners,
		storage,
		transport,
		emit: (name: string) => listeners.get(name)?.forEach((callback) => {
			callback();
		}),
	};
}

function servePage(fetch: ReturnType<typeof vi.fn>) {
	const nodes = Object.fromEntries(
		Array.from(mobileHtml.matchAll(/\bid="([^"]+)"/g), ([, id]) => [id, new NodeStub()]),
	) as Record<string, NodeStub>;
	const body = new NodeStub("body");
	const document = {
		hidden: false,
		activeElement: null,
		body,
		getElementById: (id: string) => nodes[id],
		createElement: (tag: string) => new NodeStub(tag),
		createDocumentFragment: () => new NodeStub("fragment"),
		addEventListener: vi.fn(),
	};
	runInNewContext(buildMobileJs("serve"), {
		location: { hash: "", pathname: "/", search: "" },
		history: { replaceState: vi.fn() },
		document,
		window: { addEventListener: vi.fn(), confirm: vi.fn(() => true) },
		fetch,
		setTimeout: vi.fn(() => 1),
		clearTimeout: vi.fn(),
		AbortController,
		AbortSignal,
		URLSearchParams,
		crypto,
	});
	return { body, nodes };
}

describe("mobile companion phone UI", () => {
	it("ships project switching, explicit saved-task creation, and exact-session controls", () => {
		expect(mobileHtml).toContain('id="project-select"');
		expect(mobileHtml).toContain('id="new-task-dialog"');
		expect(mobileHtml).toContain('id="session-output"');
		expect(mobileHtml).toContain('id="task-input-text"');
		expect(mobileHtml).toContain('maxlength="4096"');
		expect(mobileHtml).toContain("In Progress");
		expect(mobileHtml).toContain("Review");
	});

	it("pairs, fetches project-scoped snapshots, and sends Start with the card incarnation and revision", async () => {
		const request = vi
			.fn()
			.mockResolvedValueOnce(reply({ ok: true }))
			.mockResolvedValueOnce(reply({ kind: "projects", projects: [project] }))
			.mockResolvedValueOnce(
				reply({ kind: "snapshot", ...project, projectName: "Demo", revision: 7, tasks: [saved] }),
			)
			.mockImplementationOnce((_path, payload) =>
				reply({
					kind: "mutation",
					...project,
					operation: { operationId: payload.operationId, status: "completed", outcomeCode: "completed" },
				}),
			)
			.mockResolvedValueOnce(
				reply({ kind: "snapshot", ...project, projectName: "Demo", revision: 8, tasks: [running] }),
			)
			.mockResolvedValueOnce(
				reply({
					kind: "output",
					...project,
					taskId: "task-1",
					taskCreatedAt: 10,
					sessionInstanceId: "session-1",
					launchId: "launch-1",
					status: "reset",
					cursor: "cursor-1",
					chunks: ["latest output"],
					hasMore: false,
				}),
			);
		const { nodes, location } = relayPage(request);
		await vi.waitFor(() => expect(nodes.project.textContent).toBe("Demo"));
		expect(location.hash).toBe("");
		expect(request.mock.calls.slice(0, 3).map(([path]) => path)).toEqual(["/pair", "/mobile", "/mobile"]);
		expect(request.mock.calls[2][1]).toEqual({ kind: "snapshot", projectId: "project-1", projectToken: "token-1" });
		const start = nodes["review-tasks"].querySelectorAll("button").find((button) => button.textContent === "Start");
		await start?.onclick?.();
		expect(request.mock.calls[3][0]).toBe("/mobile");
		expect(request.mock.calls[3][1]).toMatchObject({
			kind: "start",
			projectId: "project-1",
			projectToken: "token-1",
			taskId: "task-1",
			taskCreatedAt: 10,
			expectedRevision: 7,
			operationId: expect.any(String),
		});
		const taskTitle = nodes["in_progress-tasks"]
			.querySelectorAll("button")
			.find((button) => button.textContent === "Saved task");
		await taskTitle?.onclick?.();
		await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(6));
		expect(request.mock.calls[5][0]).toBe("/mobile");
		expect(request.mock.calls[5][1]).toMatchObject({
			kind: "output",
			projectId: "project-1",
			projectToken: "token-1",
			taskId: "task-1",
			taskCreatedAt: 10,
			sessionInstanceId: "session-1",
			launchId: "launch-1",
			cursor: null,
		});
		await vi.waitFor(() => expect(nodes["session-output"].textContent).toContain("latest output"));
	});

	it("retries safe bootstrap reads through a prolonged outage and restores them after bfcache", async () => {
		const request = vi
			.fn()
			.mockResolvedValueOnce(reply({ ok: true }))
			.mockRejectedValueOnce(new Error("offline"))
			.mockRejectedValueOnce(new Error("offline"))
			.mockResolvedValueOnce(reply({ kind: "projects", projects: [project] }))
			.mockResolvedValueOnce(reply({ kind: "snapshot", ...project, projectName: "Demo", revision: 1, tasks: [] }))
			.mockResolvedValueOnce(reply({ kind: "projects", projects: [project] }))
			.mockResolvedValueOnce(reply({ kind: "snapshot", ...project, projectName: "Demo", revision: 1, tasks: [] }));
		const { nodes, timers, emit } = relayPage(request);
		await vi.waitFor(() => expect(timers).toHaveLength(1));
		expect(nodes["connection-status"].dataset.state).toBe("reconnecting");
		expect(nodes["connection-status"].textContent).not.toContain("ended");
		await timers.at(-1)?.();
		await vi.waitFor(() => expect(timers).toHaveLength(2));
		await timers.at(-1)?.();
		await vi.waitFor(() => expect(nodes.project.textContent).toBe("Demo"));
		emit("pagehide");
		emit("pageshow");
		await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(7));
		expect(nodes["connection-status"].dataset.state).toBe("connected");
	});

	it("drops a stale projects response after page restoration instead of applying its project list", async () => {
		const staleProjects = deferred<ReturnType<typeof reply>>();
		const staleProject = { projectId: "stale-project", projectToken: "stale-token", name: "Stale" };
		const request = vi
			.fn()
			.mockResolvedValueOnce(reply({ ok: true }))
			.mockReturnValueOnce(staleProjects.promise)
			.mockResolvedValueOnce(reply({ kind: "projects", projects: [project] }))
			.mockResolvedValueOnce(reply({ kind: "snapshot", ...project, projectName: "Demo", revision: 1, tasks: [] }));
		const { nodes, emit } = relayPage(request);
		await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2));
		emit("pagehide");
		emit("pageshow");
		staleProjects.resolve(reply({ kind: "projects", projects: [staleProject] }));
		await vi.waitFor(() => expect(nodes.project.textContent).toBe("Demo"));
		expect(nodes["project-select"].children.map((option) => option.textContent)).not.toContain("Stale");
	});

	it("resumes output polling for the newly selected task after a held prior poll settles", async () => {
		const secondRunning = { ...running, taskId: "task-2", taskCreatedAt: 20, title: "Second task", sessionInstanceId: "session-2", launchId: "launch-2" };
		const firstOutput = deferred<ReturnType<typeof reply>>();
		const request = vi
			.fn()
			.mockResolvedValueOnce(reply({ ok: true }))
			.mockResolvedValueOnce(reply({ kind: "projects", projects: [project] }))
			.mockResolvedValueOnce(reply({ kind: "snapshot", ...project, projectName: "Demo", revision: 1, tasks: [running, secondRunning] }))
			.mockReturnValueOnce(firstOutput.promise)
			.mockResolvedValueOnce(
				reply({ kind: "output", ...project, taskId: "task-2", taskCreatedAt: 20, sessionInstanceId: "session-2", launchId: "launch-2", status: "ok", cursor: null, chunks: ["second output"], hasMore: false }),
			);
		const { nodes, timers } = relayPage(request);
		await vi.waitFor(() => expect(nodes.project.textContent).toBe("Demo"));
		const select = (title: string) =>
			nodes["in_progress-tasks"].querySelectorAll("button").find((button) => button.textContent === title)?.onclick?.();
		await select("Saved task");
		await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(4));
		const timerCountBeforeSwitch = timers.length;
		await select("Second task");
		firstOutput.resolve(reply({ kind: "output", ...project, taskId: "task-1", taskCreatedAt: 10, sessionInstanceId: "session-1", launchId: "launch-1", status: "ok", cursor: null, chunks: ["stale"], hasMore: false }));
		await vi.waitFor(() => expect(timers.length).toBeGreaterThan(timerCountBeforeSwitch));
		await timers.at(-1)?.();
		await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(5));
		expect(request.mock.calls[4][1]).toMatchObject({ kind: "output", taskId: "task-2", sessionInstanceId: "session-2", launchId: "launch-2" });
		expect(nodes["session-output"].textContent).toContain("second output");
	});

	it("disables detail input and Stop when output is unavailable", async () => {
		const request = vi
			.fn()
			.mockResolvedValueOnce(reply({ ok: true }))
			.mockResolvedValueOnce(reply({ kind: "projects", projects: [project] }))
			.mockResolvedValueOnce(reply({ kind: "snapshot", ...project, projectName: "Demo", revision: 1, tasks: [running] }))
			.mockResolvedValueOnce(reply({ kind: "output", ...project, taskId: "task-1", taskCreatedAt: 10, sessionInstanceId: "session-1", launchId: "launch-1", status: "unavailable", cursor: null, chunks: [], hasMore: false }));
		const { nodes } = relayPage(request);
		await vi.waitFor(() => expect(nodes.project.textContent).toBe("Demo"));
		await nodes["in_progress-tasks"].querySelectorAll("button").find((button) => button.textContent === "Saved task")?.onclick?.();
		await vi.waitFor(() => expect(nodes["session-output"].textContent).toContain("unavailable"));
		expect(nodes["task-input-text"].disabled).toBe(true);
		expect(nodes["stop-task"].disabled).toBe(true);
	});

	it("disables detail input and Stop while a mutation is in flight", async () => {
		const heldMutation = deferred<ReturnType<typeof reply>>();
		const request = vi
			.fn()
			.mockResolvedValueOnce(reply({ ok: true }))
			.mockResolvedValueOnce(reply({ kind: "projects", projects: [project] }))
			.mockResolvedValueOnce(reply({ kind: "snapshot", ...project, projectName: "Demo", revision: 1, tasks: [running] }))
			.mockResolvedValueOnce(reply({ kind: "output", ...project, taskId: "task-1", taskCreatedAt: 10, sessionInstanceId: "session-1", launchId: "launch-1", status: "ok", cursor: null, chunks: [], hasMore: false }))
			.mockReturnValueOnce(heldMutation.promise);
		const { nodes } = relayPage(request);
		await vi.waitFor(() => expect(nodes.project.textContent).toBe("Demo"));
		await nodes["in_progress-tasks"].querySelectorAll("button").find((button) => button.textContent === "Saved task")?.onclick?.();
		await vi.waitFor(() => expect(nodes["stop-task"].disabled).toBe(false));
		nodes["task-input-text"].value = "status";
		nodes["task-input-text"].oninput?.();
		await nodes["stop-task"].onclick?.();
		await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(5));
		expect(nodes["task-input-text"].disabled).toBe(true);
		expect(nodes["send-input"].disabled).toBe(true);
		expect(nodes["stop-task"].disabled).toBe(true);
	});

	it("does not label an action unknown when its queued mutation was never sent", async () => {
		const projectB = { projectId: "project-2", projectToken: "token-2", name: "Beta" };
		const heldOutput = deferred<ReturnType<typeof reply>>();
		const request = vi
			.fn()
			.mockResolvedValueOnce(reply({ ok: true }))
			.mockResolvedValueOnce(reply({ kind: "projects", projects: [project, projectB] }))
			.mockResolvedValueOnce(reply({ kind: "snapshot", ...project, projectName: "Demo", revision: 1, tasks: [running] }))
			.mockReturnValueOnce(heldOutput.promise)
			.mockResolvedValueOnce(reply({ kind: "snapshot", ...projectB, projectName: "Beta", revision: 1, tasks: [] }));
		const { nodes, storage } = relayPage(request);
		await vi.waitFor(() => expect(nodes.project.textContent).toBe("Demo"));
		await nodes["in_progress-tasks"].querySelectorAll("button").find((button) => button.textContent === "Saved task")?.onclick?.();
		await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(4));
		await nodes["stop-task"].onclick?.();
		nodes["project-select"].value = projectB.projectId;
		void nodes["project-select"].onchange?.();
		heldOutput.resolve(reply({ kind: "output", ...project, taskId: "task-1", taskCreatedAt: 10, sessionInstanceId: "session-1", launchId: "launch-1", status: "ok", cursor: null, chunks: [], hasMore: false }));
		await vi.waitFor(() => expect(nodes.project.textContent).toBe("Beta"));
		expect(request.mock.calls.filter(([, payload]) => payload?.kind === "stop")).toHaveLength(0);
		expect(nodes["operation-status"].textContent).not.toContain("outcome is unknown");
		expect(storage.setItem).toHaveBeenLastCalledWith("quarterdeck-phone-pending-operations-v1", "[]");
	});

	it("shows a phone-created saved task as startable only after its authoritative snapshot", async () => {
		const request = vi
			.fn()
			.mockResolvedValueOnce(reply({ ok: true }))
			.mockResolvedValueOnce(reply({ kind: "projects", projects: [project] }))
			.mockResolvedValueOnce(reply({ kind: "snapshot", ...project, projectName: "Demo", revision: 1, tasks: [] }))
			.mockImplementationOnce((_path, payload) => reply({ kind: "mutation", ...project, operation: { operationId: payload.operationId, status: "completed", outcomeCode: "completed" } }))
			.mockResolvedValueOnce(reply({ kind: "snapshot", ...project, projectName: "Demo", revision: 2, tasks: [saved] }));
		const { nodes } = relayPage(request, { formValues: { title: "Phone task", prompt: "Do the thing" } });
		await vi.waitFor(() => expect(nodes.project.textContent).toBe("Demo"));
		await nodes["new-task-form"].onsubmit?.({ preventDefault() {} });
		await vi.waitFor(() => expect(nodes["review-tasks"].querySelectorAll("button").some((button) => button.textContent === "Start")).toBe(true));
		expect(request.mock.calls[3][1]).toMatchObject({ kind: "create", title: "Phone task", prompt: "Do the thing", expectedRevision: 1 });
		expect(mobileHtml).toContain("Tasks created on this phone run in the project’s shared checkout");
	});

	it("does not replay an unknown mutation and keeps conflicting operation receipts for later inspection", async () => {
		const request = vi
			.fn()
			.mockResolvedValueOnce(reply({ ok: true }))
			.mockResolvedValueOnce(reply({ kind: "projects", projects: [project] }))
			.mockResolvedValueOnce(reply({ kind: "snapshot", ...project, projectName: "Demo", revision: 1, tasks: [saved] }))
			.mockResolvedValueOnce(reply({ kind: "error", code: "operation_conflict" }))
			.mockResolvedValueOnce(reply({ kind: "projects", projects: [project] }))
			.mockResolvedValueOnce(reply({ kind: "snapshot", ...project, projectName: "Demo", revision: 1, tasks: [saved] }))
			.mockResolvedValueOnce(reply({ kind: "operation", ...project, operation: { operationId: "00000000-0000-4000-8000-000000000002", status: "completed", outcomeCode: "completed" } }));
		const { nodes, emit } = relayPage(request);
		await vi.waitFor(() => expect(nodes.project.textContent).toBe("Demo"));
		await nodes["review-tasks"].querySelectorAll("button").find((button) => button.textContent === "Start")?.onclick?.();
		await vi.waitFor(() => expect(nodes["operation-status"].textContent).toContain("outcome is unknown"));
		const unknownOperationId = request.mock.calls[3][1].operationId;
		emit("pageshow");
		await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(7));
		expect(request.mock.calls.filter(([, payload]) => payload?.kind === "start")).toHaveLength(1);
		expect(request.mock.calls[6][1]).toMatchObject({ kind: "operation", operationId: unknownOperationId });
		expect(nodes["operation-status"].textContent).toContain("outcome is unknown");
	});

	it("reconciles a retained project-B operation only after switching back from a reload into project A", async () => {
		const projectB = { projectId: "project-2", projectToken: "token-2", name: "Beta" };
		const retained = { id: "00000000-0000-4000-8000-000000000003", projectId: projectB.projectId, label: "Start", at: 1 };
		const request = vi
			.fn()
			.mockResolvedValueOnce(reply({ ok: true }))
			.mockResolvedValueOnce(reply({ kind: "projects", projects: [project, projectB] }))
			.mockResolvedValueOnce(reply({ kind: "snapshot", ...project, projectName: "Demo", revision: 1, tasks: [] }))
			.mockResolvedValueOnce(reply({ kind: "snapshot", ...projectB, projectName: "Beta", revision: 1, tasks: [] }))
			.mockResolvedValueOnce(reply({ kind: "operation", ...projectB, operation: { operationId: retained.id, status: "completed", outcomeCode: "completed" } }));
		const { nodes } = relayPage(request, { pendingOperations: [retained] });
		await vi.waitFor(() => expect(nodes.project.textContent).toBe("Demo"));
		expect(request.mock.calls.some(([, payload]) => payload?.kind === "operation")).toBe(false);
		nodes["project-select"].value = projectB.projectId;
		await nodes["project-select"].onchange?.();
		await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(5));
		expect(request.mock.calls[4][1]).toEqual({ kind: "operation", projectId: projectB.projectId, projectToken: projectB.projectToken, operationId: retained.id });
	});

	it("hides relay-only controls before deferred JavaScript runs, but reveals them for explicit relay mode", () => {
		expect(mobileHtml).not.toContain("data-companion-mode=\"relay\"");
		expect(mobileCss).toContain("body:not([data-companion-mode=relay]) .relay-only { display:none!important }");
		expect(buildMobileJs("relay")).toContain("document.body.dataset.companionMode = 'relay'");
	});

	it("ends typed pairing failures without retry timers and preserves the pending-operation warning", async () => {
		const expired = Object.assign(new Error("expired"), { code: "PHONE_PAIRING_ENDED" });
		const request = vi.fn()
			.mockResolvedValueOnce(reply({ ok: true }))
			.mockResolvedValueOnce(reply({ kind: "projects", projects: [project] }))
			.mockResolvedValueOnce(reply({ kind: "snapshot", ...project, revision: 1, tasks: [saved] }))
			.mockRejectedValueOnce(new Error("lost acknowledgement"))
			.mockRejectedValueOnce(expired);
		const { nodes, timers } = relayPage(request);
		await vi.waitFor(() => expect(nodes.project.textContent).toBe("Demo"));
		await nodes["review-tasks"].querySelectorAll("button").find((button) => button.textContent === "Start")?.onclick?.();
		await vi.waitFor(() => expect(nodes["operation-status"].textContent).toContain("outcome is unknown"));
		const before = timers.length;
		await nodes.refresh.onclick?.();
		await vi.waitFor(() => expect(nodes["connection-status"].dataset.state, JSON.stringify(request.mock.calls.map(([, payload]) => payload?.kind))).toBe("ended"));
		expect(nodes["connection-status"].textContent).toContain("fresh pairing code");
		expect(nodes["operation-status"].textContent).toContain("outcome is unknown");
		expect(timers).toHaveLength(before);
	});

	it("bounds opaque room-loss recovery, offers manual retry without claiming revocation, and recovers after retry", async () => {
		const request = vi.fn()
			.mockResolvedValueOnce(reply({ ok: true }))
			.mockRejectedValueOnce(new Error("room missing"))
			.mockRejectedValueOnce(new Error("room missing"))
			.mockRejectedValueOnce(new Error("room missing"))
			.mockRejectedValueOnce(new Error("room missing"))
			.mockRejectedValueOnce(new Error("room missing"))
			.mockResolvedValueOnce(reply({ kind: "projects", projects: [project] }))
			.mockResolvedValueOnce(reply({ kind: "snapshot", ...project, revision: 1, tasks: [] }));
		const { nodes, timers } = relayPage(request);
		for (let attempt = 0; attempt < 4; attempt++) {
			await vi.waitFor(() => expect(timers).toHaveLength(attempt + 1));
			await timers[attempt]();
		}
		await vi.waitFor(() => expect(nodes["connection-status"].dataset.state).toBe("manual"));
		expect(nodes["connection-status"].textContent).toContain("Refresh to retry or scan a fresh QR");
		expect(nodes["connection-status"].textContent).not.toContain("revoked");
		expect(timers).toHaveLength(4);
		await nodes.refresh.onclick?.();
		await vi.waitFor(() => expect(nodes.project.textContent).toBe("Demo"));
		expect(nodes["connection-status"].dataset.state).toBe("connected");
	});

	it.each(["completed", "completed_with_warning", "pending", "unknown", "failed", "superseded"])(
		"clears input only for a confirmed %s receipt", async (status) => {
			const request = vi.fn()
				.mockResolvedValueOnce(reply({ ok: true }))
				.mockResolvedValueOnce(reply({ kind: "projects", projects: [project] }))
				.mockResolvedValueOnce(reply({ kind: "snapshot", ...project, revision: 1, tasks: [running] }))
				.mockResolvedValueOnce(reply({ kind: "output", ...project, taskId: running.taskId, taskCreatedAt: running.taskCreatedAt, sessionInstanceId: running.sessionInstanceId, launchId: running.launchId, status: "ok", chunks: [], cursor: null }))
				.mockImplementationOnce((_path, payload) => reply({ kind: "mutation", ...project, operation: { operationId: payload.operationId, status } }))
				.mockResolvedValueOnce(reply({ kind: "snapshot", ...project, revision: 1, tasks: [running] }));
			const { nodes, storage } = relayPage(request);
			await vi.waitFor(() => expect(nodes.project.textContent).toBe("Demo"));
			await nodes["in_progress-tasks"].querySelectorAll("button").find((button) => button.textContent === "Saved task")?.onclick?.();
			nodes["task-input-text"].value = "my draft";
			await nodes["task-input"].onsubmit?.({ preventDefault() {} });
			expect(nodes["task-input-text"].value).toBe(status.startsWith("completed") ? "" : "my draft");
			expect(storage.setItem.mock.calls.every(([, value]) => !String(value).includes("my draft"))).toBe(true);
			expect(request.mock.calls.filter(([, payload]) => payload?.kind === "input")).toHaveLength(1);
		},
	);

	it("keeps a queued, unsent input draft without sending it after the page loses scope", async () => {
		const heldOutput = deferred<ReturnType<typeof reply>>();
		const request = vi.fn()
			.mockResolvedValueOnce(reply({ ok: true }))
			.mockResolvedValueOnce(reply({ kind: "projects", projects: [project] }))
			.mockResolvedValueOnce(reply({ kind: "snapshot", ...project, revision: 1, tasks: [running] }))
			.mockReturnValueOnce(heldOutput.promise);
		const { nodes, emit, storage } = relayPage(request);
		await vi.waitFor(() => expect(nodes.project.textContent).toBe("Demo"));
		await nodes["in_progress-tasks"].querySelectorAll("button").find((button) => button.textContent === "Saved task")?.onclick?.();
		await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(4));
		nodes["task-input-text"].value = "queued private draft";
		const send = nodes["task-input"].onsubmit?.({ preventDefault() {} });
		emit("pagehide");
		heldOutput.resolve(reply({ kind: "output", ...project, taskId: running.taskId, taskCreatedAt: running.taskCreatedAt, sessionInstanceId: running.sessionInstanceId, launchId: running.launchId, status: "ok", chunks: [], cursor: null }));
		await send;
		expect(request.mock.calls.filter(([, payload]) => payload?.kind === "input")).toHaveLength(0);
		expect(nodes["task-input-text"].value).toBe("queued private draft");
		expect(storage.setItem.mock.calls.every(([, value]) => !String(value).includes("queued private draft"))).toBe(true);
	});

	it("retains unsent input but clears it when the selected session is replaced", async () => {
		const replacement = { ...running, sessionInstanceId: "session-2", launchId: "launch-2" };
		const request = vi.fn()
			.mockResolvedValueOnce(reply({ ok: true }))
			.mockResolvedValueOnce(reply({ kind: "projects", projects: [project] }))
			.mockResolvedValueOnce(reply({ kind: "snapshot", ...project, revision: 1, tasks: [running] }))
			.mockResolvedValueOnce(reply({ kind: "output", ...project, taskId: running.taskId, taskCreatedAt: running.taskCreatedAt, sessionInstanceId: running.sessionInstanceId, launchId: running.launchId, status: "ok", chunks: [], cursor: null }))
			.mockResolvedValueOnce(reply({ kind: "snapshot", ...project, revision: 2, tasks: [replacement] }));
		const { nodes } = relayPage(request);
		await vi.waitFor(() => expect(nodes.project.textContent).toBe("Demo"));
		await nodes["in_progress-tasks"].querySelectorAll("button").find((button) => button.textContent === "Saved task")?.onclick?.();
		nodes["task-input-text"].value = "unsent draft";
		await nodes.refresh.onclick?.();
		await vi.waitFor(() => expect(nodes["task-input-text"].value).toBe(""));
		expect(request.mock.calls.filter(([, payload]) => payload?.kind === "input")).toHaveLength(0);
	});

	it("retains an uncertain draft for the same session after reconnect but never leaks it to a new session or project", async () => {
		const projectB = { projectId: "project-2", projectToken: "token-2", name: "Beta" };
		const request = vi.fn()
			.mockResolvedValueOnce(reply({ ok: true }))
			.mockResolvedValueOnce(reply({ kind: "projects", projects: [project, projectB] }))
			.mockResolvedValueOnce(reply({ kind: "snapshot", ...project, revision: 1, tasks: [running] }))
			.mockResolvedValueOnce(reply({ kind: "output", ...project, taskId: running.taskId, taskCreatedAt: running.taskCreatedAt, sessionInstanceId: running.sessionInstanceId, launchId: running.launchId, status: "ok", chunks: [], cursor: null }))
			.mockRejectedValueOnce(new Error("lost acknowledgement"))
			.mockResolvedValueOnce(reply({ kind: "projects", projects: [project, projectB] }))
			.mockResolvedValueOnce(reply({ kind: "snapshot", ...project, revision: 1, tasks: [running] }))
			.mockImplementationOnce((_path, payload) => reply({ kind: "operation", ...project, operation: { operationId: payload.operationId, status: "unknown" } }))
			.mockImplementation((_path, payload) => payload?.kind === "output"
				? reply({ kind: "output", ...project, taskId: running.taskId, taskCreatedAt: running.taskCreatedAt, sessionInstanceId: running.sessionInstanceId, launchId: running.launchId, status: "ok", chunks: [], cursor: null })
				: reply({ kind: "snapshot", ...projectB, revision: 1, tasks: [running] }));
		const { nodes, emit, transport } = relayPage(request);
		await vi.waitFor(() => expect(nodes.project.textContent).toBe("Demo"));
		await nodes["in_progress-tasks"].querySelectorAll("button").find((button) => button.textContent === "Saved task")?.onclick?.();
		nodes["task-input-text"].value = "private draft";
		await nodes["task-input"].onsubmit?.({ preventDefault() {} });
		expect(nodes["task-input-text"].value).toBe("private draft");
		transport.disconnect(); transport.disconnect();
		expect(nodes["operation-status"].textContent).toContain("outcome is unknown");
		emit("pagehide"); emit("pageshow");
		await vi.waitFor(() => expect(request.mock.calls.some(([, payload]) => payload?.kind === "operation")).toBe(true));
		await vi.waitFor(() => expect(nodes.project.textContent).toBe("Demo"));
		await nodes["in_progress-tasks"].querySelectorAll("button").find((button) => button.textContent === "Saved task")?.onclick?.();
		expect(nodes["task-input-text"].value).toBe("private draft");
		nodes["project-select"].value = projectB.projectId;
		await nodes["project-select"].onchange?.();
		await vi.waitFor(() => expect(nodes.project.textContent, JSON.stringify(request.mock.calls.map(([, payload]) => payload?.kind))).toBe("Beta"));
		await nodes["in_progress-tasks"].querySelectorAll("button").find((button) => button.textContent === "Saved task")?.onclick?.();
		expect(nodes["task-input-text"].value).toBe("");
		expect(request.mock.calls.filter(([, payload]) => payload?.kind === "input")).toHaveLength(1);
	});

	it("keeps relay-only controls out of the private Serve surface", async () => {
		const fetch = vi.fn().mockResolvedValue(reply({ projectName: "Serve", tasks: [] }));
		const { body, nodes } = servePage(fetch);
		await vi.waitFor(() => expect(nodes.project.textContent).toBe("Serve"));
		expect(fetch).toHaveBeenCalledWith("/tasks", expect.objectContaining({ method: "GET" }));
		expect(body.dataset.companionMode).toBe("serve");
		expect(mobileHtml).toContain('class="project-picker relay-only"');
		expect(mobileHtml).toContain('class="task-detail relay-only"');
		expect(buildMobileJs("serve")).not.toContain("__quarterdeckPhoneConnection");
	});

	it("guards output replacement and stale switches, and retains only an operation identity after an uncertain mutation", () => {
		const source = buildMobileUiJs();
		expect(source).toContain("kind === 'create'");
		expect(source).toContain("kind === 'stop'");
		expect(source).toContain("intent: 'submit'");
		expect(source).toContain("kind: 'operation'");
		expect(source).toContain("capturedPoll !== outputPoll");
		expect(source).toContain("payload.status === 'reset'");
		expect(source).toContain("Earlier output is unavailable");
		expect(source).toContain("epoch++; abortOutstanding()");
		expect(source).toContain("outcome is unknown (operation");
		expect(source).toContain("no command body is retained");
		expect(source).toContain("never replayed");
	});

	it("keeps the existing private Serve asset path instead of replacing it with the relay protocol", () => {
		const serve = buildMobileJs("serve");
		expect(serve).toContain("new URLSearchParams(fragment).get('pair')");
		expect(serve).toContain("fetch(path");
		expect(serve).not.toContain("__quarterdeckPhoneConnection");
	});
});
