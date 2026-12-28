import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";
import { buildMobileJs, mobileCss, mobileHtml } from "../../src/companion/mobile.js";
import {
	buildMobileProjectIdentityJs,
	mobileProjectBadgeHtml,
	mobileProjectIcon,
} from "../../src/companion/mobile-project-icon.js";
import { resolveTaskCardColor } from "../../src/core/task-card-colors.js";

it("uses the desktop project hue for ordinary and astral project IDs", () => {
	const ids = ["project-1", "project-\u{1F680}", "other-project"];
	const colors = runInNewContext(
		`${buildMobileProjectIdentityJs()} [${ids.map((id) => `projectColor(${JSON.stringify(id)})`).join(",")}]`,
	) as string[];
	expect(colors).toEqual(ids.map((id) => resolveTaskCardColor(id)));
});

it("assembles the offline phone HTML, CSS, and JavaScript with separate live controls", () => {
	const js = buildMobileJs();
	expect(() => new Function(js)).not.toThrow();
	expect(mobileHtml).toContain('id="task-actions-dialog"');
	expect(mobileHtml).toContain('id="mobile-launch-summary"');
	expect(mobileHtml).toContain('id="open-live-settings"');
	expect(mobileHtml).toContain('id="live-settings-dialog"');
	expect(mobileCss).toContain("#live-settings-dialog");
	expect(js).toContain("kind:'changeLiveSettings'");
});

it("uses one project badge structure for static headers and dynamic identities", () => {
	for (const id of ["actions-project", "stop-confirm-project", "trash-project-badge"]) {
		const html =
			id === "trash-project-badge"
				? mobileProjectBadgeHtml(id, { nameId: "trash-project" })
				: mobileProjectBadgeHtml(id);
		expect(mobileHtml).toContain(html);
		expect(html).toContain(mobileProjectIcon);
		expect(html).toContain('<span class="sr-only">Project: </span>');
	}
	expect(mobileHtml).toContain(mobileProjectBadgeHtml("task-detail-project", { compact: true }));
	expect(mobileHtml).toMatch(/id="actions-project"[^>]*>.*?<\/p><button type="button" id="close-task-actions"/);
	expect(mobileHtml).toMatch(/id="trash-project-badge"[^>]*>.*?<\/p>\s*<button id="refresh-trash"/);
	expect(mobileHtml).toMatch(
		/<div class="phone-identity-heading"><h2 id="stop-confirm-heading">Stop agent\?<\/h2><p id="stop-confirm-project"/,
	);
});

class NodeStub {
	private valueText = "";
	className = "";
	private html = "";
	get innerHTML() {
		return this.html;
	}
	set innerHTML(value: string) {
		this.html = value;
		// Model the one trusted static badge fragment injected by the shared renderer.
		if (value.includes('class="phone-project-name"')) {
			const label = new NodeStub("span");
			label.className = "phone-project-name";
			this.children = [label];
		}
	}
	hidden = false;
	disabled = false;
	selected = false;
	open = false;
	title = "";
	value = "";
	children: NodeStub[] = [];
	parentNode: NodeStub | null = null;
	get nextElementSibling(): NodeStub | null {
		const siblings = this.parentNode?.children;
		return siblings?.[siblings.indexOf(this) + 1] ?? null;
	}
	removeChild = vi.fn((child: NodeStub) => {
		const index = this.children.indexOf(child);
		if (index < 0) throw new Error("Not a child");
		this.children.splice(index, 1);
		child.parentNode = null;
	});
	insertBefore = vi.fn((child: NodeStub, before: NodeStub | null) => {
		if (child === before) return;
		child.parentNode?.removeChild(child);
		const index = before ? this.children.indexOf(before) : this.children.length;
		if (index < 0) throw new Error("Missing anchor");
		this.children.splice(index, 0, child);
		child.parentNode = this;
	});
	dataset: Record<string, string> = {};
	attributes: Record<string, string> = {};
	private styles = new Map<string, string>();
	style = {
		getPropertyValue: (name: string) => this.styles.get(name) ?? "",
		setProperty: (name: string, value: string) => this.styles.set(name, value),
		removeProperty: (name: string) => this.styles.delete(name),
	};
	scrollTop = 0;
	scrollHeight = 400;
	clientHeight = 200;
	isConnected = true;
	setPointerCapture = vi.fn();
	onpointerdown?: (event: typeof pointer) => void;
	onpointermove?: (event: typeof pointer) => void;
	onpointerup?: (event: typeof pointer) => void;
	onpointercancel?: (event: typeof pointer) => void;
	onclick: ((event?: { detail: number }) => unknown) | null = null;
	dispatchScroll() {
		for (const listener of this.listeners.get("scroll") ?? []) listener();
	}
	onclose: (() => unknown) | null = null;
	onchange: (() => unknown) | null = null;
	oninput: (() => unknown) | null = null;
	onkeydown: ((event: { key: string; shiftKey?: boolean; preventDefault(): void }) => unknown) | null = null;
	onsubmit: ((event: { preventDefault(): void; submitter?: NodeStub }) => unknown) | null = null;
	private listeners = new Map<string, Array<() => void>>();
	constructor(readonly tag = "") {}
	addEventListener(name: string, callback: () => void) {
		this.listeners.set(name, [...(this.listeners.get(name) ?? []), callback]);
	}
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
		for (const child of this.children) child.parentNode = null;
		this.children = [];
		this.append(...nodes);
	}
	querySelector(selector: string): NodeStub | null {
		return this.querySelectorAll(selector)[0] ?? null;
	}
	querySelectorAll(selector: string): NodeStub[] {
		return this.children.flatMap((child) => {
			const matches = selector.startsWith(".")
				? child.className.split(" ").includes(selector.slice(1))
				: selector === "[data-entry-id]"
					? child.dataset.entryId !== undefined
					: child.tag === selector;
			return matches ? [child, ...child.querySelectorAll(selector)] : child.querySelectorAll(selector);
		});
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
	showModal = vi.fn(() => {
		this.open = true;
	});
	close = vi.fn(() => {
		this.open = false;
		this.onclose?.();
		for (const listener of this.listeners.get("close") ?? []) listener();
	});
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
const snapshot = (tasks: unknown[], revision = 1, capabilities: Record<string, unknown> = {}) =>
	reply({ kind: "snapshot", ...project, projectName: "Demo", revision, tasks, ...capabilities });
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

function relayPage(
	request: ReturnType<typeof vi.fn>,
	formValues: Record<string, string> = {},
	activityRequest?: (
		path: string,
		payload: { kind: string },
		signal: AbortSignal,
	) => Promise<ReturnType<typeof reply>>,
) {
	const nodes = Object.fromEntries(
		Array.from(mobileHtml.matchAll(/\bid="([^"]+)"/g), ([, id]) => [
			id,
			new NodeStub(id === "new-task-project" ? "select" : ""),
		]),
	) as Record<string, NodeStub>;
	// Keep the harness ready for controls introduced alongside the mobile UI changes.
	for (const id of [
		"toggle-model-settings",
		"new-task-workspace",
		"task-actions",
		"task-actions-dialog",
		"close-task-actions",
	]) {
		nodes[id] ??= new NodeStub();
	}
	for (const id of [
		"mobile-launch-options",
		"mobile-launch-summary",
		"trash-confirm-panel",
		"task-detail",
		"activity",
		"inbox",
		"home-navigation",
	])
		nodes[id].hidden = true;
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
		activeElement: null as NodeStub | null,
		documentElement: new NodeStub("html"),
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
	const activityRequests = vi.fn(async () => reply({ kind: "activity", partial: false, tasks: [] }));
	const transport = {
		request: (path: string, payload: { kind: string }, signal: AbortSignal) =>
			payload.kind === "activity"
				? (activityRequest ?? activityRequests)(path, payload, signal)
				: (
						request as (
							path: string,
							payload: { kind: string },
							signal: AbortSignal,
						) => Promise<ReturnType<typeof reply>>
					)(path, payload, signal),
		close: vi.fn(),
		disconnect: () => {},
		dirty: () => {},
		resumed: () => {},
	};
	const sessionStorage = { getItem: vi.fn(() => null), setItem: vi.fn() };
	runInNewContext(buildMobileJs(), {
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
		activityRequests: activityRequest ?? activityRequests,
		sessionStorage,
	};
}

async function ready(page: ReturnType<typeof relayPage>, screen: "activity" | "project" = "project") {
	await vi.waitFor(() => expect(page.nodes["relay-connection-status"].dataset.state).toBe("connected"));
	if (screen === "project") page.nodes["show-project"].onclick?.();
	else await vi.waitFor(() => expect(page.activityRequests).toHaveBeenCalled());
}
function open(page: ReturnType<typeof relayPage>) {
	const row = page.nodes["conversation-list"].querySelectorAll("button")[0];
	expect(row).toBeDefined();
	row.onclick?.();
	return row;
}

const pointer = { pointerId: 1, button: 0, isPrimary: true, clientX: 0, clientY: 0 };

