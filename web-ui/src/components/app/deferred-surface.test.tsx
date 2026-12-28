import { act, lazy, StrictMode, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { GitView } from "@/components/git/deferred-repository-views";
import { SettingsDialogFrame } from "@/components/settings/settings-dialog-frame";
import { recordBrowserLog } from "@/diagnostics";
import { AppErrorBoundary } from "./app-error-boundary";
import { deferSurface } from "./deferred-surface";

vi.mock("@/diagnostics", () => ({ recordBrowserLog: vi.fn() }));
const git = vi.hoisted(() => ({ load: vi.fn(), render: vi.fn() }));
vi.mock("@/components/git/git-view", () => {
	git.load();
	return { GitView: git.render };
});

let container: HTMLElement;
let root: Root;
beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	container = document.body.appendChild(document.createElement("div"));
	root = createRoot(container);
});
afterEach(() => {
	act(() => root.unmount());
	document.body.replaceChildren();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
	vi.clearAllMocks();
});

it("preloads Git only on request, without rendering, then renders synchronously and keeps the same subtree", async () => {
	git.render.mockImplementation(({ currentProjectId }) => <p>{currentProjectId}</p>);
	await vi.dynamicImportSettled();
	expect(git.load).not.toHaveBeenCalled();
	const warm = GitView.preload();
	expect(GitView.preload()).toBe(warm);
	await warm;
	expect(git.load).toHaveBeenCalledOnce();
	expect(git.render).not.toHaveBeenCalled();
	act(() => root.render(<GitView currentProjectId="one" selectedCard={null} />));
	expect(container.textContent).toBe("one");
	const view = container.querySelector("p");
	await GitView.preload();
	act(() => root.render(<GitView currentProjectId="two" selectedCard={null} />));
	expect(container.textContent).toBe("two");
	expect(container.querySelector("p")).toBe(view);
});

it.each(["preload", "mount"])("shares one pending import across StrictMode mounts with %s first", async (first) => {
	let release!: () => void;
	const pending = new Promise<void>((resolve) => {
		release = resolve;
	});
	const load = vi.fn(() =>
		pending.then(() => ({ value }: { value: string }) => <p>{value}</p>),
	);
	const View = deferSurface("Work", load);
	const render = (value: string) =>
		act(() =>
			root.render(
				<StrictMode>
					<View value={value} />
					<View value="other" />
				</StrictMode>,
			),
		);
	if (first === "preload") void View.preload();
	render("initial");
	const warm = View.preload();
	render("latest");
	expect(container.querySelectorAll('[role="status"]')).toHaveLength(2);
	expect(load).toHaveBeenCalledOnce();
	await act(async () => {
		release();
		await warm;
	});
	expect(container.textContent).toBe("latestother");
	const view = container.querySelector("p");
	render("updated");
	expect(container.querySelector("p")).toBe(view);
	expect(load).toHaveBeenCalledOnce();
});

it("consumes a failed speculation silently, even for a synchronous throw, and loads on demand", async () => {
	const load = vi.fn(async () => () => <p>Ready</p>);
	load.mockImplementationOnce(() => {
		throw new Error("private module URL");
	});
	const View = deferSurface("Work", load);
	await View.preload();
	await View.preload();
	expect(load).toHaveBeenCalledOnce();
	await act(async () => root.render(<View />));
	expect(container.textContent).toBe("Ready");
	expect(load).toHaveBeenCalledTimes(2);
	expect(recordBrowserLog).not.toHaveBeenCalled();
});

it("retries a rejected preload once for concurrent mounts and logs only a failed demand import", async () => {
	const load = vi.fn(async () => () => <p>Ready</p>);
	load.mockRejectedValueOnce(new Error("preload")).mockRejectedValueOnce(new Error("demand"));
	const View = deferSurface("Work", load);
	void View.preload();
	act(() =>
		root.render(
			<StrictMode>
				<View />
				<View />
			</StrictMode>,
		),
	);
	expect(load).toHaveBeenCalledOnce();
	await act(async () => View.preload());
	expect(load).toHaveBeenCalledTimes(2);
	expect(recordBrowserLog).toHaveBeenCalledOnce();
	expect(container.querySelectorAll('[role="alert"]')).toHaveLength(2);
	await View.preload();
	expect(load).toHaveBeenCalledTimes(2);
	await act(async () => {
		for (const button of container.querySelectorAll("button")) button.click();
	});
	expect(container.textContent).toBe("ReadyReady");
	expect(load).toHaveBeenCalledTimes(3);
});

