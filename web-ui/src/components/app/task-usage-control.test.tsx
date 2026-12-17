import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TaskUsageControl } from "@/components/app/task-usage-control";
import { TopBarMoreActions } from "@/components/app/top-bar-more-actions";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { RuntimeTaskUsageResponse } from "../../../../src/core/api/task-usage";

const { client, query } = vi.hoisted(() => ({ client: vi.fn(), query: vi.fn() }));
vi.mock("@/runtime/trpc-client", () => ({ getRuntimeTrpcClient: client }));

type Props = ComponentProps<typeof TaskUsageControl>;
const target: Props = {
	projectId: "project-1",
	taskId: "task-1",
	taskCreatedAt: 1,
	sessionInstanceId: "launch-1",
	agent: "codex",
	mainView: "terminal",
};
const actEnvironment = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
const now = Date.UTC(2026, 0, 2, 3, 4, 5);
const format = new Intl.NumberFormat();
const percentLeft = (value: number) => new Intl.NumberFormat(undefined, { style: "percent" }).format(value / 100);

function piUsage(): RuntimeTaskUsageResponse {
	return {
		agent: "pi",
		context: { tokens: 1234, window: 10000 },
		tokens: { input: 12345, output: 765 },
		observedAt: now,
	};
}

function codexQuota(usedPercent: number): RuntimeTaskUsageResponse {
	return { agent: "codex", quota: { state: "available", observedAt: now, windows: [{ usedPercent }] } };
}

function pendingRead() {
	let resolve!: (value: RuntimeTaskUsageResponse) => void;
	const promise = new Promise<RuntimeTaskUsageResponse>((finish) => {
		resolve = finish;
	});
	return { promise, resolve };
}

function panel() {
	return document.body.querySelector<HTMLElement>('[role="dialog"][aria-label="Usage"]');
}

function trigger() {
	return document.body.querySelector<HTMLButtonElement>('button[aria-label="Usage"]');
}

function optIn() {
	return panel()?.querySelector<HTMLButtonElement>('[role="checkbox"]');
}

async function click(element: HTMLElement | null | undefined) {
	if (!element) throw new Error("Missing control");
	await act(async () => element.click());
}

async function advance(ms: number) {
	await act(async () => vi.advanceTimersByTimeAsync(ms));
}

function signalFor(call: number): AbortSignal {
	return query.mock.calls[call]?.[1].signal;
}

