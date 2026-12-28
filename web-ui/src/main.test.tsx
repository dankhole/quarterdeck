import { act } from "react";
import ReactDOM, { type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildCompareWindowPath, type CompareWindowTarget } from "../../src/shared/compare-window-contract";

const mocks = vi.hoisted(() => ({
	admit: vi.fn(),
	diagnostics: vi.fn(),
	theme: vi.fn(),
	classic: vi.fn(),
	app: vi.fn(() => <main>Workspace</main>),
}));
vi.mock("@/App", () => ({ default: mocks.app }));
vi.mock("@/runtime/runtime-environment", () => ({ getRuntimeEnvironment: mocks.admit }));
vi.mock("@/diagnostics", () => ({ initializeBrowserDiagnostics: mocks.diagnostics, recordBrowserLog: vi.fn() }));
vi.mock("@/utils/global-error-capture", () => ({
	installGlobalErrorCapture: vi.fn(),
	setGlobalErrorCallback: vi.fn(),
}));
vi.mock("@/theme/app-theme", () => ({ initializeAppTheme: mocks.theme }));
vi.mock("@/theme/classic-style", () => ({ initializeClassicStyle: mocks.classic }));
vi.mock("sonner", () => ({ Toaster: () => null }));

const target: CompareWindowTarget = {
	projectId: "p1",
	taskId: "task-1",
	taskCreatedAt: 10,
	sourceRef: "topic",
	targetRef: "main",
	includeUncommitted: false,
	threeDotDiff: true,
	selectedPath: "src/pinned.ts",
};

async function start(path: string): Promise<void> {
	window.history.replaceState(null, "", path);
	await act(async () => {
		// Evaluate the real entry once per synthetic window, after installing its route and root.
		await vi.importActual("./main");
	});
}

describe("renderer entry", () => {
	let container: HTMLDivElement;
	let root: Root;
	const compare = vi.fn(({ target }: { target: CompareWindowTarget }) => <main>{target.selectedPath}</main>);
	const loadCompare = vi.fn(async () => ({ CompareWindowRoot: compare }));

	beforeEach(() => {
		vi.resetModules();
		vi.clearAllMocks();
		vi.doMock("@/components/compare-window/compare-window-root", loadCompare);
		vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
		container = document.createElement("div");
		container.id = "root";
		document.body.append(container);
		root = ReactDOM.createRoot(container);
		vi.spyOn(ReactDOM, "createRoot").mockReturnValue(root);
	});

	afterEach(() => {
		act(() => root.unmount());
		container.remove();
		window.history.replaceState(null, "", "/");
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
	});

	it("rejects an unadmitted Compare document before initialization or rendering", async () => {
		mocks.admit.mockImplementationOnce(() => {
			throw new Error("Not admitted");
		});
		await expect(start(buildCompareWindowPath(target))).rejects.toThrow("Not admitted");
		expect(mocks.diagnostics).not.toHaveBeenCalled();
		expect(mocks.theme).not.toHaveBeenCalled();
		expect(mocks.classic).not.toHaveBeenCalled();
		expect(ReactDOM.createRoot).not.toHaveBeenCalled();
		expect(loadCompare).not.toHaveBeenCalled();
	});

	it("mounts the workspace once without loading Compare", async () => {
		await start("/p1");
		await vi.dynamicImportSettled();
		expect(ReactDOM.createRoot).toHaveBeenCalledOnce();
		expect(container.textContent).toBe("Workspace");
		expect(container.dataset.buildId).toBe(__QUARTERDECK_BUILD_ID__);
		expect(mocks.app).toHaveBeenCalledOnce();
		expect(loadCompare).not.toHaveBeenCalled();
	});

	it("shows malformed targets immediately without loading Compare or mounting App", async () => {
		await start("/p1?surface=compare");
		await vi.dynamicImportSettled();
		expect(container.querySelector('[role="alert"]')?.textContent).toContain("This Compare window target is invalid");
		expect(loadCompare).not.toHaveBeenCalled();
		expect(mocks.app).not.toHaveBeenCalled();
	});

	it("directs a failed Compare load back to Git, not the main window's Reload command", async () => {
		loadCompare.mockRejectedValueOnce(new Error("Unavailable"));
		await start(buildCompareWindowPath(target));
		await act(async () => vi.dynamicImportSettled());
		expect(container.querySelector('[role="alert"]')?.textContent).toContain("reopen the comparison from Git");
		expect(container.textContent).not.toContain("Reload Window");
		expect(mocks.app).not.toHaveBeenCalled();
	});

	it("loads the captured comparison on first use without mounting App", async () => {
		let ready!: () => void;
		const pending = new Promise<void>((resolve) => {
			ready = resolve;
		});
		loadCompare.mockImplementationOnce(async () => {
			await pending;
			return { CompareWindowRoot: compare };
		});
		await start(buildCompareWindowPath(target));
		const loading = container.querySelector('[role="status"]')?.textContent;
		await act(async () => {
			ready();
			await vi.dynamicImportSettled();
		});
		expect(loading).toContain("Compare");
		expect(loadCompare).toHaveBeenCalledOnce();
		expect(mocks.diagnostics).toHaveBeenCalledBefore(loadCompare);
		expect(mocks.theme).toHaveBeenCalledBefore(loadCompare);
		expect(mocks.classic).toHaveBeenCalledBefore(loadCompare);
		expect(compare.mock.calls[0]?.[0].target).toEqual(target);
		expect(container.textContent).toBe(target.selectedPath);
		expect(mocks.app).not.toHaveBeenCalled();
	});
});
