import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";
import { buildMobileJs, mobileCss, mobileHtml } from "../../src/companion/mobile.js";

class NodeStub {
	private valueText = "";
	className = "";
	hidden = false;
	disabled = false;
	selected = false;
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
	contains(target: NodeStub): boolean {
		return this === target || this.children.some((child) => child.contains(target));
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
	const listeners = new Map<string, Array<(event?: { target?: NodeStub; key?: string }) => void>>();
	const addListener = (name: string, callback: (event?: { target?: NodeStub; key?: string }) => void) =>
		listeners.set(name, [...(listeners.get(name) ?? []), callback]);
	const timers: Array<{ callback: () => unknown; delay: number; canceled: boolean }> = [];
	let clock = 100_000;
	const runTimer = async (delay: number, position = 0) => {
		const timer = timers.filter((entry) => entry.delay === delay && !entry.canceled).at(position);
		expect(timer, `Expected a scheduled ${delay}ms timer`).toBeDefined();
		if (timer) {
			timer.canceled = true;
			await timer.callback();
		}
	};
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
	const emit = (name: string, event?: { target?: NodeStub; key?: string }) =>
		listeners.get(name)?.forEach((listener) => {
			listener(event);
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
	const transport = { request, close: vi.fn(), disconnect: () => {}, dirty: () => {}, resumed: () => {} };
	const sessionStorage = { getItem: vi.fn(() => null), setItem: vi.fn() };
	runInNewContext(buildMobileJs("relay"), {
		RELAY_ORIGIN: "https://relay.example",
		createPhoneTransport: vi.fn((_origin, options: { onClose(): void; onDirty(): void; onResumed(): void }) => {
			transport.disconnect = options.onClose;
			transport.dirty = options.onDirty;
			transport.resumed = options.onResumed;
			return transport;
		}),
		document,
		location,
		history,
		window: { addEventListener: addListener, confirm: vi.fn(() => true) },
		setTimeout: (callback: () => unknown, delay: number) => {
			timers.push({ callback, delay, canceled: false });
			return timers.length;
		},
		clearTimeout: (id: number) => {
			if (timers[id - 1]) timers[id - 1].canceled = true;
		},
		sessionStorage,
		FormData: class {
			get(name: string) {
				return formValues[name] ?? null;
			}
		},
		AbortController,
		AbortSignal,
		crypto,
		Date: { now: () => clock },
	});
	return {
		nodes,
		request,
		timers,
		runTimer,
		advanceTime: (ms: number) => {
			clock += ms;
		},
		emit,
		document,
		history,
		transport,
		sessionStorage,
	};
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

	it("keeps an empty inbox discovering new projects without a Refresh control", async () => {
		const request = vi
			.fn()
			.mockResolvedValueOnce(reply({ ok: true }))
			.mockResolvedValueOnce(reply({ kind: "projects", projects: [] }))
			.mockResolvedValueOnce(reply({ kind: "projects", projects: [project] }))
			.mockResolvedValueOnce(snapshot([saved]));
		const page = relayPage(request);
		await ready(page);
		expect(page.nodes["inbox-empty"].textContent).toContain("No projects yet");
		await page.runTimer(30000);
		await vi.waitFor(() => expect(page.nodes["conversation-list"].textContent).toContain("Saved task"));
	});

	it.each([400, 403])("falls back exactly once to plain projects after legacy %i read rejection", async (status) => {
		const request = vi
			.fn()
			.mockResolvedValueOnce(reply({ ok: true }))
			.mockResolvedValueOnce(reply({ kind: "error", code: "unsupported_request" }, status))
			.mockResolvedValueOnce(reply({ kind: "projects", projects: [project] }))
			.mockResolvedValueOnce(snapshot([running]));
		const page = relayPage(request);
		await ready(page);
		expect(request.mock.calls.slice(1, 3).map(([, payload]) => payload)).toEqual([
			{ kind: "projects", push: true },
			{ kind: "projects" },
		]);
		expect(page.timers.some((timer) => !timer.canceled && timer.delay === 5000)).toBe(true);
		open(page);
		await vi.waitFor(() => expect(page.timers.some((timer) => !timer.canceled && timer.delay === 4000)).toBe(true));
	});

	it("does not downgrade an explicitly revoked pairing to the legacy projects read", async () => {
		const expired = Object.assign(new Error("revoked"), { code: "PHONE_PAIRING_ENDED", status: 403 });
		const request = vi
			.fn()
			.mockResolvedValueOnce(reply({ ok: true }))
			.mockRejectedValueOnce(expired);
		const page = relayPage(request);
		await vi.waitFor(() => expect(page.nodes["relay-connection-status"].dataset.state).toBe("ended"));
		expect(request.mock.calls.filter(([, payload]) => payload?.kind === "projects")).toHaveLength(1);
		expect(page.timers.filter((timer) => !timer.canceled && timer.delay === 5000)).toHaveLength(0);
	});

	it("reconciles missed hints slowly without repeatedly polling an idle inbox", async () => {
		const request = vi
			.fn()
			.mockResolvedValueOnce(reply({ ok: true }))
			.mockResolvedValueOnce(reply({ kind: "projects", projects: [project] }))
			.mockResolvedValueOnce(snapshot([saved]))
			.mockResolvedValueOnce(reply({ kind: "projects", projects: [project] }))
			.mockResolvedValueOnce(snapshot([saved], 2));
		const page = relayPage(request);
		await ready(page);
		expect(request.mock.calls[1][1]).toEqual({ kind: "projects", push: true });
		expect(page.timers.filter((timer) => !timer.canceled && timer.delay === 5000)).toHaveLength(0);
		await page.runTimer(30000);
		await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(5));
		expect(page.nodes["conversation-list"].textContent).toContain("Saved task");
	});

	it("coalesces dirty bursts, bypasses conversation cache, and catches a late provider write", async () => {
		const first = conversation([{ id: "a1", role: "assistant", text: "First" }]);
		const updated = conversation([
			{ id: "a1", role: "assistant", text: "First" },
			{ id: "a2", role: "assistant", text: "Later" },
		]);
		const request = vi
			.fn()
			.mockResolvedValueOnce(reply({ ok: true }))
			.mockResolvedValueOnce(reply({ kind: "projects", projects: [project] }))
			.mockResolvedValueOnce(snapshot([running]))
			.mockResolvedValueOnce(first)
			.mockResolvedValueOnce(snapshot([running]))
			.mockResolvedValueOnce(first)
			.mockResolvedValueOnce(updated);
		const page = relayPage(request);
		await ready(page);
		open(page);
		await vi.waitFor(() => expect(page.nodes["conversation-messages"].textContent).toContain("First"));
		page.nodes["thread-scroller"].scrollTop = 5;
		for (let i = 0; i < 10; i++) page.transport.dirty();
		expect(page.timers.filter((timer) => !timer.canceled && timer.delay === 80)).toHaveLength(1);
		await page.runTimer(80);
		await vi.waitFor(() =>
			expect(request.mock.calls.filter(([, payload]) => payload?.kind === "conversation")).toHaveLength(2),
		);
		expect(request.mock.calls[5][1]).toMatchObject({ kind: "conversation", refresh: true });
		for (let i = 0; i < 10; i++) page.transport.dirty();
		expect(page.timers.filter((timer) => !timer.canceled && timer.delay === 80)).toHaveLength(0);
		page.advanceTime(2500);
		await page.runTimer(2500);
		await vi.waitFor(() => expect(page.nodes["conversation-messages"].textContent).toContain("Later"));
		expect(page.nodes["thread-scroller"].scrollTop).toBe(5);
		expect(request.mock.calls.filter(([, payload]) => payload?.kind === "conversation")).toHaveLength(3);
		expect(request.mock.calls[6][1]).toMatchObject({ kind: "conversation", refresh: true });
		expect(request.mock.calls.filter(([, payload]) => payload?.kind === "projects")).toHaveLength(1);
		expect(request.mock.calls.filter(([, payload]) => payload?.kind === "snapshot")).toHaveLength(2);
	});

	it("discovers the first project from a dirty hint without changing the selected inbox", async () => {
		const request = vi
			.fn()
			.mockResolvedValueOnce(reply({ ok: true }))
			.mockResolvedValueOnce(reply({ kind: "projects", projects: [] }))
			.mockResolvedValueOnce(reply({ kind: "projects", projects: [project] }))
			.mockResolvedValueOnce(snapshot([saved]));
		const page = relayPage(request);
		await ready(page);
		expect(page.nodes["inbox-empty"].textContent).toContain("No projects yet");
		page.transport.dirty();
		await page.runTimer(80);
		await vi.waitFor(() => expect(page.nodes["conversation-list"].textContent).toContain("Saved task"));
		expect(page.nodes["project-select"].children).toHaveLength(1);
		expect(page.nodes.inbox.hidden).toBe(false);
	});

	it("refreshes the selected snapshot on a hint, and discovers projects on the periodic read", async () => {
		const another = { projectId: "project-b", projectToken: "token-b", name: "Beta" };
		const request = vi
			.fn()
			.mockResolvedValueOnce(reply({ ok: true }))
			.mockResolvedValueOnce(reply({ kind: "projects", projects: [project] }))
			.mockResolvedValueOnce(snapshot([running]))
			.mockResolvedValueOnce(conversation([]))
			.mockResolvedValueOnce(snapshot([running]))
			.mockResolvedValueOnce(conversation([]))
			.mockResolvedValueOnce(conversation([]))
			.mockResolvedValueOnce(reply({ kind: "projects", projects: [project, another] }))
			.mockResolvedValueOnce(snapshot([running]));
		const page = relayPage(request);
		await ready(page);
		open(page);
		page.nodes["task-input-text"].value = "draft";
		page.nodes["task-input-text"].oninput?.();
		page.transport.dirty();
		await page.runTimer(80);
		await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(6));
		expect(page.nodes["project-select"].children).toHaveLength(1);
		page.advanceTime(2500);
		await page.runTimer(2500);
		await page.runTimer(30000);
		await vi.waitFor(() => expect(page.nodes["project-select"].children).toHaveLength(2));
		expect(page.nodes["project-select"].children[0].value).toBe(project.projectId);
		expect(page.nodes["task-detail"].hidden).toBe(false);
		expect(page.nodes["task-input-text"].value).toBe("draft");
	});

	it("keeps the foreground project and draft when discovery temporarily omits it, then recovers safely", async () => {
		const another = { projectId: "project-b", projectToken: "token-b", name: "Beta" };
		const request = vi
			.fn()
			.mockResolvedValueOnce(reply({ ok: true }))
			.mockResolvedValueOnce(reply({ kind: "projects", projects: [project, another] }))
			.mockResolvedValueOnce(snapshot([running]))
			.mockResolvedValueOnce(conversation([]))
			.mockResolvedValueOnce(reply({ kind: "projects", projects: [another] }))
			.mockResolvedValueOnce(reply({ kind: "error", code: "project_unavailable" }, 409))
			.mockResolvedValueOnce(reply({ kind: "projects", projects: [project, another] }))
			.mockResolvedValueOnce(snapshot([running]))
			.mockResolvedValueOnce(conversation([]));
		const page = relayPage(request);
		await ready(page);
		open(page);
		page.nodes["task-input-text"].value = "unsent draft";
		page.nodes["task-input-text"].oninput?.();
		await page.runTimer(30000);
		await vi.waitFor(() => expect(page.nodes["relay-connection-status"].dataset.state).toBe("reconnecting"));
		expect(page.nodes["task-detail"].hidden).toBe(false);
		expect(page.nodes["project-select"].children.map((option) => option.value)).toEqual([
			project.projectId,
			another.projectId,
		]);
		expect(page.nodes["project-select"].children[0].selected).toBe(true);
		expect(page.nodes["task-input-text"].value).toBe("unsent draft");
		expect(page.nodes["task-input-text"].disabled).toBe(true);
		expect(page.nodes["stop-task"].disabled).toBe(true);
		page.nodes["task-input"].onsubmit?.({ preventDefault() {} });
		expect(request.mock.calls.some(([, payload]) => payload?.kind === "input")).toBe(false);
		await page.runTimer(1000);
		await ready(page);
		expect(page.nodes["project-select"].children[0].value).toBe(project.projectId);
		expect(page.nodes["task-detail"].hidden).toBe(false);
		expect(page.nodes["task-input-text"].value).toBe("unsent draft");
		expect(page.nodes["task-input-text"].disabled).toBe(false);
	});

	it("allows an explicit switch to another available project while the selected project is unavailable", async () => {
		const another = { projectId: "project-b", projectToken: "token-b", name: "Beta" };
		const request = vi
			.fn()
			.mockResolvedValueOnce(reply({ ok: true }))
			.mockResolvedValueOnce(reply({ kind: "projects", projects: [project, another] }))
			.mockResolvedValueOnce(snapshot([running]))
			.mockResolvedValueOnce(conversation([]))
			.mockResolvedValueOnce(reply({ kind: "projects", projects: [another] }))
			.mockResolvedValueOnce(reply({ kind: "error", code: "project_unavailable" }, 409))
			.mockResolvedValueOnce(reply({ kind: "snapshot", ...another, projectName: "Beta", revision: 2, tasks: [] }));
		const page = relayPage(request);
		await ready(page);
		open(page);
		page.nodes["task-input-text"].value = "private draft";
		page.nodes["task-input-text"].oninput?.();
		await page.runTimer(30000);
		await vi.waitFor(() => expect(page.nodes["relay-connection-status"].dataset.state).toBe("reconnecting"));
		expect(page.nodes["project-select"].disabled).toBe(false);
		page.nodes["project-select"].value = another.projectId;
		await page.nodes["project-select"].onchange?.();
		await ready(page);
		expect(page.nodes["project-select"].children.find((option) => option.value === another.projectId)?.selected).toBe(
			true,
		);
		expect(page.nodes["task-detail"].hidden).toBe(true);
		expect(page.nodes["conversation-list"].textContent).not.toContain("Saved task");
		expect(page.timers.filter((timer) => !timer.canceled && timer.delay === 1000)).toHaveLength(0);
	});

	it("rate-bounds forced thread reads from unrelated hints while retaining a trailing reply check", async () => {
		let transcriptReads = 0;
		const request = vi.fn(async (_path: string, payload?: { kind: string }) => {
			if (!payload || payload.kind === "projects") return reply({ kind: "projects", projects: [project] });
			if (payload.kind === "snapshot") return snapshot([running]);
			if (payload.kind === "conversation") {
				transcriptReads++;
				return conversation([
					{ id: "reply", role: "assistant", text: transcriptReads >= 4 ? "Late reply" : "Earlier" },
				]);
			}
			return reply({ ok: true });
		});
		const page = relayPage(request);
		await ready(page);
		open(page);
		await vi.waitFor(() => expect(transcriptReads).toBe(1));
		page.transport.dirty();
		await page.runTimer(80);
		await vi.waitFor(() => expect(transcriptReads).toBe(2));
		page.advanceTime(2500);
		await page.runTimer(2500);
		await vi.waitFor(() => expect(transcriptReads).toBe(3));
		page.transport.dirty();
		await page.runTimer(80);
		await vi.waitFor(() =>
			expect(request.mock.calls.filter(([, payload]) => payload?.kind === "snapshot")).toHaveLength(3),
		);
		await vi.waitFor(() => expect(page.timers.some((timer) => !timer.canceled && timer.delay === 2500)).toBe(true));
		page.advanceTime(2500);
		await page.runTimer(2500);
		expect(transcriptReads).toBe(3);
		expect(request.mock.calls.filter(([, payload]) => payload?.kind === "projects")).toHaveLength(1);
		expect(request.mock.calls.filter(([, payload]) => payload?.kind === "snapshot")).toHaveLength(3);
		page.advanceTime(2500);
		await page.runTimer(5000);
		await vi.waitFor(() => expect(page.nodes["conversation-messages"].textContent).toContain("Late reply"));
		expect(transcriptReads).toBe(4);
		expect(request.mock.calls.filter(([, payload]) => payload?.kind === "snapshot")).toHaveLength(3);
	});

	it("ignores a stale dirty read after switching projects", async () => {
		const pending = deferred<ReturnType<typeof reply>>();
		const another = { projectId: "project-b", projectToken: "token-b", name: "Beta" };
		const request = vi
			.fn()
			.mockResolvedValueOnce(reply({ ok: true }))
			.mockResolvedValueOnce(reply({ kind: "projects", projects: [project, another] }))
			.mockResolvedValueOnce(snapshot([running]))
			.mockReturnValueOnce(pending.promise)
			.mockResolvedValueOnce(reply({ kind: "snapshot", ...another, projectName: "Beta", revision: 1, tasks: [] }));
		const page = relayPage(request);
		await ready(page);
		page.transport.dirty();
		await page.runTimer(80);
		await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(4));
		page.nodes["project-select"].value = another.projectId;
		const change = page.nodes["project-select"].onchange?.();
		pending.resolve(snapshot([running]));
		await change;
		expect(page.nodes["project-select"].children).toHaveLength(2);
		expect(page.nodes["conversation-list"].textContent).not.toContain("Saved task");
		expect(request.mock.calls.at(-1)?.[1]).toMatchObject({ projectId: another.projectId, kind: "snapshot" });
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
		expect(page.nodes["working-indicator"].hidden).toBe(false);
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

	it("reconciles a push-enabled thread slowly without forcing scroll while reading older messages", async () => {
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
		await page.runTimer(30000, -1);
		await vi.waitFor(() => expect(page.nodes["conversation-messages"].textContent).toContain("New reply"));
		expect(page.nodes["thread-scroller"].scrollTop).toBe(5);
		expect(page.nodes["jump-latest"].hidden).toBe(false);
		expect(buildMobileJs("relay")).toContain("pushEnabled ? 30000 : 4000");
	});

	it("automatically refreshes a visible thread without replacing unchanged messages or changing command eligibility", async () => {
		const request = vi
			.fn()
			.mockResolvedValueOnce(reply({ ok: true }))
			.mockResolvedValueOnce(reply({ kind: "projects", projects: [project] }))
			.mockResolvedValueOnce(snapshot([running]))
			.mockResolvedValueOnce(conversation([{ id: "a1", role: "assistant", text: "First" }]))
			.mockResolvedValueOnce(conversation([{ id: "a1", role: "assistant", text: "First" }]));
		const page = relayPage(request);
		await ready(page);
		open(page);
		await vi.waitFor(() => expect(page.nodes["conversation-messages"].textContent).toContain("First"));
		const message = page.nodes["conversation-messages"].children[0];
		await page.runTimer(30000, -1);
		await vi.waitFor(() =>
			expect(request.mock.calls.filter(([, payload]) => payload?.kind === "conversation")).toHaveLength(2),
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
		await page.runTimer(1000);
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
			.mockResolvedValueOnce(reply({ kind: "projects", projects: [project] }))
			.mockResolvedValueOnce(snapshot([next], 2))
			.mockResolvedValueOnce(conversation([], { generation: "generation-2" }));
		const page = relayPage(request);
		await ready(page);
		open(page);
		await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(4));
		page.nodes["task-input-text"].value = "my draft";
		page.nodes["task-input-text"].oninput?.();
		await page.runTimer(30000);
		await vi.waitFor(() => expect(page.nodes["review-draft"].hidden).toBe(false));
		expect(page.nodes["task-input-text"].value).toBe("");
		expect(page.nodes["task-input-text"].disabled).toBe(true);
		page.nodes["review-draft"].onclick?.();
		expect(page.nodes["task-input-text"].value).toBe("my draft");
		expect(request.mock.calls.filter(([, payload]) => payload?.kind === "input")).toHaveLength(0);
	});

	it("shows authoritative working state and permits a reply while the agent is working", async () => {
		const request = vi
			.fn()
			.mockResolvedValueOnce(reply({ ok: true }))
			.mockResolvedValueOnce(reply({ kind: "projects", projects: [project] }))
			.mockResolvedValueOnce(snapshot([running]))
			.mockResolvedValueOnce(conversation([{ id: "a1", role: "assistant", text: "First" }]))
			.mockImplementationOnce((_path, payload) => receipt(payload))
			.mockResolvedValueOnce(snapshot([running], 2));
		const page = relayPage(request);
		await ready(page);
		open(page);
		await vi.waitFor(() => expect(page.nodes["conversation-messages"].textContent).toContain("First"));
		expect(page.nodes["working-indicator"].hidden).toBe(false);
		expect(page.nodes["task-detail-state"].textContent).not.toContain("Running");
		expect(page.nodes["task-input-text"].disabled).toBe(false);
		expect(page.nodes["composer-help"].textContent).toBe("");
		expect(mobileCss).toContain("li:is(.message-user,.message-assistant) + li:is(.message-user,.message-assistant)");
		page.nodes["task-input-text"].value = "A short reply";
		page.nodes["task-input-text"].oninput?.();
		await page.nodes["task-input"].onsubmit?.({ preventDefault() {} });
		expect(request.mock.calls.find(([, payload]) => payload?.kind === "input")?.[1]).toMatchObject({
			text: "A short reply",
			sessionInstanceId: "session-1",
			launchId: "launch-1",
		});
		expect(page.nodes["task-input-text"].value).toBe("");
	});

	it("shows only positive projected subagent counts and prioritizes needs-input state", async () => {
		const withBackground = { ...running, delegation: { activeBackgroundCount: 2, waitingForUserCount: 0 } };
		const withWait = {
			...running,
			indicator: "needs_input",
			delegation: { activeBackgroundCount: 2, waitingForUserCount: 1 },
		};
		const withNoCounts = { ...running, delegation: { activeBackgroundCount: 0, waitingForUserCount: null } };
		const request = vi
			.fn()
			.mockResolvedValueOnce(reply({ ok: true }))
			.mockResolvedValueOnce(reply({ kind: "projects", projects: [project] }))
			.mockResolvedValueOnce(snapshot([withBackground]))
			.mockResolvedValueOnce(conversation([]))
			.mockResolvedValueOnce(reply({ kind: "projects", projects: [project] }))
			.mockResolvedValueOnce(snapshot([withWait], 2))
			.mockResolvedValueOnce(reply({ kind: "projects", projects: [project] }))
			.mockResolvedValueOnce(snapshot([withNoCounts], 3));
		const page = relayPage(request);
		await ready(page);
		open(page);
		expect(page.nodes["working-indicator"].hidden).toBe(false);
		expect(page.nodes["working-label"].textContent).toBe("Working · 2 subagents");
		await page.runTimer(30000);
		await vi.waitFor(() => expect(page.nodes["working-label"].textContent).toBe("1 subagent needs input"));
		expect(page.nodes["task-detail-state"].textContent).toBe("Demo");
		await page.runTimer(30000);
		await vi.waitFor(() => expect(page.nodes["working-label"].textContent).toBe("Working"));
	});

	it("keeps Stop compact, confirms in-app, and rejects a replaced session before sending", async () => {
		const replaced = { ...running, sessionInstanceId: "session-2", launchId: "launch-2" };
		const request = vi
			.fn()
			.mockResolvedValueOnce(reply({ ok: true }))
			.mockResolvedValueOnce(reply({ kind: "projects", projects: [project] }))
			.mockResolvedValueOnce(snapshot([running]))
			.mockResolvedValueOnce(conversation([]))
			.mockResolvedValueOnce(reply({ kind: "projects", projects: [project] }))
			.mockResolvedValueOnce(snapshot([replaced], 2))
			.mockImplementationOnce((_path, payload) => receipt(payload))
			.mockResolvedValueOnce(snapshot([saved], 3));
		const page = relayPage(request);
		await ready(page);
		open(page);
		await vi.waitFor(() => expect(page.nodes["stop-task"].disabled).toBe(false));
		expect(mobileHtml).not.toContain('id="thread-refresh"');
		expect(mobileHtml).not.toContain('id="relay-refresh"');
		page.nodes["stop-task"].onclick?.();
		expect(page.nodes["stop-confirm"].hidden).toBe(false);
		expect(page.nodes["stop-task"].attributes["aria-expanded"]).toBe("true");
		expect(request.mock.calls.filter(([, payload]) => payload?.kind === "stop")).toHaveLength(0);
		await page.runTimer(30000);
		await vi.waitFor(() => expect(page.nodes["stop-confirm"].hidden).toBe(true));
		page.nodes["confirm-stop"].onclick?.();
		expect(request.mock.calls.filter(([, payload]) => payload?.kind === "stop")).toHaveLength(0);
		page.nodes["stop-task"].onclick?.();
		page.nodes["cancel-stop"].onclick?.();
		expect(page.nodes["stop-confirm"].hidden).toBe(true);
		page.nodes["stop-task"].onclick?.();
		page.emit("keydown", { key: "Escape" });
		expect(page.nodes["stop-confirm"].hidden).toBe(true);
		page.nodes["stop-task"].onclick?.();
		page.emit("pointerdown", { target: page.nodes["thread-scroller"] });
		expect(page.nodes["stop-confirm"].hidden).toBe(true);
		page.nodes["stop-task"].onclick?.();
		page.nodes["confirm-stop"].onclick?.();
		await vi.waitFor(() =>
			expect(request.mock.calls.find(([, payload]) => payload?.kind === "stop")?.[1]).toMatchObject({
				sessionInstanceId: "session-2",
				launchId: "launch-2",
				taskCreatedAt: running.taskCreatedAt,
			}),
		);
	});

	it("presents interrupted disabled input as one actionable message without guessing its cause", async () => {
		const interrupted = { ...running, indicator: "interrupted", canInput: false };
		const request = vi
			.fn()
			.mockResolvedValueOnce(reply({ ok: true }))
			.mockResolvedValueOnce(reply({ kind: "projects", projects: [project] }))
			.mockResolvedValueOnce(snapshot([interrupted]))
			.mockResolvedValueOnce(
				conversation([], {
					availability: "unavailable",
					fallback: [{ label: "task_prompt", text: "Initial task" }],
				}),
			);
		const page = relayPage(request);
		await ready(page);
		open(page);
		await vi.waitFor(() => expect(page.nodes["thread-note"].textContent).toBe("History unavailable"));
		expect(page.nodes["composer-help"].textContent).toBe("Open this task on desktop to reply.");
		expect(page.nodes["task-detail-state"].textContent).toContain("Interrupted");
		expect(page.nodes["conversation-messages"].textContent).toContain("Task prompt");
		expect(page.nodes["stop-task"].hidden).toBe(false);
		expect(page.nodes["stop-task"].disabled).toBe(false);
	});

	it("shows Retry only for an actual conversation read failure", async () => {
		const request = vi
			.fn()
			.mockResolvedValueOnce(reply({ ok: true }))
			.mockResolvedValueOnce(reply({ kind: "projects", projects: [project] }))
			.mockResolvedValueOnce(snapshot([running]))
			.mockRejectedValueOnce(new Error("read failed"))
			.mockResolvedValueOnce(conversation([{ id: "a1", role: "assistant", text: "Recovered" }]));
		const page = relayPage(request);
		await ready(page);
		open(page);
		await vi.waitFor(() => expect(page.nodes["thread-retry"].hidden).toBe(false));
		expect(page.nodes["thread-note"].textContent).toBe("Could not load messages.");
		page.nodes["thread-retry"].onclick?.();
		await vi.waitFor(() => expect(page.nodes["conversation-messages"].textContent).toContain("Recovered"));
		expect(page.nodes["thread-retry"].hidden).toBe(true);
	});

	it("re-subscribes after transparent socket resume and forces the open conversation read", async () => {
		const request = vi
			.fn()
			.mockResolvedValueOnce(reply({ ok: true }))
			.mockResolvedValueOnce(reply({ kind: "projects", projects: [project] }))
			.mockResolvedValueOnce(snapshot([running]))
			.mockResolvedValueOnce(conversation([{ id: "a1", role: "assistant", text: "Before" }]))
			.mockResolvedValueOnce(reply({ kind: "projects", projects: [project] }))
			.mockResolvedValueOnce(snapshot([running]))
			.mockResolvedValueOnce(conversation([{ id: "a1", role: "assistant", text: "After" }]));
		const page = relayPage(request);
		await ready(page);
		open(page);
		await vi.waitFor(() => expect(page.nodes["conversation-messages"].textContent).toContain("Before"));
		page.transport.resumed();
		await vi.waitFor(() => expect(page.nodes["conversation-messages"].textContent).toContain("After"));
		expect(request.mock.calls[4][1]).toEqual({ kind: "projects", push: true });
		expect(request.mock.calls[6][1]).toMatchObject({ kind: "conversation", refresh: true });
		expect(request.mock.calls.filter(([, payload]) => payload?.kind === "input")).toHaveLength(0);
	});

	it("ignores hints while hidden and re-subscribes with safe reads when shown", async () => {
		const request = vi
			.fn()
			.mockResolvedValueOnce(reply({ ok: true }))
			.mockResolvedValueOnce(reply({ kind: "projects", projects: [project] }))
			.mockResolvedValueOnce(snapshot([running]))
			.mockResolvedValueOnce(conversation([{ id: "a1", role: "assistant", text: "Before" }]))
			.mockResolvedValueOnce(reply({ kind: "projects", projects: [project] }))
			.mockResolvedValueOnce(snapshot([running]))
			.mockResolvedValueOnce(conversation([{ id: "a1", role: "assistant", text: "After" }]));
		const page = relayPage(request);
		await ready(page);
		open(page);
		await vi.waitFor(() => expect(page.nodes["conversation-messages"].textContent).toContain("Before"));
		page.document.hidden = true;
		page.emit("visibilitychange");
		page.transport.dirty();
		expect(page.timers.filter((timer) => !timer.canceled && [80, 2500, 30000].includes(timer.delay))).toHaveLength(0);
		page.document.hidden = false;
		page.emit("visibilitychange");
		await vi.waitFor(() => expect(page.nodes["conversation-messages"].textContent).toContain("After"));
		expect(request.mock.calls[4][1]).toEqual({ kind: "projects", push: true });
		expect(request.mock.calls[6][1]).toMatchObject({ kind: "conversation", refresh: true });
	});

	it("re-arms the open thread after reconnect while keeping scroll and an unsent draft", async () => {
		const request = vi
			.fn()
			.mockResolvedValueOnce(reply({ ok: true }))
			.mockResolvedValueOnce(reply({ kind: "projects", projects: [project] }))
			.mockResolvedValueOnce(snapshot([running]))
			.mockResolvedValueOnce(conversation([{ id: "a1", role: "assistant", text: "Before" }]))
			.mockResolvedValueOnce(reply({ kind: "projects", projects: [project] }))
			.mockResolvedValueOnce(snapshot([running]))
			.mockResolvedValueOnce(conversation([{ id: "a1", role: "assistant", text: "After" }]));
		const page = relayPage(request);
		await ready(page);
		open(page);
		await vi.waitFor(() => expect(page.nodes["conversation-messages"].textContent).toContain("Before"));
		page.nodes["thread-scroller"].scrollTop = 5;
		page.nodes["task-input-text"].value = "unsent draft";
		page.nodes["task-input-text"].oninput?.();
		page.transport.disconnect();
		expect(page.nodes["relay-retry"].hidden).toBe(false);
		await page.runTimer(1000);
		expect(request.mock.calls[4][1]).toEqual({ kind: "projects", push: true });
		await vi.waitFor(() => expect(page.timers.some((timer) => !timer.canceled && timer.delay === 0)).toBe(true));
		await page.runTimer(0);
		await vi.waitFor(() => expect(page.nodes["conversation-messages"].textContent).toContain("After"));
		expect(page.nodes["thread-scroller"].scrollTop).toBe(5);
		expect(page.nodes["task-input-text"].value).toBe("unsent draft");
		expect(page.nodes["relay-retry"].hidden).toBe(true);
		expect(request.mock.calls.some(([, payload]) => payload?.kind === "input")).toBe(false);
	});

	it("fences a stale read across pagehide/pageshow and resumes foreground polling without a second send", async () => {
		const pending = deferred<ReturnType<typeof reply>>();
		const request = vi
			.fn()
			.mockResolvedValueOnce(reply({ ok: true }))
			.mockResolvedValueOnce(reply({ kind: "projects", projects: [project] }))
			.mockResolvedValueOnce(snapshot([running]))
			.mockReturnValueOnce(pending.promise)
			.mockResolvedValueOnce(reply({ kind: "projects", projects: [project] }))
			.mockResolvedValueOnce(snapshot([running]))
			.mockResolvedValueOnce(conversation([{ id: "new", role: "assistant", text: "Fresh" }]));
		const page = relayPage(request);
		await ready(page);
		open(page);
		await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(4));
		page.nodes["task-input-text"].value = "keep draft";
		page.nodes["task-input-text"].oninput?.();
		page.emit("pagehide");
		expect(page.timers.filter((timer) => !timer.canceled && [4000, 5000].includes(timer.delay))).toHaveLength(0);
		page.emit("pageshow");
		pending.resolve(conversation([{ id: "old", role: "assistant", text: "Stale" }]));
		await vi.waitFor(() => expect(page.nodes["conversation-messages"].textContent).toContain("Fresh"));
		expect(page.nodes["conversation-messages"].textContent).not.toContain("Stale");
		expect(page.nodes["task-input-text"].value).toBe("keep draft");
		expect(request.mock.calls.filter(([, payload]) => payload?.kind === "input")).toHaveLength(0);
	});

	it("offers Retry on a connection failure without needing a routine Refresh button", async () => {
		const request = vi
			.fn()
			.mockResolvedValueOnce(reply({ ok: true }))
			.mockRejectedValueOnce(new Error("offline"))
			.mockResolvedValueOnce(reply({ kind: "projects", projects: [project] }))
			.mockResolvedValueOnce(snapshot([saved]));
		const page = relayPage(request);
		await vi.waitFor(() => expect(page.timers.some((timer) => !timer.canceled && timer.delay === 1000)).toBe(true));
		expect(page.nodes["relay-retry"].hidden).toBe(false);
		page.nodes["relay-retry"].onclick?.();
		await ready(page);
		expect(page.nodes["relay-retry"].hidden).toBe(true);
		expect(page.timers.filter((timer) => !timer.canceled && timer.delay === 1000)).toHaveLength(0);
	});

	it("keeps retrying visible read failures with capped backoff instead of a permanent manual wall", async () => {
		const request = vi
			.fn()
			.mockResolvedValueOnce(reply({ ok: true }))
			.mockRejectedValueOnce(new Error("offline"))
			.mockRejectedValueOnce(new Error("offline"))
			.mockRejectedValueOnce(new Error("offline"))
			.mockRejectedValueOnce(new Error("offline"))
			.mockRejectedValueOnce(new Error("offline"))
			.mockRejectedValueOnce(new Error("offline"))
			.mockResolvedValueOnce(reply({ kind: "projects", projects: [project] }))
			.mockResolvedValueOnce(snapshot([saved]));
		const page = relayPage(request);
		await vi.waitFor(() => expect(page.timers.some((timer) => !timer.canceled && timer.delay === 1000)).toBe(true));
		for (const delay of [1000, 2000, 4000, 8000, 15000]) {
			await page.runTimer(delay);
			await vi.waitFor(() =>
				expect(
					page.timers.some(
						(timer) => !timer.canceled && timer.delay === (delay === 15000 ? 15000 : Math.min(delay * 2, 15000)),
					),
					`after ${delay}ms`,
				).toBe(true),
			);
		}
		await page.runTimer(15000);
		await ready(page);
		expect(page.nodes["relay-retry"].hidden).toBe(true);
		expect(page.nodes["conversation-list"].textContent).toContain("Saved task");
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
