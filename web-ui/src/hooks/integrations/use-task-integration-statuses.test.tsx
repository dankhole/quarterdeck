import {
	RUNTIME_INTEGRATION_STATUS_REQUEST_MAX_TASKS,
	type RuntimePullRequestStatusEntry,
	type RuntimeTaskIntegrationStatusResponse,
} from "@runtime-contract";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BoardCard, BoardColumn } from "@/types";
import { presentPullRequest } from "@/utils/integration-status-presentation";
import { taskIntegrationStatusKey } from "./task-integration-statuses";
import { type UseTaskIntegrationStatusesResult, useTaskIntegrationStatuses } from "./use-task-integration-statuses";

const { query, mutate, client } = vi.hoisted(() => ({ query: vi.fn(), mutate: vi.fn(), client: vi.fn() }));
vi.mock("@/runtime/trpc-client", () => ({
	getRuntimeTrpcClient: (projectId: string) => {
		client(projectId);
		return { integrations: { getTaskStatuses: { query }, refreshTask: { mutate } } };
	},
}));

function board(link: string | null, id: BoardColumn["id"] = "review"): BoardColumn[] {
	const card: BoardCard = { id: "task", title: null, prompt: "", baseRef: "main", createdAt: 1, updatedAt: 1 };
	if (link)
		card.pullRequestLink = {
			linkId: link,
			linkedAt: 1,
			url: "https://github.com/org/repo/pull/1",
			provider: "github",
			host: "github.com",
			namespace: "org",
			repo: "repo",
			number: 1,
		};
	return [{ id, title: id, cards: [card] }];
}

function response(linkId: string, serverTime = Date.now()): RuntimeTaskIntegrationStatusResponse {
	const entry: RuntimePullRequestStatusEntry = {
		taskId: "task",
		linkId,
		lastSuccess: null,
		stale: true,
		lastAttempt: { at: serverTime, outcome: "ok", message: null },
		refreshing: true,
		tracked: true,
	};
	return { pullRequests: [entry], jiraIssues: [], serverTime };
}

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

let element: HTMLDivElement;
let root: Root;
let statuses: UseTaskIntegrationStatusesResult;
let visibility: DocumentVisibilityState;
function Harness({ project, columns }: { project: string; columns: BoardColumn[] }) {
	statuses = useTaskIntegrationStatuses(project, columns);
	return null;
}

const render = async (project: string, columns: BoardColumn[]) =>
	act(async () => root.render(<Harness project={project} columns={columns} />));
const key = (linkId: string) => taskIntegrationStatusKey("task", linkId);

beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	vi.useFakeTimers();
	visibility = "visible";
	vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibility);
	element = document.createElement("div");
	root = createRoot(element);
	query.mockReset().mockImplementation(async () => response("same"));
	mutate.mockReset();
	client.mockClear();
});
afterEach(async () => {
	await act(async () => root.unmount());
	vi.useRealTimers();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

describe("task integration polling", () => {
	it("only polls visible linked active cards, every 30 seconds without resetting for unrelated edits", async () => {
		await render("one", board(null));
		await render("one", board("same", "trash"));
		expect(query).not.toHaveBeenCalled();
		visibility = "hidden";
		await render("one", board("same"));
		await act(async () => vi.advanceTimersByTimeAsync(60_000));
		expect(query).not.toHaveBeenCalled();
		visibility = "visible";
		await act(async () => {
			document.dispatchEvent(new Event("visibilitychange"));
		});
		expect(query).toHaveBeenCalledTimes(1);
		expect(query).toHaveBeenLastCalledWith(
			{ tasks: [{ taskId: "task", pullRequestLinkId: "same", jiraLinkId: null }] },
			{ signal: expect.any(AbortSignal) },
		);
		await act(async () => vi.advanceTimersByTimeAsync(20_000));
		const updated = board("same");
		updated[0]!.cards[0]!.title = "Unrelated change";
		await render("one", updated);
		expect(query).toHaveBeenCalledTimes(1);
		await act(async () => vi.advanceTimersByTimeAsync(10_000));
		expect(query).toHaveBeenCalledTimes(2);
	});

	it("discards a late previous-project response even with the same task and link IDs", async () => {
		const old = deferred<RuntimeTaskIntegrationStatusResponse>();
		query.mockImplementationOnce(() => old.promise).mockResolvedValueOnce(response("same", 12));
		await render("one", board("same"));
		await render("two", board("same"));
		await act(async () => old.resolve(response("same", 999)));
		expect(client.mock.calls).toEqual([["one"], ["two"]]);
		expect(statuses.store.pullRequests.get(key("same"))?.entry?.lastAttempt?.at).toBe(12);
	});

	it("ignores mismatched and replaced links, including refreshes that arrive after replacement", async () => {
		const old = deferred<RuntimeTaskIntegrationStatusResponse>();
		query.mockResolvedValueOnce(response("same")).mockResolvedValueOnce(response("same"));
		mutate.mockReturnValueOnce(old.promise);
		await render("one", board("same"));
		void statuses.refreshTask("task");
		await render("one", board("new"));
		await act(async () => old.resolve(response("same")));
		expect(statuses.store.pullRequests.get(key("same"))).toBeUndefined();
		expect(statuses.store.pullRequests.get(key("new"))).toBeUndefined();
	});

	it("sends a single full batch and rotates fairly at the shared request limit", async () => {
		const columns = board("same");
		const example = columns[0]!.cards[0]!;
		const limit = RUNTIME_INTEGRATION_STATUS_REQUEST_MAX_TASKS;
		columns[0]!.cards = Array.from({ length: limit + 7 }, (_, index) => ({ ...example, id: `task-${index}` }));
		await render("one", columns);
		expect(query).toHaveBeenCalledTimes(1);
		const first = query.mock.calls[0]?.[0].tasks;
		expect(first).toHaveLength(limit);
		await act(async () => vi.advanceTimersByTimeAsync(30_000));
		expect(query).toHaveBeenCalledTimes(2);
		const next = query.mock.calls[1]?.[0].tasks;
		expect(next).toHaveLength(limit);
		expect(new Set([...first, ...next].map(({ taskId }) => taskId)).size).toBe(limit + 7);
	});

	it("marks all retained observations stale on board observation failure without marking optimistic links stale", async () => {
		const existing = response("same");
		const pr = existing.pullRequests[0]!;
		pr.lastSuccess = {
			fetchedAt: Date.now(),
			data: {
				state: "open",
				number: 1,
				title: "Retained",
				url: "https://github.com/org/repo/pull/1",
				headCommitSha: null,
				headBranch: null,
				baseBranch: null,
				review: "changes_requested",
				checks: { summary: "failed", commitSha: null, items: [], truncated: false },
			},
		};
		existing.pullRequests.push({ ...pr, taskId: "other" });
		query.mockResolvedValueOnce(existing);
		const columns = board("same");
		columns[0]!.cards.push({ ...columns[0]!.cards[0]!, id: "other" });
		await render("one", columns);
		mutate.mockResolvedValueOnce({
			serverTime: Date.now(),
			pullRequests: [],
			jiraIssues: [],
			observationFailed: true,
		});
		await act(async () => {
			await statuses.refreshTask("task");
		});
		for (const task of ["task", "other"]) {
			const view = statuses.store.pullRequests.get(taskIntegrationStatusKey(task, "same"));
			const result = presentPullRequest({ ...view, entry: view?.entry, linkId: "same", now: Date.now() });
			expect(result).toMatchObject({ title: "Retained", stale: true, problem: "Could not read task links" });
		}
		await render("one", board("not-saved"));
		const view = statuses.store.pullRequests.get(key("not-saved"));
		const result = presentPullRequest({
			...view,
			entry: view?.entry,
			linkId: "not-saved",
			now: Date.now(),
			checking: true,
		});
		expect(result).toMatchObject({ stale: false, problem: "Checking…" });
	});

	it("notifies only changed task-link subscribers", async () => {
		const first = response("same");
		const other = { ...first.pullRequests[0]!, taskId: "other" };
		first.pullRequests.push(other);
		const columns = board("same");
		columns[0]!.cards.push({ ...columns[0]!.cards[0]!, id: "other" });
		query
			.mockResolvedValueOnce(first)
			.mockResolvedValueOnce({ ...first, pullRequests: [first.pullRequests[0]!, { ...other, tracked: false }] });
		await render("one", columns);
		const store = statuses.store.pullRequests;
		const original = store.get(key("same"));
		const changed = vi.fn();
		const unrelated = vi.fn();
		store.subscribe(key("same"), unrelated);
		store.subscribe(taskIntegrationStatusKey("other", "same"), changed);
		await act(async () => vi.advanceTimersByTimeAsync(30_000));
		expect(store.get(key("same"))).toBe(original);
		expect(unrelated).not.toHaveBeenCalled();
		expect(changed).toHaveBeenCalledTimes(1);
	});

	it("keeps last data after the local read fails and will not replace a new success with a late older poll", async () => {
		const poll = deferred<RuntimeTaskIntegrationStatusResponse>();
		query
			.mockResolvedValueOnce(response("same", 5))
			.mockImplementationOnce(() => poll.promise)
			.mockRejectedValueOnce(new Error("Offline"));
		mutate.mockResolvedValueOnce(response("same", 20));
		await render("one", board("same"));
		await act(async () => vi.advanceTimersByTimeAsync(30_000));
		await act(async () => {
			await statuses.refreshTask("task");
		});
		await act(async () => poll.resolve(response("same", 10)));
		expect(statuses.store.pullRequests.get(key("same"))?.entry?.lastAttempt?.at).toBe(20);
		await act(async () => vi.advanceTimersByTimeAsync(30_000));
		expect(statuses.store.pullRequests.get(key("same"))).toMatchObject({
			entry: { linkId: "same" },
			transportFailed: true,
		});
	});
});