describe("mobile Activity home", () => {
	const other = { projectId: "project-2", projectToken: "token-2", name: "Other project" };
	const otherTask = { ...running, taskCreatedAt: 20, title: "Other running task" };
	const activity = (tasks: unknown[], partial = false) => reply({ kind: "activity", partial, tasks });
	const row = (
		scope: typeof project,
		task: Pick<typeof saved, "taskId" | "taskCreatedAt" | "title" | "preview"> & {
			columnId: string;
			indicator: string | null;
			state: string;
		},
	) => ({
		projectId: scope.projectId,
		projectToken: scope.projectToken,
		projectName: scope.name,
		taskId: task.taskId,
		taskCreatedAt: task.taskCreatedAt,
		title: task.title,
		columnId: task.columnId,
		indicator: task.indicator,
		state: task.state,
		preview: task.preview,
	});

	it.each(["project", "activity"] as const)(
		"keeps a held, focused %s card bound to its latest task",
		async (screen) => {
			let latest = running;
			const sibling = { ...running, taskId: "sibling", title: "Sibling" };
			let rows = [latest, sibling];
			const request = vi.fn(async (_path: string, payload: { kind: string }) => {
				if (payload.kind === "projects") return reply({ kind: "projects", projects: [project] });
				return snapshot(
					rows.map((task) => ({ ...task })),
					2,
				);
			});
			const refresh = vi.fn(async () => activity(rows.map((task) => row(project, task))));
			const page = relayPage(request, {}, refresh);
			await ready(page, screen);
			const list = page.nodes[screen === "project" ? "conversation-list" : "activity-list"];
			const card = list.querySelectorAll("button")[0];
			const containingRow = list.children[1];
			page.document.activeElement = card;
			card.onpointerdown?.(pointer);
			list.removeChild.mockClear();
			list.insertBefore.mockClear();
			latest = { ...running, sessionInstanceId: "s2", launchId: "new-launch", title: "New name" };
			rows = [sibling, latest];
			page.transport.dirty();
			await page.runTimer(80);
			await vi.waitFor(() => expect(card.textContent).toContain("New name"));
			expect(list.querySelectorAll("button")[1]).toBe(card);
			expect(list.removeChild.mock.calls.some(([child]) => child === containingRow)).toBe(false);
			expect(list.insertBefore.mock.calls.some(([child]) => child === containingRow)).toBe(false);
			expect(card.dataset.holding).toBe("true");
			await page.runTimer(500);
			await vi.waitFor(() => expect(page.nodes["task-actions-dialog"].open).toBe(true));
			expect(page.nodes["actions-task-name"].textContent).toBe("New name");
			page.nodes["stop-task"].onclick?.();
			expect(page.nodes["stop-confirm-title"].textContent).toBe("New name");
			page.nodes["confirm-stop"].onclick?.();
			await vi.waitFor(() =>
				expect(request.mock.calls.find(([, payload]) => payload.kind === "stop")?.[1]).toMatchObject({
					sessionInstanceId: "s2",
					launchId: "new-launch",
				}),
			);
		},
	);

	it.each(["projectToken", "taskCreatedAt"])("retires a held Activity row after %s changes", async (field) => {
		const request = vi.fn(async (_path: string, payload: { kind: string }) =>
			payload.kind === "projects" ? reply({ kind: "projects", projects: [project] }) : snapshot([running]),
		);
		const entry = row(project, running);
		const refresh = vi
			.fn()
			.mockResolvedValueOnce(activity([entry]))
			.mockResolvedValueOnce(activity([{ ...entry, [field]: field === "projectToken" ? "new-token" : 11 }]));
		const page = relayPage(request, {}, refresh);
		await ready(page, "activity");
		const list = page.nodes["activity-list"];
		const card = list.querySelectorAll("button")[0];
		card.onpointerdown?.(pointer);
		page.nodes["refresh-activity"].onclick?.();
		await vi.waitFor(() => expect(list.querySelectorAll("button")[0]).not.toBe(card));
		await page.runTimer(500);
		card.onclick?.();
		expect(page.nodes["task-actions-dialog"].open).toBe(false);
		expect(request.mock.calls.filter(([, payload]) => payload.kind === "snapshot")).toHaveLength(1);
	});

	const pageRow = (id: string) => ({
		taskId: id,
		taskCreatedAt: 10,
		title: id,
		state: "review",
		indicator: null,
		columnId: "review",
	});
	const taskPage = (rows: unknown[], extra: Record<string, unknown> = {}) =>
		reply({
			kind: "taskPage",
			...project,
			projectName: project.name,
			revision: 4,
			page: 0,
			total: rows.length,
			rows,
			...extra,
		});

	it("keeps Activity online after a 413, opens off-page tasks by exact identity, and pages without authorizing commands", async () => {
		const rows = Array.from({ length: 32 }, (_, i) => pageRow(`row-${i}`));
		const request = vi.fn(
			async (_path: string, payload: { kind: string; page?: number; focus?: { taskId: string } }) => {
				if (payload.kind === "projects") return reply({ kind: "projects", projects: [project] });
				if (payload.kind === "snapshot") return reply({ error: "Response too large" }, 413);
				if (payload.kind === "taskPage") {
					if (payload.page === 1) return taskPage([pageRow("last")], { page: 1, total: 33 });
					return taskPage(rows, {
						total: 33,
						...(payload.focus ? { focusedTask: { ...running, title: "Fresh" } } : {}),
					});
				}
				if (payload.kind === "conversation") return conversation([{ id: "1", role: "assistant", text: "Thread" }]);
				return reply({ ok: true });
			},
		);
		const page = relayPage(request, {}, vi.fn().mockResolvedValue(activity([row(project, running)])));
		await ready(page, "activity");
		const { nodes } = page;
		expect(nodes["new-task"].disabled).toBe(true);
		expect(nodes["open-trash"].hidden).toBe(true);
		expect(nodes["task-page-status"].textContent).toContain("1–32 of 33");
		nodes["activity-list"].querySelectorAll("button")[0].onclick?.();
		await vi.waitFor(() => expect(nodes["conversation-messages"].textContent).toContain("Thread"));
		expect(request.mock.calls.filter(([, p]) => p.kind === "taskPage").at(-1)?.[1]).toEqual({
			kind: "taskPage",
			projectId: project.projectId,
			projectToken: project.projectToken,
			page: 0,
			focus: { taskId: running.taskId, taskCreatedAt: running.taskCreatedAt },
		});
		expect(nodes["task-detail-title"].textContent).toBe("Fresh");
		expect(nodes["composer-help"].textContent).toContain("Read-only");
		expect(nodes["task-input-text"].disabled).toBe(true);
		expect(nodes["stop-task"].disabled).toBe(true);
		nodes["stop-task"].onclick?.();
		nodes["start-task"].onclick?.();
		expect(nodes["stop-confirm"].open).toBe(false);
		page.transport.dirty();
		await page.runTimer(80);
		await vi.waitFor(() => expect(request.mock.calls.filter(([, p]) => p.kind === "taskPage")).toHaveLength(3));
		expect(nodes["task-detail"].hidden).toBe(false);
		nodes["close-task"].onclick?.();
		nodes["show-project"].onclick?.();
		await nodes["next-tasks"].onclick?.();
		expect(nodes["task-page-status"].textContent).toContain("33–33 of 33");
		expect(nodes["conversation-list"].querySelectorAll("button")).toHaveLength(1);
		expect(nodes["conversation-list"].textContent).toContain("last");
		await nodes["previous-tasks"].onclick?.();
		expect(nodes["conversation-list"].querySelectorAll("button")).toHaveLength(32);
		expect(request.mock.calls.some(([, payload]) => "operationId" in payload)).toBe(false);
	});

	it("keeps New task read-only on a page and syncs the launch default when a full snapshot returns", async () => {
		const projects = reply({ kind: "projects", projects: [project] });
		const request = vi
			.fn()
			.mockResolvedValueOnce(reply({ ok: true }))
			.mockResolvedValueOnce(projects)
			.mockResolvedValueOnce(snapshot([], 1, { launchAgentId: "pi" }))
			.mockResolvedValueOnce(reply({ error: "Response too large" }, 413))
			.mockResolvedValueOnce(taskPage([pageRow("first")]))
			.mockResolvedValueOnce(projects)
			.mockResolvedValueOnce(snapshot([], 5, { launchAgentId: "codex" }));
		const page = relayPage(request, { title: "Draft", prompt: "Do work" });
		await ready(page);
		const { nodes } = page;
		nodes["new-task"].onclick?.();
		page.transport.dirty();
		await page.runTimer(80);
		await vi.waitFor(() => expect(nodes["create-status"].textContent).toContain("Read-only"));
		await nodes["new-task-form"].onsubmit?.({ preventDefault() {}, submitter: nodes["save-task"] });
		expect(request.mock.calls.some(([, payload]) => payload.kind === "create")).toBe(false);
		await page.runTimer(30000);
		await vi.waitFor(() => expect(nodes["mobile-launch-agent"].children[0].textContent).toBe("Codex"));
		expect(nodes["new-task-dialog"].open).toBe(true);
		expect(nodes["create-status"].textContent).toBe("");
	});

	it("refreshes the requested page when a dirty hint arrives during Next", async () => {
		const next = deferred<ReturnType<typeof reply>>();
		const first = taskPage(
			Array.from({ length: 32 }, (_, i) => pageRow(`first-${i}`)),
			{ total: 33 },
		);
		const last = (id: string) => taskPage([pageRow(id)], { page: 1, total: 33 });
		const request = vi
			.fn()
			.mockResolvedValueOnce(reply({ ok: true }))
			.mockResolvedValueOnce(reply({ kind: "projects", projects: [project] }))
			.mockResolvedValueOnce(reply({ error: "Response too large" }, 413))
			.mockResolvedValueOnce(first)
			.mockResolvedValueOnce(next.promise)
			.mockImplementationOnce((_path, payload) => (payload.page === 1 ? last("refreshed") : first));
		const page = relayPage(request);
		await ready(page);
		const navigation = page.nodes["next-tasks"].onclick?.();
		await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(5));
		page.transport.dirty();
		await page.runTimer(80);
		expect(request).toHaveBeenCalledTimes(5);
		next.resolve(last("next"));
		await navigation;
		await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(6));
		expect(request.mock.calls.slice(3).map(([, payload]) => payload.page)).toEqual([0, 1, 1]);
		await vi.waitFor(() => expect(page.nodes["conversation-list"].textContent).toContain("refreshed"));
		expect(page.nodes["task-page-status"].textContent).toContain("33–33 of 33");
		expect(page.nodes["previous-tasks"].disabled).toBe(false);
	});

	it("opens a project row only after exact focus and retires it on an explicit task change", async () => {
		const request = vi
			.fn()
			.mockResolvedValueOnce(reply({ ok: true }))
			.mockResolvedValueOnce(reply({ kind: "projects", projects: [project] }))
			.mockResolvedValueOnce(reply({ kind: "error", code: "too_large" }))
			.mockResolvedValueOnce(taskPage([pageRow(saved.taskId)]))
			.mockResolvedValueOnce(taskPage([pageRow("different")], { focusedTask: saved }))
			.mockResolvedValueOnce(conversation([{ id: "message", role: "assistant", text: "Exact" }]))
			.mockResolvedValueOnce(reply({ kind: "error", code: "task_changed" }))
			.mockResolvedValueOnce(taskPage([{ ...pageRow(saved.taskId), taskCreatedAt: 20 }]));
		const page = relayPage(request);
		await ready(page);
		open(page);
		await vi.waitFor(() => expect(page.nodes["conversation-messages"].textContent).toContain("Exact"));
		expect(page.nodes["start-task"].disabled).toBe(true);
		page.nodes["start-task"].onclick?.();
		page.transport.dirty();
		await page.runTimer(80);
		await vi.waitFor(() => expect(page.nodes["task-detail"].hidden).toBe(true));
		expect(request.mock.calls[4][1]).toMatchObject({
			kind: "taskPage",
			focus: { taskId: saved.taskId, taskCreatedAt: saved.taskCreatedAt },
		});
		expect(request.mock.calls[6][1]).toEqual(request.mock.calls[4][1]);
		expect(request.mock.calls[7][1]).not.toHaveProperty("focus");
		expect(request.mock.calls.some(([, payload]) => payload.kind === "start")).toBe(false);
	});

	it("fences a queued mutation as soon as the full snapshot is rejected for size", async () => {
		const full = deferred<ReturnType<typeof reply>>();
		const bounded = deferred<ReturnType<typeof reply>>();
		const request = vi
			.fn()
			.mockResolvedValueOnce(reply({ ok: true }))
			.mockResolvedValueOnce(reply({ kind: "projects", projects: [project] }))
			.mockResolvedValueOnce(snapshot([saved]))
			.mockResolvedValueOnce(conversation([]))
			.mockResolvedValueOnce(full.promise)
			.mockResolvedValueOnce(bounded.promise)
			.mockResolvedValueOnce(conversation([]));
		const page = relayPage(request);
		await ready(page);
		open(page);
		await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(4));
		page.transport.dirty();
		await page.runTimer(80);
		await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(5));
		page.nodes["start-task"].onclick?.();
		full.resolve(reply({ error: "Response too large" }, 413));
		await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(6));
		expect(request.mock.calls[5][1].kind).toBe("taskPage");
		expect(page.nodes["start-task"].disabled).toBe(true);
		bounded.resolve(taskPage([pageRow(saved.taskId)], { focusedTask: saved }));
		await vi.waitFor(() => expect(page.nodes["composer-help"].textContent).toContain("Read-only"));
		expect(request.mock.calls.some(([, payload]) => payload.kind === "start")).toBe(false);
	});

	it("recognizes a successful error envelope, but never opens the wrong task from a page", async () => {
		const request = vi
			.fn()
			.mockResolvedValueOnce(reply({ ok: true }))
			.mockResolvedValueOnce(reply({ kind: "projects", projects: [project, other] }))
			.mockResolvedValueOnce(snapshot([saved]))
			.mockResolvedValueOnce(reply({ kind: "error", code: "too_large" }))
			.mockResolvedValueOnce(taskPage([pageRow("another")], { ...other, focusedTask: running }));
		const page = relayPage(request, {}, vi.fn().mockResolvedValue(activity([row(other, otherTask)])));
		await ready(page, "activity");
		page.nodes["activity-list"].querySelectorAll("button")[0].onclick?.();
		await vi.waitFor(() => expect(page.nodes["activity-status"].textContent).toContain("Could not open"));
		expect(request.mock.calls.at(-1)?.[1]).toMatchObject({
			kind: "taskPage",
			projectId: other.projectId,
			projectToken: other.projectToken,
			focus: { taskId: otherTask.taskId, taskCreatedAt: otherTask.taskCreatedAt },
		});
		expect(page.nodes["task-detail"].hidden).toBe(true);
		expect(page.nodes["project-select"].value).toBe(project.projectId);
	});

	it("keeps discovery and switching online after a legacy 409 at bootstrap without guessing oversize", async () => {
		const request = vi.fn(async (_path: string, payload: { kind: string; projectId?: string }) => {
			if (payload.kind === "projects") return reply({ kind: "projects", projects: [project, other] });
			if (payload.kind === "snapshot")
				return payload.projectId === project.projectId
					? reply({ error: "Request rejected" }, 409)
					: snapshot([otherTask], 1, other);
			return reply({ ok: true });
		});
		const refresh = vi.fn().mockResolvedValue(activity([row(other, otherTask)]));
		const page = relayPage(request, {}, refresh);
		await vi.waitFor(() => expect(page.nodes["activity-list"].textContent).toContain(otherTask.title));
		expect(page.nodes["relay-connection-status"].dataset.state).toBe("connected");
		expect(page.nodes["relay-retry"].hidden).toBe(true);
		expect(page.nodes["new-task"].disabled).toBe(true);
		await page.runTimer(30000);
		await vi.waitFor(() => expect(refresh).toHaveBeenCalledTimes(2));
		page.nodes["show-project"].onclick?.();
		expect(page.nodes.inbox.hidden).toBe(false);
		expect(page.nodes["inbox-empty"].textContent).toContain("Could not load project tasks");
		expect(page.nodes["inbox-empty"].textContent).not.toMatch(/large|size/i);
		expect(page.nodes["project-select"].disabled).toBe(false);
		expect(page.timers.some((timer) => !timer.canceled && timer.delay === 1000)).toBe(false);
		page.nodes["project-select"].value = other.projectId;
		await page.nodes["project-select"].onchange?.();
		expect(page.nodes["conversation-list"].textContent).toContain(otherTask.title);
		expect(page.nodes["new-task"].disabled).toBe(false);
		expect(request.mock.calls.map(([, payload]) => payload.kind)).toEqual([
			undefined,
			"projects",
			"snapshot",
			"projects",
			"snapshot",
			"snapshot",
		]);
	});

	it("disables stale project commands after an unclassified rejection but keeps the draft for recovery", async () => {
		const request = vi
			.fn()
			.mockResolvedValueOnce(reply({ ok: true }))
			.mockResolvedValueOnce(reply({ kind: "projects", projects: [project] }))
			.mockResolvedValueOnce(snapshot([running]))
			.mockResolvedValueOnce(conversation([]))
			.mockResolvedValueOnce(reply({ error: "Request rejected" }, 409))
			.mockResolvedValueOnce(reply({ kind: "projects", projects: [project] }))
			.mockResolvedValueOnce(snapshot([running]));
		const page = relayPage(request);
		await ready(page);
		open(page);
		page.nodes["task-input-text"].value = "draft";
		page.nodes["task-input-text"].oninput?.();
		page.transport.dirty();
		await page.runTimer(80);
		await vi.waitFor(() => expect(page.nodes["task-input-text"].disabled).toBe(true));
		expect(page.nodes["task-detail"].hidden).toBe(false);
		expect(page.nodes["relay-connection-status"].dataset.state).toBe("connected");
		expect(page.nodes["stop-task"].disabled).toBe(true);
		await page.nodes["task-input"].onsubmit?.({ preventDefault() {} });
		expect(request.mock.calls.some(([, payload]) => payload.kind === "input")).toBe(false);
		await page.runTimer(30000);
		await vi.waitFor(() => expect(page.nodes["task-input-text"].disabled).toBe(false));
		expect(page.nodes["task-input-text"].value).toBe("draft");
	});

	it.each([400, 200])("keeps a legacy desktop usable after a %i unsupported task-page response", async (status) => {
		const request = vi
			.fn()
			.mockResolvedValueOnce(reply({ ok: true }))
			.mockResolvedValueOnce(reply({ kind: "projects", projects: [project, other] }))
			.mockResolvedValueOnce(reply({ error: "Response too large" }, 413))
			.mockResolvedValueOnce(
				status === 400
					? reply({ error: "Request rejected" }, 400)
					: reply({ kind: "error", code: "not_supported" }),
			)
			.mockResolvedValueOnce(snapshot([otherTask], 1, other));
		const page = relayPage(request);
		await ready(page);
		expect(page.nodes["inbox-empty"].textContent).toContain("Project too large");
		expect(page.nodes["project-select"].disabled).toBe(false);
		page.nodes["project-select"].value = other.projectId;
		await page.nodes["project-select"].onchange?.();
		expect(page.nodes["conversation-list"].textContent).toContain(otherTask.title);
		expect(page.nodes["new-task"].disabled).toBe(false);
		expect(request.mock.calls.map(([, p]) => p.kind)).toEqual([
			undefined,
			"projects",
			"snapshot",
			"taskPage",
			"snapshot",
		]);
	});

	it.each([reply({ error: "Request rejected" }, 409), reply({ kind: "error", code: "project_changed" })])(
		"never interprets a generic conflict or project change as proof of oversize",
		async (failure) => {
			const request = vi
				.fn()
				.mockResolvedValueOnce(reply({ ok: true }))
				.mockResolvedValueOnce(reply({ kind: "projects", projects: [project] }))
				.mockResolvedValueOnce(snapshot([saved]))
				.mockResolvedValueOnce(failure);
			const page = relayPage(request, {}, vi.fn().mockResolvedValue(activity([row(project, running)])));
			await ready(page, "activity");
			page.nodes["activity-list"].querySelectorAll("button")[0].onclick?.();
			await vi.waitFor(() => expect(page.nodes["activity-status"].textContent).toContain("Could not open"));
			expect(request.mock.calls.some(([, p]) => p.kind === "taskPage")).toBe(false);
		},
	);

	it.each(["mutation", "refresh"])("never retries Create or issues Start after oversized %s", async (failure) => {
		const tooLarge = reply({ error: "Response too large" }, 413);
		let created = saved;
		const request = vi
			.fn()
			.mockResolvedValueOnce(reply({ ok: true }))
			.mockResolvedValueOnce(reply({ kind: "projects", projects: [project] }))
			.mockResolvedValueOnce(snapshot([], 3))
			.mockImplementationOnce((_path, payload) => {
				created = { ...saved, taskId: payload.taskId, taskCreatedAt: payload.taskCreatedAt };
				return failure === "mutation" ? tooLarge : receipt(payload);
			})
			.mockResolvedValueOnce(tooLarge)
			.mockImplementationOnce(() =>
				taskPage([{ ...pageRow(created.taskId), taskCreatedAt: created.taskCreatedAt }]),
			);
		const page = relayPage(request, { title: "User", prompt: "Save" });
		await ready(page);
		await page.nodes["new-task-form"].onsubmit?.({ preventDefault() {}, submitter: page.nodes["create-task"] });
		const calls = request.mock.calls.map(([, payload]) => payload.kind);
		expect(calls).toEqual([
			undefined,
			"projects",
			"snapshot",
			"create",
			...(failure === "refresh" ? ["snapshot", "taskPage"] : []),
		]);
		expect(page.nodes["relay-operation-status"].textContent).toContain(
			failure === "refresh" ? "Start was not sent" : "unknown",
		);
	});

	it("keeps project and workspace metadata in one row with full accessible labels", async () => {
		const branch = `feature/${"long-".repeat(28)}<img src=x>`;
		const longProject = { ...other, name: `${other.name} ${"long-".repeat(20)}<b>name</b>` };
		const request = vi
			.fn()
			.mockResolvedValueOnce(reply({ ok: true }))
			.mockResolvedValueOnce(reply({ kind: "projects", projects: [project] }))
			.mockResolvedValueOnce(
				snapshot([
					{ ...saved, baseRef: "release/next", taskColor: "#6EDBBF" },
					{ ...saved, taskId: "legacy" },
					{ ...saved, taskId: "invalid-color", taskColor: "#6EDBBF;background:red" },
					{ ...saved, taskId: "shared-branch", branch, shared: true },
				]),
			)
			.mockResolvedValueOnce(conversation([]));
		const activityRequest = vi
			.fn()
			.mockResolvedValue(
				activity([
					{ ...row(longProject, otherTask), branch, baseRef: "ignored", shared: true, taskColor: "#B3A5FF" },
				]),
			);
		const page = relayPage(request, {}, activityRequest);
		await ready(page, "activity");
		const activityList = page.nodes["activity-list"];
		await vi.waitFor(() => expect(activityList.querySelectorAll("button")).toHaveLength(1));
		const button = activityList.querySelectorAll("button")[0];
		expect(button.style.getPropertyValue("--phone-task-tint")).toBe("#B3A5FF");
		const meta = button.querySelector(".phone-task-meta");
		const badge = meta?.querySelector(".phone-project-badge");
		expect(badge?.querySelector(".phone-project-name")?.textContent).toBe(longProject.name);
		expect(badge?.className).toContain("phone-project-badge--compact");
		expect(badge?.innerHTML).toContain(mobileProjectIcon);
		expect(badge?.innerHTML).toContain('class="sr-only">Project: ');
		expect(badge?.innerHTML).not.toContain(longProject.name);
		const branchIndicator = meta?.querySelector(".phone-task-branch");
		expect(branchIndicator?.innerHTML).toMatch(/^<svg aria-hidden="true"/);
		expect(branchIndicator?.textContent).toBe(branch);
		expect(branchIndicator?.innerHTML).not.toContain(branch);
		expect(meta?.querySelector(".phone-task-shared")?.textContent).toBe("Shared");
		expect(meta?.children.map((child) => child.className)).toEqual([
			"phone-project-badge phone-project-badge--compact",
			"phone-task-workspace",
		]);
		expect(meta?.querySelector(".phone-task-workspace")?.children.map((child) => child.className)).toEqual([
			"phone-task-branch",
			"phone-task-shared",
		]);
		expect(button.attributes["aria-label"]).toBe(
			`${longProject.name}, ${otherTask.title}, Running, ${branch}, Shared`,
		);

		page.nodes["show-project"].onclick?.();
		const [projectRow, olderRow, malformedRow, sharedBranchRow] =
			page.nodes["conversation-list"].querySelectorAll("button");
		expect(projectRow.style.getPropertyValue("--phone-task-tint")).toBe("#6EDBBF");
		for (const untinted of [olderRow, malformedRow])
			expect(untinted.style.getPropertyValue("--phone-task-tint")).toBe("");
		expect(projectRow.querySelector(".phone-task-meta")?.querySelector(".phone-task-branch-label")?.textContent).toBe(
			"from release/next",
		);
		expect(projectRow.attributes["aria-label"]).toBe(`${saved.title}, Not started, from release/next`);
		expect(olderRow.querySelector(".phone-task-meta")?.children).toHaveLength(0);
		expect(olderRow.attributes["aria-label"]).toBe(`${saved.title}, Not started`);
		const sharedMeta = sharedBranchRow.querySelector(".phone-task-meta");
		expect(sharedMeta?.children.map((child) => child.className)).toEqual(["phone-task-workspace"]);
		expect(sharedMeta?.querySelector(".phone-task-workspace")?.children.map((child) => child.className)).toEqual([
			"phone-task-branch",
			"phone-task-shared",
		]);
		expect(sharedBranchRow.attributes["aria-label"]).toBe(`${saved.title}, Not started, ${branch}, Shared`);
		projectRow.onclick?.();
		expect(page.nodes["actions-task-workspace"].textContent).toBe("from release/next");
		expect(page.nodes["actions-task-reference"].style.getPropertyValue("--phone-task-tint")).toBe("#6EDBBF");
		page.nodes["close-task"].onclick?.();
		olderRow.onclick?.();
		expect(page.nodes["actions-task-reference"].style.getPropertyValue("--phone-task-tint")).toBe("");
	});

	it("uses desktop status glyphs and precise accessible names without any visible status or preview text", async () => {
		const statuses = [
			[null, "not_started", "Not started", "M10.1 2.182"],
			["idle", "idle", "Idle", '<line x1="10"'],
			["running", "running", "Running", "M21 12a9 9"],
			["approval_required", "needs_input", "Waiting for approval", "M9.09 9a3 3"],
			["needs_input", "needs_input", "Waiting for input", "M9.09 9a3 3"],
			["error", "failed", "Failed", "m15 9-6 6"],
			["interaction_unknown", "failed", "Response outcome unknown", "m15 9-6 6"],
			["completed", "review", "Completed", 'r="3"'],
			["review_ready", "review", "Ready for review", 'r="3"'],
			["stalled", "review", "Stalled", 'r="3"'],
			["response_pending", "idle", "Response sent", '<line x1="10"'],
			["unconfirmed", "idle", "Not confirmed running", '<line x1="10"'],
			["interrupted", "idle", "Interrupted", '<line x1="10"'],
		] as const;
		const tasks = statuses.map(([indicator], i) => ({
			...saved,
			taskId: `task-${i}`,
			indicator,
			title: `Task ${i}`,
		}));
		const request = vi
			.fn()
			.mockResolvedValueOnce(reply({ ok: true }))
			.mockResolvedValueOnce(reply({ kind: "projects", projects: [project] }))
			.mockResolvedValueOnce(snapshot(tasks));
		const activityRequest = vi.fn().mockResolvedValue(activity(tasks.map((task) => row(other, task))));
		const page = relayPage(request, {}, activityRequest);
		await ready(page, "activity");
		await vi.waitFor(() => expect(page.nodes["activity-list"].querySelectorAll("button")).toHaveLength(tasks.length));
		page.nodes["show-project"].onclick?.();
		for (const [listId, projectName] of [
			["activity-list", other.name],
			["conversation-list", ""],
		]) {
			const rows = page.nodes[listId].querySelectorAll("button");
			expect(rows).toHaveLength(tasks.length);
			for (const [i, [, visual, label, path]] of statuses.entries()) {
				const title = tasks[i].title;
				const button = rows[i];
				const titleRow = button.querySelector(".phone-task-title-row");
				const status = titleRow?.querySelector(".phone-task-status");
				expect(titleRow?.querySelector(".phone-task-title")?.textContent).toBe(title);
				expect(button.className).toContain("phone-task-card--list");
				expect(button.textContent).toBe(title + projectName);
				expect(button.attributes["aria-label"]).toBe([projectName, title, label].filter(Boolean).join(", "));
				expect(status?.dataset.taskStatus).toBe(visual);
				expect(status?.attributes["aria-hidden"]).toBe("true");
				expect(status?.innerHTML).toMatch(/^<svg width="14" height="14"/);
				expect(status?.innerHTML).toContain(path);
				expect(button.querySelector(".phone-task-mark")).toBeNull();
			}
		}
	});

	it("shows the noninteractive FileDiff below task status only for an explicit uncommitted flag", async () => {
		const flags = [true, false, undefined, "true", 1, null];
		const tasks = flags.map((flag, i) => ({
			...running,
			taskId: `git-task-${i}`,
			title: `Git task ${i}`,
			...(flag === undefined ? {} : { hasUncommittedChanges: flag }),
		}));
		const request = vi
			.fn()
			.mockResolvedValueOnce(reply({ ok: true }))
			.mockResolvedValueOnce(reply({ kind: "projects", projects: [project] }))
			.mockResolvedValueOnce(snapshot(tasks));
		const activityRequest = vi
			.fn()
			.mockResolvedValue(
				activity(tasks.map((task) => ({ ...row(other, task), hasUncommittedChanges: task.hasUncommittedChanges }))),
			);
		const page = relayPage(request, {}, activityRequest);
		await ready(page, "activity");
		await vi.waitFor(() => expect(page.nodes["activity-list"].querySelectorAll("button")).toHaveLength(tasks.length));
		page.nodes["show-project"].onclick?.();

		for (const listId of ["activity-list", "conversation-list"]) {
			const rows = page.nodes[listId].querySelectorAll("button");
			expect(rows).toHaveLength(tasks.length);
			for (const [i, button] of rows.entries()) {
				const icons = button.querySelector(".phone-task-title-row")?.querySelector(".phone-task-title-icons");
				const marker = icons?.querySelector(".phone-task-uncommitted");
				const status = icons?.querySelector(".phone-task-status");
				const label = button.attributes["aria-label"];
				expect(status?.dataset.taskStatus).toBe("running");
				if (flags[i] === true) {
					expect(icons?.children).toEqual([status, marker]);
					expect(marker?.innerHTML).toMatch(/^<svg width="14" height="14".*M9 10h6.*M12 13V7.*M9 17h6/);
					expect(marker?.attributes["aria-hidden"]).toBe("true");
					expect(marker?.attributes.tabindex).toBeUndefined();
					expect(label).toContain("Running, Uncommitted changes");
				} else {
					expect(icons?.children).toEqual([status]);
					expect(marker).toBeNull();
					expect(label).not.toContain("Uncommitted changes");
				}
				expect(button.textContent).not.toContain("Uncommitted changes");
			}
		}
	});

	it.each(["activity", "project"] as const)(
		"opens actions without entering chat or executing on hold in %s",
		async (screen) => {
			const request = vi.fn(async (_path: string, payload: { kind: string }) => {
				if (!payload.kind) return reply({ ok: true });
				if (payload.kind === "projects") return reply({ kind: "projects", projects: [project] });
				return snapshot([{ ...running, pinned: true }], 1, { trashEnabled: true });
			});
			const page = relayPage(
				request,
				{},
				vi.fn().mockResolvedValue(activity([{ ...row(project, running), pinned: true }])),
			);
			await ready(page, screen);
			const list = page.nodes[screen === "activity" ? "activity-list" : "conversation-list"];
			const view = page.nodes[screen === "activity" ? "activity" : "inbox"];
			const card = list.querySelectorAll("button")[0];
			expect(card.attributes["aria-label"]).toContain("Pinned");
			expect(card.querySelector(".phone-task-pin")).not.toBeNull();
			for (const cancel of [
				() => card.onpointermove?.({ ...pointer, clientX: 8, clientY: 5 }),
				() => card.onpointercancel?.(pointer),
				() => view.dispatchScroll(),
			]) {
				card.onpointerdown?.(pointer);
				cancel();
				card.onclick?.({ detail: 1 });
				expect(page.timers.some((timer) => timer.delay === 500 && !timer.canceled)).toBe(false);
			}
			card.onpointerdown?.(pointer);
			card.onpointermove?.({ ...pointer, clientX: 9 });
			expect(page.nodes["task-actions-dialog"].open).toBe(false);
			await page.runTimer(500);
			card.onpointerup?.(pointer);
			card.onclick?.({ detail: 1 });
			await vi.waitFor(() => expect(page.nodes["task-actions-dialog"].open).toBe(true));
			expect(view.hidden).toBe(false);
			expect(page.nodes["task-detail"].hidden).toBe(true);
			page.nodes["stop-task"].onclick?.();
			expect(page.nodes["stop-confirm"].open).toBe(true);
			page.nodes["cancel-stop"].onclick?.();
			await Promise.resolve();
			list.querySelectorAll("button")[0].onkeydown?.({ key: "F10", shiftKey: true, preventDefault: vi.fn() });
			await vi.waitFor(() => expect(page.nodes["task-actions-dialog"].open).toBe(true));
			page.nodes["trash-task"].onclick?.();
			expect(page.nodes["trash-dialog"].open).toBe(true);
			page.nodes["cancel-trash-action"].onclick?.();
			await Promise.resolve();
			expect(
				request.mock.calls.every(([, payload]) => !payload.kind || ["projects", "snapshot"].includes(payload.kind)),
			).toBe(true);
		},
	);

	it("keeps disabled commands gated and a short press opens chat after dismissing list actions", async () => {
		const request = vi.fn(async (_path: string, payload: { kind: string }) => {
			if (!payload.kind) return reply({ ok: true });
			if (payload.kind === "projects") return reply({ kind: "projects", projects: [project] });
			if (payload.kind === "conversation") return conversation([]);
			return snapshot([saved]);
		});
		const page = relayPage(request);
		await ready(page);
		const card = page.nodes["conversation-list"].querySelectorAll("button")[0];
		card.onkeydown?.({ key: "F10", shiftKey: true, preventDefault: vi.fn() });
		expect(page.nodes["task-actions-dialog"].open).toBe(true);
		expect(page.nodes["stop-task"].hidden).toBe(true);
		expect(page.nodes["trash-task"].hidden).toBe(true);
		page.nodes["close-task-actions"].onclick?.();
		await Promise.resolve();
		card.onpointerdown?.(pointer);
		card.onpointerup?.(pointer);
		card.onclick?.({ detail: 1 });
		expect(page.nodes["task-detail"].hidden).toBe(false);
		expect(page.timers.some((timer) => timer.delay === 500 && !timer.canceled)).toBe(false);
	});

	it("defaults to grouped cross-project activity and opens the exact project incarnation despite overlapping task IDs", async () => {
		const request = vi.fn(async (_path: string, payload: { kind: string; projectId?: string }) => {
			if (!payload.kind) return reply({ ok: true });
			if (payload.kind === "projects") return reply({ kind: "projects", projects: [project, other] });
			if (payload.kind === "snapshot")
				return payload.projectId === other.projectId
					? reply({
							kind: "snapshot",
							...other,
							projectName: other.name,
							tasks: [otherTask],
							revision: 3,
							trashEnabled: true,
						})
					: snapshot([saved]);
			if (payload.kind === "conversation") return conversation([], { ...other });
			throw Error(`Unexpected request: ${payload.kind}`);
		});
		const activityRequest = vi.fn().mockResolvedValue(activity([row(other, otherTask), row(project, saved)]));
		const page = relayPage(request, {}, activityRequest);
		await ready(page, "activity");
		await vi.waitFor(() => expect(page.nodes["activity-list"].querySelectorAll("button")).toHaveLength(2));
		expect(page.nodes.inbox.hidden).toBe(true);
		expect(page.nodes["activity-list"].textContent).toContain("In progress");
		expect(page.nodes["activity-list"].textContent).toContain("Review");
		expect(page.nodes["activity-list"].textContent).toContain("Other project");
		const button = page.nodes["activity-list"].querySelectorAll("button")[0];
		button.onclick?.();
		await vi.waitFor(() => expect(page.nodes["task-detail"].hidden).toBe(false));
		expect(page.nodes["task-detail-title"].textContent).toBe(otherTask.title);
		expect(page.nodes["task-detail-project"].title).toBe(other.name);
		expect(page.nodes["task-detail-state"].textContent).toBe("Running");
		expect(page.nodes["actions-project"].title).toBe(other.name);
		page.nodes["trash-task"].onclick?.();
		expect(page.nodes["trash-confirm-panel"].hidden).toBe(false);
		expect(page.nodes["trash-project-badge"].title).toBe(other.name);
		expect(page.nodes["trash-project-badge"].style.getPropertyValue("--phone-project-color")).toBe(
			resolveTaskCardColor(other.projectId),
		);
		page.nodes["cancel-trash-action"].onclick?.();
		expect(request.mock.calls.filter(([, payload]) => payload.kind === "snapshot").at(-1)?.[1]).toMatchObject({
			kind: "snapshot",
			projectId: other.projectId,
			projectToken: other.projectToken,
		});
		page.nodes["task-input-text"].value = "Keep this draft";
		page.nodes["task-input-text"].oninput?.();
		page.nodes["close-task"].onclick?.();
		expect(page.nodes.activity.hidden).toBe(false);
		expect(button.focus).toHaveBeenCalled();
		page.nodes["show-project"].onclick?.();
		expect(page.nodes.inbox.hidden).toBe(false);
		expect(page.nodes["open-trash"]).toBeDefined();
		page.history.back();
		expect(page.nodes.activity.hidden).toBe(false);
		page.nodes["activity-list"].querySelectorAll("button")[0].onclick?.();
		await vi.waitFor(() => expect(page.nodes["task-input-text"].value).toBe("Keep this draft"));
	});

	it.each(["completed", "completed_with_warning", "failed"])(
		"reconciles a %s send after switching via Activity and returning to a new launch via Project",
		async (status) => {
			let task = running;
			type Payload = { kind: string; projectId: string; operationId: string };
			const request = vi.fn(async (_path: string, payload: Payload) => {
				const scope = payload.projectId === other.projectId ? other : project;
				if (payload.kind === "projects") return reply({ kind: "projects", projects: [project, other] });
				if (payload.kind === "snapshot") return snapshot([scope === other ? running : task], 1, scope);
				if (payload.kind === "conversation") return conversation([], scope);
				if (payload.kind === "input") return receipt(payload, "unknown");
				if (payload.kind === "operation")
					return reply({ kind: "operation", ...scope, operation: { operationId: payload.operationId, status } });
				return reply({ ok: true });
			});
			const activityRequest = vi.fn().mockResolvedValue(activity([row(other, running)]));
			const page = relayPage(request, {}, activityRequest);
			await ready(page);
			open(page);
			const input = page.nodes["task-input-text"];
			input.value = "Uncertain message";
			input.oninput?.();
			await page.nodes["task-input"].onsubmit?.({ preventDefault() {} });
			const sent = request.mock.calls.find(([, payload]) => payload.kind === "input")?.[1];
			page.nodes["close-task"].onclick?.();
			page.nodes["show-activity"].onclick?.();
			await vi.waitFor(() => expect(page.nodes["activity-list"].querySelectorAll("button")).toHaveLength(1));
			page.nodes["activity-list"].querySelectorAll("button")[0].onclick?.();
			await vi.waitFor(() => expect(page.nodes["task-detail"].hidden).toBe(false));
			expect(input.value).toBe("");
			expect(input.disabled).toBe(false);
			page.nodes["close-task"].onclick?.();
			page.nodes["show-project"].onclick?.();
			task = { ...running, launchId: "replacement" };
			page.nodes["project-select"].value = project.projectId;
			await page.nodes["project-select"].onchange?.();
			open(page);
			const checks = request.mock.calls.filter(([, payload]) => payload.kind === "operation");
			expect(checks).toHaveLength(1);
			expect(checks[0][1]).toEqual({
				kind: "operation",
				projectId: project.projectId,
				projectToken: project.projectToken,
				operationId: sent?.operationId,
			});
			expect(input.value).toBe("");
			expect(input.disabled).toBe(status === "failed");
			expect(page.nodes["review-draft"].hidden).toBe(status !== "failed");
			if (status === "failed") {
				page.nodes["review-draft"].onclick?.();
				expect(input.value).toBe("Uncertain message");
			}
			expect(request.mock.calls.filter(([, payload]) => payload.kind === "input")).toHaveLength(1);
		},
	);

	it("does not open a row absent from the exact snapshot or with an unavailable project token", async () => {
		const request = vi.fn(async (_path: string, payload: { kind: string }) => {
			if (payload.kind === "projects") return reply({ kind: "projects", projects: [project] });
			if (payload.kind === "snapshot") return snapshot([{ ...saved, taskCreatedAt: 30 }]);
			return reply({ ok: true });
		});
		const activityRequest = vi.fn().mockResolvedValue(activity([row(project, saved)]));
		const page = relayPage(request, {}, activityRequest);
		await ready(page, "activity");
		await vi.waitFor(() => expect(page.nodes["activity-list"].querySelectorAll("button")).toHaveLength(1));
		const button = page.nodes["activity-list"].querySelectorAll("button")[0];
		button.onclick?.();
		await vi.waitFor(() => expect(page.nodes["activity-status"].textContent).toContain("Task changed"));
		expect(page.nodes["task-detail"].hidden).toBe(true);
		activityRequest.mockResolvedValue(activity([row({ ...project, projectToken: "obsolete" }, saved)]));
		page.nodes["refresh-activity"].onclick?.();
		await vi.waitFor(() => expect(activityRequest).toHaveBeenCalledTimes(2));
		await vi.waitFor(() => expect(page.nodes["activity-status"].textContent).toBe(""));
		page.nodes["activity-list"].querySelectorAll("button")[0].onclick?.();
		expect(page.nodes["activity-status"].textContent).toContain("Project changed");
		expect(page.nodes["task-detail"].hidden).toBe(true);
	});

	it("permits a row to transition columns or refresh while its exact snapshot is pending", async () => {
		const pending = deferred<ReturnType<typeof reply>>();
		let snapshots = 0;
		const request = vi.fn(async (_path: string, payload: { kind: string }) => {
			if (payload.kind === "projects") return reply({ kind: "projects", projects: [project] });
			if (payload.kind === "snapshot") return ++snapshots === 1 ? snapshot([saved]) : pending.promise;
			if (payload.kind === "conversation") return conversation([]);
			return reply({ ok: true });
		});
		const activityRequest = vi.fn().mockResolvedValue(activity([row(project, saved)]));
		const page = relayPage(request, {}, activityRequest);
		await ready(page, "activity");
		await vi.waitFor(() => expect(page.nodes["activity-list"].querySelectorAll("button")).toHaveLength(1));
		page.nodes["activity-list"].querySelectorAll("button")[0].onclick?.();
		await vi.waitFor(() => expect(snapshots).toBe(2));
		page.nodes["refresh-activity"].onclick?.();
		pending.resolve(snapshot([{ ...saved, columnId: "in_progress" }]));
		await vi.waitFor(() => expect(page.nodes["task-detail"].hidden).toBe(false));
		expect(page.nodes["task-detail-title"].textContent).toBe(saved.title);
	});

	it("coalesces dirty hints after the leading snapshot settles into one more snapshot and Activity read", async () => {
		let task = saved;
		const request = vi.fn(async (_path: string, payload: { kind: string }) => {
			if (payload.kind === "projects") return reply({ kind: "projects", projects: [project] });
			if (payload.kind === "snapshot") return snapshot([task]);
			return reply({ ok: true });
		});
		const activityRequest = vi.fn(async () => activity([row(project, task)]));
		const page = relayPage(request, {}, activityRequest);
		await ready(page, "activity");
		const timers = (delay: number) => page.timers.filter((timer) => !timer.canceled && timer.delay === delay);
		page.transport.dirty();
		await page.runTimer(80);
		await vi.waitFor(() => expect(activityRequest).toHaveBeenCalledTimes(2));
		expect(timers(2500)).toHaveLength(1);
		task = { ...saved, title: "Changed during the trailing delay" };
		for (let i = 0; i < 10; i++) page.transport.dirty();
		expect(timers(80)).toHaveLength(0);
		await page.runTimer(2500);
		expect(timers(80)).toHaveLength(1);
		page.transport.dirty(); // Covered by the queued read, not a third cycle.
		await page.runTimer(80);
		await vi.waitFor(() => expect(page.nodes["activity-list"].textContent).toContain(task.title));
		expect(page.nodes["conversation-list"].textContent).toContain(task.title);
		await page.runTimer(2500);
		expect(timers(80)).toHaveLength(0);
		expect(request.mock.calls.filter(([, payload]) => payload.kind === "snapshot")).toHaveLength(3);
		expect(request.mock.calls.filter(([, payload]) => payload.kind === "projects")).toHaveLength(1);
		expect(activityRequest).toHaveBeenCalledTimes(3);
	});

	it("coalesces repeated Activity refreshes to one trailing read", async () => {
		const pending = deferred<ReturnType<typeof reply>>();
		const request = vi.fn(async (_path: string, payload: { kind: string }) => {
			if (payload.kind === "projects") return reply({ kind: "projects", projects: [project] });
			if (payload.kind === "snapshot") return snapshot([saved]);
			return reply({ ok: true });
		});
		const activityRequest = vi
			.fn()
			.mockImplementationOnce(() => pending.promise)
			.mockResolvedValue(activity([row(project, saved)]));
		const page = relayPage(request, {}, activityRequest);
		await ready(page, "activity");
		for (let i = 0; i < 4; i++) page.nodes["refresh-activity"].onclick?.();
		expect(activityRequest).toHaveBeenCalledTimes(1);
		pending.resolve(activity([], true));
		await vi.waitFor(() => expect(activityRequest).toHaveBeenCalledTimes(2));
		await vi.waitFor(() => expect(page.nodes["activity-list"].textContent).toContain(saved.title));
		expect(activityRequest.mock.calls[0]?.[1]).toEqual({ kind: "activity" });
		expect(activityRequest.mock.calls[1]?.[1]).toEqual({ kind: "activity" });
	});

	it("labels partial and transient unavailable reads, but falls back only on explicit old-runtime rejection", async () => {
		const request = vi.fn(async (_path: string, payload: { kind: string }) => {
			if (payload.kind === "projects") return reply({ kind: "projects", projects: [project] });
			if (payload.kind === "snapshot") return snapshot([saved]);
			return reply({ ok: true });
		});
		const activityRequest = vi
			.fn()
			.mockResolvedValueOnce(activity([], true))
			.mockResolvedValueOnce(reply({ kind: "error", code: "unavailable" }, 503))
			.mockResolvedValueOnce(activity([row(project, saved)]))
			.mockResolvedValueOnce(reply({ kind: "error", code: "not_supported" }, 400));
		const page = relayPage(request, {}, activityRequest);
		await ready(page, "activity");
		await vi.waitFor(() => expect(page.nodes["activity-status"].textContent).toContain("Partial activity"));
		expect(page.nodes["activity-empty"].textContent).toBe("");
		page.nodes["refresh-activity"].onclick?.();
		await vi.waitFor(() => expect(page.nodes["activity-status"].textContent).toContain("Activity unavailable"));
		expect(page.nodes.inbox.hidden).toBe(true);
		page.nodes["refresh-activity"].onclick?.();
		await vi.waitFor(() => expect(page.nodes["activity-list"].textContent).toContain(saved.title));
		page.nodes["refresh-activity"].onclick?.();
		await vi.waitFor(() => expect(page.nodes.inbox.hidden).toBe(false));
		expect(page.nodes["relay-operation-status"].textContent).toContain("does not support Activity");
	});
});

