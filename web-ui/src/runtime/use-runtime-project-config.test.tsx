import { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { RuntimeConfigResponse } from "@/runtime/types";
import { type UseRuntimeProjectConfigResult, useRuntimeProjectConfig } from "@/runtime/use-runtime-project-config";
import { resetProjectMetadataStore, setProjectPath } from "@/stores/project-metadata-store";
import { createSelectedAgentRuntimeConfigResponse } from "@/test-utils/runtime-config-factory";

const fetchRuntimeConfigMock = vi.hoisted(() => vi.fn());

vi.mock("@/runtime/runtime-config-query", () => ({
	fetchRuntimeConfig: fetchRuntimeConfigMock,
}));

function createDeferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (reason?: unknown) => void;
	const promise = new Promise<T>((nextResolve, nextReject) => {
		resolve = nextResolve;
		reject = nextReject;
	});
	return { promise, resolve, reject };
}

function createRuntimeConfigResponse(
	selectedAgentId: RuntimeConfigResponse["selectedAgentId"],
	shortcuts: RuntimeConfigResponse["shortcuts"],
): RuntimeConfigResponse {
	return createSelectedAgentRuntimeConfigResponse(selectedAgentId, {
		selectedShortcutLabel: shortcuts[0]?.label ?? null,
		shortcuts,
	});
}

type HookSnapshot = UseRuntimeProjectConfigResult;

function findLatestLoadedSnapshot(snapshots: HookSnapshot[]): HookSnapshot | null {
	for (let index = snapshots.length - 1; index >= 0; index -= 1) {
		const snapshot = snapshots[index];
		if (snapshot && snapshot.config !== null) {
			return snapshot;
		}
	}
	return null;
}

function HookHarness({
	projectId,
	onSnapshot,
}: {
	projectId: string | null;
	onSnapshot: (snapshot: HookSnapshot) => void;
}): null {
	const snapshot = useRuntimeProjectConfig(projectId);

	useEffect(() => {
		onSnapshot(snapshot);
	}, [onSnapshot, snapshot]);

	return null;
}

describe("useRuntimeProjectConfig", () => {
	let container: HTMLDivElement;
	let root: Root;
	let previousActEnvironment: boolean | undefined;

	beforeEach(() => {
		resetProjectMetadataStore();
		fetchRuntimeConfigMock.mockReset();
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

	it("clears the previous project config immediately when switching projects", async () => {
		resetProjectMetadataStore("project-a");
		setProjectPath("project-a", "/a");
		const projectAConfig = createRuntimeConfigResponse("claude", [
			{ label: "Ship it", command: "npm run ship", icon: "rocket" },
		]);
		const projectBDeferred = createDeferred<RuntimeConfigResponse>();
		fetchRuntimeConfigMock.mockResolvedValueOnce(projectAConfig);
		fetchRuntimeConfigMock.mockImplementationOnce(() => projectBDeferred.promise);

		let snapshots: HookSnapshot[] = [];

		await act(async () => {
			root.render(
				<HookHarness
					projectId="project-a"
					onSnapshot={(snapshot) => {
						snapshots = [...snapshots, snapshot];
					}}
				/>,
			);
			await Promise.resolve();
		});

		const loadedProjectASnapshot = findLatestLoadedSnapshot(snapshots);
		expect(fetchRuntimeConfigMock).toHaveBeenCalledWith("project-a");
		expect(loadedProjectASnapshot?.config?.shortcuts).toHaveLength(1);

		await act(async () => {
			root.render(
				<HookHarness
					projectId="project-b"
					onSnapshot={(snapshot) => {
						snapshots = [...snapshots, snapshot];
					}}
				/>,
			);
		});

		expect(snapshots.at(-1)?.config).toBeNull();
		expect(fetchRuntimeConfigMock).toHaveBeenCalledOnce();
		await act(async () => resetProjectMetadataStore("project-b"));
		expect(fetchRuntimeConfigMock).toHaveBeenCalledOnce();
		await act(async () => {
			setProjectPath("project-b", "/b");
		});
		expect(fetchRuntimeConfigMock).toHaveBeenCalledWith("project-b");
		expect(snapshots.at(-1)?.config).toBeNull();

		await act(async () => {
			projectBDeferred.resolve(createRuntimeConfigResponse("codex", []));
			await projectBDeferred.promise;
		});

		expect(snapshots.at(-1)?.config?.shortcuts).toEqual([]);
	});

	it("refetches on same-project relocation and ignores the old folder response", async () => {
		resetProjectMetadataStore("project-a");
		setProjectPath("project-a", "/old");
		const oldRequest = createDeferred<RuntimeConfigResponse>();
		const nextConfig = createRuntimeConfigResponse("codex", []);
		fetchRuntimeConfigMock.mockReturnValueOnce(oldRequest.promise).mockResolvedValueOnce(nextConfig);
		const snapshots: HookSnapshot[] = [];
		await act(async () => {
			root.render(<HookHarness projectId="project-a" onSnapshot={(snapshot) => snapshots.push(snapshot)} />);
		});
		await act(async () => {
			setProjectPath("project-a", "/new");
		});
		expect(fetchRuntimeConfigMock).toHaveBeenCalledTimes(2);
		expect(snapshots.at(-1)?.config).toBe(nextConfig);
		await act(async () => {
			oldRequest.resolve(createRuntimeConfigResponse("claude", [{ label: "Old", command: "old", icon: "rocket" }]));
			await oldRequest.promise;
		});
		expect(snapshots.at(-1)?.config).toBe(nextConfig);
	});

	it("loads runtime config without a selected project", async () => {
		const startupConfig = createRuntimeConfigResponse("codex", []);
		fetchRuntimeConfigMock.mockResolvedValue(startupConfig);
		let latestSnapshot: HookSnapshot | null = null;

		await act(async () => {
			root.render(
				<HookHarness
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
			throw new Error("Expected a runtime project config snapshot.");
		}
		const snapshot = latestSnapshot as HookSnapshot;
		expect(snapshot.config?.selectedAgentId).toBe("codex");
		expect(snapshot.isLoading).toBe(false);
	});
});
