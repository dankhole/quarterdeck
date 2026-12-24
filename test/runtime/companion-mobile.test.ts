import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";
import { buildMobileJs, mobileCss, mobileHtml } from "../../src/companion/mobile.js";

class NodeStub {
	private valueText = "";
	className = "";
	hidden = false;
	disabled = false;
	value = "";
	children: NodeStub[] = [];
	dataset: Record<string, string> = {};
	attributes: Record<string, string> = {};
	scrollTop = 0;
	scrollHeight = 400;
	clientHeight = 200;
	onclick: (() => unknown) | null = null;
	onchange: (() => unknown) | null = null;
	oninput: (() => unknown) | null = null;
	onsubmit: ((event: { preventDefault(): void }) => unknown) | null = null;
	constructor(readonly tag = "") {}
	get textContent(): string {
		return this.valueText + this.children.map((child) => child.textContent).join("");
	}
	set textContent(value: string) {
		this.valueText = String(value);
		this.children = [];
	}
	append(...nodes: NodeStub[]) {
		this.children.push(...nodes.flatMap((child) => (child.tag === "fragment" ? child.children : [child])));
	}
	replaceChildren(...nodes: NodeStub[]) {
		this.valueText = "";
		this.children = [];
		this.append(...nodes);
	}
	querySelectorAll(selector: string): NodeStub[] {
		return this.children.flatMap((child) =>
			(selector === "[data-entry-id]" ? child.dataset.entryId !== undefined : child.tag === selector)
				? [child, ...child.querySelectorAll(selector)]
				: child.querySelectorAll(selector),
		);
	}
	getBoundingClientRect() {
		return { top: 0, bottom: 50 };
	}
	setAttribute(name: string, value: string) {
		this.attributes[name] = value;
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
	preview: "Task preview",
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
const snapshot = (tasks: unknown[], revision = 1) =>
	reply({ kind: "snapshot", ...project, projectName: "Demo", revision, tasks });
const conversation = (entries: unknown[], options: Record<string, unknown> = {}) =>
	reply({
		kind: "conversation",
		...project,
		taskId: saved.taskId,
		taskCreatedAt: saved.taskCreatedAt,
		generation: "generation-1",
		entries,
		availability: "available",
		partial: false,
		fallback: [],
		...options,
	});
const receipt = (payload: { operationId: string }, status = "completed") =>
	reply({
		kind: "mutation",
		...project,
		operation: { operationId: payload.operationId, status, outcomeCode: status === "completed" ? "completed" : null },
	});
function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

function relayPage(request: ReturnType<typeof vi.fn>, formValues: Record<string, string> = {}) {
	const nodes = Object.fromEntries(
		Array.from(mobileHtml.matchAll(/\bid="([^"]+)"/g), ([, id]) => [id, new NodeStub()]),
	) as Record<string, NodeStub>;
	for (const [name, label] of [
		["all", "All"],
		["attention", "Needs attention"],
		["running", "Running"],
	]) {
		const button = new NodeStub("button");
		button.dataset.filter = name;
		button.textContent = label;
		nodes["inbox-filters"].append(button);
	}
	const location = { hash: "#pairing-secret", pathname: "/", search: "" };
	const listeners = new Map<string, Array<() => void>>();
	const addListener = (name: string, callback: () => void) =>
		listeners.set(name, [...(listeners.get(name) ?? []), callback]);
	const timers: Array<() => unknown> = [];
	const history = {
		state: null as null | { companionThread: boolean },
		replaceState: vi.fn(() => {
			location.hash = "";
		}),
		pushState: vi.fn((state: { companionThread: boolean }) => {
			history.state = state;
		}),
		back: vi.fn(() => {
			history.state = null;
			emit("popstate");
		}),
	};
	const emit = (name: string) =>
		listeners.get(name)?.forEach((listener) => {
			listener();
		});
	const document = {
		hidden: false,
		body: new NodeStub("body"),
		getElementById: (id: string) => nodes[id],
		createElement: (tag: string) => new NodeStub(tag),
		createTextNode: (text: string) => {
			const value = new NodeStub("text");
			value.textContent = text;
			return value;
		},
		createDocumentFragment: () => new NodeStub("fragment"),
		addEventListener: addListener,
	};
	const transport = { request, close: vi.fn(), disconnect: () => {} };
	const sessionStorage = { getItem: vi.fn(() => null), setItem: vi.fn() };
	runInNewContext(buildMobileJs("relay"), {
		RELAY_ORIGIN: "https://relay.example",
		createPhoneTransport: vi.fn((_origin, onClose: () => void) => {
			transport.disconnect = onClose;
			return transport;
		}),
		document,
		location,
		history,
		window: { addEventListener: addListener, confirm: vi.fn(() => true) },
		setTimeout: (callback: () => unknown) => {
			timers.push(callback);
			return timers.length;
		},
		clearTimeout: vi.fn(),
		sessionStorage,
		FormData: class {
			get(name: string) {
				return formValues[name] ?? null;
			}
		},
		AbortController,
		AbortSignal,
		crypto,
	});
	return { nodes, request, timers, emit, history, transport, sessionStorage };
}

async function ready(page: ReturnType<typeof relayPage>) {
	await vi.waitFor(() => expect(page.nodes["relay-connection-status"].dataset.state).toBe("connected"));
}
function open(page: ReturnType<typeof relayPage>) {
	const row = page.nodes["conversation-list"].querySelectorAll("button")[0];
	expect(row).toBeDefined();
	row.onclick?.();
	return row;
}

describe("mobile companion phone UI", () => {
	it("keeps Serve markup and its private project-bound transport separate from relay", () => {
		expect(mobileHtml).toContain('id="board"');
		expect(mobileHtml).toContain('class="serve-shell"');
		expect(mobileHtml).toContain('class="relay-shell"');
		expect(mobileHtml).toContain("<h1>Chats</h1>");
		expect(mobileHtml.indexOf('id="composer-help"')).toBeLessThan(mobileHtml.indexOf('id="task-input"'));
		expect(mobileCss).toContain("body:not([data-companion-mode=relay]) .relay-shell");
		expect(buildMobileJs("serve")).toContain("fetch(path");
		expect(buildMobileJs("serve")).not.toContain("__quarterdeckPhoneConnection");
	});

	it("builds executable relay JavaScript and strips the pairing fragment", async () => {
		const request = vi
			.fn()
			.mockResolvedValueOnce(reply({ ok: true }))
			.mockResolvedValueOnce(reply({ kind: "projects", projects: [project] }))
			.mockResolvedValueOnce(snapshot([running]));
		const page = relayPage(request);
		await ready(page);
		expect(page.history.replaceState).toHaveBeenCalled();
		expect(page.nodes["conversation-list"].textContent).toContain("Saved task");
		expect(page.nodes.inbox.hidden).toBe(false);
	});

	it("shows an empty project state and lets Refresh discover a new project", async () => {
		const request = vi
			.fn()
			.mockResolvedValueOnce(reply({ ok: true }))
			.mockResolvedValueOnce(reply({ kind: "projects", projects: [] }))
			.mockResolvedValueOnce(reply({ kind: "projects", projects: [project] }))
			.mockResolvedValueOnce(snapshot([saved]));
		const page = relayPage(request);
		await ready(page);
		expect(page.nodes["inbox-empty"].textContent).toContain("No projects yet");
		page.nodes["relay-refresh"].onclick?.();
		await vi.waitFor(() => expect(page.nodes["conversation-list"].textContent).toContain("Saved task"));
	});

	it("opens full-screen thread, reads structured turns, and restores inbox focus and scroll on Back", async () => {
		const entries = [
			{ id: "u1", role: "user", text: "Check progress" },
			{ id: "a1", role: "assistant", text: "Completed **review**." },
		];
		const request = vi
			.fn()
			.mockResolvedValueOnce(reply({ ok: true }))
			.mockResolvedValueOnce(reply({ kind: "projects", projects: [project] }))
			.mockResolvedValueOnce(snapshot([running]))
			.mockResolvedValueOnce(conversation(entries));
		const page = relayPage(request);
		await ready(page);
		page.nodes.inbox.scrollTop = 90;
		const row = open(page);
		await vi.waitFor(() => expect(page.nodes["conversation-messages"].textContent).toContain("Completed review."));
		expect(page.nodes.inbox.hidden).toBe(true);
		expect(page.nodes["task-detail"].hidden).toBe(false);
		expect(page.nodes["task-detail-state"].textContent).toContain("Running");
		expect(request.mock.calls[3][1]).toEqual({
			kind: "conversation",
			projectId: project.projectId,
			projectToken: project.projectToken,
			taskId: running.taskId,
			taskCreatedAt: running.taskCreatedAt,
		});
		page.nodes["close-task"].onclick?.();
		expect(page.history.back).toHaveBeenCalled();
		expect(page.nodes["task-detail"].hidden).toBe(true);
		expect(page.nodes.inbox.scrollTop).toBe(90);
		expect(row.focus).toHaveBeenCalled();
	});

	it("does not rescan history on a two-second timer, and does not force scroll while reading older messages", async () => {
		const request = vi
			.fn()
			.mockResolvedValueOnce(reply({ ok: true }))
			.mockResolvedValueOnce(reply({ kind: "projects", projects: [project] }))
			.mockResolvedValueOnce(snapshot([running]))
			.mockResolvedValueOnce(conversation([{ id: "u1", role: "user", text: "Hello" }]))
			.mockResolvedValueOnce(
				conversation([
					{ id: "u1", role: "user", text: "Hello" },
					{ id: "a1", role: "assistant", text: "New reply" },
				]),
			);
		const page = relayPage(request);
		await ready(page);
		open(page);
		await vi.waitFor(() => expect(page.nodes["conversation-messages"].textContent).toContain("Hello"));
		page.nodes["thread-scroller"].scrollTop = 5;
		await page.timers.at(-1)?.();
		await vi.waitFor(() => expect(page.nodes["conversation-messages"].textContent).toContain("New reply"));
		expect(page.nodes["thread-scroller"].scrollTop).toBe(5);
		expect(page.nodes["jump-latest"].hidden).toBe(false);
		expect(buildMobileJs("relay")).toContain("15000 : 45000");
	});

	it("manual thread Refresh requests a source refresh without changing command eligibility", async () => {
		const request = vi
			.fn()
			.mockResolvedValueOnce(reply({ ok: true }))
			.mockResolvedValueOnce(reply({ kind: "projects", projects: [project] }))
			.mockResolvedValueOnce(snapshot([running]))
			.mockResolvedValueOnce(conversation([{ id: "a1", role: "assistant", text: "First" }]))
			.mockResolvedValueOnce(snapshot([running]))
			.mockResolvedValueOnce(conversation([{ id: "a1", role: "assistant", text: "First" }]));
		const page = relayPage(request);
		await ready(page);
		open(page);
		await vi.waitFor(() => expect(page.nodes["conversation-messages"].textContent).toContain("First"));
		const message = page.nodes["conversation-messages"].children[0];
		page.nodes["thread-refresh"].onclick?.();
		await vi.waitFor(() =>
			expect(
				request.mock.calls.some(([, payload]) => payload?.kind === "conversation" && payload?.refresh === true),
			).toBe(true),
		);
		await vi.waitFor(() => expect(page.nodes["conversation-messages"].children).toHaveLength(1));
		expect(page.nodes["conversation-messages"].children[0]).toBe(message);
		expect(page.nodes["stop-task"].disabled).toBe(false);
	});

	it("renders unavailable history as explicitly labeled saved content without disabling Stop", async () => {
		const request = vi
			.fn()
			.mockResolvedValueOnce(reply({ ok: true }))
			.mockResolvedValueOnce(reply({ kind: "projects", projects: [project] }))
			.mockResolvedValueOnce(snapshot([running]))
			.mockResolvedValueOnce(
				conversation([], {
					availability: "unavailable",
					fallback: [
						{ label: "task_prompt", text: "Initial task" },
						{ label: "saved_reply", text: "Saved reply" },
					],
				}),
			);
		const page = relayPage(request);
		await ready(page);
		open(page);
		await vi.waitFor(() => expect(page.nodes["conversation-messages"].textContent).toContain("Saved reply"));
		expect(page.nodes["conversation-messages"].textContent).toContain("Saved reply");
		expect(page.nodes["stop-task"].disabled).toBe(false);
		expect(page.nodes["task-input-text"].disabled).toBe(false);
	});

	it("starts eligible saved tasks with an explicit Start action and confirmed receipt", async () => {
		const request = vi
			.fn()
			.mockResolvedValueOnce(reply({ ok: true }))
			.mockResolvedValueOnce(reply({ kind: "projects", projects: [project] }))
			.mockResolvedValueOnce(snapshot([saved]))
			.mockResolvedValueOnce(conversation([], { availability: "unavailable" }))
			.mockImplementationOnce((_path, payload) => receipt(payload))
			.mockResolvedValueOnce(snapshot([running], 2));
		const page = relayPage(request);
		await ready(page);
		open(page);
		await vi.waitFor(() => expect(page.nodes["start-task"].hidden).toBe(false));
		page.nodes["start-task"].onclick?.();
		await vi.waitFor(() =>
			expect(request.mock.calls.find(([, payload]) => payload?.kind === "start")?.[1]).toMatchObject({
				taskId: saved.taskId,
				taskCreatedAt: saved.taskCreatedAt,
				expectedRevision: 1,
			}),
		);
	});

	it("retains a create draft when receipt is unknown and clears it only on confirmation", async () => {
		const request = vi
			.fn()
			.mockResolvedValueOnce(reply({ ok: true }))
			.mockResolvedValueOnce(reply({ kind: "projects", projects: [project] }))
			.mockResolvedValueOnce(snapshot([]))
			.mockImplementationOnce((_path, payload) => receipt(payload, "unknown"));
		const page = relayPage(request, { title: "Phone task", prompt: "Do work" });
		await ready(page);
		await page.nodes["new-task-form"].onsubmit?.({ preventDefault() {} });
		expect(page.nodes["new-task-dialog"].close).not.toHaveBeenCalled();
		expect(page.nodes["new-task-form"].reset).not.toHaveBeenCalled();
		expect(page.nodes["relay-operation-status"].textContent).toContain("Check status");
		expect(request.mock.calls.filter(([, payload]) => payload?.kind === "create")).toHaveLength(1);
	});

	it("keeps an uncertain send draft without replaying it after reconnect", async () => {
		const request = vi
			.fn()
			.mockResolvedValueOnce(reply({ ok: true }))
			.mockResolvedValueOnce(reply({ kind: "projects", projects: [project] }))
			.mockResolvedValueOnce(snapshot([running]))
			.mockResolvedValueOnce(conversation([]))
			.mockImplementationOnce((_path, payload) => receipt(payload, "unknown"));
		const page = relayPage(request);
		await ready(page);
		open(page);
		await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(4));
		page.nodes["task-input-text"].value = "private draft";
		await page.nodes["task-input"].onsubmit?.({ preventDefault() {} });
		expect(page.nodes["task-input-text"].value).toBe("private draft");
		expect(
			page.sessionStorage.setItem.mock.calls.every(([, value]) => !String(value).includes("private draft")),
		).toBe(true);
		page.transport.disconnect();
		expect(page.nodes["task-detail"].hidden).toBe(false);
		expect(page.nodes["task-input-text"].disabled).toBe(true);
		expect(request.mock.calls.filter(([, payload]) => payload?.kind === "input")).toHaveLength(1);
	});

	it("fences a stale conversation read after project switch", async () => {
		const pending = deferred<ReturnType<typeof reply>>();
		const projectB = { projectId: "project-b", projectToken: "token-b", name: "Beta" };
		const request = vi
			.fn()
			.mockResolvedValueOnce(reply({ ok: true }))
			.mockResolvedValueOnce(reply({ kind: "projects", projects: [project, projectB] }))
			.mockResolvedValueOnce(snapshot([running]))
			.mockReturnValueOnce(pending.promise)
			.mockResolvedValueOnce(reply({ kind: "snapshot", ...projectB, projectName: "Beta", revision: 1, tasks: [] }));
		const page = relayPage(request);
		await ready(page);
		open(page);
		await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(4));
		page.nodes["project-select"].value = projectB.projectId;
		const change = page.nodes["project-select"].onchange?.();
		pending.resolve(conversation([{ id: "secret", role: "assistant", text: "Project A content" }]));
		await change;
		expect(page.nodes["conversation-messages"].textContent).not.toContain("Project A content");
	});

	it("retains content while reconnecting but clears it when pairing ends", async () => {
		const expired = Object.assign(new Error("expired"), { code: "PHONE_PAIRING_ENDED" });
		const request = vi
			.fn()
			.mockResolvedValueOnce(reply({ ok: true }))
			.mockResolvedValueOnce(reply({ kind: "projects", projects: [project] }))
			.mockResolvedValueOnce(snapshot([running]))
			.mockResolvedValueOnce(conversation([{ id: "a1", role: "assistant", text: "Sensitive" }]))
			.mockRejectedValueOnce(expired);
		const page = relayPage(request);
		await ready(page);
		open(page);
		await vi.waitFor(() => expect(page.nodes["conversation-messages"].textContent).toContain("Sensitive"));
		page.transport.disconnect();
		expect(page.nodes["conversation-messages"].textContent).toContain("Sensitive");
		page.nodes["thread-refresh"].onclick?.();
		await vi.waitFor(() => expect(page.nodes["relay-connection-status"].dataset.state).toBe("ended"));
		expect(page.nodes["conversation-messages"].textContent).toBe("");
		expect(page.nodes["task-detail"].hidden).toBe(true);
	});

	it("fences a replaced session draft until it is explicitly reviewed", async () => {
		const next = { ...running, sessionInstanceId: "session-2", launchId: "launch-2" };
		const request = vi
			.fn()
			.mockResolvedValueOnce(reply({ ok: true }))
			.mockResolvedValueOnce(reply({ kind: "projects", projects: [project] }))
			.mockResolvedValueOnce(snapshot([running]))
			.mockResolvedValueOnce(conversation([]))
			.mockResolvedValueOnce(snapshot([next], 2))
			.mockResolvedValueOnce(conversation([], { generation: "generation-2" }));
		const page = relayPage(request);
		await ready(page);
		open(page);
		await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(4));
		page.nodes["task-input-text"].value = "my draft";
		page.nodes["task-input-text"].oninput?.();
		page.nodes["relay-refresh"].onclick?.();
		await vi.waitFor(() => expect(page.nodes["review-draft"].hidden).toBe(false));
		expect(page.nodes["task-input-text"].value).toBe("");
		expect(page.nodes["task-input-text"].disabled).toBe(true);
		page.nodes["review-draft"].onclick?.();
		expect(page.nodes["task-input-text"].value).toBe("my draft");
		expect(request.mock.calls.filter(([, payload]) => payload?.kind === "input")).toHaveLength(0);
	});

	it("offers an update hint for explicit unsupported history without blocking Stop", async () => {
		const request = vi
			.fn()
			.mockResolvedValueOnce(reply({ ok: true }))
			.mockResolvedValueOnce(reply({ kind: "projects", projects: [project] }))
			.mockResolvedValueOnce(snapshot([running]))
			.mockResolvedValueOnce(reply({ kind: "error", code: "not_supported" }, 400));
		const page = relayPage(request);
		await ready(page);
		open(page);
		await vi.waitFor(() => expect(page.nodes["thread-note"].textContent).toContain("Update Quarterdeck"));
		expect(page.nodes["conversation-messages"].textContent).toContain("Saved preview");
		expect(page.nodes["stop-task"].disabled).toBe(false);
	});
});
