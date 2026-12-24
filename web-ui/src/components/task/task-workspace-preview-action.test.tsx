import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TaskWorkspacePreviewAction } from "@/components/task/task-workspace-preview-action";

const { query, open } = vi.hoisted(() => ({ query: vi.fn(), open: vi.fn() }));
vi.mock("@/runtime/trpc-client", () => ({
	getRuntimeTrpcClient: () => ({
		runtime: { getTaskWorkspacePreview: { query }, openTaskWorkspacePreview: { mutate: open } },
	}),
}));

const origin = "http://127.0.0.1:4312";
const environment = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };

describe("saved-command preview", () => {
	let node: HTMLDivElement;
	let root: ReturnType<typeof createRoot>;
	let previousAct: boolean | undefined;
	const render = () =>
		act(async () => {
			root.render(
				<TaskWorkspacePreviewAction
					projectId="project"
					terminalId="command-terminal"
					sessionInstanceId="launch-1"
				/>,
			);
		});

	beforeEach(() => {
		vi.useFakeTimers();
		query.mockReset();
		open.mockReset();
		previousAct = environment.IS_REACT_ACT_ENVIRONMENT;
		environment.IS_REACT_ACT_ENVIRONMENT = true;
		node = document.createElement("div");
		document.body.append(node);
		root = createRoot(node);
	});
	afterEach(() => {
		act(() => root.unmount());
		node.remove();
		vi.useRealTimers();
		environment.IS_REACT_ACT_ENVIRONMENT = previousAct;
	});

	it("shows the verified address, requests opening by launch identity, and withdraws the action if proof is lost", async () => {
		query
			.mockResolvedValueOnce({ status: "ready", url: origin })
			.mockResolvedValue({ status: "waiting", url: origin });
		open.mockResolvedValue({ ok: false, error: "The preview no longer answers for this run." });
		await render();
		expect(node.textContent).toContain(origin);
		expect(node.querySelector("a")).toBeNull();
		await act(async () => node.querySelector("button")?.click());
		expect(open).toHaveBeenCalledExactlyOnceWith({ taskId: "command-terminal", sessionInstanceId: "launch-1" });
		expect(node.querySelector('[role="alert"]')?.textContent).toContain("no longer answers");
		await act(async () => vi.advanceTimersByTimeAsync(3_000));
		expect(node.querySelector("button")).toBeNull();
		expect(node.textContent).toContain("Waiting for preview");
		await act(async () => root.render(null));
		await act(async () => vi.advanceTimersByTimeAsync(12_000));
		expect(query).toHaveBeenCalledTimes(2);
	});
});