describe("mobile companion phone UI", () => {
	it("ships only the hosted relay phone UI, with a compile-time relay origin binding", () => {
		expect(mobileHtml).toContain('class="relay-shell"');
		expect(mobileHtml).not.toContain('class="serve-shell"');
		expect(mobileHtml).not.toContain('id="board"');
		const homeToolbar = mobileHtml.match(/<header id="inbox-header"[^>]*>(.*?)<\/header>/su)?.[1] ?? "";
		expect(homeToolbar).toMatch(/id="home-navigation".*id="refresh-activity".*id="project-select".*id="new-task"/s);
		expect(homeToolbar).toMatch(/<button id="new-task"[^>]*>New task<\/button>/);
		expect(mobileHtml.indexOf('id="create-task"')).toBeLessThan(mobileHtml.indexOf('id="save-task"'));
		expect(mobileHtml.indexOf('id="thread-scroller"')).toBeLessThan(mobileHtml.indexOf('id="working-indicator"'));
		expect(mobileHtml.indexOf('id="working-indicator"')).toBeLessThan(mobileHtml.indexOf('id="composer-help"'));
		expect(mobileHtml.indexOf('id="composer-help"')).toBeLessThan(mobileHtml.indexOf('id="task-input"'));
		expect(mobileCss).not.toContain("data-companion-mode");
		expect(buildMobileJs()).toContain("createPhoneTransport(RELAY_ORIGIN");
		expect(buildMobileJs()).not.toContain("fetch(path");
		expect(buildMobileJs()).not.toContain("'/tasks'");
	});

	it("matches home toolbar surfaces without shrinking the native project picker hit area", () => {
		expect(mobileHtml).toMatch(/<label class="project-picker"[^>]*>.*?<select id="project-select"/s);
		expect(mobileCss).toContain("--phone-control-target:44px; --phone-toolbar-paint:36px;");
		expect(mobileCss).toMatch(/#home-navigation::before\s*\{[^}]*inset:var\(--phone-toolbar-inset\) 0/);
		expect(mobileCss).toMatch(/#new-task\s*\{[^}]*border-block:var\(--phone-toolbar-inset\)/);
		expect(mobileCss).toMatch(
			/\.project-picker::before\s*\{[^}]*inset:var\(--phone-toolbar-inset\) 0[^}]*pointer-events:none/,
		);
		expect(mobileCss).toMatch(/#project-select\s*\{[^}]*height:var\(--phone-control-target\)/);
		expect(mobileCss).toMatch(/\.project-picker select\s*\{[^}]*background:transparent[^}]*text-overflow:ellipsis/);
	});

	it("shares field surfaces and value colors without shrinking phone input targets", () => {
		expect(mobileCss).toMatch(/:root\s*\{[^}]*--qd-field-height:54px; --qd-field-radius:12px; --qd-field-size:16px;/);
		expect(mobileCss).toContain("--phone-field-fill:var(--qd-field-fill)");
		expect(mobileCss).toContain("--qd-field-value:var(--color-text-context)");
		expect(mobileCss).toContain("--phone-field-text:var(--qd-field-value)");
		expect(mobileCss).toMatch(/\.project-picker::before\s*\{[^}]*background:var\(--phone-field-fill\)/);
		expect(mobileCss).toMatch(/\.phone-setting-rows\s*\{[^}]*background:var\(--phone-field-fill\)/);
	});

	it("constrains all task grids to the available width and hides screen-reader text in the Trash dialog", () => {
		expect(mobileHtml.match(/class="phone-task-list"/g)).toHaveLength(3);
		expect(mobileCss).toMatch(/(?:^|\n)\.phone-task-list\s*\{[^}]*grid-template-columns:minmax\(0,1fr\)/);
		expect(mobileCss).toMatch(/(?:^|\n)\.phone-task-list > li\s*\{\s*min-width:0\s*\}/);
		expect(mobileCss).toMatch(/(?:^|\n)\.sr-only\s*\{[^}]*clip:rect\(0,0,0,0\)/);
	});

	it("centers a title and optional nonwrapping metadata on fixed-height list cards", () => {
		expect(mobileCss).toMatch(/\.phone-task-card\s*\{[^}]*display:flex; align-items:center/);
		expect(mobileCss).toContain(".phone-task-card--list { height:var(--qd-card-height) }");
		expect(mobileCss).toMatch(/\.phone-task-card--list \.phone-task-content\s*\{[^}]*row-gap:4px/);
		expect(mobileCss).toMatch(/\.phone-task-card--list \.phone-task-title\s*\{[^}]*-webkit-line-clamp:2/);
		expect(mobileCss).toMatch(/\.phone-task-meta\s*\{[^}]*flex-wrap:nowrap[^}]*white-space:nowrap/);
		expect(mobileCss).toContain(".phone-task-meta:empty { display:none }");
		expect(mobileCss).toMatch(/\.phone-task-branch-label\s*\{[^}]*text-overflow:ellipsis/);
		expect(mobileCss).toContain(".phone-task-branch svg, .phone-task-shared { flex:none }");
		expect(mobileCss).toMatch(/\.phone-task-meta\s*\{[^}]*gap:var\(--qd-card-gap\)/);
		expect(mobileCss).toMatch(/\.conversation-section-heading\s*\{[^}]*color:var\(--color-muted-label\)/);
		expect(mobileCss).toMatch(/#inbox-empty:not\(:empty\)\s*\{[^}]*color:var\(--color-readable-gray\)/);
		expect(mobileCss).toContain(
			".phone-task-meta:has(.phone-project-badge) .phone-task-workspace { display:contents }",
		);
		expect(mobileCss).toContain(
			".phone-task-meta:has(.phone-project-badge) .phone-task-branch { flex:1 1 0; min-width:4em; justify-content:flex-end }",
		);
		expect(mobileCss).toContain(".phone-task-meta .phone-task-shared { margin-inline-start:auto }");
		expect(mobileCss).toMatch(
			/\.phone-task-shared\s*\{[^}]*border:1px solid color-mix\(in srgb,currentColor 20%,transparent\);[^}]*white-space:nowrap/,
		);
		expect(mobileCss).toContain(".phone-task-title-row { display:block }");
		expect(mobileCss).not.toContain("height:1lh");
		expect(mobileCss).not.toContain(".phone-task-title-row:has(.phone-task-uncommitted) + .phone-task-meta");
		expect(mobileCss).toContain(
			".phone-task-status[data-task-status=needs_input] { color:var(--color-status-orange) }",
		);
		expect(mobileCss).toMatch(
			/@media \(prefers-reduced-motion:no-preference\)\s*\{\s*\.phone-task-status\[data-task-status=running\] svg\s*\{\s*animation:/,
		);
	});

	it("softens project pickers and standalone badges while keeping the chat identity compact and muted", () => {
		expect(mobileCss).toMatch(/:root\[data-theme="mobile"\]\s*\{[^}]*--color-text-context:\s*#c7d3df/i);
		expect(mobileCss).toMatch(/\.project-picker select\s*\{[^}]*color:var\(--color-text-context\)/);
		expect(mobileCss).toMatch(
			/\.phone-project-badge\s*\{[^}]*color:var\(--color-text-context\)[^}]*font-weight:var\(--qd-weight-emphasis\)/,
		);
		expect(mobileCss).toMatch(
			/#task-detail-project\s*\{[^}]*min-width:0; overflow:hidden[^}]*max-width:36%[^}]*color:var\(--color-readable-gray\)/,
		);
	});

	it("uses a short desktop-style top cut cap and reserves only the title it overlaps", () => {
		expect(mobileCss).toMatch(
			/\.phone-task-title\s*\{[^}]*font-weight:var\(--qd-weight-card-title\); font-size:var\(--qd-card-title-size\); line-height:18px/,
		);
		expect(mobileCss).toMatch(/\.phone-task-shared\s*\{[^}]*line-height:16px/);
		expect(mobileCss).toContain("font:var(--qd-weight-ui) 15px/1.48 var(--phone-sans)");
		expect(mobileCss).toMatch(
			/\.phone-task-card :is\(\.phone-task-meta, \.phone-task-workspace, \.phone-project-badge--compact\)\s*\{[^}]*font-size:var\(--qd-card-detail-size\); font-weight:var\(--qd-weight-ui\); color:var\(--color-card-details\)/,
		);
		expect(mobileCss).not.toMatch(/\.phone-task-branch-label\s*\{[^}]*font-family:monospace/);
		expect(mobileCss).toMatch(
			/\.phone-project-badge\s*\{[^}]*border:1px solid color-mix\([^}]*background:color-mix\(in srgb,var\(--phone-project-color,var\(--phone-surface\)\) 9%,var\(--phone-surface\)\)/,
		);
		expect(mobileCss).toMatch(/\.phone-project-badge\s*\{[^}]*border-radius:6px/);
		expect(mobileCss).toMatch(/\.phone-identity-heading \.phone-project-badge\s*\{[^}]*margin-inline-start:auto/);
		expect(mobileCss).toMatch(/\.phone-identity-end\s*\{[^}]*margin-inline-start:auto/);
		expect(mobileCss).not.toMatch(/\.phone-task-meta[^{]*\.phone-project-badge\s*\{[^}]*max-width:/);
		expect(mobileCss).toMatch(
			/\.phone-project-badge \.phone-project-name\s*\{[^}]*text-overflow:ellipsis; white-space:nowrap/,
		);
		expect(mobileCss).toContain("--task-card-tint:var(--phone-task-tint)");
		expect(mobileCss).toContain("--phone-task-edge:var(--task-card-compact-edge)");
		expect(mobileCss).toMatch(/\.phone-task-card\)\s*\{[^}]*--task-card-face: linear-gradient\(112deg,/);
		expect(mobileCss).toMatch(/\.phone-task-card::before\s*\{[^}]*var\(--task-card-face\)/);
		expect(mobileCss).toContain("--qd-compact-cut: 10px;");
		expect(mobileCss).toMatch(/\.phone-task-card\s*\{[^}]*isolation:isolate/);
		expect(mobileCss).toMatch(/\.phone-task-meta \.phone-project-badge\s*\{[^}]*flex:0 1 auto/);
		expect(mobileCss).toMatch(/\.phone-project-badge svg\s*\{[^}]*color:var\(--phone-project-color/);
		expect(mobileCss).toMatch(/\.phone-project-badge--compact\s*\{[^}]*border:0; background:transparent/);
		expect(mobileCss).toMatch(/\.phone-task-meta \.phone-project-badge svg\s*\{ color:inherit \}/);
		expect(mobileCss).toMatch(
			/\.phone-task-card::before\s*\{[^}]*inset:-1px;[^}]*clip-path:var\(--qd-compact-clip\)/,
		);
		expect(mobileCss).toMatch(
			/\.phone-task-card::before\s*\{[^}]*background:[^}]*linear-gradient\(225deg,var\(--phone-task-edge\) var\(--qd-compact-cut-line\),transparent 0\)/,
		);
		expect(mobileCss).toMatch(/:focus-visible\s*\{ outline:2px solid var\(--phone-accent\)/);
		expect(mobileCss).not.toContain("--phone-task-recess");
		expect(mobileCss).toMatch(
			/\.conversation-row\s*\{[^}]*--phone-task-cap-height:calc\(var\(--qd-signal-size\) \+ 2 \* var\(--qd-signal-inset\)\);[^}]*--phone-task-cap-width:calc\(var\(--phone-task-cap-height\) \+ var\(--extra-signals,0\) \* \(var\(--qd-signal-size\) \+ var\(--qd-signal-gap\)\)\)/,
		);
		expect(mobileCss).toMatch(
			/\.phone-task-title-icons\s*\{[^}]*position:absolute; right:0; top:0;[^}]*align-items:center; justify-content:center;[^}]*min-width:var\(--phone-task-cap-width\); height:var\(--phone-task-cap-height\);[^}]*clip-path:var\(--qd-compact-cap-clip\)[^}]*background:linear-gradient\(225deg,var\(--phone-task-edge\) var\(--qd-compact-cap-line\)/,
		);
		expect(mobileCss).toContain(".phone-task-title-icons:empty { display:none }");
		for (const count of [2, 3]) {
			expect(mobileCss).toContain(
				`.conversation-row:has(.phone-task-title-icons > :nth-child(${count})) { --extra-signals:${count - 1} }`,
			);
		}
		expect(mobileCss).toMatch(
			/\.phone-task-title-icons svg\s*\{[^}]*width:var\(--qd-signal-size\); height:var\(--qd-signal-size\)/,
		);
		expect(mobileCss).toMatch(
			/\.conversation-row:has\(\.phone-task-title-icons:not\(:empty\)\) \.phone-task-title\s*\{[^}]*padding-inline-end:calc\(var\(--phone-task-cap-width\) - var\(--qd-card-padding\) \+ var\(--qd-signal-inset\)\)/,
		);
		expect(mobileCss).not.toContain(".conversation-row:has(.phone-task-title-icons:not(:empty)) .phone-task-meta");
		expect(mobileCss).not.toMatch(/\.conversation-row\s*\{[^}]*padding-inline-end/);
		expect(mobileCss).toMatch(
			/@media \(forced-colors:active\)\s*\{\s*\.phone-task-card\s*\{ border-color:CanvasText \}/,
		);
		expect(mobileCss).toMatch(
			/@media \(forced-colors:active\)[^}]*\}[^}]*\.phone-task-card::before \{ display:none \}/,
		);
		expect(mobileCss).toMatch(/\.task-reference\s*\{[^}]*min-height:0/);
		expect(mobileCss).not.toContain("data-phone-card-style");
		expect(mobileCss).not.toContain("phone-task-rise");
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
		expect(page.nodes["new-task-project"].textContent).toBe("Demo");
		expect(page.nodes["conversation-list"].textContent).toContain("Saved task");
		expect(page.nodes.inbox.hidden).toBe(false);
	});

	it("groups mixed canonical columns in one inbox without filtering by indicator", async () => {
		const nonrunningProgress = {
			...saved,
			taskId: "task-2",
			title: "Queued progress task",
			columnId: "in_progress",
			indicator: null,
		};
		const review = {
			...saved,
			taskId: "task-3",
			title: "Review task",
			columnId: "review",
			indicator: "approval_required",
		};
		const request = vi
			.fn()
			.mockResolvedValueOnce(reply({ ok: true }))
			.mockResolvedValueOnce(reply({ kind: "projects", projects: [project] }))
			.mockResolvedValueOnce(snapshot([running, nonrunningProgress, review]));
		const page = relayPage(request);
		await ready(page);
		const inboxText = page.nodes["conversation-list"].textContent;
		expect(inboxText).toContain("In progress2");
		expect(inboxText).toContain("Queued progress task");
		expect(inboxText).toContain("Review1");
		expect(inboxText.indexOf("Queued progress task")).toBeLessThan(inboxText.indexOf("Review1"));
		expect(page.nodes["conversation-list"].querySelectorAll("button")).toHaveLength(3);
		expect(mobileHtml).not.toContain('id="inbox-filters"');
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
		expect(page.nodes["project-select"].title).toBe("No projects available");
		await page.runTimer(30000);
		await vi.waitFor(() => expect(page.nodes["conversation-list"].textContent).toContain("Saved task"));
		expect(page.nodes["new-task-dialog"].open).toBe(false);
	});

	it("retains the full selected project name on the truncated picker", async () => {
		const fullName = `Project ${"long-".repeat(20)}name`;
		const namedProject = { ...project, name: fullName };
		const request = vi
			.fn()
			.mockResolvedValueOnce(reply({ ok: true }))
			.mockResolvedValueOnce(reply({ kind: "projects", projects: [namedProject] }))
			.mockResolvedValueOnce(snapshot([saved]));
		const page = relayPage(request);
		await ready(page);
		expect(page.nodes["project-select"].title).toBe(fullName);
	});

	it.each([200, 400, 403])("falls back once to plain projects after legacy %i rejection", async (status) => {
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
		expect(page.nodes["project-select"].title).toBe("Connecting…");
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

	it("accepts new hints after same-socket recovery interrupts the trailing delay", async () => {
		const projects = reply({ kind: "projects", projects: [project] });
		const request = vi
			.fn()
			.mockResolvedValueOnce(reply({ ok: true }))
			.mockResolvedValueOnce(projects)
			.mockResolvedValueOnce(snapshot([]))
			.mockResolvedValueOnce(snapshot([]))
			.mockResolvedValueOnce(reply({ kind: "error" }, 503))
			.mockResolvedValueOnce(projects)
			.mockResolvedValueOnce(snapshot([]))
			.mockResolvedValueOnce(snapshot([saved]));
		const page = relayPage(request);
		await ready(page);
		page.transport.dirty();
		await page.runTimer(80);
		const trailing = () => page.timers.find((timer) => timer.delay === 2500 && !timer.canceled);
		await vi.waitFor(() => expect(trailing()).toBeDefined());
		await page.runTimer(30000);
		await vi.waitFor(() => expect(page.nodes["relay-connection-status"].dataset.state).toBe("reconnecting"));
		expect(trailing()).toBeUndefined();
		await page.runTimer(1000);
		await ready(page);
		page.transport.dirty();
		await page.runTimer(80);
		await vi.waitFor(() => expect(page.nodes["conversation-list"].textContent).toContain(saved.title));
	});

	it("follows desktop changes on dirty reads and resume, falling back for unknown presets", async () => {
		let theme = "slate";
		const page = relayPage(
			vi.fn(async (_path: string, payload: { kind: string }) => {
				if (payload.kind === "projects") return reply({ kind: "projects", projects: [project], theme });
				if (payload.kind === "snapshot") return snapshot([saved], 1, { theme });
				return reply({ ok: true });
			}),
		);
		await ready(page);
		const root = page.document.documentElement;
		expect(root.dataset.theme).toBe("slate");
		theme = "gruvbox-dark";
		page.transport.dirty();
		await page.runTimer(80);
		await vi.waitFor(() => expect(root.dataset.theme).toBe(theme));
		theme = "future-theme";
		page.transport.resumed();
		await vi.waitFor(() => expect(root.dataset.theme).toBe("mobile"));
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
		expect(page.nodes["task-detail-state"].textContent).toBe("Running");
		expect(page.nodes["working-indicator"].hidden).toBe(true);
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
		expect(buildMobileJs()).toContain("pushEnabled ? 30000 : 4000");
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

	it.each(["start", "save only", "edited", "replaced", "ineligible", "warning", "offline"])(
		"starts only the confirmed, unchanged new task: %s",
		async (scenario) => {
			let created = saved;
			const request = vi
				.fn()
				.mockResolvedValueOnce(reply({ ok: true }))
				.mockResolvedValueOnce(reply({ kind: "projects", projects: [project] }))
				.mockResolvedValueOnce(snapshot([], 7))
				.mockImplementationOnce((_path, payload) => {
					created = {
						...saved,
						taskId: payload.taskId,
						taskCreatedAt: payload.taskCreatedAt,
						canStart: scenario !== "ineligible",
					};
					return receipt(payload, scenario === "warning" ? "completed_with_warning" : "completed");
				})
				.mockImplementationOnce(() => {
					if (scenario === "offline") throw new Error("disconnected");
					if (scenario === "replaced") created.taskCreatedAt++;
					return snapshot([saved, created], scenario === "edited" ? 9 : 8);
				})
				.mockImplementationOnce((_path, payload) => receipt(payload))
				.mockResolvedValueOnce(snapshot([running], 9));
			const page = relayPage(request, { title: "Phone task", prompt: "Do work" });
			await ready(page);
			await page.nodes["new-task-form"].onsubmit?.({
				preventDefault() {},
				submitter: page.nodes[scenario === "save only" ? "save-task" : "create-task"],
			});
			expect(request.mock.calls[3][1]).toMatchObject({
				kind: "create",
				expectedRevision: 7,
				title: "Phone task",
				prompt: "Do work",
			});
			const starts = request.mock.calls.filter(([, payload]) => payload?.kind === "start");
			expect(page.nodes["new-task-form"].reset).toHaveBeenCalledOnce();
			expect(starts).toHaveLength(scenario === "start" ? 1 : 0);
			if (scenario === "start") {
				expect(starts[0][1]).toMatchObject({
					projectId: project.projectId,
					projectToken: project.projectToken,
					taskId: created.taskId,
					taskCreatedAt: created.taskCreatedAt,
					expectedRevision: 8,
				});
				expect(starts[0][1].operationId).not.toBe(request.mock.calls[3][1].operationId);
			}
		},
	);

	it("switches project inside New task without carrying over a worktree or saving in the previous project", async () => {
		const other = { projectId: "project-2", projectToken: "token-2", name: "Other" };
		const destination = snapshot([], 9, { ...other, workspace: { baseRef: "stable" } });
		const request = vi
			.fn()
			.mockResolvedValueOnce(reply({ ok: true }))
			.mockResolvedValueOnce(reply({ kind: "projects", projects: [project, other] }))
			.mockResolvedValueOnce(snapshot([], 7, { launchAgentId: "pi", workspace: { baseRef: "main" } }))
			.mockResolvedValueOnce(reply({ kind: "error", code: "not_supported" }, 400))
			.mockResolvedValueOnce(destination)
			.mockImplementationOnce((_path, payload) => receipt(payload))
			.mockResolvedValueOnce(destination);
		const page = relayPage(request, { title: "Draft", prompt: "Do work" });
		await ready(page);
		page.nodes["new-task"].onclick?.();
		page.nodes["toggle-model-settings"].onclick?.();
		await vi.waitFor(() => expect(page.nodes["mobile-launch-availability"].hidden).toBe(false));
		page.nodes["new-task-workspace"].value = "worktree";
		page.nodes["new-task-project"].value = other.projectId;
		await page.nodes["new-task-project"].onchange?.();
		expect(page.nodes["mobile-launch-availability"].hidden).toBe(true);
		expect(page.nodes["mobile-launch-note"].textContent).toBe("");
		expect(page.nodes["new-task-workspace"].value).toBe("shared");
		await page.nodes["new-task-form"].onsubmit?.({ preventDefault() {}, submitter: page.nodes["save-task"] });
		expect(request.mock.calls.find(([, payload]) => payload?.kind === "create")?.[1]).toMatchObject({
			projectId: other.projectId,
			projectToken: other.projectToken,
			expectedRevision: 9,
			title: "Draft",
			workspace: { baseRef: "stable", useWorktree: false },
		});
	});

	it("sends selected workspace preferences on create", async () => {
		const request = vi
			.fn()
			.mockResolvedValueOnce(reply({ ok: true }))
			.mockResolvedValueOnce(reply({ kind: "projects", projects: [project] }))
			.mockResolvedValueOnce(snapshot([], 7, { workspace: { baseRef: "main" } }))
			.mockImplementationOnce((_path, payload) => receipt(payload))
			.mockResolvedValueOnce(snapshot([saved], 8, { workspace: { baseRef: "main" } }));
		const page = relayPage(request, { title: "Worktree task", prompt: "Do work" });
		await ready(page);
		page.nodes["new-task"].onclick?.();
		expect(mobileHtml).toContain('<select id="new-task-project"');
		expect(page.nodes["new-task-project"].tag).toBe("select");
		expect(page.nodes["new-task-project"].value).toBe(project.projectId);
		page.nodes["new-task-workspace"].value = "worktree";
		await page.nodes["new-task-form"].onsubmit?.({ preventDefault() {}, submitter: page.nodes["save-task"] });
		expect(request.mock.calls.find(([, payload]) => payload?.kind === "create")?.[1]).toMatchObject({
			workspace: { baseRef: "main", useWorktree: true },
		});
	});

	it.each(["queued", "loaded", "pinned"])("handles a new default agent with a %s New task catalog", async (state) => {
		const next = deferred<ReturnType<typeof reply>>();
		let snapshots = 0;
		const request = vi.fn(async (_path: string, payload: { kind: string; agentId?: string }) => {
			if (payload.kind === "projects") return reply({ kind: "projects", projects: [project] });
			if (payload.kind === "snapshot")
				return ++snapshots === 1 ? snapshot([], 1, { launchAgentId: "pi" }) : next.promise;
			if (payload.kind === "models") {
				const { agentId } = payload;
				const models = [{ id: "shared-id", label: `${agentId} model`, levels: ["high"] }];
				return reply({ kind: "models", ...project, agentId, models, levels: ["high"] });
			}
			return reply({ ok: true });
		});
		const page = relayPage(request);
		await ready(page);
		page.nodes["new-task"].onclick?.();
		const toggle = page.nodes["toggle-model-settings"];
		const agent = page.nodes["mobile-launch-agent"];
		const model = page.nodes["mobile-launch-model"];
		const thinking = page.nodes["mobile-launch-thinking"];
		const reads = () => request.mock.calls.filter(([, p]) => p.kind === "models").map(([, p]) => p.agentId);
		if (state !== "queued") {
			toggle.onclick?.();
			await vi.waitFor(() => expect(model.textContent).toContain("pi model"));
			if (state === "pinned") {
				model.value = JSON.stringify(["shared-id", ""]);
				model.onchange?.();
				thinking.value = "high";
			}
		}
		page.transport.dirty();
		await page.runTimer(80);
		await vi.waitFor(() => expect(snapshots).toBe(2));
		if (state === "queued") {
			// The relay serializes exchanges: start the snapshot before expanding settings.
			toggle.onclick?.();
			expect(model.attributes["aria-busy"]).toBe("true");
			expect(reads()).toEqual([]);
		}
		next.resolve(snapshot([], 2, { launchAgentId: "codex" }));
		await vi.waitFor(() => expect(agent.children[0].textContent).toBe("Codex"));
		const pinned = state === "pinned";
		await vi.waitFor(() => expect(model.textContent).toContain(pinned ? "pi model" : "codex model"));
		expect(agent.value).toBe(pinned ? "pi" : "");
		expect(model.value).toBe(pinned ? JSON.stringify(["shared-id", ""]) : "");
		expect(thinking.value).toBe(pinned ? "high" : "");
		expect(model.attributes["aria-busy"]).toBe("false");
		expect(model.disabled).toBe(false);
		expect(reads()).toEqual(pinned ? ["pi"] : ["pi", "codex"]);
	});

	it.each(["recovery", "disconnect", "missing default"])("reconciles a loaded launch catalog on %s", async (event) => {
		let snapshots = 0;
		const request = vi.fn(async (_path: string, payload: { kind: string; agentId?: string }) => {
			if (payload.kind === "projects") return reply({ kind: "projects", projects: [project] });
			if (payload.kind === "snapshot") {
				if (++snapshots === 1) return snapshot([], 1, { launchAgentId: "pi" });
				if (event === "recovery" && snapshots === 2) return reply({ kind: "unexpected" });
				return snapshot([], 2, event === "missing default" ? {} : { launchAgentId: "codex" });
			}
			if (payload.kind === "models") {
				const { agentId } = payload;
				const models = [{ id: "a", label: `${agentId} model`, levels: ["high"] }];
				return reply({ kind: "models", ...project, agentId, models, levels: ["high"] });
			}
			return reply({ ok: true });
		});
		const page = relayPage(request);
		await ready(page);
		page.nodes["new-task"].onclick?.();
		page.nodes["toggle-model-settings"].onclick?.();
		const agent = page.nodes["mobile-launch-agent"];
		const model = page.nodes["mobile-launch-model"];
		await vi.waitFor(() => expect(model.textContent).toContain("pi model"));
		if (event !== "recovery") {
			model.value = JSON.stringify(["a", ""]);
			model.onchange?.();
		}
		if (event === "disconnect") {
			page.transport.disconnect();
			await page.runTimer(1000);
			await vi.waitFor(() => expect(snapshots).toBe(2));
			await ready(page);
			expect(agent.disabled).toBe(true);
			expect(model.disabled).toBe(true);
			expect(model.value).toBe(JSON.stringify(["a", ""]));
			expect(model.textContent).not.toContain("pi model");
			return;
		}
		page.transport.dirty();
		await page.runTimer(80);
		if (event === "recovery") {
			await vi.waitFor(() => expect(page.nodes["relay-connection-status"].dataset.state).toBe("reconnecting"));
			await page.runTimer(1000);
			await vi.waitFor(() => expect(model.textContent).toContain("codex model"));
			expect(request.mock.calls.filter(([, p]) => p.kind === "models")).toHaveLength(2);
			return;
		}
		await vi.waitFor(() => expect(agent.value).toBe("pi"));
		expect(page.nodes["mobile-launch-model-settings"].hidden).toBe(false);
		expect(agent.textContent).toContain("unavailable");
		agent.value = "";
		agent.onchange?.();
		expect(model.value).toBe("");
		expect(page.nodes["mobile-launch-model-settings"].hidden).toBe(true);
	});

	it.each(["disconnect", "pagehide"])(
		"retires a pending model refresh on %s without authorizing the draft",
		async (event) => {
			const pending = deferred<ReturnType<typeof reply>>();
			const projects = reply({ kind: "projects", projects: [project] });
			const state = snapshot([], 1, { launchAgentId: "pi", workspace: { baseRef: "main" } });
			const models = [{ id: "saved-model", label: "Saved", levels: ["high"] }];
			const catalog = reply({ kind: "models", ...project, agentId: "pi", models, levels: ["high"] });
			const request = vi
				.fn()
				.mockResolvedValueOnce(reply({ ok: true }))
				.mockResolvedValueOnce(projects)
				.mockResolvedValueOnce(state)
				.mockResolvedValueOnce(catalog)
				.mockReturnValueOnce(pending.promise)
				.mockResolvedValueOnce(projects)
				.mockResolvedValueOnce(state)
				.mockResolvedValueOnce(catalog);
			const page = relayPage(request, { title: "Draft", prompt: "Do work" });
			await ready(page);
			page.nodes["new-task"].onclick?.();
			const toggle = page.nodes["toggle-model-settings"];
			const model = page.nodes["mobile-launch-model"];
			toggle.onclick?.();
			await vi.waitFor(() => expect(model.children).toHaveLength(2));
			model.value = JSON.stringify(["saved-model", ""]);
			model.onchange?.();
			page.nodes["mobile-launch-thinking"].value = "high";
			page.nodes["new-task-workspace"].value = "worktree";
			toggle.onclick?.();
			toggle.onclick?.();
			await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(5));
			if (event === "pagehide") {
				page.emit("pagehide");
				page.emit("pageshow");
			} else {
				page.transport.disconnect();
				await page.runTimer(1000);
			}
			expect(model.attributes["aria-busy"]).toBe("false");
			pending.resolve(catalog);
			await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(7));
			await ready(page);
			expect(model.textContent).not.toContain("Saved");
			await page.nodes["new-task-form"].onsubmit?.({ preventDefault() {}, submitter: page.nodes["save-task"] });
			expect(page.nodes["create-status"].textContent).toContain("Close and reopen");
			expect(request).toHaveBeenCalledTimes(7);
			page.nodes["cancel-new-task"].onclick?.();
			page.nodes["new-task"].onclick?.();
			await vi.waitFor(() => expect(model.textContent).toContain("Saved"));
			expect(model.value).toBe(JSON.stringify(["saved-model", ""]));
			expect(page.nodes["mobile-launch-thinking"].value).toBe("high");
			expect(page.nodes["new-task-workspace"].value).toBe("worktree");
		},
	);

	it("sends selected launch preferences on create and retains them until confirmation, then shows the saved summary", async () => {
		const pending = deferred<ReturnType<typeof reply>>();
		const catalog = {
			kind: "models",
			...project,
			agentId: "pi",
			models: [
				{
					id: "model-a",
					provider: "provider-a",
					label: "A",
					levels: ["low", "high"],
					isDefault: true,
					defaultThinking: "high",
				},
			],
			levels: ["low", "high"],
			defaultThinking: "low",
		};
		let created = { ...saved, launch: { agentId: "pi", model: "model-a", provider: "provider-a", thinking: "high" } };
		const request = vi
			.fn()
			.mockResolvedValueOnce(reply({ ok: true }))
			.mockResolvedValueOnce(reply({ kind: "projects", projects: [project] }))
			.mockResolvedValueOnce(snapshot([], 7, { launchAgentId: "pi" }))
			.mockResolvedValueOnce(reply(catalog))
			.mockResolvedValueOnce(snapshot([], 8, { launchAgentId: "pi" }))
			.mockImplementationOnce((_path, payload) => {
				created = { ...created, taskId: payload.taskId, taskCreatedAt: payload.taskCreatedAt };
				return pending.promise;
			})
			.mockImplementationOnce(() => snapshot([created], 9, { launchAgentId: "pi" }))
			.mockImplementationOnce(() =>
				conversation([], { taskId: created.taskId, taskCreatedAt: created.taskCreatedAt }),
			);
		const page = relayPage(request, { title: "Phone task", prompt: "Do work" });
		await ready(page);
		page.nodes["new-task"].onclick?.();
		expect(request.mock.calls.some(([, payload]) => payload?.kind === "models")).toBe(false);
		page.nodes["toggle-model-settings"].onclick?.();
		await vi.waitFor(() =>
			expect(request.mock.calls.find(([, payload]) => payload?.kind === "models")).toBeDefined(),
		);
		await vi.waitFor(() => expect(page.nodes["mobile-launch-model"].children).toHaveLength(2));
		expect(page.nodes["mobile-launch-model"].children[0].textContent).toBe("A · provider-a (default)");
		expect(page.nodes["mobile-launch-thinking"].children[0].textContent).toBe("low (default)");
		expect(page.nodes["mobile-launch-model"].value).toBe("");
		expect(page.nodes["mobile-launch-thinking"].value).toBe("");
		page.nodes["mobile-launch-model"].value = JSON.stringify(["model-a", "provider-a"]);
		page.nodes["mobile-launch-model"].onchange?.();
		expect(page.nodes["mobile-launch-thinking"].children[0].textContent).toBe("high (default)");
		page.nodes["mobile-launch-thinking"].value = "high";
		page.transport.dirty();
		await page.runTimer(80);
		await vi.waitFor(() =>
			expect(request.mock.calls.filter(([, payload]) => payload?.kind === "snapshot")).toHaveLength(2),
		);
		await vi.waitFor(() => expect(page.timers.some((timer) => !timer.canceled && timer.delay === 2500)).toBe(true));
		expect(page.nodes["mobile-launch-model"].value).toBe(JSON.stringify(["model-a", "provider-a"]));
		expect(page.nodes["mobile-launch-thinking"].value).toBe("high");
		const save = page.nodes["new-task-form"].onsubmit?.({ preventDefault() {}, submitter: page.nodes["save-task"] });
		await vi.waitFor(() => expect(request.mock.calls.some(([, payload]) => payload?.kind === "create")).toBe(true));
		expect(request.mock.calls.find(([, payload]) => payload?.kind === "create")?.[1]).toMatchObject({
			expectedRevision: 8,
			launch: created.launch,
		});
		expect(page.nodes["mobile-launch-model"].value).toBe(JSON.stringify(["model-a", "provider-a"]));
		expect(page.nodes["mobile-launch-thinking"].value).toBe("high");
		pending.resolve(receipt(request.mock.calls.find(([, payload]) => payload?.kind === "create")?.[1]));
		await save;
		expect(page.nodes["mobile-launch-options"].hidden).toBe(true);
		expect(page.nodes["mobile-launch-model"].value).toBe("");
		open(page);
		await vi.waitFor(() => expect(page.nodes["mobile-launch-summary"].textContent).toContain("model-a"));
		expect(page.nodes["mobile-launch-summary"].textContent).toContain("high");
	});

	it("hides launch choices on older snapshots and blocks unverified model choices without losing the draft", async () => {
		const catalog = {
			kind: "models",
			...project,
			agentId: "pi",
			models: [{ id: "valid", provider: "provider-a", label: "Valid", levels: ["low"] }],
			levels: ["low"],
		};
		const request = vi
			.fn()
			.mockResolvedValueOnce(reply({ ok: true }))
			.mockResolvedValueOnce(reply({ kind: "projects", projects: [project] }))
			.mockResolvedValueOnce(snapshot([], 1, { launchAgentId: "pi" }))
			.mockResolvedValueOnce(reply(catalog));
		const page = relayPage(request, { title: "Draft", prompt: "Keep me" });
		await ready(page);
		page.nodes["new-task"].onclick?.();
		expect(request.mock.calls.some(([, payload]) => payload?.kind === "models")).toBe(false);
		page.nodes["toggle-model-settings"].onclick?.();
		await vi.waitFor(() => expect(page.nodes["mobile-launch-model"].children).toHaveLength(2));
		page.nodes["mobile-launch-model"].value = JSON.stringify(["unknown", "provider-a"]);
		await page.nodes["new-task-form"].onsubmit?.({ preventDefault() {}, submitter: page.nodes["save-task"] });
		expect(page.nodes["create-status"].textContent).toContain("Choose an available");
		expect(page.nodes["mobile-launch-model"].value).toContain("unknown");
		expect(request.mock.calls.some(([, payload]) => payload?.kind === "create")).toBe(false);
		const older = vi
			.fn()
			.mockResolvedValueOnce(reply({ ok: true }))
			.mockResolvedValueOnce(reply({ kind: "projects", projects: [project] }))
			.mockResolvedValueOnce(snapshot([]))
			.mockImplementationOnce((_path, payload) => receipt(payload))
			.mockResolvedValueOnce(snapshot([saved], 2));
		const legacy = relayPage(older, { title: "Draft", prompt: "Keep me" });
		await ready(legacy);
		legacy.nodes["new-task"].onclick?.();
		expect(legacy.nodes["mobile-launch-options"].hidden).toBe(true);
		await legacy.nodes["new-task-form"].onsubmit?.({ preventDefault() {}, submitter: legacy.nodes["save-task"] });
		expect(older.mock.calls.some(([, payload]) => payload?.kind === "models")).toBe(false);
		expect(older.mock.calls.find(([, payload]) => payload?.kind === "create")?.[1].launch).toBeUndefined();
	});

	it("lets users clear an unverified model and thinking level after a failed catalog refresh", async () => {
		const catalog = {
			kind: "models",
			...project,
			agentId: "pi",
			models: [{ id: "valid", provider: "provider-a", label: "Valid", levels: ["low"] }],
			levels: ["low"],
		};
		const request = vi
			.fn()
			.mockResolvedValueOnce(reply({ ok: true }))
			.mockResolvedValueOnce(reply({ kind: "projects", projects: [project] }))
			.mockResolvedValueOnce(snapshot([], 1, { launchAgentId: "pi" }))
			.mockResolvedValueOnce(reply(catalog))
			.mockResolvedValueOnce(reply({ kind: "error", code: "not_supported" }, 400))
			.mockImplementationOnce((_path, payload) => receipt(payload))
			.mockResolvedValueOnce(snapshot([saved], 2, { launchAgentId: "pi" }));
		const page = relayPage(request, { title: "Draft", prompt: "Keep me" });
		await ready(page);
		page.nodes["new-task"].onclick?.();
		const toggle = page.nodes["toggle-model-settings"];
		const model = page.nodes["mobile-launch-model"];
		toggle.onclick?.();
		await vi.waitFor(() => expect(model.children).toHaveLength(2));
		model.value = JSON.stringify(["valid", "provider-a"]);
		model.onchange?.();
		page.nodes["mobile-launch-thinking"].value = "low";
		toggle.onclick?.();
		toggle.onclick?.();
		await vi.waitFor(() => expect(page.nodes["mobile-launch-note"].textContent).toContain("Defaults still work"));
		expect(model.value).toBe(JSON.stringify(["valid", "provider-a"]));
		expect(model.disabled).toBe(false);
		model.value = "";
		model.onchange?.();
		expect(page.nodes["mobile-launch-thinking"].value).toBe("");
		await page.nodes["new-task-form"].onsubmit?.({ preventDefault() {}, submitter: page.nodes["save-task"] });
		const create = request.mock.calls.find(([, payload]) => payload?.kind === "create")?.[1];
		expect(create).toMatchObject({ title: "Draft" });
		expect(create.launch).toBeUndefined();
	});

	it("allows agent-only launch choices when the optional model catalog is unavailable", async () => {
		const request = vi
			.fn()
			.mockResolvedValueOnce(reply({ ok: true }))
			.mockResolvedValueOnce(reply({ kind: "projects", projects: [project] }))
			.mockResolvedValueOnce(snapshot([], 1, { launchAgentId: "pi" }))
			.mockResolvedValueOnce(reply({ kind: "error", code: "not_supported" }, 400))
			.mockResolvedValueOnce(reply({ kind: "error", code: "not_supported" }, 400))
			.mockImplementationOnce((_path, payload) => receipt(payload))
			.mockResolvedValueOnce(snapshot([saved], 2, { launchAgentId: "pi" }));
		const page = relayPage(request, { title: "Another agent", prompt: "Do work" });
		await ready(page);
		page.nodes["new-task"].onclick?.();
		page.nodes["toggle-model-settings"].onclick?.();
		await vi.waitFor(() => expect(page.nodes["mobile-launch-note"].textContent).toContain("Defaults still work"));
		page.nodes["mobile-launch-agent"].value = "claude";
		page.nodes["mobile-launch-agent"].onchange?.();
		await vi.waitFor(() =>
			expect(request.mock.calls.filter(([, payload]) => payload?.kind === "models")).toHaveLength(2),
		);
		await page.nodes["new-task-form"].onsubmit?.({ preventDefault() {}, submitter: page.nodes["save-task"] });
		expect(request.mock.calls.find(([, payload]) => payload?.kind === "create")?.[1].launch).toEqual({
			agentId: "claude",
		});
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
		await page.nodes["new-task-form"].onsubmit?.({ preventDefault() {}, submitter: page.nodes["create-task"] });
		expect(request.mock.calls.some(([, payload]) => payload?.kind === "start")).toBe(false);
		expect(page.nodes["new-task-dialog"].close).not.toHaveBeenCalled();
		expect(page.nodes["new-task-form"].reset).not.toHaveBeenCalled();
		expect(page.nodes["relay-operation-status"].textContent).toContain("Check status");
		await page.nodes["new-task-form"].onsubmit?.({ preventDefault() {}, submitter: page.nodes["create-task"] });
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
		expect(page.nodes["task-input"].hidden).toBe(false);
		expect(page.nodes["composer-help"].textContent).toBe("Check send status.");
		expect(
			page.sessionStorage.setItem.mock.calls.every(([, value]) => !String(value).includes("private draft")),
		).toBe(true);
		page.transport.disconnect();
		expect(page.nodes["task-detail"].hidden).toBe(false);
		expect(page.nodes["task-input-text"].disabled).toBe(true);
		expect(request.mock.calls.filter(([, payload]) => payload?.kind === "input")).toHaveLength(1);
	});

	it("retires an uncertain draft after confirmation even when the launch changed before reconnect", async () => {
		const next = { ...running, sessionInstanceId: "session-2", launchId: "launch-2" };
		const check = deferred<ReturnType<typeof reply>>();
		const request = vi
			.fn()
			.mockResolvedValueOnce(reply({ ok: true }))
			.mockResolvedValueOnce(reply({ kind: "projects", projects: [project] }))
			.mockResolvedValueOnce(snapshot([running]))
			.mockResolvedValueOnce(conversation([]))
			.mockImplementationOnce((_path, payload) => receipt(payload, "unknown"))
			.mockResolvedValueOnce(reply({ kind: "projects", projects: [project] }))
			.mockResolvedValueOnce(snapshot([next], 2))
			.mockReturnValueOnce(check.promise);
		const page = relayPage(request);
		await ready(page);
		open(page);
		const input = page.nodes["task-input-text"];
		input.value = "Check before retrying";
		input.oninput?.();
		await page.nodes["task-input"].onsubmit?.({ preventDefault() {} });
		page.transport.disconnect();
		await page.runTimer(1000);
		await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(8));
		const operationId = request.mock.calls[4][1].operationId;
		expect(request.mock.calls[7][1]).toMatchObject({ kind: "operation", operationId });
		expect(page.nodes["review-draft"].disabled).toBe(true);
		page.nodes["review-draft"].onclick?.();
		expect(input.value).toBe("");
		expect(input.disabled).toBe(true);
		check.resolve(reply({ kind: "operation", ...project, operation: { operationId, status: "completed" } }));
		await vi.waitFor(() => expect(input.disabled).toBe(false));
		expect(page.nodes["review-draft"].hidden).toBe(true);
		expect(input.value).toBe("");
		expect(request.mock.calls.filter(([, payload]) => payload.kind === "input")).toHaveLength(1);
	});

	it("does not check or transfer an uncertain send under a replacement project token", async () => {
		let listed = project;
		type Payload = { kind: string; projectToken: string; operationId: string };
		const request = vi.fn(async (_path: string, payload: Payload) => {
			if (payload.kind === "projects") return reply({ kind: "projects", projects: [listed] });
			if (payload.kind === "snapshot") return snapshot([running], 1, { projectToken: payload.projectToken });
			if (payload.kind === "conversation") return conversation([], { projectToken: payload.projectToken });
			if (payload.kind === "input") return receipt(payload, "unknown");
			return reply({ ok: true });
		});
		const page = relayPage(request);
		await ready(page);
		open(page);
		const input = page.nodes["task-input-text"];
		input.value = "Private uncertain message";
		input.oninput?.();
		await page.nodes["task-input"].onsubmit?.({ preventDefault() {} });
		page.nodes["close-task"].onclick?.();
		listed = { ...project, projectToken: "replacement-token" };
		await page.runTimer(30000);
		const picker = page.nodes["project-select"];
		await vi.waitFor(() => expect(picker.value).toBe(""));
		picker.value = listed.projectId;
		await picker.onchange?.();
		open(page);
		expect(request.mock.calls.some(([, payload]) => payload.kind === "operation")).toBe(false);
		expect(input.disabled).toBe(false);
		expect(input.value).toBe("");
		expect(page.nodes["review-draft"].hidden).toBe(true);
		expect(JSON.stringify(page.sessionStorage.setItem.mock.calls)).not.toMatch(/Private uncertain message|token-1/);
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
		expect(page.nodes["composer-help"].textContent).toBe("Session changed. Review your draft.");
		expect(page.nodes["task-input-text"].value).toBe("");
		expect(page.nodes["task-input-text"].disabled).toBe(true);
		page.nodes["review-draft"].onclick?.();
		expect(page.nodes["task-input-text"].value).toBe("my draft");
		expect(request.mock.calls.filter(([, payload]) => payload?.kind === "input")).toHaveLength(0);
	});

	it("keeps a fenced draft across repeated replacements and reopening until explicit review", async () => {
		let task = running;
		const request = vi.fn(async (_path: string, payload: { kind: string }) => {
			if (payload.kind === "projects") return reply({ kind: "projects", projects: [project] });
			if (payload.kind === "snapshot") return snapshot([task]);
			if (payload.kind === "conversation") return conversation([]);
			return reply({ ok: true });
		});
		const page = relayPage(request);
		await ready(page);
		open(page);
		const input = page.nodes["task-input-text"];
		const review = page.nodes["review-draft"];
		input.value = "Keep this private draft";
		input.oninput?.();
		for (const launchId of ["launch-2", "launch-3"]) {
			task = { ...running, launchId, title: launchId };
			await page.runTimer(30000);
			await vi.waitFor(() => expect(page.nodes["task-detail-title"].textContent).toBe(launchId));
			expect(review.hidden).toBe(false);
			expect(input.value).toBe("");
			expect(input.disabled).toBe(true);
		}
		page.nodes["close-task"].onclick?.();
		open(page);
		expect(review.hidden).toBe(false);
		expect(input.value).toBe("");
		expect(input.disabled).toBe(true);
		await page.nodes["task-input"].onsubmit?.({ preventDefault() {} });
		review.onclick?.();
		expect(input.value).toBe("Keep this private draft");
		expect(input.disabled).toBe(false);
		expect(review.hidden).toBe(true);
		expect(request.mock.calls.some(([, payload]) => payload.kind === "input")).toBe(false);
		expect(JSON.stringify(page.sessionStorage.setItem.mock.calls)).not.toContain("private draft");
	});

	it("offers a draft after a replacement while away only for the original project and task creation", async () => {
		const other = { ...project, projectId: "other", projectToken: "other-token" };
		let task = running;
		const request = vi.fn(async (_path: string, payload: { kind: string; projectId: string }) => {
			const scope = payload.projectId === other.projectId ? other : project;
			if (payload.kind === "projects") return reply({ kind: "projects", projects: [project, other] });
			if (payload.kind === "snapshot") return snapshot([task], 1, scope);
			if (payload.kind === "conversation") return conversation([], { ...scope, taskCreatedAt: task.taskCreatedAt });
			return reply({ ok: true });
		});
		const page = relayPage(request);
		await ready(page);
		open(page);
		const input = page.nodes["task-input-text"];
		const review = page.nodes["review-draft"];
		input.value = "Original project draft";
		input.oninput?.();
		page.nodes["close-task"].onclick?.();
		const switchTo = async (projectId: string) => {
			page.nodes["project-select"].value = projectId;
			await page.nodes["project-select"].onchange?.();
			open(page);
		};
		await switchTo(other.projectId);
		expect(input.value).toBe("");
		expect(review.hidden).toBe(true);
		page.nodes["close-task"].onclick?.();
		task = { ...running, taskCreatedAt: 11 };
		await switchTo(project.projectId);
		expect(input.value).toBe("");
		expect(review.hidden).toBe(true);
		page.nodes["close-task"].onclick?.();
		task = { ...running, sessionInstanceId: "session-2", title: "Replaced while away" };
		await page.runTimer(30000);
		await vi.waitFor(() => expect(page.nodes["conversation-list"].textContent).toContain(task.title));
		open(page);
		expect(input.value).toBe("");
		expect(review.hidden).toBe(false);
		review.onclick?.();
		expect(input.value).toBe("Original project draft");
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
		expect(page.nodes["working-indicator"].hidden).toBe(true);
		expect(page.nodes["task-detail-state"].textContent).toBe("Running");
		expect(page.nodes["task-input-text"].disabled).toBe(false);
		expect(page.nodes["composer-help"].textContent).toBe("");
		expect(mobileCss).toContain("li.message-assistant + li.message-assistant");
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

	it("keeps Enter as a newline and submits a multiline draft only from Send", async () => {
		const request = vi
			.fn()
			.mockResolvedValueOnce(reply({ ok: true }))
			.mockResolvedValueOnce(reply({ kind: "projects", projects: [project] }))
			.mockResolvedValueOnce(snapshot([running]))
			.mockResolvedValueOnce(conversation([]))
			.mockImplementationOnce((_path, payload) => receipt(payload))
			.mockResolvedValueOnce(snapshot([running], 2));
		const page = relayPage(request);
		await ready(page);
		open(page);
		await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(4));
		const input = page.nodes["task-input-text"];
		expect(input.onkeydown).toBeNull(); // Native textarea Enter inserts a newline; no keyboard submit handler.
		input.value = "First line\n\nSecond 🌱 line";
		input.oninput?.();
		expect(page.nodes["send-input"].disabled).toBe(false);
		expect(request.mock.calls.filter(([, payload]) => payload?.kind === "input")).toHaveLength(0);
		await page.nodes["task-input"].onsubmit?.({ preventDefault() {} });
		expect(request.mock.calls.find(([, payload]) => payload?.kind === "input")?.[1]).toMatchObject({
			text: "First line\n\nSecond 🌱 line",
			intent: "submit",
			multiline: true,
			sessionInstanceId: "session-1",
			launchId: "launch-1",
		});
		expect(input.value).toBe("");
	});

	it.each(["one\r\ntwo", "one\rreturn", "one\u001b[201~two", "one\n\u200btwo"])(
		"never sends drafts containing terminal controls: %j",
		async (text) => {
			const request = vi
				.fn()
				.mockResolvedValueOnce(reply({ ok: true }))
				.mockResolvedValueOnce(reply({ kind: "projects", projects: [project] }))
				.mockResolvedValueOnce(snapshot([running]))
				.mockResolvedValueOnce(conversation([]));
			const page = relayPage(request);
			await ready(page);
			open(page);
			await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(4));
			const input = page.nodes["task-input-text"];
			input.value = text;
			input.oninput?.();
			expect(page.nodes["send-input"].disabled).toBe(true);
			expect(page.nodes["composer-help"].textContent).toContain("Use plain text");
			await page.nodes["task-input"].onsubmit?.({ preventDefault() {} });
			expect(request.mock.calls.filter(([, payload]) => payload?.kind === "input")).toHaveLength(0);
			expect(input.value).toBe(text);
		},
	);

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
		expect(page.nodes["working-label"].textContent).toBe("2 subagents");
		expect(page.nodes["task-detail-state"].textContent).toBe("Running");
		expect(mobileHtml).toContain('id="task-detail-state" role="status" aria-live="polite"');
		expect(mobileHtml).not.toContain('class="task-meta-separator"');
		expect(mobileCss).not.toContain("#working-indicator::before");
		await page.runTimer(30000);
		await vi.waitFor(() => expect(page.nodes["working-label"].textContent).toBe("1 subagent needs input"));
		expect(page.nodes["task-detail-project"].title).toBe("Demo");
		expect(page.nodes["task-detail-state"].textContent).toBe("Waiting for input");
		await page.runTimer(30000);
		await vi.waitFor(() => expect(page.nodes["working-indicator"].hidden).toBe(true));
		expect(page.nodes["working-label"].textContent).toBe("");
		expect(page.nodes["task-detail-state"].textContent).toBe("Running");
	});

	it("keeps Chat identity on one row and moves the exact status to Task actions", async () => {
		const title = "A very long task title that must not wrap in the header";
		const longProject = "A long project name that should truncate beside the title";
		const cases = [
			["running", "Running", "running", "var(--color-status-blue)"],
			["needs_input", "Waiting for input", "attention", "var(--color-status-orange)"],
			["error", "Failed", "error", "var(--color-status-red)"],
			["review_ready", "Ready for review", "review", "var(--color-status-green)"],
			["completed", "Completed", "review", "var(--color-status-green)"],
			["idle", "Idle", "neutral", "var(--color-text-secondary)"],
		] as const;
		for (const [indicator, label, tone, color] of cases) {
			const request = vi.fn(async (_path: string, payload: { kind: string }) => {
				if (payload.kind === "projects") return reply({ kind: "projects", projects: [project] });
				if (payload.kind === "snapshot")
					return snapshot([{ ...running, title, indicator }], 1, { projectName: longProject });
				if (payload.kind === "conversation") return conversation([]);
				return reply({ ok: true });
			});
			const page = relayPage(request);
			await ready(page);
			open(page);
			expect(page.nodes["task-detail-title"].textContent).toBe(title);
			expect(page.nodes["task-detail-title"].title).toBe(title);
			expect(page.nodes["task-detail-project"].title).toBe(longProject);
			expect(page.nodes["task-detail-state"].textContent).toBe(label);
			expect(page.nodes["task-detail-state"].dataset.tone).toBe(tone);
			expect(mobileCss).toContain(
				tone === "neutral"
					? `border-radius:50%; background:${color};`
					: `#task-detail-state[data-tone=${tone}]::before { background:${color} }`,
			);
		}
		const detail = mobileHtml.slice(mobileHtml.indexOf('id="task-detail"'));
		const header = detail.slice(0, detail.indexOf('id="task-actions"'));
		expect(header).toContain('id="task-detail-project"');
		expect(header).toContain('id="task-detail-title"');
		expect(mobileCss).toMatch(/#task-detail \.relay-header\s*\{[^}]*min-height:52px/);
		expect(header).not.toMatch(/task-question|task-detail-state|working-indicator/);
		const actions = mobileHtml.slice(mobileHtml.indexOf('id="task-actions-dialog"')).split("</dialog>")[0];
		expect(detail).not.toContain('id="task-actions-dialog"');
		expect(actions).toContain('id="task-detail-state"');
		const danger = actions.slice(actions.indexOf("task-action-danger"));
		expect(danger).toContain('id="stop-task"');
		expect(danger).toContain('id="trash-task"');
		expect(danger).not.toContain('id="open-live-settings"');
		expect(mobileCss).toMatch(/#task-detail \.relay-header h1\s*\{[^}]*text-overflow:ellipsis; white-space:nowrap/);
		expect(mobileCss).toMatch(/#task-detail \.header-label\s*\{[^}]*display:flex; align-items:center/);
		expect(mobileCss).toMatch(/\.phone-project-badge \.phone-project-name\s*\{[^}]*text-overflow:ellipsis/);
		expect(mobileCss).toMatch(/#task-detail #close-task, #task-detail #task-actions\s*\{[^}]*width:44px/);
	});

	it("keeps Message agent and Send visible but disabled beside Start on saved tasks", async () => {
		const form = mobileHtml.match(/<form id="task-input"[^>]*>.*?<\/form>/s)?.[0] ?? "";
		expect(form).toMatch(/<textarea id="task-input-text"[^>]*placeholder="Message agent…"/);
		expect(form).toContain('<button id="send-input" type="submit" aria-label="Send message"');
		expect(form).not.toMatch(/\shidden\b/);
		const request = vi.fn(async (_path: string, payload: { kind: string }) => {
			if (payload.kind === "projects") return reply({ kind: "projects", projects: [project] });
			if (payload.kind === "snapshot") return snapshot([saved]);
			if (payload.kind === "conversation") return conversation([]);
			return reply({ ok: true });
		});
		const page = relayPage(request);
		await ready(page);
		open(page);
		expect(page.nodes["start-task"].hidden).toBe(false);
		expect(page.nodes["task-input"].hidden).toBe(false);
		expect(page.nodes["task-input-text"].disabled).toBe(true);
		expect(page.nodes["send-input"].disabled).toBe(true);
		expect(page.nodes["composer-help"].textContent).toBe("");
		page.transport.disconnect();
		expect(page.nodes["task-input"].hidden).toBe(false);
		expect(page.nodes["composer-help"].textContent).toBe("");
	});

	it.each([
		["running", "Running", ""],
		["needs_input", "Waiting for input", ""],
		["unconfirmed", "Not confirmed running", ""],
		["response_pending", "Response sent", ""],
		["approval_required", "Waiting for approval", "Review the pending approval request."],
		["interaction_unknown", "Response outcome unknown", "Response outcome unknown. Verify delivery before retrying."],
	])("keeps the composer visible but disabled for %s without canInput", async (indicator, state, help) => {
		const blocked = { ...running, indicator, canInput: false };
		const request = vi
			.fn()
			.mockResolvedValueOnce(reply({ ok: true }))
			.mockResolvedValueOnce(reply({ kind: "projects", projects: [project] }))
			.mockResolvedValueOnce(snapshot([blocked]))
			.mockResolvedValueOnce(conversation([]));
		const page = relayPage(request);
		await ready(page);
		open(page);
		expect(page.nodes["task-input"].hidden).toBe(false);
		expect(page.nodes["task-input-text"].hidden).toBe(false);
		expect(page.nodes["task-input-text"].disabled).toBe(true);
		expect(page.nodes["send-input"].hidden).toBe(false);
		expect(page.nodes["send-input"].disabled).toBe(true);
		expect(page.nodes["task-detail-state"].textContent).toBe(state);
		expect(page.nodes["composer-help"].textContent).toBe(help);
		page.nodes["task-input-text"].value = "Do not send";
		await page.nodes["task-input"].onsubmit?.({ preventDefault() {} });
		expect(request.mock.calls.some(([, payload]) => payload?.kind === "input")).toBe(false);
	});

	it("enables the waiting chat composer only when canInput returns and sends once on submit", async () => {
		const blocked = { ...running, indicator: "needs_input", canInput: false };
		const readyToReply = { ...blocked, canInput: true };
		const request = vi
			.fn()
			.mockResolvedValueOnce(reply({ ok: true }))
			.mockResolvedValueOnce(reply({ kind: "projects", projects: [project] }))
			.mockResolvedValueOnce(snapshot([blocked]))
			.mockResolvedValueOnce(conversation([]))
			.mockResolvedValueOnce(reply({ kind: "projects", projects: [project] }))
			.mockResolvedValueOnce(snapshot([readyToReply], 2))
			.mockImplementationOnce((_path, payload) => receipt(payload))
			.mockResolvedValueOnce(snapshot([readyToReply], 3));
		const page = relayPage(request);
		await ready(page);
		open(page);
		const input = page.nodes["task-input-text"];
		const send = page.nodes["send-input"];
		expect(input.disabled).toBe(true);
		await page.runTimer(30000);
		await vi.waitFor(() => expect(input.disabled).toBe(false));
		expect(page.nodes["task-input"].hidden).toBe(false);
		expect(send.disabled).toBe(true);
		input.value = "A reply";
		input.oninput?.();
		expect(send.disabled).toBe(false);
		expect(request.mock.calls.some(([, payload]) => payload?.kind === "input")).toBe(false);
		await page.nodes["task-input"].onsubmit?.({ preventDefault() {} });
		const sends = request.mock.calls.filter(([, payload]) => payload?.kind === "input");
		expect(sends).toHaveLength(1);
		expect(sends[0][1]).toMatchObject({ text: "A reply", sessionInstanceId: "session-1", launchId: "launch-1" });
		expect(input.value).toBe("");
		expect(send.disabled).toBe(true);
	});

	it("keeps a draft visible through an approval wait and allows Send only after permission returns", async () => {
		const approval = { ...running, indicator: "approval_required", canInput: false };
		const request = vi
			.fn()
			.mockResolvedValueOnce(reply({ ok: true }))
			.mockResolvedValueOnce(reply({ kind: "projects", projects: [project] }))
			.mockResolvedValueOnce(snapshot([running]))
			.mockResolvedValueOnce(conversation([]))
			.mockResolvedValueOnce(reply({ kind: "projects", projects: [project] }))
			.mockResolvedValueOnce(snapshot([approval], 2))
			.mockResolvedValueOnce(reply({ kind: "projects", projects: [project] }))
			.mockResolvedValueOnce(snapshot([running], 3));
		const page = relayPage(request);
		await ready(page);
		open(page);
		page.nodes["task-input-text"].value = "Unsent draft";
		page.nodes["task-input-text"].oninput?.();
		expect(page.nodes["send-input"].disabled).toBe(false);
		await page.runTimer(30000);
		await vi.waitFor(() => expect(page.nodes["task-input-text"].disabled).toBe(true));
		expect(page.nodes["task-input"].hidden).toBe(false);
		expect(page.nodes["send-input"].disabled).toBe(true);
		await page.nodes["task-input"].onsubmit?.({ preventDefault() {} });
		expect(request.mock.calls.some(([, payload]) => payload?.kind === "input")).toBe(false);
		await page.runTimer(30000);
		await vi.waitFor(() => expect(page.nodes["send-input"].disabled).toBe(false));
		expect(page.nodes["task-input-text"].value).toBe("Unsent draft");
		expect(page.nodes["composer-help"].textContent).toBe("");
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
		expect(page.nodes["stop-confirm"].open).toBe(true);
		expect(page.nodes["stop-confirm-title"].textContent).toBe(running.title);
		expect(page.nodes["stop-confirm-project"].title).toBe("Demo");
		expect(page.nodes["stop-task"].attributes["aria-expanded"]).toBe("true");
		expect(request.mock.calls.filter(([, payload]) => payload?.kind === "stop")).toHaveLength(0);
		await page.runTimer(30000);
		await vi.waitFor(() => expect(page.nodes["stop-confirm"].open).toBe(false));
		page.nodes["confirm-stop"].onclick?.();
		expect(request.mock.calls.filter(([, payload]) => payload?.kind === "stop")).toHaveLength(0);
		page.nodes["stop-task"].onclick?.();
		page.nodes["cancel-stop"].onclick?.();
		expect(page.nodes["stop-confirm"].open).toBe(false);
		page.nodes["stop-task"].onclick?.();
		page.emit("keydown", { key: "Escape" });
		expect(page.nodes["stop-confirm"].open).toBe(false);
		page.nodes["stop-task"].onclick?.();
		page.emit("pointerdown", { target: page.nodes["thread-scroller"] });
		expect(page.nodes["stop-confirm"].open).toBe(false);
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

	it("cancels Stop when the exact task title changes and keeps the full identity scrollable", async () => {
		const longTitle = "Confirm the exact task with a deliberately lengthy title, not a clipped task name";
		const renamed = { ...running, title: "Different task name" };
		const request = vi
			.fn()
			.mockResolvedValueOnce(reply({ ok: true }))
			.mockResolvedValueOnce(reply({ kind: "projects", projects: [project] }))
			.mockResolvedValueOnce(snapshot([{ ...running, title: longTitle, taskColor: "#123abc" }]))
			.mockResolvedValueOnce(conversation([]))
			.mockResolvedValueOnce(reply({ kind: "projects", projects: [project] }))
			.mockResolvedValueOnce(snapshot([renamed], 2));
		const page = relayPage(request);
		await ready(page);
		open(page);
		page.nodes["stop-task"].onclick?.();
		expect(page.nodes["stop-confirm"].open).toBe(true);
		expect(page.nodes["stop-confirm-title"].textContent).toBe(longTitle);
		expect(page.nodes["stop-confirm-task"].style.getPropertyValue("--phone-task-tint")).toBe("#123abc");
		expect(mobileHtml).toContain('id="stop-confirm" aria-labelledby="stop-confirm-heading"');
		expect(mobileCss).toMatch(/#stop-confirm[^{]*\{[^}]*max-height:[^;]*dvh[^}]*overflow-y:auto/);
		expect(mobileCss).toMatch(/#stop-confirm-title[^{]*\{[^}]*white-space:normal/);
		expect(mobileCss).toMatch(/#stop-confirm [^{]*button[^{]*\{[^}]*min-height:var\(--phone-control-target\)/);
		await page.runTimer(30000);
		await vi.waitFor(() => expect(page.nodes["stop-confirm"].open).toBe(false));
		page.nodes["confirm-stop"].onclick?.();
		expect(request.mock.calls.filter(([, payload]) => payload?.kind === "stop")).toHaveLength(0);
		page.nodes["stop-task"].onclick?.();
		expect(page.nodes["stop-confirm-task"].style.getPropertyValue("--phone-task-tint")).toBe("");
		page.nodes["cancel-stop"].onclick?.();
	});

	it("opens task actions in a dialog and closes them without changing the thread", async () => {
		const request = vi
			.fn()
			.mockResolvedValueOnce(reply({ ok: true }))
			.mockResolvedValueOnce(reply({ kind: "projects", projects: [project] }))
			.mockResolvedValueOnce(snapshot([running]))
			.mockResolvedValueOnce(conversation([]));
		const page = relayPage(request);
		await ready(page);
		open(page);
		expect(mobileHtml).toContain('<dialog id="task-actions-dialog"');
		expect(mobileHtml).toContain('id="trash-task"');
		expect(mobileHtml).toContain('id="stop-task"');
		page.nodes["task-actions"].onclick?.();
		expect(page.nodes["task-actions-dialog"].showModal).toHaveBeenCalledOnce();
		expect(page.nodes["task-actions-dialog"].open).toBe(true);
		page.nodes["close-task-actions"].onclick?.();
		expect(page.nodes["task-actions-dialog"].close).toHaveBeenCalledOnce();
		expect(page.nodes["task-actions-dialog"].open).toBe(false);
	});

	it("confirms a scoped Trash gesture without losing the thread to stale snapshots or leaving a Back entry", async () => {
		const pending = deferred<ReturnType<typeof reply>>();
		const nextTask = { ...saved, taskId: "next-task", title: "Next task" };
		const request = vi
			.fn()
			.mockResolvedValueOnce(reply({ ok: true }))
			.mockResolvedValueOnce(reply({ kind: "projects", projects: [project] }))
			.mockResolvedValueOnce(
				snapshot([{ ...running, shared: true, taskColor: "#6EDBBF" }], 3, { trashEnabled: true }),
			)
			.mockResolvedValueOnce(conversation([]))
			.mockReturnValueOnce(pending.promise)
			.mockResolvedValueOnce(snapshot([nextTask], 4, { trashEnabled: true }))
			.mockResolvedValueOnce(conversation([], { taskId: nextTask.taskId }));
		const page = relayPage(request);
		await ready(page);
		open(page);
		const delayedBack: Array<() => void> = [];
		page.history.back.mockImplementation(() =>
			delayedBack.push(() => {
				page.history.state = null;
				page.emit("popstate");
			}),
		);
		await vi.waitFor(() => expect(page.nodes["trash-task"].disabled).toBe(false));
		page.nodes["trash-task"].onclick?.();
		expect(page.nodes["trash-confirm-panel"].hidden).toBe(false);
		expect(page.nodes["trash-confirm-workspace"].textContent).toBe("Shared");
		expect(page.nodes["trash-confirm-task"].style.getPropertyValue("--phone-task-tint")).toBe("#6EDBBF");
		expect(request.mock.calls.filter(([, payload]) => payload?.kind === "trash")).toHaveLength(0);
		page.nodes["cancel-trash-action"].onclick?.();
		expect(page.nodes["trash-dialog"].open).toBe(false);
		page.nodes["trash-task"].onclick?.();
		page.nodes["confirm-trash-action"].onclick?.();
		await vi.waitFor(() => expect(request.mock.calls.some(([, payload]) => payload?.kind === "trash")).toBe(true));
		const payload = request.mock.calls.find(([, candidate]) => candidate?.kind === "trash")?.[1];
		expect(payload).toMatchObject({
			kind: "trash",
			projectId: project.projectId,
			projectToken: project.projectToken,
			taskId: running.taskId,
			taskCreatedAt: running.taskCreatedAt,
			expectedRevision: 3,
			sourceColumnId: "in_progress",
			sessionInstanceId: "session-1",
			launchId: "launch-1",
		});
		expect(page.nodes["task-detail"].hidden).toBe(false);
		pending.resolve(receipt(payload));
		await vi.waitFor(() => expect(page.nodes["task-detail"].hidden).toBe(true));
		expect(page.history.back).toHaveBeenCalledOnce();
		await vi.waitFor(() => expect(page.nodes["conversation-list"].textContent).toContain("Next task"));
		expect(page.nodes["relay-operation-status"].textContent).not.toContain("no longer available");
		open(page);
		delayedBack[0]();
		expect(page.nodes["task-detail"].hidden).toBe(false);
		expect(page.nodes["task-detail-title"].textContent).toBe("Next task");
	});

	it("closes a missing task while its Trash receipt is unknown, then reconciles the original operation ID", async () => {
		const request = vi
			.fn()
			.mockResolvedValueOnce(reply({ ok: true }))
			.mockResolvedValueOnce(reply({ kind: "projects", projects: [project] }))
			.mockResolvedValueOnce(snapshot([running], 3, { trashEnabled: true }))
			.mockResolvedValueOnce(conversation([]))
			.mockImplementationOnce((_path, payload) => receipt(payload, "unknown"))
			.mockResolvedValueOnce(snapshot([], 4, { trashEnabled: true }))
			.mockImplementationOnce((_path, payload) =>
				reply({
					kind: "operation",
					...project,
					operation: { operationId: payload.operationId, status: "completed", outcomeCode: "completed" },
				}),
			);
		const page = relayPage(request);
		await ready(page);
		open(page);
		page.nodes["trash-task"].onclick?.();
		page.nodes["confirm-trash-action"].onclick?.();
		await vi.waitFor(() => expect(page.nodes["relay-operation-status"].textContent).toContain("Check status"));
		page.transport.dirty();
		await page.runTimer(80);
		await vi.waitFor(() => expect(page.nodes["task-detail"].hidden).toBe(true));
		expect(page.nodes["relay-operation-status"].textContent).not.toContain("no longer available");
		page.nodes["relay-operation-status"].children[0].onclick?.();
		await vi.waitFor(() => expect(page.history.back).toHaveBeenCalledOnce());
		const mutation = request.mock.calls.find(([, payload]) => payload?.kind === "trash")?.[1];
		expect(request.mock.calls.find(([, payload]) => payload?.kind === "operation")?.[1].operationId).toBe(
			mutation.operationId,
		);
		expect(request.mock.calls.filter(([, payload]) => payload?.kind === "trash")).toHaveLength(1);
	});

	it.each(["open", "closed"])("resumes after pagehide with the Trash dialog %s", async (state) => {
		const pending = deferred<ReturnType<typeof reply>>();
		const resumed = deferred<ReturnType<typeof reply>>();
		const list = (title: string) =>
			reply({ kind: "trashList", ...project, revision: 3, tasks: [{ taskId: "old", taskCreatedAt: 2, title }] });
		const request = vi
			.fn()
			.mockResolvedValueOnce(reply({ ok: true }))
			.mockResolvedValueOnce(reply({ kind: "projects", projects: [project] }))
			.mockResolvedValueOnce(snapshot([], 3, { trashEnabled: true }))
			.mockReturnValueOnce(pending.promise)
			.mockResolvedValueOnce(reply({ kind: "projects", projects: [project] }))
			.mockReturnValueOnce(resumed.promise)
			.mockResolvedValueOnce(list("Fresh Trash"));
		const page = relayPage(request);
		await ready(page);
		page.nodes["open-trash"].onclick?.();
		await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(4));
		expect(page.nodes["trash-status"].textContent).toContain("Loading Trash");
		page.emit("pagehide");
		page.emit("pageshow");
		pending.resolve(list("Stale Trash"));
		await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(6));
		expect(page.nodes["trash-status"].textContent).not.toContain("Loading Trash");
		expect(page.nodes["trash-list"].children).toHaveLength(0);
		if (state === "closed") page.nodes["close-trash"].onclick?.();
		resumed.resolve(snapshot([running], 3, { trashEnabled: true }));
		await ready(page);
		if (state === "open") {
			await vi.waitFor(() => expect(page.nodes["trash-list"].textContent).toContain("Fresh Trash"));
			expect(page.nodes["trash-status"].textContent).toBe("");
			expect(request.mock.calls[6][1]).toEqual({
				kind: "trashList",
				projectId: project.projectId,
				projectToken: project.projectToken,
			});
		}
		expect(page.nodes["trash-dialog"].open).toBe(state === "open");
		expect(request).toHaveBeenCalledTimes(state === "open" ? 7 : 6);
	});

	it("retries a suspended Trash list only once even if the read disconnects the relay", async () => {
		const pending = deferred<ReturnType<typeof reply>>();
		let lists = 0;
		const request = vi.fn(async (_path: string, payload: { kind: string }) => {
			if (payload.kind === "projects") return reply({ kind: "projects", projects: [project] });
			if (payload.kind === "snapshot") return snapshot([], 3, { trashEnabled: true });
			if (payload.kind === "trashList") {
				if (++lists === 2) return pending.promise;
				return reply({ kind: "trashList", ...project, revision: 3, tasks: [saved] });
			}
			return reply({ ok: true });
		});
		const page = relayPage(request);
		await ready(page);
		page.nodes["open-trash"].onclick?.();
		await vi.waitFor(() => expect(page.nodes["trash-list"].children).toHaveLength(1));
		page.emit("pagehide");
		page.emit("pageshow");
		await vi.waitFor(() => expect(lists).toBe(2));
		page.transport.disconnect();
		pending.resolve(reply({ kind: "error" }, 503));
		await page.runTimer(1000);
		await ready(page);
		expect(lists).toBe(2);
		expect(page.nodes["trash-status"].textContent).toContain("Refresh Trash");
		await page.nodes["refresh-trash"].onclick?.();
		await vi.waitFor(() => expect(page.nodes["trash-list"].children).toHaveLength(1));
		expect(lists).toBe(3);
	});

	it.each(["trash", "restore"])("dismisses %s confirmation on visibility loss before catch-up", async (kind) => {
		const next = deferred<ReturnType<typeof reply>>();
		const state = snapshot([running], 3, { trashEnabled: true });
		let snapshots = 0;
		const request = vi.fn(async (_path: string, payload: { kind: string }) => {
			if (payload.kind === "projects") return reply({ kind: "projects", projects: [project] });
			if (payload.kind === "snapshot") return ++snapshots === 1 ? state : next.promise;
			if (payload.kind === "conversation") return conversation([]);
			if (payload.kind === "trashList") return reply({ kind: "trashList", ...project, revision: 3, tasks: [saved] });
			return reply({ ok: true });
		});
		const page = relayPage(request);
		await ready(page);
		if (kind === "trash") {
			open(page);
			page.nodes["task-input-text"].value = "Draft";
			page.nodes["task-input-text"].oninput?.();
			page.nodes["trash-task"].onclick?.();
		} else {
			page.nodes["open-trash"].onclick?.();
			await vi.waitFor(() => expect(page.nodes["trash-list"].children).toHaveLength(1));
			page.nodes["trash-list"].querySelector("button")?.onclick?.();
		}
		expect(page.nodes["trash-confirm-panel"].hidden).toBe(false);
		page.document.hidden = true;
		page.emit("visibilitychange");
		page.document.hidden = false;
		page.emit("visibilitychange");
		await vi.waitFor(() => expect(snapshots).toBe(2));
		expect(page.nodes["trash-dialog"].open).toBe(false);
		page.nodes["confirm-trash-action"].onclick?.();
		next.resolve(state);
		await ready(page);
		expect(request.mock.calls.some(([, payload]) => payload.kind === kind)).toBe(false);
		if (kind === "trash") expect(page.nodes["task-input-text"].value).toBe("Draft");
	});

	it("drops a Restore confirmation on pagehide even if the resumed project revision is unchanged", async () => {
		const request = vi.fn(async (_path: string, payload: { kind: string }) => {
			if (payload.kind === "projects") return reply({ kind: "projects", projects: [project] });
			if (payload.kind === "snapshot") return snapshot([], 3, { trashEnabled: true });
			if (payload.kind === "trashList") return reply({ kind: "trashList", ...project, revision: 3, tasks: [saved] });
			return reply({ ok: true });
		});
		const page = relayPage(request);
		await ready(page);
		page.nodes["open-trash"].onclick?.();
		await vi.waitFor(() => expect(page.nodes["trash-list"].children).toHaveLength(1));
		page.nodes["trash-list"].querySelector("button")?.onclick?.();
		expect(page.nodes["trash-confirm-panel"].hidden).toBe(false);
		page.emit("pagehide");
		page.emit("pageshow");
		await ready(page);
		expect(page.nodes["trash-dialog"].open).toBe(false);
		expect(page.nodes["trash-list"].children).toHaveLength(0);
		expect(request.mock.calls.slice(4).map(([, payload]) => payload.kind)).toEqual(["projects", "snapshot"]);
	});

	it.each(["stale", "error"])("can refresh Trash after a %s list response", async (failure) => {
		const entry = { taskId: "old-task", taskCreatedAt: 20, title: "Old task" };
		const list = (revision: number) => reply({ kind: "trashList", ...project, revision, tasks: [entry] });
		const request = vi
			.fn()
			.mockResolvedValueOnce(reply({ ok: true }))
			.mockResolvedValueOnce(reply({ kind: "projects", projects: [project] }))
			.mockResolvedValueOnce(snapshot([saved], 3, { trashEnabled: true }))
			.mockResolvedValueOnce(failure === "stale" ? list(4) : reply({ kind: "error" }, 500))
			.mockResolvedValueOnce(snapshot([saved], 4, { trashEnabled: true }))
			.mockResolvedValueOnce(list(4));
		const page = relayPage(request);
		await ready(page);
		page.nodes["open-trash"].onclick?.();
		await vi.waitFor(() => expect(page.nodes["trash-status"].textContent).toMatch(/(Tasks changed|Could not load)/));
		expect(page.nodes["trash-list-panel"].hidden).toBe(false);
		await page.nodes["refresh-trash"].onclick?.();
		await vi.waitFor(() => expect(page.nodes["trash-list"].textContent).toContain(entry.title));
		expect(page.nodes["trash-status"].textContent).toBe("");
	});

	it("restores only a fresh Trash-list identity and refuses stale confirmations after a snapshot revision changes", async () => {
		const list = reply({
			kind: "trashList",
			...project,
			revision: 3,
			tasks: [{ taskId: "old-task", taskCreatedAt: 20, title: "Old task" }],
		});
		const request = vi
			.fn()
			.mockResolvedValueOnce(reply({ ok: true }))
			.mockResolvedValueOnce(reply({ kind: "projects", projects: [project] }))
			.mockResolvedValueOnce(snapshot([saved], 3, { trashEnabled: true }))
			.mockResolvedValueOnce(list)
			.mockResolvedValueOnce(snapshot([saved], 4, { trashEnabled: true }));
		const page = relayPage(request);
		await ready(page);
		page.nodes["open-trash"].onclick?.();
		await vi.waitFor(() => expect(page.nodes["trash-list"].children).toHaveLength(1));
		expect(page.nodes["trash-list"].children[0].className).toBe("phone-task-card phone-task-card--list");
		const restore = () =>
			page.nodes["trash-list"].querySelectorAll("button").find((button) => button.textContent === "Restore");
		expect(restore()).toBeDefined();
		restore()?.onclick?.();
		expect(page.nodes["trash-confirm-title"].textContent).toBe("Old task");
		page.nodes["cancel-trash-action"].onclick?.();
		restore()?.onclick?.();
		page.transport.dirty();
		await page.runTimer(80);
		await vi.waitFor(() => expect(page.nodes["trash-confirm-panel"].hidden).toBe(true));
		page.nodes["confirm-trash-action"].onclick?.();
		expect(request.mock.calls.filter(([, payload]) => payload?.kind === "restore")).toHaveLength(0);
		expect(page.nodes["trash-list"].children).toHaveLength(0);
	});

	it("uses a fresh confirmed Trash list for restore and keeps unknown receipts for status reconciliation", async () => {
		const entry = {
			taskId: "old-task",
			taskCreatedAt: 20,
			title: `A deliberately long title ${"that remains intact in confirmation ".repeat(4)}with <b>plain text</b>`,
			branch: "restore/prior-work",
			taskColor: "#B3A5FF",
		};
		const request = vi
			.fn()
			.mockResolvedValueOnce(reply({ ok: true }))
			.mockResolvedValueOnce(reply({ kind: "projects", projects: [project] }))
			.mockResolvedValueOnce(snapshot([saved], 3, { trashEnabled: true }))
			.mockResolvedValueOnce(reply({ kind: "trashList", ...project, revision: 3, tasks: [entry] }))
			.mockImplementationOnce((_path, payload) => receipt(payload, "unknown"));
		const page = relayPage(request);
		await ready(page);
		page.nodes["open-trash"].onclick?.();
		await vi.waitFor(() => expect(page.nodes["trash-list"].children).toHaveLength(1));
		const restore = page.nodes["trash-list"]
			.querySelectorAll("button")
			.find((button) => button.textContent === "Restore");
		expect(restore?.attributes["aria-label"]).toBe(`Restore ${entry.title}, ${entry.branch}`);
		expect(page.nodes["trash-list"].children[0].style.getPropertyValue("--phone-task-tint")).toBe(entry.taskColor);
		expect(page.nodes["trash-list"].querySelector(".phone-task-branch-label")?.textContent).toBe(entry.branch);
		restore?.onclick?.();
		expect(page.nodes["trash-confirm-title"].textContent).toBe(entry.title);
		expect(page.nodes["trash-confirm-workspace"].textContent).toBe(entry.branch);
		expect(page.nodes["trash-confirm-task"].style.getPropertyValue("--phone-task-tint")).toBe(entry.taskColor);
		page.nodes["confirm-trash-action"].onclick?.();
		await vi.waitFor(() => expect(request.mock.calls.some(([, payload]) => payload?.kind === "restore")).toBe(true));
		const payload = request.mock.calls.find(([, candidate]) => candidate?.kind === "restore")?.[1];
		expect(payload).toMatchObject({
			kind: "restore",
			projectId: project.projectId,
			projectToken: project.projectToken,
			taskId: entry.taskId,
			taskCreatedAt: entry.taskCreatedAt,
			expectedRevision: 3,
		});
		await vi.waitFor(() => expect(page.nodes["relay-operation-status"].textContent).toContain("Check status"));
		expect(page.nodes["open-trash"].disabled).toBe(true);
		request.mockResolvedValueOnce(
			reply({ kind: "operation", ...project, operation: { operationId: payload.operationId, status: "completed" } }),
		);
		page.nodes["relay-operation-status"].querySelector("button")?.onclick?.();
		await vi.waitFor(() => expect(page.nodes["relay-operation-status"].textContent).toBe(""));
		expect(page.nodes["open-trash"].disabled).toBe(false);
		expect(request.mock.calls.at(-1)?.[1]).toMatchObject({ kind: "operation", operationId: payload.operationId });
		expect(request.mock.calls.filter(([, candidate]) => candidate?.kind === "restore")).toHaveLength(1);
	});

	it("keeps interrupted status, history fallback and Stop without redundant reply guidance", async () => {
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
		expect(page.nodes["composer-help"].textContent).toBe("");
		expect(page.nodes["task-input"].hidden).toBe(false);
		expect(page.nodes["task-input-text"].disabled).toBe(true);
		expect(page.nodes["send-input"].disabled).toBe(true);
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

	it("rearms discovery when hidden and shown during bootstrap receipt reconciliation", async () => {
		const pending = deferred<ReturnType<typeof reply>>();
		let snapshots = 0;
		const request = vi.fn(async (_path: string, payload: { kind: string; operationId: string }) => {
			if (payload.kind === "projects") return reply({ kind: "projects", projects: [project] });
			if (payload.kind === "snapshot") return snapshot(++snapshots >= 3 ? [saved] : []);
			if (payload.kind === "create") return receipt(payload, "unknown");
			if (payload.kind === "operation") return pending.promise;
			return reply({ ok: true });
		});
		const page = relayPage(request, { title: "Draft", prompt: "Do work" });
		await ready(page);
		await page.nodes["new-task-form"].onsubmit?.({ preventDefault() {}, submitter: page.nodes["create-task"] });
		page.transport.resumed();
		await vi.waitFor(() => expect(request.mock.calls.at(-1)?.[1].kind).toBe("operation"));
		const operationId = request.mock.calls.at(-1)?.[1].operationId;
		const watchdogs = () => page.timers.filter((timer) => !timer.canceled && timer.delay === 30000);
		expect(watchdogs()).toHaveLength(1);
		page.document.hidden = true;
		page.emit("visibilitychange");
		expect(watchdogs()).toHaveLength(0);
		page.document.hidden = false;
		page.emit("visibilitychange");
		pending.resolve(reply({ kind: "operation", ...project, operation: { operationId, status: "completed" } }));
		await vi.waitFor(() => expect(page.nodes["relay-operation-status"].textContent).toBe(""));
		expect(watchdogs()).toHaveLength(1);
		await page.runTimer(30000);
		await vi.waitFor(() => expect(page.nodes["conversation-list"].textContent).toContain(saved.title));
		expect(request.mock.calls.filter(([, payload]) => payload.kind === "create")).toHaveLength(1);
		expect(request.mock.calls.some(([, payload]) => payload.kind === "start")).toBe(false);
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

describe("mobile live session settings", () => {
	const current = { agentId: "pi", model: "model-a", provider: "provider-a", thinking: "low" };
	const catalog = {
		agentId: "pi",
		models: [
			{ id: "model-a", provider: "provider-a", label: "Current", levels: ["low", "high"] },
			{ id: "model-b", provider: "provider-b", label: "Long model name ".repeat(16), levels: ["low", "high"] },
		],
		levels: ["low", "high"],
	};
	const read = (payload: Record<string, unknown>, overrides: Record<string, unknown> = {}) =>
		reply({
			kind: "liveSettings",
			...project,
			taskId: running.taskId,
			taskCreatedAt: running.taskCreatedAt,
			sessionInstanceId: running.sessionInstanceId,
			launchId: running.launchId,
			status: "ready",
			current,
			catalog,
			...payload,
			...overrides,
		});
	function livePage(readResponse: (payload: Record<string, unknown>) => Promise<ReturnType<typeof reply>>) {
		const request = vi.fn(async (_path: string, payload: Record<string, unknown>) => {
			if (payload.kind === "projects") return reply({ kind: "projects", projects: [project] });
			if (payload.kind === "snapshot")
				return snapshot([{ ...running, launch: { agentId: "pi", model: "saved-model", thinking: "high" } }], 1, {
					launchAgentId: "pi",
				});
			if (payload.kind === "conversation") return conversation([]);
			if (payload.kind === "liveSettings") return readResponse(payload);
			if (payload.kind === "changeLiveSettings")
				return reply({
					kind: "mutation",
					...project,
					operation: { operationId: payload.operationId, status: "completed", outcomeCode: "completed" },
				});
			return reply({ ok: true });
		});
		const page = relayPage(request);
		return { page, request };
	}
	async function enter(page: ReturnType<typeof relayPage>) {
		await ready(page);
		open(page);
		page.nodes["task-actions"].onclick?.();
		page.nodes["open-live-settings"].onclick?.();
		await vi.waitFor(() => expect(page.nodes["live-settings-dialog"].open).toBe(true));
	}

	it("keeps saved Launch read-only and fetches effective settings only on explicit opening", async () => {
		const { page, request } = livePage(async (payload) => read(payload));
		await ready(page);
		open(page);
		expect(page.nodes["mobile-launch-summary"].textContent).toContain("saved-model");
		expect(request.mock.calls.filter(([, payload]) => payload.kind === "liveSettings")).toHaveLength(0);
		page.nodes["task-actions"].onclick?.();
		page.nodes["open-live-settings"].onclick?.();
		await vi.waitFor(() =>
			expect(page.nodes["live-settings-model"].value).toBe(JSON.stringify(["model-a", "provider-a"])),
		);
		expect(page.nodes["live-settings-thinking"].value).toBe("low");
		expect(page.nodes["live-settings-status"].textContent).toBe("");
		expect(page.nodes["live-settings-model-field"].hidden).toBe(false);
		expect(page.nodes["mobile-launch-summary"].textContent).toContain("saved-model");
		expect(request.mock.calls.filter(([, payload]) => payload.kind === "liveSettings")[0]?.[1]).toMatchObject({
			projectId: project.projectId,
			projectToken: project.projectToken,
			taskId: running.taskId,
			taskCreatedAt: running.taskCreatedAt,
			sessionInstanceId: running.sessionInstanceId,
			launchId: running.launchId,
		});
		expect(page.nodes["live-settings-model"].children).toHaveLength(2);
		expect(mobileHtml).not.toContain('id="refresh-live-settings"');
		expect(mobileHtml).not.toContain('id="live-settings-current"');
		expect(mobileHtml).not.toContain('id="live-settings-task"');
		expect(mobileHtml.indexOf('id="mobile-launch-summary"')).toBeLessThan(
			mobileHtml.indexOf('id="open-live-settings"'),
		);
		expect(mobileHtml).toContain('aria-label="Close model and thinking"');
		expect(mobileCss).toMatch(/#apply-live-settings\s*\{[^}]*width:100%/);
	});

	it("keeps a failed Apply notice through busy readback and an automatic ready retry", async () => {
		let reads = 0;
		const request = vi.fn(async (_path: string, payload: Record<string, unknown>) => {
			if (payload.kind === "projects") return reply({ kind: "projects", projects: [project] });
			if (payload.kind === "snapshot") return snapshot([{ ...running, state: "review", indicator: "review_ready" }]);
			if (payload.kind === "conversation") return conversation([]);
			if (payload.kind === "liveSettings") return read(payload, ++reads === 2 ? { status: "busy" } : {});
			if (payload.kind === "changeLiveSettings")
				return reply({
					kind: "mutation",
					...project,
					operation: { operationId: payload.operationId, status: "failed", outcomeCode: "failed" },
				});
			return reply({ ok: true });
		});
		const page = relayPage(request);
		await enter(page);
		const model = page.nodes["live-settings-model"];
		await vi.waitFor(() => expect(model.value).toBe(JSON.stringify(["model-a", "provider-a"])));
		model.value = JSON.stringify(["model-b", "provider-b"]);
		model.onchange?.();
		page.nodes["apply-live-settings"].onclick?.();
		await vi.waitFor(() => expect(reads).toBe(3));
		expect(model.value).toBe(JSON.stringify(["model-a", "provider-a"]));
		expect(page.nodes["live-settings-status"].textContent).toBe("Change not applied.");
		expect(request.mock.calls.filter(([, p]) => p.kind === "changeLiveSettings")).toHaveLength(1);
	});

	it("submits full expected and choice once, then re-reads confirmed effective settings", async () => {
		let effective = current;
		const { page, request } = livePage(async (payload) => read(payload, { current: effective }));
		request.mockImplementation(async (_path, payload: Record<string, unknown>) => {
			if (payload.kind === "projects") return reply({ kind: "projects", projects: [project] });
			if (payload.kind === "snapshot")
				return snapshot([{ ...running, launch: { agentId: "pi", model: "saved-model" } }], 1, {
					launchAgentId: "pi",
				});
			if (payload.kind === "conversation") return conversation([]);
			if (payload.kind === "liveSettings") return read(payload, { current: effective });
			if (payload.kind === "changeLiveSettings") {
				effective = payload.choice as typeof current;
				return reply({
					kind: "mutation",
					...project,
					operation: { operationId: payload.operationId, status: "completed", outcomeCode: "completed" },
				});
			}
			return reply({ ok: true });
		});
		await enter(page);
		await vi.waitFor(() =>
			expect(page.nodes["live-settings-model"].value).toBe(JSON.stringify(["model-a", "provider-a"])),
		);
		page.nodes["live-settings-model"].value = JSON.stringify(["model-b", "provider-b"]);
		page.nodes["live-settings-model"].onchange?.();
		page.nodes["live-settings-thinking"].value = "high";
		page.nodes["live-settings-thinking"].onchange?.();
		expect(page.nodes["apply-live-settings"].disabled).toBe(false);
		page.nodes["apply-live-settings"].onclick?.();
		await vi.waitFor(() =>
			expect(page.nodes["live-settings-model"].value).toBe(JSON.stringify(["model-b", "provider-b"])),
		);
		expect(page.nodes["live-settings-thinking"].value).toBe("high");
		expect(page.nodes["live-settings-status"].textContent).toBe("");
		const mutations = request.mock.calls.filter(([, payload]) => payload.kind === "changeLiveSettings");
		expect(mutations).toHaveLength(1);
		expect(mutations[0]?.[1]).toMatchObject({
			projectId: project.projectId,
			projectToken: project.projectToken,
			taskId: running.taskId,
			taskCreatedAt: running.taskCreatedAt,
			sessionInstanceId: running.sessionInstanceId,
			launchId: running.launchId,
			expected: current,
			choice: { agentId: "pi", model: "model-b", provider: "provider-b", thinking: "high" },
		});
		expect(request.mock.calls.filter(([, payload]) => payload.kind === "liveSettings")).toHaveLength(2);
		expect(page.nodes["mobile-launch-summary"].textContent).toContain("saved-model");
	});

	it.each(["busy", "unsupported", "unknown"])("does not offer Apply for %s read results", async (status) => {
		const { page, request } = livePage(async (payload) =>
			read(payload, { status, current: undefined, catalog: undefined }),
		);
		await enter(page);
		await vi.waitFor(() => expect(page.nodes["live-settings-status"].textContent).not.toContain("Reading"));
		expect(page.nodes["live-settings-model-field"].hidden).toBe(true);
		expect(page.nodes["apply-live-settings"].disabled).toBe(true);
		expect(request.mock.calls.filter(([, payload]) => payload.kind === "changeLiveSettings")).toHaveLength(0);
		if (status === "unsupported") expect(page.nodes["open-live-settings"].hidden).toBe(true);
	});

	it("hides the action for a known non-Pi launch without requesting settings", async () => {
		const { page, request } = livePage(async (payload) => read(payload));
		request.mockImplementation(async (_path, payload: Record<string, unknown>) => {
			if (payload.kind === "projects") return reply({ kind: "projects", projects: [project] });
			if (payload.kind === "snapshot") return snapshot([{ ...running, launch: { agentId: "codex" } }]);
			if (payload.kind === "conversation") return conversation([]);
			if (payload.kind === "liveSettings") return read(payload);
			return reply({ ok: true });
		});
		await ready(page);
		open(page);
		expect(page.nodes["open-live-settings"].hidden).toBe(true);
		page.nodes["open-live-settings"].onclick?.();
		expect(request.mock.calls.filter(([, payload]) => payload.kind === "liveSettings")).toHaveLength(0);
	});

	it.each(["ready", "busy"])(
		"bounds the %s follow-up when a ready snapshot precedes a queued busy reply",
		async (status) => {
			const next = deferred<ReturnType<typeof reply>>();
			const idle = { ...running, state: "review", indicator: "review_ready" };
			let snapshots = 0;
			let reads = 0;
			const request = vi.fn(async (_path: string, payload: Record<string, unknown>) => {
				if (payload.kind === "projects") return reply({ kind: "projects", projects: [project] });
				if (payload.kind === "snapshot") return ++snapshots === 1 ? snapshot([running]) : next.promise;
				if (payload.kind === "conversation") return conversation([]);
				if (payload.kind === "liveSettings") {
					if (++reads === 1 || (reads === 2 && status === "busy"))
						return read(payload, { status: "busy", current: undefined, catalog: undefined });
					return read(payload);
				}
				return reply({ ok: true });
			});
			const page = relayPage(request);
			await ready(page);
			open(page);
			page.transport.dirty();
			await page.runTimer(80);
			await vi.waitFor(() => expect(snapshots).toBe(2));
			page.nodes["task-actions"].onclick?.();
			page.nodes["open-live-settings"].onclick?.();
			expect(reads).toBe(0);
			next.resolve(snapshot([idle]));
			await vi.waitFor(() => expect(reads).toBe(2));
			if (status === "busy") {
				expect(page.nodes["live-settings-status"].textContent).toContain("Reopen");
				expect(page.nodes["apply-live-settings"].disabled).toBe(true);
			} else expect(page.nodes["live-settings-thinking"].value).toBe("low");
			await page.runTimer(30000);
			await vi.waitFor(() => expect(snapshots).toBe(3));
			expect(reads).toBe(2);
			expect(request.mock.calls.some(([, p]) => p.kind === "changeLiveSettings")).toBe(false);
		},
	);

	it("re-reads busy settings when input becomes available without an indicator change", async () => {
		const idle = { ...running, state: "review", indicator: "review_ready" };
		let allowed = false;
		const request = vi.fn(async (_path: string, payload: Record<string, unknown>) => {
			if (payload.kind === "projects") return reply({ kind: "projects", projects: [project] });
			if (payload.kind === "snapshot") return snapshot([{ ...idle, canInput: allowed }]);
			if (payload.kind === "conversation") return conversation([]);
			if (payload.kind === "liveSettings")
				return read(payload, allowed ? {} : { status: "busy", current: undefined, catalog: undefined });
			return reply({ ok: true });
		});
		const page = relayPage(request);
		await enter(page);
		await vi.waitFor(() => expect(page.nodes["live-settings-status"].textContent).toContain("Waiting until ready"));
		allowed = true;
		page.transport.dirty();
		await page.runTimer(80);
		await vi.waitFor(() => expect(page.nodes["live-settings-thinking"].value).toBe("low"));
		expect(request.mock.calls.filter(([, p]) => p.kind === "liveSettings")).toHaveLength(2);
	});

	it("automatically reads once when a busy selected task becomes ready", async () => {
		let finished = false;
		const { page, request } = livePage(async (payload) =>
			read(payload, finished ? {} : { status: "busy", current: undefined, catalog: undefined }),
		);
		request.mockImplementation(async (_path, payload: Record<string, unknown>) => {
			if (payload.kind === "projects") return reply({ kind: "projects", projects: [project] });
			if (payload.kind === "snapshot")
				return snapshot([
					{
						...running,
						launch: { agentId: "pi" },
						...(finished ? { state: "review", indicator: "completed" } : {}),
					},
				]);
			if (payload.kind === "conversation") return conversation([]);
			if (payload.kind === "liveSettings")
				return read(payload, finished ? {} : { status: "busy", current: undefined, catalog: undefined });
			return reply({ ok: true });
		});
		await enter(page);
		await vi.waitFor(() => expect(page.nodes["live-settings-status"].textContent).toContain("Waiting until ready"));
		expect(page.nodes["live-settings-model-field"].hidden).toBe(true);
		finished = true;
		await page.runTimer(30000);
		await vi.waitFor(() =>
			expect(page.nodes["live-settings-model"].value).toBe(JSON.stringify(["model-a", "provider-a"])),
		);
		expect(page.nodes["live-settings-status"].textContent).toBe("");
		expect(request.mock.calls.filter(([, payload]) => payload.kind === "liveSettings")).toHaveLength(2);
		await page.runTimer(30000);
		expect(request.mock.calls.filter(([, payload]) => payload.kind === "liveSettings")).toHaveLength(2);
	});

	it("does not expose controls for a non-Pi agent even if a runtime reports ready", async () => {
		const { page, request } = livePage(async (payload) =>
			read(payload, {
				current: { agentId: "codex", model: "codex-model", thinking: "medium" },
				catalog: {
					agentId: "codex",
					models: [{ id: "codex-model", label: "Codex", levels: ["medium"] }],
					levels: ["medium"],
				},
			}),
		);
		await enter(page);
		await vi.waitFor(() => expect(page.nodes["open-live-settings"].hidden).toBe(true));
		expect(page.nodes["live-settings-model-field"].hidden).toBe(true);
		expect(page.nodes["apply-live-settings"].disabled).toBe(true);
		expect(request.mock.calls.filter(([, payload]) => payload.kind === "changeLiveSettings")).toHaveLength(0);
	});

	it("discards an in-flight read after closing the dialog", async () => {
		const pending = deferred<ReturnType<typeof reply>>();
		const { page, request } = livePage(async () => pending.promise);
		await enter(page);
		await vi.waitFor(() =>
			expect(request.mock.calls.some(([, payload]) => payload.kind === "liveSettings")).toBe(true),
		);
		page.nodes["close-live-settings"].onclick?.();
		pending.resolve(read({}));
		await vi.waitFor(() => expect(page.nodes["live-settings-dialog"].open).toBe(false));
		expect(page.nodes["live-settings-model-field"].hidden).toBe(true);
		expect(page.nodes["apply-live-settings"].disabled).toBe(true);
	});

	it("labels an older runtime unavailable without exposing raw errors", async () => {
		const { page } = livePage(async () => reply({ kind: "error", code: "not_supported", details: "secret" }, 400));
		await enter(page);
		await vi.waitFor(() => expect(page.nodes["live-settings-status"].textContent).toContain("Update Quarterdeck"));
		expect(page.nodes["live-settings-status"].textContent).not.toContain("secret");
		expect(page.nodes["apply-live-settings"].disabled).toBe(true);
	});

	it("ignores stale reads and closes on exact-session replacement without sending", async () => {
		const pending = deferred<ReturnType<typeof reply>>();
		let replacement = false;
		const { page, request } = livePage(async () => pending.promise);
		request.mockImplementation(async (_path, payload: Record<string, unknown>) => {
			if (payload.kind === "projects") return reply({ kind: "projects", projects: [project] });
			if (payload.kind === "snapshot")
				return snapshot([
					replacement ? { ...running, sessionInstanceId: "session-2", launchId: "launch-2" } : running,
				]);
			if (payload.kind === "conversation") return conversation([]);
			if (payload.kind === "liveSettings") return pending.promise;
			return reply({ ok: true });
		});
		await enter(page);
		await vi.waitFor(() =>
			expect(request.mock.calls.some(([, payload]) => payload.kind === "liveSettings")).toBe(true),
		);
		replacement = true;
		// The transport serializes reads: resolve the first request before the snapshot.
		const timer = page.runTimer(30000);
		pending.resolve(read({}, { sessionInstanceId: "wrong-session" }));
		await timer;
		await vi.waitFor(() => expect(page.nodes["live-settings-dialog"].open).toBe(false));
		page.nodes["apply-live-settings"].onclick?.();
		expect(request.mock.calls.filter(([, payload]) => payload.kind === "changeLiveSettings")).toHaveLength(0);
	});

	it.each(["unknown", "lost acknowledgement"])("re-reads but never retries after %s", async (outcome) => {
		const { page, request } = livePage(async (payload) => read(payload));
		request.mockImplementation(async (_path, payload: Record<string, unknown>) => {
			if (payload.kind === "projects") return reply({ kind: "projects", projects: [project] });
			if (payload.kind === "snapshot") return snapshot([running]);
			if (payload.kind === "conversation") return conversation([]);
			if (payload.kind === "liveSettings") return read(payload);
			if (payload.kind === "changeLiveSettings") {
				if (outcome === "lost acknowledgement") throw new Error("private transport details");
				return reply({
					kind: "mutation",
					...project,
					operation: { operationId: payload.operationId, status: "unknown" },
				});
			}
			return reply({ ok: true });
		});
		await enter(page);
		await vi.waitFor(() =>
			expect(page.nodes["live-settings-model"].value).toBe(JSON.stringify(["model-a", "provider-a"])),
		);
		page.nodes["live-settings-model"].value = JSON.stringify(["model-b", "provider-b"]);
		page.nodes["live-settings-model"].onchange?.();
		page.nodes["apply-live-settings"].onclick?.();
		await vi.waitFor(() => expect(page.nodes["live-settings-status"].textContent).toContain("Outcome uncertain"));
		expect(page.nodes["live-settings-status"].textContent).not.toContain("private transport");
		expect(page.nodes["apply-live-settings"].disabled).toBe(true);
		expect(request.mock.calls.filter(([, payload]) => payload.kind === "changeLiveSettings")).toHaveLength(1);
		expect(request.mock.calls.filter(([, payload]) => payload.kind === "liveSettings")).toHaveLength(2);
	});
});
