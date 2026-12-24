import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { showAppToast } from "@/components/app-toaster";
import { type UseTitleActionsResult, useTitleActions } from "@/hooks/board/use-title-actions";

const mutations = vi.hoisted(() => ({ regenerate: vi.fn(), update: vi.fn() }));
vi.mock("@/runtime/trpc-client", () => ({
	getRuntimeTrpcClient: () => ({
		project: {
			regenerateTaskTitle: { mutate: mutations.regenerate },
			updateTaskTitle: { mutate: mutations.update },
		},
	}),
}));
vi.mock("@/components/app-toaster", () => ({ showAppToast: vi.fn() }));

describe("task title actions", () => {
	let root: Root;
	let actions: UseTitleActionsResult;
	const toastKey = 'regenerate-title:["project-1","task-1"]';

	async function renderActions(currentProjectId: string | null) {
		function Harness() {
			actions = useTitleActions({ currentProjectId });
			return null;
		}
		await act(async () => root.render(<Harness />));
	}

	beforeEach(async () => {
		vi.resetAllMocks();
		vi.spyOn(console, "warn").mockImplementation(() => {});
		vi.spyOn(console, "error").mockImplementation(() => {});
		root = createRoot(document.createElement("div"));
		await renderActions("project-1");
	});

	afterEach(async () => {
		await act(async () => root.unmount());
		vi.restoreAllMocks();
	});

	it("shows the runtime's safe, actionable model failure", async () => {
		const error = "Could not generate a task title. Check text-generation settings and try again.";
		mutations.regenerate.mockResolvedValue({ ok: false, error });
		await act(async () => actions.handleRegenerateTitleTask("task-1"));
		expect(mutations.regenerate).toHaveBeenCalledExactlyOnceWith({ taskId: "task-1" });
		expect(showAppToast).toHaveBeenLastCalledWith({ intent: "danger", message: error }, toastKey);
	});

	it("retains the fallback message when the runtime returns no error detail", async () => {
		mutations.regenerate.mockResolvedValue({ ok: false });
		await act(async () => actions.handleRegenerateTitleTask("task-1"));
		expect(showAppToast).toHaveBeenLastCalledWith(
			{ intent: "danger", message: "Could not regenerate title" },
			toastKey,
		);
	});

	it("shows progress immediately and explains when the current title was kept", async () => {
		let finish!: (result: { ok: true; title: string; unchanged: true }) => void;
		mutations.regenerate.mockReturnValue(
			new Promise<{ ok: true; title: string; unchanged: true }>((resolve) => {
				finish = resolve;
			}),
		);
		act(() => {
			void actions.handleRegenerateTitleTask("task-1");
		});
		expect(showAppToast).toHaveBeenCalledExactlyOnceWith({ message: "Generating title…", timeout: 30_000 }, toastKey);

		act(() => {
			void actions.handleRegenerateTitleTask("task-1");
		});
		expect(mutations.regenerate).toHaveBeenCalledTimes(1);

		await act(async () => finish({ ok: true, title: "Current title", unchanged: true }));
		expect(showAppToast).toHaveBeenLastCalledWith({ message: "Kept the current title" }, toastKey);
	});

	it("shows completion on success, including with older runtimes", async () => {
		mutations.regenerate.mockResolvedValue({ ok: true, title: "New title" });
		await act(async () => actions.handleRegenerateTitleTask("task-1"));
		expect(showAppToast).toHaveBeenLastCalledWith(
			{ intent: "success", message: "Title generation complete" },
			toastKey,
		);
	});

	it("explains why generation cannot start without a project", async () => {
		await renderActions(null);
		await act(async () => actions.handleRegenerateTitleTask("task-1"));
		expect(mutations.regenerate).not.toHaveBeenCalled();
		expect(showAppToast).toHaveBeenCalledExactlyOnceWith({
			intent: "danger",
			message: "No project is open. Open the task’s project and try again.",
		});
	});

	it("does not expose arbitrary transport exception details", async () => {
		mutations.regenerate.mockRejectedValue(new Error("private provider response"));
		await act(async () => actions.handleRegenerateTitleTask("task-1"));
		expect(showAppToast).toHaveBeenLastCalledWith(
			{ intent: "danger", message: "Could not regenerate title" },
			toastKey,
		);
	});

	it("notifies manual title updates rejected without throwing", async () => {
		mutations.update.mockResolvedValue({ ok: false });
		await act(async () => actions.handleUpdateTaskTitle("task-1", "New title"));
		expect(showAppToast).toHaveBeenCalledExactlyOnceWith({ intent: "danger", message: "Could not update title" });
	});

	it("does not toast successful manual title updates", async () => {
		mutations.update.mockResolvedValue({ ok: true });
		await act(async () => actions.handleUpdateTaskTitle("task-1", "New title"));
		expect(showAppToast).not.toHaveBeenCalled();
	});

	it("also notifies failed manual title updates", async () => {
		mutations.update.mockRejectedValue(new Error("private title"));
		await act(async () => actions.handleUpdateTaskTitle("task-1", "New title"));
		expect(showAppToast).toHaveBeenCalledExactlyOnceWith({ intent: "danger", message: "Could not update title" });
	});
});
