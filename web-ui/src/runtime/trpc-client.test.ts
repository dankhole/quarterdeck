import { expect, it, vi } from "vitest";
import { getRuntimeTrpcClient } from "./trpc-client";

it("aborts a preview's HTTP request independently of a simultaneous destination read", async ({ onTestFinished }) => {
	const requests = new Map<string, AbortSignal>();
	vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
		const signal = init?.signal;
		if (!signal) throw new Error("Expected an abortable request");
		requests.set(new URL(String(input), "http://localhost").pathname, signal);
		return new Promise<Response>((_, reject) => {
			signal.addEventListener("abort", () => reject(signal.reason), { once: true });
		});
	});
	const preview = new AbortController();
	const destination = new AbortController();
	onTestFinished(() => {
		preview.abort();
		destination.abort();
		vi.unstubAllGlobals();
	});
	const { project } = getRuntimeTrpcClient("abort-test");
	const settled = Promise.allSettled([
		project.getPreview.query(undefined, { signal: preview.signal }),
		project.getState.query(undefined, { signal: destination.signal }),
	]);
	await vi.waitFor(() => expect(requests.size).toBe(2));
	preview.abort();
	expect(requests.get("/api/trpc/project.getPreview")?.aborted).toBe(true);
	expect(requests.get("/api/trpc/project.getState")?.aborted).toBe(false);
	destination.abort();
	await settled;
});

it.each(["Pi", "Codex"])("does not block other reads on %s model discovery", async (agent) => {
	const fastResult =
		agent === "Pi"
			? { models: [{ provider: "example", id: "cached" }], usingCachedModels: true }
			: { defaultBaseRef: "main" };
	const fresh = { models: [] };
	let finishRefresh!: (response: Response) => void;
	const refreshResponse = new Promise<Response>((resolve) => {
		finishRefresh = resolve;
	});
	const fetchMock = vi.fn((input: RequestInfo | URL) => {
		const url = new URL(String(input), "http://localhost");
		if (
			url.pathname === "/api/trpc/runtime.getConfig" ||
			url.searchParams.get("input") === JSON.stringify({ cachedOnly: true })
		) {
			const reply = { result: { data: fastResult } };
			return Promise.resolve(Response.json(url.searchParams.has("batch") ? [reply] : reply));
		}
		return refreshResponse;
	});
	vi.stubGlobal("fetch", fetchMock);
	const { runtime } = getRuntimeTrpcClient(`${agent}-catalog-test`);
	const onFastResult = vi.fn();
	const discovery = agent === "Pi" ? runtime.piModels.query() : runtime.codexModels.query();
	const other = agent === "Pi" ? runtime.piModels.query({ cachedOnly: true }) : runtime.getConfig.query();
	const settled = Promise.allSettled([discovery, other.then(onFastResult)]);
	try {
		await vi.waitFor(() => expect(onFastResult).toHaveBeenCalledWith(fastResult));
		expect(fetchMock).toHaveBeenCalledTimes(2);
	} finally {
		finishRefresh(Response.json({ result: { data: fresh } }));
		vi.unstubAllGlobals();
	}
	expect((await settled)[0]).toEqual({ status: "fulfilled", value: fresh });
});
