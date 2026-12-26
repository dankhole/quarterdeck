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
