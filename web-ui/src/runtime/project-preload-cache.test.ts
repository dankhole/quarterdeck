// @vitest-environment node

import { afterEach, describe, expect, it, vi } from "vitest";
import type { RuntimeProjectStateResponse } from "@/runtime/types";
import { createTestProjectStateResponse } from "@/test-utils/task-session-factory";
import {
	consumeProjectPreload,
	invalidateProjectPreload,
	preloadProjectState,
	resetProjectPreloadCacheForTests,
	setSelectedProjectHydrating,
} from "./project-preload-cache";

const query = vi.hoisted(() => vi.fn());
vi.mock("@/runtime/trpc-client", () => ({ getRuntimeTrpcClient: () => ({ project: { getPreview: { query } } }) }));

function deferred() {
	let resolve!: (state: RuntimeProjectStateResponse) => void;
	const promise = new Promise<RuntimeProjectStateResponse>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

afterEach(() => {
	resetProjectPreloadCacheForTests();
	vi.useRealTimers();
	query.mockReset();
});

describe("project preload location changes", () => {
	it("does not cache a late preview after activation retires its request", async () => {
		const preview = deferred();
		query.mockReturnValueOnce(preview.promise);
		preloadProjectState("project-a");
		expect(consumeProjectPreload("project-a")).toBeNull();
		preview.resolve(createTestProjectStateResponse());
		await preview.promise;
		expect(consumeProjectPreload("project-a")).toBeNull();
	});

	it("fences old-path responses and preserves a replacement in-flight request", async () => {
		const oldRequest = deferred();
		const newRequest = deferred();
		query.mockReturnValueOnce(oldRequest.promise).mockReturnValueOnce(newRequest.promise);
		preloadProjectState("project-a");
		invalidateProjectPreload("project-a");
		preloadProjectState("project-a");
		oldRequest.resolve(createTestProjectStateResponse({ repoPath: "/old" }));
		await oldRequest.promise;
		await Promise.resolve();
		// A second hover must still join the replacement, not cancel it like activation does.
		preloadProjectState("project-a");
		expect(query).toHaveBeenCalledTimes(2);
		newRequest.resolve(createTestProjectStateResponse({ repoPath: "/new" }));
		await newRequest.promise;
		expect(consumeProjectPreload("project-a")?.repoPath).toBe("/new");
	});
});

describe("project preload concurrency and hydration pause", () => {
	it("bounds completed boards and releases unused entries without another hover", async () => {
		vi.useFakeTimers();
		query.mockResolvedValue(createTestProjectStateResponse());
		for (const id of ["a", "b", "c", "d"]) {
			preloadProjectState(id);
			await vi.advanceTimersByTimeAsync(1);
		}
		expect(consumeProjectPreload("a")).toBeNull();
		expect(consumeProjectPreload("b")).not.toBeNull();
		expect(vi.getTimerCount()).toBe(2);
		await vi.advanceTimersByTimeAsync(15_000);
		expect(vi.getTimerCount()).toBe(0);
		expect(consumeProjectPreload("c")).toBeNull();
		expect(consumeProjectPreload("d")).toBeNull();
	});

	it("aborts retired reads and frees slots even if a transport never settles", async () => {
		vi.useFakeTimers();
		const active = new Set<AbortSignal>();
		query.mockImplementation((_input, { signal }: { signal: AbortSignal }) => {
			active.add(signal);
			signal.addEventListener("abort", () => active.delete(signal));
			return deferred().promise;
		});
		for (const id of ["a", "b", "c", "d"]) preloadProjectState(id);
		expect(active.size).toBe(3);
		invalidateProjectPreload("a");
		expect(consumeProjectPreload("b")).toBeNull();
		expect(active.size).toBe(1);
		preloadProjectState("a");
		preloadProjectState("d");
		expect(active.size).toBe(3);
		await vi.advanceTimersByTimeAsync(15_000);
		expect(active.size).toBe(0);
		preloadProjectState("a");
		expect(active.size).toBe(1);
	});

	it("caps total concurrent preload fetches across projects and resumes once a slot frees up", async () => {
		const requests = [deferred(), deferred(), deferred(), deferred()];
		query
			.mockReturnValueOnce(requests[0]?.promise)
			.mockReturnValueOnce(requests[1]?.promise)
			.mockReturnValueOnce(requests[2]?.promise)
			.mockReturnValueOnce(requests[3]?.promise);

		preloadProjectState("project-a");
		preloadProjectState("project-b");
		preloadProjectState("project-c");
		preloadProjectState("project-d");
		// The fourth hover preload is dropped outright: it never joined the
		// in-flight set, so it is not queued for later either.
		expect(query).toHaveBeenCalledTimes(3);

		requests[0]?.resolve(createTestProjectStateResponse({ repoPath: "/a" }));
		await requests[0]?.promise;

		await vi.waitFor(() => {
			preloadProjectState("project-d");
			expect(query).toHaveBeenCalledTimes(4);
		});
	});

	it("skips hover preload of exactly the hydrating project, but not other projects", () => {
		query.mockResolvedValue(createTestProjectStateResponse());
		setSelectedProjectHydrating("project-a");

		// The hydrating project's own hover preload yields to its own fetch.
		preloadProjectState("project-a");
		expect(query).not.toHaveBeenCalled();

		// Hovering any other project row must keep working normally — a single
		// stuck project must not disable preload fleet-wide.
		preloadProjectState("project-b");
		expect(query).toHaveBeenCalledTimes(1);

		setSelectedProjectHydrating(null);
		preloadProjectState("project-a");
		expect(query).toHaveBeenCalledTimes(2);
	});
});
