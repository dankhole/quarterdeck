import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DesktopEnvironmentSection } from "@/components/settings/desktop-environment-section";
import { DesktopEnvironmentProvider, useDesktopEnvironmentSnapshot } from "@/providers/desktop-environment-provider";
import { subscribeRuntimeConfigInvalidation } from "@/runtime/runtime-config-invalidation";
import { LocalStorageKey, writeLocalStorageItem } from "@/storage/local-storage-store";
import { createTestAgentDef, createTestRuntimeConfigResponse } from "@/test-utils/runtime-config-factory";
import type {
	DesktopEnvironmentBridge,
	DesktopEnvironmentResponse,
	DesktopEnvironmentSnapshot,
} from "../../../../src/shared/desktop-environment-contract";

function ReadOnlyStatus() {
	const applied = useDesktopEnvironmentSnapshot();
	return <output>{applied?.source}</output>;
}

const reactTestGlobal = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };

function snapshot(overrides: Partial<DesktopEnvironmentSnapshot> = {}): DesktopEnvironmentSnapshot {
	return {
		ownership: "owned",
		source: "login-shell",
		failureReason: null,
		appliedDirectories: [],
		appliedImportLoginShellEnvironment: true,
		preferences: { importLoginShellEnvironment: true, extraExecutableDirectories: [] },
		...overrides,
	};
}

