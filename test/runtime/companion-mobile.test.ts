import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";
import { mobileHtml, mobileJs } from "../../src/companion/mobile.js";

class NodeStub {
	textContent = "";
	className = "";
	hidden = false;
	tabIndex = 0;
	onkeydown = (_event: { key: string; preventDefault: () => void }) => {};
	children: NodeStub[] = [];
	dataset: Record<string, string> = {};
	constructor(readonly tag = "") {}
	querySelectorAll(tag: string): NodeStub[] {
		return this.children.flatMap((child) => (child.tag === tag ? [child] : child.querySelectorAll(tag)));
	}
	focus = vi.fn();
	onclick = async () => {};
	append(...nodes: NodeStub[]) {
		this.children.push(...nodes);
	}
	replaceChildren(...nodes: NodeStub[]) {
		this.children = nodes;
	}
	setAttribute = vi.fn();
}

function page(hash: string, fetch: ReturnType<typeof vi.fn>) {
	const nodes = Object.fromEntries(
		Array.from(mobileHtml.matchAll(/\bid="([^"]+)"/g), ([, id]) => [id, new NodeStub()]),
	);
	const location = { hash, pathname: "/", search: "" };
	const replaceState = vi.fn(() => {
		location.hash = "";
	});
	const confirm = vi.fn();
	const listeners = new Map<string, () => void>();
	const document = {
		hidden: false,
		activeElement: null as NodeStub | null,
		addEventListener: (name: string, cb: () => void) => listeners.set(name, cb),
		getElementById: (id: string) => nodes[id],
		createElement: (tag: string) => new NodeStub(tag),
		createDocumentFragment: () => new NodeStub(),
	};
	const setTimeout = vi.fn((_cb: () => Promise<void>, _ms: number) => 1);
	const clearTimeout = vi.fn();
	runInNewContext(mobileJs, {
		location,
		history: { replaceState },
		document,
		setTimeout,
		clearTimeout,
		window: { addEventListener: document.addEventListener, confirm },
		URLSearchParams,
		AbortSignal,
		AbortController,
		crypto,
		fetch,
	});
	return { nodes, location, replaceState, confirm, document, listeners, setTimeout, clearTimeout };
}

const board = (tasks: unknown[]) => ({ ok: true, json: async () => ({ projectName: "Demo", tasks }) });

