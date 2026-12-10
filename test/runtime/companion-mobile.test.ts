import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";
import { buildMobileJs, mobileHtml, mobileJs } from "../../src/companion/mobile.js";

class NodeStub {
	textContent = "";
	className = "";
	hidden = false;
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

function page(hash: string, fetch: ReturnType<typeof vi.fn>, hosted?: Record<string, unknown>) {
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
	runInNewContext(hosted ? buildMobileJs("relay") : mobileJs, {
		...hosted,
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
const running = {
	id: "a",
	title: "<Build>",
	columnId: "in_progress",
	indicator: "running",
	state: "running",
	canStop: true,
	sessionInstanceId: "s",
	preview: "Compiling",
};
const check = { id: "b", title: "Check", columnId: "review", indicator: "approval_required" };
const saved = {
	id: "t",
	title: "Saved task",
	state: "review",
	columnId: "review",
	indicator: null,
	canStart: true,
	sessionInstanceId: null,
};

describe("mobile companion page", () => {
	it("strips the fragment before exchanging it once, then loads both empty sections", async () => {
		const fetch = vi.fn().mockResolvedValueOnce({ ok: true }).mockResolvedValue(board([]));
		const { nodes, replaceState } = page("#pair=synthetic", fetch);
		await vi.waitFor(() => expect(nodes.status.textContent).toContain("No tasks"));
		expect(replaceState).toHaveBeenCalledWith(null, "", "/");
		expect(replaceState.mock.invocationCallOrder[0]).toBeLessThan(fetch.mock.invocationCallOrder[0]);
		expect(fetch.mock.calls.map(([path]) => path)).toEqual(["/pair", "/tasks"]);
		expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual({ token: "synthetic" });
		expect(nodes["in_progress-empty"].textContent).toBe("No tasks in progress.");
		expect(nodes["review-empty"].textContent).toBe("No tasks in Review.");
	});

	it("strips hosted credentials before opening the relay, clears oversized and disconnected views", async () => {
		const fetch = vi.fn();
		const request = vi
			.fn()
			.mockResolvedValueOnce({ ok: true })
			.mockResolvedValueOnce(board([running]))
			.mockResolvedValueOnce({ status: 413 })
			.mockResolvedValueOnce(board([running]));
		let disconnect = () => {};
		const fragment = `room=${"a".repeat(32)}&key=${"A".repeat(43)}`;
		const { nodes, replaceState } = page(`#${fragment}`, fetch, {
			RELAY_ORIGIN: "https://relay.example",
			createPhoneTransport: (_origin: string, close: () => void) => {
				disconnect = close;
				return { request, close };
			},
		});
		await vi.waitFor(() => expect(nodes.board.hidden).toBe(false));
		expect(request.mock.calls[0]).toEqual(["/pair", { token: fragment }]);
		expect(replaceState.mock.invocationCallOrder[0]).toBeLessThan(request.mock.invocationCallOrder[0]);
		await nodes.refresh.onclick();
		expect(nodes.board.hidden).toBe(true);
		expect(nodes.status.textContent).toContain("too large");
		await nodes.refresh.onclick();
		expect(nodes.board.hidden).toBe(false);
		disconnect();
		expect(nodes.board.hidden).toBe(true);
		expect(nodes.status.textContent).toContain("new pairing code");
		expect(fetch).not.toHaveBeenCalled();
	});

	it.each(["serve", "relay"])(
		"removes stale actions on %s snapshot rejection until a successful refresh",
		async (mode) => {
			const request = vi.fn();
			if (mode === "relay") request.mockResolvedValueOnce({ ok: true });
			request
				.mockResolvedValueOnce(board([saved]))
				.mockResolvedValueOnce({ status: 409 })
				.mockResolvedValueOnce({ status: 409 })
				.mockResolvedValueOnce(board([running]));
			const { nodes } =
				mode === "serve"
					? page("", request)
					: page(`#room=${"a".repeat(32)}&key=${"A".repeat(43)}`, vi.fn(), {
							RELAY_ORIGIN: "https://relay.example",
							createPhoneTransport: () => ({ request, close: vi.fn() }),
						});
			await vi.waitFor(() => expect(nodes["review-tasks"].querySelectorAll("button")[0]?.textContent).toBe("Start"));
			for (let attempt = 0; attempt < 2; attempt++) {
				await nodes.refresh.onclick();
				expect(nodes.board.hidden).toBe(true);
				expect(nodes["review-tasks"].querySelectorAll("button")).toHaveLength(0);
				expect(nodes.status.textContent).toContain("Refresh to check again");
			}
			await nodes.refresh.onclick();
			expect(nodes.board.hidden).toBe(false);
			expect(nodes["review-tasks"].querySelectorAll("button")).toHaveLength(0);
			expect(nodes["in_progress-tasks"].querySelectorAll("button")[0]?.textContent).toBe("Stop");
		},
	);

	it("renders a single Review list in board order and clears both sections on revocation", async () => {
		const tasks = [
			saved,
			running,
			check,
			{ ...saved, id: "d", title: "Design" },
			{ ...check, id: "c", title: "Verify", indicator: null },
		];
		const fetch = vi
			.fn()
			.mockResolvedValueOnce(board(tasks))
			.mockResolvedValueOnce({ status: 502 })
			.mockResolvedValueOnce({ status: 403 });
		const { nodes } = page("", fetch);
		await vi.waitFor(() => expect(nodes.project.textContent).toBe("Demo"));
		expect(mobileHtml).toMatch(
			/<section id="in_progress" aria-labelledby="in_progress-title">[\s\S]+<section id="review" aria-labelledby="review-title">/,
		);
		expect(nodes["in_progress-count"].textContent).toBe("1");
		expect(nodes["review-count"].textContent).toBe("4");
		expect(mobileHtml).not.toContain("Unstarted");
		const card = nodes["in_progress-tasks"].querySelectorAll("li")[0];
		expect(card.children[0].textContent).toBe("<Build>");
		expect(card.children[1].textContent).toBe("Compiling");
		expect(card.children[2].children[1].children[1].textContent).toBe("Running");
		expect(card.querySelectorAll("button")[0].setAttribute).toHaveBeenCalledWith("aria-label", "Stop <Build>");
		expect(nodes["review-tasks"].querySelectorAll("h3").map((node) => node.textContent)).toEqual([
			"Saved task",
			"Check",
			"Design",
			"Verify",
		]);
		const [startable, review, , bare] = nodes["review-tasks"].querySelectorAll("li");
		expect(startable.querySelectorAll("button")[0].textContent).toBe("Start");
		expect(review.children[1].children[0].children[1].textContent).toBe("Waiting for approval");
		expect(bare.children).toHaveLength(1);
		await nodes.refresh.onclick();
		expect(nodes.status.textContent).toContain("out of date");
		expect(nodes["in_progress-tasks"].querySelectorAll("li")[0]).toBe(card);
		await nodes.refresh.onclick();
		for (const id of ["in_progress", "review"]) {
			expect(nodes[`${id}-count`].textContent).toBe("");
			expect(nodes[`${id}-tasks`].children).toHaveLength(0);
		}
		expect(nodes.board.hidden).toBe(true);
		expect(nodes.project.textContent).toBe("Project tasks");
	});

	it("moves an accepted Start from Review to In Progress on the authoritative refresh", async () => {
		const fetch = vi
			.fn()
			.mockResolvedValueOnce(board([saved]))
			.mockResolvedValueOnce({ ok: true })
			.mockResolvedValueOnce(board([{ ...running, id: saved.id, title: saved.title }]));
		const { nodes } = page("", fetch);
		await vi.waitFor(() => expect(nodes.project.textContent).toBe("Demo"));
		expect(nodes["review-empty"].textContent).toBe("");
		expect(nodes["in_progress-empty"].textContent).toBe("No tasks in progress.");
		await nodes["review-tasks"].querySelectorAll("button")[0].onclick();
		expect(JSON.parse(fetch.mock.calls[1][1].body)).toMatchObject({
			kind: "start",
			taskId: "t",
			sessionInstanceId: null,
		});
		expect(nodes["in_progress-tasks"].querySelectorAll("h3")[0].textContent).toBe("Saved task");
		expect(nodes["in_progress-tasks"].querySelectorAll("button")[0].textContent).toBe("Stop");
		expect(nodes["review-tasks"].querySelectorAll("li")).toHaveLength(0);
		expect(nodes["review-empty"].textContent).toBe("No tasks in Review.");
		expect(nodes.status.textContent).toContain("Start request accepted");
	});

	it("restores focus when a task remains actionable after moving between lists", async () => {
		const fetch = vi
			.fn()
			.mockResolvedValueOnce(board([running]))
			.mockResolvedValueOnce(board([{ ...running, columnId: "review" }]))
			.mockResolvedValueOnce(board([]));
		const { nodes, document } = page("", fetch);
		await vi.waitFor(() => expect(nodes.project.textContent).toBe("Demo"));
		document.activeElement = nodes["in_progress-tasks"].querySelectorAll("button")[0];
		await nodes.refresh.onclick();
		const moved = nodes["review-tasks"].querySelectorAll("button")[0];
		expect(moved.focus).toHaveBeenCalledWith({ preventScroll: true });
		document.activeElement = moved;
		await nodes.refresh.onclick();
		expect(nodes.refresh.focus).toHaveBeenCalledWith({ preventScroll: true });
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

	it("marks controls busy while polling and retries an HTML proxy outage", async () => {
		const tasks = [saved];
		const fetch = vi
			.fn()
			.mockResolvedValueOnce(board(tasks))
			.mockResolvedValueOnce({ status: 502, headers: new Headers({ "content-type": "text/html" }) })
			.mockResolvedValueOnce(board(tasks));
		const { nodes, setTimeout } = page("", fetch);
		await vi.waitFor(() => expect(setTimeout).toHaveBeenCalledTimes(1));
		const button = nodes["review-tasks"].querySelectorAll("button")[0];
		const poll = setTimeout.mock.calls[0][0]();
		expect(button.setAttribute).toHaveBeenLastCalledWith("aria-disabled", "true");
		await button.onclick();
		expect(nodes.status.textContent).toContain("in progress");
		await poll;
		expect(nodes.status.textContent).toContain("Cannot reach");
		expect(button.setAttribute).toHaveBeenLastCalledWith("aria-disabled", "false");
		await setTimeout.mock.calls[1][0]();
		expect(fetch.mock.calls.map(([path]) => path)).toEqual(["/tasks", "/tasks", "/tasks"]);
		expect(nodes["review-tasks"].querySelectorAll("button")[0]).toBe(button);
	});

	it("polls only when visible, leaves unchanged rows intact and pauses on an unexpected redirect", async () => {
		const fetch = vi
			.fn()
			.mockResolvedValueOnce(board([]))
			.mockResolvedValueOnce(board([]))
			.mockResolvedValueOnce({ type: "opaqueredirect" });
		const { nodes, document, listeners, setTimeout, clearTimeout } = page("", fetch);
		await vi.waitFor(() => expect(setTimeout).toHaveBeenCalledTimes(1));
		const rows = nodes["review-tasks"].children;
		const tick = setTimeout.mock.calls[0][0];
		document.hidden = true;
		listeners.get("visibilitychange")?.();
		expect(clearTimeout).toHaveBeenCalledWith(1);
		await tick();
		expect(fetch).toHaveBeenCalledTimes(1);
		document.hidden = false;
		listeners.get("visibilitychange")?.();
		await tick();
		expect(nodes["review-tasks"].children).toBe(rows);
		expect(fetch).toHaveBeenCalledTimes(2);
		await vi.waitFor(() => expect(setTimeout).toHaveBeenCalledTimes(2));
		await tick();
		expect(nodes.status.textContent).toContain("Check your Tailscale connection");
		await tick();
		expect(fetch).toHaveBeenCalledTimes(3);
		expect(setTimeout).toHaveBeenCalledTimes(2);
	});

	it("confirms stop and never repeats an uncertain action", async () => {
		const fetch = vi
			.fn()
			.mockResolvedValueOnce(board([running]))
			.mockRejectedValueOnce(new Error())
			.mockResolvedValueOnce({ status: 403 });
		const { nodes, confirm } = page("", fetch);
		await vi.waitFor(() => expect(nodes.project.textContent).toBe("Demo"));
		const stop = nodes["in_progress-tasks"].querySelectorAll("button")[0];
		await stop.onclick();
		expect(fetch).toHaveBeenCalledTimes(1);
		confirm.mockReturnValue(true);
		await stop.onclick();
		expect(JSON.parse(fetch.mock.calls[1][1].body)).toEqual({
			taskId: "a",
			kind: "stop",
			operationId: expect.any(String),
			sessionInstanceId: "s",
		});
		expect(nodes.status.textContent).toContain("verify the result");
		await nodes.refresh.onclick();
		expect(fetch.mock.calls.map(([path]) => path)).toEqual(["/tasks", "/action", "/tasks"]);
		expect(nodes.status.textContent).toContain("Scan a new pairing code");
	});
});
