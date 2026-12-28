import { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { RuntimeSettingsDialog } from "@/components/settings/runtime-settings-dialog";
import { LayoutCustomizationsProvider } from "@/resize/layout-customizations";
import type { RuntimeConfigResponse } from "@/runtime/types";
import { type UseRuntimeConfigResult, useRuntimeConfig } from "@/runtime/use-runtime-config";
import { createSelectedAgentRuntimeConfigResponse } from "@/test-utils/runtime-config-factory";

const fetchRuntimeConfigMock = vi.hoisted(() => vi.fn());
const saveRuntimeConfigMock = vi.hoisted(() => vi.fn());

vi.mock("@/runtime/runtime-config-query", () => ({
	fetchRuntimeConfig: fetchRuntimeConfigMock,
	saveRuntimeConfig: saveRuntimeConfigMock,
}));

type HookSnapshot = UseRuntimeConfigResult;

function HookHarness({
	open,
	projectId,
	initialConfig,
	onSnapshot,
}: {
	open: boolean;
	projectId: string | null;
	initialConfig?: RuntimeConfigResponse | null;
	onSnapshot: (snapshot: HookSnapshot) => void;
}): null {
	const snapshot = useRuntimeConfig(open, projectId, initialConfig);

	useEffect(() => {
		onSnapshot(snapshot);
	}, [onSnapshot, snapshot]);

	return null;
}

describe("useRuntimeConfig", () => {
	let container: HTMLDivElement;
	let root: Root;
	let previousActEnvironment: boolean | undefined;

	beforeEach(() => {
		fetchRuntimeConfigMock.mockReset();
		saveRuntimeConfigMock.mockReset();
		previousActEnvironment = (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean })
			.IS_REACT_ACT_ENVIRONMENT;
		(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => {
			root.unmount();
		});
		container.remove();
		if (previousActEnvironment === undefined) {
			delete (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
		} else {
			(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
				previousActEnvironment;
		}
	});

	it("seeds the dialog with initial config and refreshes when opened", async () => {
		const initialConfig = createSelectedAgentRuntimeConfigResponse("claude");
		const refreshedConfig = createSelectedAgentRuntimeConfigResponse("codex");
		fetchRuntimeConfigMock.mockResolvedValue(refreshedConfig);
		let latestSnapshot: HookSnapshot | null = null;

		await act(async () => {
			root.render(
				<HookHarness
					open={false}
					projectId="project-1"
					initialConfig={initialConfig}
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
		});

		if (latestSnapshot === null) {
			throw new Error("Expected an initial hook snapshot.");
		}
		const initialSnapshot = latestSnapshot as HookSnapshot;
		expect(initialSnapshot.config?.selectedAgentId).toBe("claude");
		expect(fetchRuntimeConfigMock).not.toHaveBeenCalled();

		await act(async () => {
			root.render(
				<HookHarness
					open={true}
					projectId="project-1"
					initialConfig={initialConfig}
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
			await Promise.resolve();
		});

		if (latestSnapshot === null) {
			throw new Error("Expected a refreshed hook snapshot.");
		}
		const refreshedSnapshot = latestSnapshot as HookSnapshot;
		expect(fetchRuntimeConfigMock).toHaveBeenCalledWith("project-1");
		expect(refreshedSnapshot.config?.selectedAgentId).toBe("codex");
		expect(refreshedSnapshot.isLoading).toBe(false);
	});

	it("fetches runtime config without a selected project when the dialog opens", async () => {
		const startupConfig = createSelectedAgentRuntimeConfigResponse("codex");
		fetchRuntimeConfigMock.mockResolvedValue(startupConfig);
		let latestSnapshot: HookSnapshot | null = null;

		await act(async () => {
			root.render(
				<HookHarness
					open={true}
					projectId={null}
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
			await Promise.resolve();
		});

		expect(fetchRuntimeConfigMock).toHaveBeenCalledWith(null);
		if (latestSnapshot === null) {
			throw new Error("Expected a runtime config snapshot.");
		}
		const snapshot = latestSnapshot as HookSnapshot;
		expect(snapshot.config?.selectedAgentId).toBe("codex");
		expect(snapshot.isLoading).toBe(false);
	});

	let current: HookSnapshot;
	const capture = (value: HookSnapshot) => {
		current = value;
	};
	const render = (id: string) => root.render(<HookHarness open projectId={id} onSnapshot={capture} />);

	it.each(["pending load", "failed partial refresh"])("pins a late config seed: %s", async (scenario) => {
		const alpha = {
			...createSelectedAgentRuntimeConfigResponse("claude"),
			projectConfigPath: "/alpha/config.json",
			defaultUseWorktree: false,
			groupBranchesByFolder: false,
		};
		const beta = { ...alpha, projectConfigPath: "/beta/config.json", defaultUseWorktree: true };
		let finishLoad!: (config: RuntimeConfigResponse) => void;
		fetchRuntimeConfigMock.mockReturnValueOnce(
			new Promise<RuntimeConfigResponse>((resolve) => {
				finishLoad = resolve;
			}),
		);
		const onOpenChange = vi.fn();
		const draw = (projectId: string, initialConfig: RuntimeConfigResponse | null) =>
			root.render(
				<LayoutCustomizationsProvider onResetBottomTerminalLayoutCustomizations={() => {}}>
					<RuntimeSettingsDialog
						open
						projectId={projectId}
						projects={[
							{ id: "alpha", name: "Alpha", path: "/alpha" },
							{ id: "beta", name: "Beta", path: "/beta" },
						]}
						initialConfig={initialConfig}
						onOpenChange={onOpenChange}
					/>
				</LayoutCustomizationsProvider>,
			);
		const isolated = () => document.querySelector<HTMLInputElement>('input[value="isolated"]');
		const save = () =>
			document.querySelector<HTMLButtonElement>('[aria-describedby="settings-form-save-description"]');
		await act(async () => draw("alpha", null));
		await act(async () => draw("alpha", alpha));
		expect(isolated()?.checked).toBe(false);
		await act(async () => isolated()?.click());
		if (scenario === "failed partial refresh") {
			saveRuntimeConfigMock.mockRejectedValueOnce(
				new Error(
					"Settings partially saved: global settings. Could not save project settings. Retry to save the remaining changes.",
				),
			);
			fetchRuntimeConfigMock.mockRejectedValueOnce(new Error("Refresh failed"));
			await act(async () =>
				document.querySelector<HTMLButtonElement>('#settings-page-branches [role="switch"]')?.click(),
			);
			await act(async () => save()?.click());
			expect(saveRuntimeConfigMock).toHaveBeenCalledWith("alpha", {
				groupBranchesByFolder: true,
				defaultUseWorktree: true,
			});
			expect(fetchRuntimeConfigMock).toHaveBeenCalledTimes(2);
		}
		await act(async () => draw("alpha", null));
		expect(isolated()?.checked).toBe(true);
		await act(async () => draw("beta", beta));
		expect(isolated()?.checked).toBe(true);
		await act(async () => finishLoad(alpha));
		expect(isolated()?.checked).toBe(true);
		expect(save()?.disabled).toBe(false);
		saveRuntimeConfigMock.mockResolvedValueOnce({ ...alpha, defaultUseWorktree: true });
		await act(async () => save()?.click());
		expect(saveRuntimeConfigMock).toHaveBeenLastCalledWith("alpha", { defaultUseWorktree: true });
		expect(onOpenChange).toHaveBeenCalledWith(false);
	});

	it("propagates a current save error for the dialog to classify and allows a retry", async () => {
		const config = createSelectedAgentRuntimeConfigResponse("claude");
		const failure = new Error(
			"Settings partially saved: global settings. Could not save project settings. Retry to save the remaining changes.",
		);
		fetchRuntimeConfigMock.mockResolvedValue(config);
		saveRuntimeConfigMock
			.mockRejectedValueOnce(failure)
			.mockResolvedValueOnce({ ...config, defaultUseWorktree: false });
		await act(async () => render("atlas"));
		await act(async () => {
			await expect(current.save({ workEnabled: true, defaultUseWorktree: false })).rejects.toBe(failure);
		});
		expect(current.isSaving).toBe(false);
		await act(async () => {
			await current.save({ defaultUseWorktree: false });
		});
		expect(current.config?.defaultUseWorktree).toBe(false);
	});

	it.each(["success", "failure"])("ignores a delayed save %s after switching away and back", async (outcome) => {
		const initial = createSelectedAgentRuntimeConfigResponse("claude");
		const latest = createSelectedAgentRuntimeConfigResponse("codex");
		fetchRuntimeConfigMock.mockResolvedValueOnce(initial).mockResolvedValue(latest);
		let finish!: () => void;
		saveRuntimeConfigMock.mockImplementationOnce(
			() =>
				new Promise((resolve, reject) => {
					finish = () => (outcome === "success" ? resolve(initial) : reject(new Error("stale failure")));
				}),
		);
		await act(async () => render("atlas"));
		const stale = current;
		let pending!: ReturnType<typeof stale.save>;
		await act(async () => {
			pending = stale.save({ defaultUseWorktree: false });
		});
		expect(current.isSaving).toBe(true);
		await act(async () => render("beta"));
		expect(current.isSaving).toBe(false);
		await act(async () => render("atlas"));
		await act(async () => {
			finish();
			await expect(pending).resolves.toBeNull();
			await expect(stale.save({ defaultUseWorktree: false })).resolves.toBeNull();
			stale.refresh();
		});
		expect(fetchRuntimeConfigMock).toHaveBeenCalledTimes(3);
		expect(current.config).toBe(latest);
		expect(saveRuntimeConfigMock).toHaveBeenCalledExactlyOnceWith("atlas", { defaultUseWorktree: false });
	});

	it("retries once after an initial load error while settings stay open", async () => {
		const startupConfig = createSelectedAgentRuntimeConfigResponse("codex");
		fetchRuntimeConfigMock.mockRejectedValueOnce(new Error("Runtime not ready."));
		fetchRuntimeConfigMock.mockResolvedValueOnce(startupConfig);
		let latestSnapshot: HookSnapshot | null = null;

		await act(async () => {
			root.render(
				<HookHarness
					open={true}
					projectId={null}
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
			await Promise.resolve();
			await Promise.resolve();
		});

		expect(fetchRuntimeConfigMock).toHaveBeenNthCalledWith(1, null);
		expect(fetchRuntimeConfigMock).toHaveBeenNthCalledWith(2, null);
		expect(fetchRuntimeConfigMock).toHaveBeenCalledTimes(2);
		if (latestSnapshot === null) {
			throw new Error("Expected a runtime config snapshot after retry.");
		}
		const snapshot = latestSnapshot as HookSnapshot;
		expect(snapshot.config?.selectedAgentId).toBe("codex");
		expect(snapshot.isLoading).toBe(false);
	});

	it("retries once again after project changes", async () => {
		const projectConfig = createSelectedAgentRuntimeConfigResponse("claude");
		const globalConfig = createSelectedAgentRuntimeConfigResponse("codex");
		fetchRuntimeConfigMock
			.mockRejectedValueOnce(new Error("Project runtime not ready."))
			.mockResolvedValueOnce(projectConfig)
			.mockRejectedValueOnce(new Error("Global runtime not ready."))
			.mockResolvedValueOnce(globalConfig);
		let latestSnapshot: HookSnapshot | null = null;

		await act(async () => {
			root.render(
				<HookHarness
					open={true}
					projectId="project-1"
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
			await Promise.resolve();
			await Promise.resolve();
		});

		await act(async () => {
			root.render(
				<HookHarness
					open={true}
					projectId={null}
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
			await Promise.resolve();
			await Promise.resolve();
		});

		expect(fetchRuntimeConfigMock).toHaveBeenNthCalledWith(1, "project-1");
		expect(fetchRuntimeConfigMock).toHaveBeenNthCalledWith(2, "project-1");
		expect(fetchRuntimeConfigMock).toHaveBeenNthCalledWith(3, null);
		expect(fetchRuntimeConfigMock).toHaveBeenNthCalledWith(4, null);
		expect(fetchRuntimeConfigMock).toHaveBeenCalledTimes(4);
		if (latestSnapshot === null) {
			throw new Error("Expected a runtime config snapshot after project switch retry.");
		}
		const snapshot = latestSnapshot as HookSnapshot;
		expect(snapshot.config?.selectedAgentId).toBe("codex");
		expect(snapshot.isLoading).toBe(false);
	});
});