describe("desktop environment Settings section", () => {
	let root: Root;
	let container: HTMLDivElement;
	let bridge: DesktopEnvironmentBridge;
	let previousActEnvironment: boolean | undefined;

	beforeEach(() => {
		previousActEnvironment = reactTestGlobal.IS_REACT_ACT_ENVIRONMENT;
		reactTestGlobal.IS_REACT_ACT_ENVIRONMENT = true;
		container = document.createElement("div");
		document.body.append(container);
		root = createRoot(container);
		bridge = {
			version: 1,
			getSnapshot: vi.fn(async () => snapshot()),
			request: vi.fn(async (): Promise<DesktopEnvironmentResponse> => ({ outcome: "saved", snapshot: snapshot() })),
		};
		Object.defineProperty(window, "quarterdeckDesktopEnvironment", { configurable: true, value: bridge });
	});

	afterEach(() => {
		act(() => root.unmount());
		container.remove();
		window.localStorage.removeItem(LocalStorageKey.TaskCreateLastAgentId);
		Reflect.deleteProperty(window, "quarterdeckDesktopEnvironment");
		reactTestGlobal.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment;
	});

	async function render(open = true): Promise<void> {
		await act(async () =>
			root.render(
				open ? (
					<DesktopEnvironmentProvider>
						<ReadOnlyStatus />
						<DesktopEnvironmentSection config={null} />
					</DesktopEnvironmentProvider>
				) : null,
			),
		);
	}

	function button(text: string): HTMLButtonElement {
		const match = Array.from(container.querySelectorAll("button")).find((element) => element.textContent === text);
		if (!match) throw new Error(`Missing button: ${text}`);
		return match;
	}

	it("reports an unavailable native environment bridge without substituting browser settings", async () => {
		Reflect.deleteProperty(window, "quarterdeckDesktopEnvironment");
		await render();
		expect(container.textContent).toContain("Could not read desktop environment settings");
		expect(bridge.getSnapshot).not.toHaveBeenCalled();
	});

	it("can retry a failed native read without a restart or mutation", async () => {
		vi.mocked(bridge.getSnapshot).mockResolvedValueOnce(null);
		await render();
		await act(async () => button("Retry reading settings").click());
		expect(container.querySelector("output")?.textContent).toBe("login-shell");
		expect(container.querySelector("[role=alert]")).toBeNull();
		expect(bridge.request).not.toHaveBeenCalled();
	});

	it("explains immediate desktop saves separately from the main settings form", async () => {
		await render();
		expect(container.querySelector("h3")?.textContent).toContain("Executable discovery");
		expect(container.querySelector('label[for="desktop-import-login-shell"]')?.textContent).toContain(
			"saves immediately",
		);
		expect(container.textContent).toContain("save immediately, separately from Save changes");
		expect(container.textContent).toContain("Cancel will not undo them");
		expect(button("Refresh environment now")).toBeInstanceOf(HTMLButtonElement);
		expect(bridge.request).not.toHaveBeenCalled();
	});

	it("saves the import choice through native intent and shows that refresh is pending", async () => {
		vi.mocked(bridge.request).mockResolvedValue({
			outcome: "saved",
			snapshot: snapshot({ preferences: { importLoginShellEnvironment: false, extraExecutableDirectories: [] } }),
		});
		await render();
		const checkbox = container.querySelector<HTMLButtonElement>("[role=checkbox]");
		expect(checkbox?.getAttribute("aria-checked")).toBe("true");
		await act(async () => checkbox?.click());
		expect(bridge.request).toHaveBeenCalledExactlyOnceWith({ kind: "set-login-shell-import", enabled: false });
		expect(checkbox?.getAttribute("aria-checked")).toBe("false");
		expect(container.textContent).toContain("Saved changes have not been applied.");
		expect(container.textContent).toContain("save immediately");
	});
	it("hides the unsupported login-shell choice on Windows without a false pending change", async () => {
		vi.mocked(bridge.getSnapshot).mockResolvedValue(
			snapshot({ supportsLoginShellImport: false, source: "inherited", appliedImportLoginShellEnvironment: false }),
		);
		await render();
		expect(container.querySelector("[role=checkbox]")).toBeNull();
		expect(container.textContent).not.toContain("Keychain");
		expect(container.textContent).not.toContain("Unapplied");
	});

	it("shares native state with read-only consumers without repeating discovery", async () => {
		await render();
		expect(container.querySelector("output")?.textContent).toBe("login-shell");
		vi.mocked(bridge.request).mockResolvedValue({
			outcome: "refreshed",
			snapshot: snapshot({ source: "fallback", failureReason: "capture_failed" }),
		});
		await act(async () => button("Refresh environment now").click());
		expect(container.querySelector("output")?.textContent).toBe("fallback");
		expect(bridge.getSnapshot).toHaveBeenCalledOnce();
	});

	it("uses fixed native intents for folder selection and guarded refresh", async () => {
		await render();
		await act(async () => button("Add folders…").click());
		expect(bridge.request).toHaveBeenLastCalledWith({ kind: "add-folders" });
		await act(async () => button("Refresh environment now").click());
		expect(bridge.request).toHaveBeenLastCalledWith({ kind: "refresh" });
	});

	it("explains CLI ownership and offers no mutations for an attached runtime", async () => {
		vi.mocked(bridge.getSnapshot).mockResolvedValue(snapshot({ ownership: "attached" }));
		await render();
		expect(container.textContent).toContain("restart the owning CLI");
		expect(container.querySelector("button")).toBeNull();
		expect(bridge.request).not.toHaveBeenCalled();
	});

	it("surfaces capture failure and preserves the saved choice when native mutation fails", async () => {
		vi.mocked(bridge.getSnapshot).mockResolvedValue(
			snapshot({ source: "fallback", failureReason: "capture_timeout" }),
		);
		vi.mocked(bridge.request).mockRejectedValue(new Error("private native error"));
		await render();
		expect(container.textContent).toContain("Shell import timed out.");
		expect(container.textContent).toContain("checked common executable folders");
		expect(container.textContent).toContain("Settings exported only by your shell weren’t imported");
		await act(async () => container.querySelector<HTMLButtonElement>("[role=checkbox]")?.click());
		expect(container.querySelector("[role=checkbox]")?.getAttribute("aria-checked")).toBe("true");
		expect(container.querySelector("[role=alert]")?.textContent).toContain("Could not update");
		expect(container.textContent).not.toContain("private native error");
	});

	it("distinguishes the saved new-task agent from the setup fallback as availability changes", async () => {
		vi.mocked(bridge.getSnapshot).mockResolvedValue(
			snapshot({ source: "fallback", failureReason: "capture_timeout" }),
		);
		writeLocalStorageItem(LocalStorageKey.TaskCreateLastAgentId, "pi");
		const config = createTestRuntimeConfigResponse({
			selectedAgentId: "codex",
			agents: [
				createTestAgentDef("codex", { installed: false, status: "missing", availabilityReason: "missing" }),
				createTestAgentDef("pi", {
					configured: false,
					installed: false,
					status: "missing",
					availabilityReason: "probe_failed",
				}),
			],
		});
		await act(async () =>
			root.render(
				<DesktopEnvironmentProvider>
					<DesktopEnvironmentSection config={config} />
				</DesktopEnvironmentProvider>,
			),
		);
		expect(container.textContent).toContain("Pi is still your saved choice for new tasks.");
		expect(container.textContent).not.toContain("Codex is still selected");
		expect(container.textContent).toContain("Codex Not found");
		expect(container.textContent).toContain("Pi Check failed");
		const retry = vi.fn();
		const unsubscribe = subscribeRuntimeConfigInvalidation(retry);
		try {
			await act(async () => button("Check agents again").click());
			expect(retry).toHaveBeenCalledOnce();
		} finally {
			unsubscribe();
		}
		await act(async () => writeLocalStorageItem(LocalStorageKey.TaskCreateLastAgentId, "codex"));
		expect(container.textContent).toContain("OpenAI Codex is still your saved choice for new tasks.");
		await act(async () => writeLocalStorageItem(LocalStorageKey.TaskCreateLastAgentId, "pi"));
		await act(async () =>
			root.render(
				<DesktopEnvironmentProvider>
					<DesktopEnvironmentSection
						config={{ ...config, agents: [createTestAgentDef("pi", { configured: false })] }}
					/>
				</DesktopEnvironmentProvider>,
			),
		);
		expect(container.textContent).toContain("Quarterdeck found Pi.");
		expect(container.textContent).toContain("Shell import timed out.");
		expect(bridge.request).not.toHaveBeenCalled();
	});

	it("does not report successful import when a refresh falls back again", async () => {
		vi.mocked(bridge.request).mockResolvedValue({
			outcome: "refreshed",
			snapshot: snapshot({ source: "fallback", failureReason: "capture_timeout" }),
		});
		await render();
		await act(async () => button("Refresh environment now").click());
		expect(container.textContent).toContain("Runtime restarted without importing the login shell.");
		expect(container.textContent).not.toContain("Runtime environment refreshed.");
	});

	it("offers explicit recovery for unreadable preferences", async () => {
		vi.mocked(bridge.getSnapshot).mockResolvedValue(snapshot({ preferences: null }));
		await render();
		expect(button("Add folders…").disabled).toBe(true);
		await act(async () => button("Reset environment settings now").click());
		expect(bridge.request).toHaveBeenCalledWith({ kind: "reset-preferences" });
	});

	it("ignores a stale initial read after the desktop document is replaced", async () => {
		let resolveFirst: (value: DesktopEnvironmentSnapshot) => void = () => {};
		vi.mocked(bridge.getSnapshot)
			.mockReturnValueOnce(
				new Promise((resolve) => {
					resolveFirst = resolve;
				}),
			)
			.mockResolvedValue(snapshot({ ownership: "attached" }));
		await render();
		await render(false);
		await render();
		await act(async () => resolveFirst(snapshot()));
		expect(container.textContent).toContain("restart the owning CLI");
		expect(container.querySelector("[role=checkbox]")).toBeNull();
	});
});