describe("mobile companion page", () => {
	it("strips the fragment before exchanging it once, then loads the empty board", async () => {
		const fetch = vi.fn().mockResolvedValueOnce({ ok: true }).mockResolvedValue(board([]));
		const { nodes, replaceState } = page("#pair=synthetic", fetch);
		await vi.waitFor(() => expect(nodes.status.textContent).toContain("No tasks"));
		expect(replaceState).toHaveBeenCalledWith(null, "", "/");
		expect(replaceState.mock.invocationCallOrder[0]).toBeLessThan(fetch.mock.invocationCallOrder[0]);
		expect(fetch.mock.calls.map(([path]) => path)).toEqual(["/pair", "/tasks"]);
		expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual({ token: "synthetic" });
	});

	it("shows one column, preserves status on tab changes, and supports keyboard navigation", async () => {
		const tasks = [
			{
				id: "a",
				title: "Build",
				columnId: "in_progress",
				indicator: "running",
				canStop: true,
				preview: "Compiling",
			},
			{ id: "b", title: "Check", columnId: "review", indicator: "approval_required" },
			{ id: "c", title: "Draft", columnId: "review", indicator: null, state: "review" },
		];
		const fetch = vi
			.fn()
			.mockResolvedValueOnce(board(tasks))
			.mockResolvedValueOnce({ status: 502 })
			.mockResolvedValueOnce({ status: 403 });
		const { nodes } = page("", fetch);
		await vi.waitFor(() => expect(nodes.project.textContent).toBe("Demo"));
		expect(nodes["in_progress-count"].textContent).toBe("1");
		expect(nodes["review-count"].textContent).toBe("2");
		const card = nodes.tasks.querySelectorAll("li")[0];
		expect(card.children.map((node) => node.tag)).toEqual(["h2", "p", "div"]);
		expect(card.children[1].textContent).toBe("Compiling");
		expect(card.children[2].children[1].children[1].textContent).toBe("Running");
		expect(card.querySelectorAll("button")[0].setAttribute).toHaveBeenCalledWith("aria-label", "Stop Build");
		await nodes.refresh.onclick();
		const preventDefault = vi.fn();
		nodes.in_progress.onkeydown({ key: "ArrowRight", preventDefault });
		expect(preventDefault).toHaveBeenCalledOnce();
		expect(nodes.review.focus).toHaveBeenCalledOnce();
		expect(nodes.review.tabIndex).toBe(0);
		expect(nodes.in_progress.tabIndex).toBe(-1);
		expect(nodes.review.setAttribute).toHaveBeenCalledWith("aria-selected", "true");
		expect(nodes.panel.setAttribute).toHaveBeenCalledWith("aria-labelledby", "review");
		expect(nodes.tasks.querySelectorAll("h2").map((node) => node.textContent)).toEqual(["Check", "Draft"]);
		const [check, draft] = nodes.tasks.querySelectorAll("li");
		expect(check.children[1].children[0].children[1].textContent).toBe("Waiting for approval");
		expect(draft.children).toHaveLength(1);
		expect(nodes.status.textContent).toContain("out of date");
		await nodes.refresh.onclick();
		await nodes.review.onclick();
		expect(nodes.tasks.children).toHaveLength(0);
		expect(nodes["review-count"].textContent).toBe("");
		expect(nodes.project.textContent).toBe("Project tasks");
		expect(nodes.board.hidden).toBe(true);
	});

	it("opens Review when only unstarted tasks exist, then follows an accepted Start", async () => {
		const task = {
			id: "t",
			title: "Draft",
			state: "unstarted",
			columnId: "review",
			indicator: null,
			canStart: true,
			sessionInstanceId: null,
		};
		const fetch = vi
			.fn()
			.mockResolvedValueOnce(board([task]))
			.mockResolvedValueOnce({ ok: true })
			.mockResolvedValueOnce(
				board([
					{
						...task,
						state: "running",
						columnId: "in_progress",
						indicator: "running",
						canStart: false,
						canStop: true,
					},
				]),
			);
		const { nodes } = page("", fetch);
		await vi.waitFor(() => expect(nodes.review.tabIndex).toBe(0));
		await vi.waitFor(() => expect(nodes.tasks.querySelectorAll("button")).toHaveLength(1));
		await nodes.tasks.querySelectorAll("button")[0].onclick();
		expect(JSON.parse(fetch.mock.calls[1][1].body)).toMatchObject({
			kind: "start",
			taskId: "t",
			sessionInstanceId: null,
		});
		expect(nodes.in_progress.tabIndex).toBe(0);
		expect(nodes.status.textContent).toContain("Start request accepted");
		await nodes.review.onclick();
		expect(nodes.empty.textContent).toContain("No tasks in Review");
		expect(nodes.tasks.querySelectorAll("button")).toHaveLength(0);
	});

	it("consumes a hash-only pairing navigation during an in-flight read", async () => {
		const fetch = vi
			.fn()
			.mockImplementationOnce(
				(_path, { signal }) =>
					new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(new Error()))),
			)
			.mockResolvedValueOnce({ ok: true })
			.mockResolvedValueOnce(board([]));
		const { location, listeners, nodes } = page("", fetch);
		location.hash = "#pair=later";
		listeners.get("hashchange")?.();
		expect(location.hash).toBe("");
		listeners.get("hashchange")?.();
		await vi.waitFor(() => expect(nodes.project.textContent).toBe("Demo"));
		expect(fetch.mock.calls.map(([path]) => path)).toEqual(["/tasks", "/pair", "/tasks"]);
		expect(JSON.parse(fetch.mock.calls[1][1].body)).toEqual({ token: "later" });
	});

	it("marks controls busy while polling and retries an HTML tunnel outage", async () => {
		const tasks = [
			{ id: "t", title: "Task", columnId: "review", indicator: null, state: "unstarted", canStart: true },
		];
		const fetch = vi
			.fn()
			.mockResolvedValueOnce(board(tasks))
			.mockResolvedValueOnce({ status: 502, headers: new Headers({ "content-type": "text/html" }) })
			.mockResolvedValueOnce(board(tasks));
		const { nodes, setTimeout } = page("", fetch);
		await vi.waitFor(() => expect(setTimeout).toHaveBeenCalledTimes(1));
		const button = nodes.tasks.querySelectorAll("button")[0];
		const poll = setTimeout.mock.calls[0][0]();
		expect(button.setAttribute).toHaveBeenLastCalledWith("aria-disabled", "true");
		await button.onclick();
		expect(nodes.status.textContent).toContain("in progress");
		await poll;
		expect(nodes.status.textContent).toContain("Cannot reach");
		expect(button.setAttribute).toHaveBeenLastCalledWith("aria-disabled", "false");
		await setTimeout.mock.calls[1][0]();
		expect(fetch.mock.calls.map(([path]) => path)).toEqual(["/tasks", "/tasks", "/tasks"]);
		expect(nodes.tasks.querySelectorAll("button")[0]).toBe(button);
	});

	it("polls only when visible, leaves unchanged rows intact and pauses for Access sign-in", async () => {
		const fetch = vi
			.fn()
			.mockResolvedValueOnce(board([]))
			.mockResolvedValueOnce(board([]))
			.mockResolvedValueOnce({ type: "opaqueredirect" });
		const { nodes, document, listeners, setTimeout, clearTimeout } = page("", fetch);
		await vi.waitFor(() => expect(setTimeout).toHaveBeenCalledTimes(1));
		const rows = nodes.tasks.children;
		const tick = setTimeout.mock.calls[0][0];
		document.hidden = true;
		listeners.get("visibilitychange")?.();
		expect(clearTimeout).toHaveBeenCalledWith(1);
		await tick();
		expect(fetch).toHaveBeenCalledTimes(1);
		document.hidden = false;
		listeners.get("visibilitychange")?.();
		await tick(); // A read is already in flight.
		expect(nodes.tasks.children).toBe(rows);
		expect(fetch).toHaveBeenCalledTimes(2);
		await vi.waitFor(() => expect(setTimeout).toHaveBeenCalledTimes(2));
		await tick();
		expect(nodes.status.textContent).toContain("Access login");
		await tick();
		expect(fetch).toHaveBeenCalledTimes(3);
		expect(setTimeout).toHaveBeenCalledTimes(2);
	});

	it("confirms stop, never repeats an uncertain action, and clears revoked data", async () => {
		const task = {
			id: "t",
			title: "<script>",
			columnId: "in_progress",
			indicator: "running",
			state: "running",
			preview: null,
			sessionInstanceId: "s",
			canStop: true,
			canStart: false,
		};
		const fetch = vi
			.fn()
			.mockResolvedValueOnce(board([task]))
			.mockRejectedValueOnce(new Error())
			.mockResolvedValueOnce({ status: 403 });
		const { nodes, confirm } = page("", fetch);
		await vi.waitFor(() => expect(nodes.project.textContent).toBe("Demo"));
		const row = nodes.tasks.children[0].children[0];
		expect(row.children[0].textContent).toBe(task.title);
		const stop = row.querySelectorAll("button")[0];
		await stop.onclick();
		expect(fetch).toHaveBeenCalledTimes(1);
		confirm.mockReturnValue(true);
		await stop.onclick();
		expect(JSON.parse(fetch.mock.calls[1][1].body)).toEqual({
			taskId: "t",
			kind: "stop",
			operationId: expect.any(String),
			sessionInstanceId: "s",
		});
		expect(nodes.status.textContent).toContain("verify the result");
		await nodes.refresh.onclick();
		expect(fetch.mock.calls.map(([path]) => path)).toEqual(["/tasks", "/action", "/tasks"]);
		expect(nodes.tasks.children).toHaveLength(0);
		expect(nodes.status.textContent).toContain("Scan a new pairing code");
	});
});