it("retries on the first click even if another mount's newer retry already failed", async () => {
	const load = vi.fn(async () => () => <p>Ready</p>);
	load.mockRejectedValueOnce(new Error("initial")).mockRejectedValueOnce(new Error("retry"));
	const View = deferSurface("Work", load);
	await act(async () =>
		root.render(
			<>
				<View />
				<View />
			</>,
		),
	);
	await act(async () => container.querySelectorAll("button")[0]!.click());
	expect(load).toHaveBeenCalledTimes(2);
	await act(async () => container.querySelectorAll("button")[1]!.click());
	expect(load).toHaveBeenCalledTimes(3);
	expect(container.querySelector("p:last-child")?.textContent).toBe("Ready");
	await act(async () => container.querySelector("button")!.click());
	expect(container.textContent).toBe("ReadyReady");
	expect(load).toHaveBeenCalledTimes(3);
});

it("still handles nested suspension locally when the outer view was preloaded", async () => {
	let release!: () => void;
	const pending = new Promise<void>((resolve) => {
		release = resolve;
	});
	const Child = lazy(() => pending.then(() => ({ default: () => <p>Ready</p> })));
	const View = deferSurface("Work", async () => () => <Child />);
	await View.preload();
	await act(async () => root.render(<View />));
	expect(container.querySelector('[role="status"]')?.textContent).toContain("Loading Work");
	await act(async () => release());
	expect(container.textContent).toBe("Ready");
});

it("leaves errors rendering a preloaded view to the app error boundary", async () => {
	vi.spyOn(console, "error").mockImplementation(() => {});
	const View = deferSurface("Work", async () => () => {
		throw new Error("render failed");
	});
	await View.preload();
	act(() =>
		root.render(
			<AppErrorBoundary>
				<View />
			</AppErrorBoundary>,
		),
	);
	expect(container.textContent).toContain("render failed");
	expect(recordBrowserLog).not.toHaveBeenCalled();
});

it("localizes failed imports, retries with current props and reuses the recovered view on later visits", async () => {
	const load = vi.fn(async () => ({ value }: { value: string }) => <p>{value}</p>);
	load.mockRejectedValueOnce(new Error("private module URL"));
	const View = deferSurface("Work", load);
	const render = (value?: string) =>
		act(async () =>
			root.render(
				<main>
					<input />
					{value && <View value={value} />}
				</main>,
			),
		);
	await render();
	const sibling = container.querySelector("input");
	expect(load).not.toHaveBeenCalled();
	await render("first");
	expect(container.querySelector('[role="alert"]')?.textContent).toContain("Reload Window");
	expect(recordBrowserLog).toHaveBeenCalledWith("error", "deferred-surface", "Could not load Work");
	await render("second");
	expect(load).toHaveBeenCalledOnce();
	await act(async () => container.querySelector("button")!.click());
	expect(container.textContent).toBe("second");
	await render();
	act(() =>
		root.render(
			<main>
				<input />
				<View value="third" />
			</main>,
		),
	);
	expect(container.textContent).toBe("third");
	expect(container.querySelector("input")).toBe(sibling);
	expect(load).toHaveBeenCalledTimes(2);
});

it("allows Escape during loading and never reopens or mounts a dismissed dialog after resolution", async () => {
	const dialog = vi.fn(() => <p>Loaded</p>);
	let release!: () => void;
	const pending = new Promise<void>((resolve) => {
		release = resolve;
	});
	const View = deferSurface("Settings", () => pending.then(() => dialog));
	function Host() {
		const [open, setOpen] = useState(false);
		return (
			<>
				<button type="button" onClick={() => setOpen(true)}>
					Open
				</button>
				{open && (
					<SettingsDialogFrame title="Settings" onOpenChange={setOpen}>
						{() => <View />}
					</SettingsDialogFrame>
				)}
			</>
		);
	}
	act(() => root.render(<Host />));
	const opener = container.querySelector("button")!;
	opener.focus();
	await act(async () => opener.click());
	expect(document.querySelector('[role="dialog"]')?.contains(document.activeElement)).toBe(true);
	await act(async () => {
		document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
	});
	await vi.waitFor(() => expect(document.activeElement).toBe(opener));
	await act(async () => release());
	expect(dialog).not.toHaveBeenCalled();
	expect(document.querySelector('[role="dialog"]')).toBeNull();
});