describe("task usage", () => {
	let root: Root;
	let container: HTMLDivElement;
	let previousActEnvironment: boolean | undefined;

	async function render(overrides: Partial<Props> = {}) {
		await act(async () =>
			root.render(
				<TooltipProvider>
					<TopBarMoreActions usage={{ ...target, ...overrides }}>
						<button type="button">Other action</button>
					</TopBarMoreActions>
				</TooltipProvider>,
			),
		);
		if (!document.querySelector('[role="dialog"]'))
			await click(container.querySelector<HTMLButtonElement>('[aria-label="More toolbar actions"]'));
	}

	beforeEach(() => {
		previousActEnvironment = actEnvironment.IS_REACT_ACT_ENVIRONMENT;
		actEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
		vi.resetAllMocks();
		vi.useFakeTimers();
		vi.setSystemTime(now);
		client.mockReturnValue({ runtime: { readTaskUsage: { query } } });
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => root.unmount());
		container.remove();
		vi.useRealTimers();
		actEnvironment.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment;
	});

	it("shows unknown Pi measurements until observed, then exact context and explicitly partial tokens", async () => {
		const initial = pendingRead();
		query
			.mockReturnValueOnce(initial.promise)
			.mockResolvedValue({ agent: "pi", context: null, tokens: null, observedAt: null });
		await render({ agent: "pi" });
		expect(query).not.toHaveBeenCalled();
		await click(trigger());
		expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(1);
		expect(document.body.textContent).not.toContain("Other action");
		expect(document.activeElement?.getAttribute("aria-label")).toBe("Close usage");
		expect(panel()?.textContent).toContain("Pi contextUnknown");
		expect(panel()?.textContent).toContain("Pi session tokens Partial");
		expect(panel()?.textContent).toContain(
			"Foreground assistant only. Excludes workers, cache tokens, and summary or compaction tokens.",
		);
		expect(panel()?.textContent).not.toContain("Codex");
		expect(client).toHaveBeenCalledExactlyOnceWith(target.projectId);
		expect(query).toHaveBeenCalledExactlyOnceWith(
			{ taskId: target.taskId, sessionInstanceId: target.sessionInstanceId },
			{ signal: expect.any(AbortSignal) },
		);
		await advance(6_000);
		expect(query).toHaveBeenCalledOnce(); // No overlapping poll can complete out of order.
		await act(async () => initial.resolve(piUsage()));
		expect(panel()?.textContent).toContain(`${format.format(1234)} / ${format.format(10_000)} tokens`);
		expect(panel()?.textContent).toContain(`Input${format.format(12_345)}Output765`);
		expect(panel()?.textContent).toContain("Last refreshed");
		expect(panel()?.querySelector("time")?.dateTime).toBe(new Date(now).toISOString());

		await advance(3_000);
		expect(query).toHaveBeenCalledTimes(2);
		expect(panel()?.textContent).toContain("Pi contextUnknown");
		expect(panel()?.textContent).not.toContain("Last refreshed");
	});

	it("distinguishes a valid Pi observation from a failed refresh", async () => {
		query.mockResolvedValueOnce({ agent: "pi", context: { tokens: 5, window: 10 }, tokens: null, observedAt: now });
		query.mockRejectedValueOnce(new Error("RPC failure"));
		await render({ agent: "pi" });
		await click(trigger());
		expect(panel()?.textContent).toContain("5 / 10 tokens");
		await advance(3_000);
		expect(panel()?.textContent).toContain("Pi contextUnavailable");
		expect(panel()?.textContent).not.toContain("5 / 10 tokens");
	});

	it("reads Codex quota only after opt-in, stops on opt-out or Escape, and opens unchecked again", async () => {
		const refreshing = pendingRead();
		const reopening = pendingRead();
		query
			.mockResolvedValueOnce(codexQuota(37))
			.mockReturnValueOnce(refreshing.promise)
			.mockReturnValueOnce(reopening.promise);
		await render();
		await click(trigger());
		expect(optIn()?.getAttribute("aria-checked")).toBe("false");
		expect(panel()?.textContent).toContain("Codex CLI account quota");
		await advance(60_000);
		expect(query).not.toHaveBeenCalled();

		await click(optIn());
		expect(query).toHaveBeenCalledExactlyOnceWith(
			{ taskId: target.taskId, sessionInstanceId: target.sessionInstanceId, includeCodexQuota: true },
			{ signal: expect.any(AbortSignal) },
		);
		expect(panel()?.textContent).toContain(`${percentLeft(63)} left`);
		await advance(30_000);
		expect(query).toHaveBeenCalledTimes(2);
		await click(optIn());
		expect(signalFor(1).aborted).toBe(true);
		await act(async () => refreshing.resolve(codexQuota(58)));
		await advance(30_000);
		expect(query).toHaveBeenCalledTimes(2);
		expect(panel()?.textContent).not.toContain("left");

		await click(optIn());
		expect(panel()?.textContent).toContain("Checking quota");
		const escapeEvent = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
		await act(async () => {
			optIn()?.focus();
			optIn()?.dispatchEvent(escapeEvent);
		});
		expect(escapeEvent.defaultPrevented).toBe(true); // The global Escape shortcut respects this.
		await advance(1);
		expect(panel()).toBeNull();
		expect(document.activeElement).toBe(trigger());
		expect(signalFor(2).aborted).toBe(true);
		await click(trigger());
		expect(optIn()?.getAttribute("aria-checked")).toBe("false");
		await act(async () => reopening.resolve(codexQuota(89)));
		await advance(30_000);
		expect(query).toHaveBeenCalledTimes(3);
		expect(panel()?.textContent).not.toContain("left");
	});

	it.each([
		{ projectId: "project-2" },
		{ taskId: "task-2" },
		{ taskCreatedAt: 2 },
		{ sessionInstanceId: "launch-2" },
		{ mainView: "files" },
	] satisfies Partial<Props>[])("drops consent and fences late reads after %j changes", async (changed) => {
		const stale = pendingRead();
		query.mockReturnValueOnce(stale.promise).mockResolvedValueOnce(codexQuota(31));
		await render();
		await click(trigger());
		await click(optIn());
		await render(changed);
		expect(signalFor(0).aborted).toBe(true);
		expect(panel()).toBeNull();

		await click(trigger());
		expect(optIn()?.getAttribute("aria-checked")).toBe("false");
		expect(query).toHaveBeenCalledOnce();
		await click(optIn());
		const next = { ...target, ...changed };
		expect(client).toHaveBeenLastCalledWith(next.projectId);
		expect(query).toHaveBeenLastCalledWith(
			{ taskId: next.taskId, sessionInstanceId: next.sessionInstanceId, includeCodexQuota: true },
			{ signal: expect.any(AbortSignal) },
		);
		await act(async () => stale.resolve(codexQuota(12)));
		expect(panel()?.textContent).toContain(`${percentLeft(69)} left`);
		expect(panel()?.textContent).not.toContain(`${percentLeft(88)} left`);
	});

	it("shows only returned quota windows, marks stale data, and drops windows precisely at reset", async () => {
		query.mockResolvedValue({
			agent: "codex",
			quota: {
				state: "stale",
				observedAt: now,
				windows: [
					{ usedPercent: 19, durationMinutes: 60, resetsAt: now - 1 },
					{ usedPercent: 20, durationMinutes: 300, resetsAt: now + 1_000 },
					{ usedPercent: 35 },
				],
			},
		} satisfies RuntimeTaskUsageResponse);
		await render();
		await click(trigger());
		await click(optIn());
		expect(panel()?.textContent).toContain("Stale");
		expect(panel()?.querySelectorAll("li")).toHaveLength(2);
		expect(panel()?.textContent).toContain(`5 hours${percentLeft(80)} left`);
		expect(panel()?.textContent).toContain(`Quota window${percentLeft(65)} left`);
		expect(panel()?.querySelector("li time")?.getAttribute("datetime")).toBe(new Date(now + 1_000).toISOString());

		await advance(1_000);
		expect(query).toHaveBeenCalledOnce();
		expect(panel()?.querySelectorAll("li")).toHaveLength(1);
		expect(panel()?.querySelector("li time")).toBeNull();
		expect(panel()?.textContent).not.toContain("5 hours");
	});

	it("returns focus to a remaining toolbar action if the task disappears", async () => {
		await render();
		await click(trigger());
		await act(async () =>
			root.render(
				<TooltipProvider>
					<TopBarMoreActions>
						<button type="button">Other action</button>
					</TopBarMoreActions>
				</TooltipProvider>,
			),
		);
		expect(panel()).toBeNull();
		expect(document.activeElement?.textContent).toBe("Other action");
	});

	it("shows Claude as unavailable without touching the runtime", async () => {
		await render({ agent: "claude" });
		await click(trigger());
		await advance(60_000);
		expect(panel()?.textContent).toContain("Unavailable for Claude");
		expect(client).not.toHaveBeenCalled();
	});

	it("clears an active quota reading when the current session ends", async () => {
		query.mockResolvedValueOnce(codexQuota(27));
		await render();
		await click(trigger());
		await click(optIn());
		expect(panel()?.textContent).toContain(`${percentLeft(73)} left`);
		await render({ sessionInstanceId: null });
		expect(panel()).toBeNull();
		await click(trigger());
		expect(optIn()).toBeNull();
		expect(panel()?.textContent).toContain("Unavailable without a task session");
		await advance(60_000);
		expect(query).toHaveBeenCalledOnce();
	});

	it("falls back to unavailable if an older runtime does not expose the usage RPC", async () => {
		client.mockReturnValue({ runtime: {} });
		await render();
		await click(trigger());
		await click(optIn());
		expect(panel()?.textContent).toContain("Unavailable");
		expect(panel()?.querySelector("li")).toBeNull();
	});
});
