import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RemoteCompanionSection } from "./remote-companion-section";

const methods = vi.hoisted(() => ({
	status: vi.fn(),
	enable: vi.fn(),
	pair: vi.fn(),
	revoke: vi.fn(),
	disable: vi.fn(),
	copy: vi.fn(),
}));
vi.mock("@/runtime/trpc-client", () => ({
	getRuntimeTrpcClient: () => ({
		runtime: {
			companionStatus: { query: methods.status },
			companionEnable: { mutate: methods.enable },
			companionPair: { mutate: methods.pair },
			companionRevoke: { mutate: methods.revoke },
			companionDisable: { mutate: methods.disable },
		},
	}),
}));
vi.mock("@/runtime/browser-host-integrations", () => ({
	browserHostIntegrations: { writeClipboardText: methods.copy },
}));
const disabled = { generation: "off", enabled: false, origin: null, port: null, projectId: null, paired: false };
const enabled = {
	generation: "listener",
	enabled: true,
	origin: "https://test-pc.example-tailnet.ts.net",
	port: 43921,
	projectId: "atlas",
	paired: false,
};
const invited = { ...enabled, generation: "invited" };
const url = `${enabled.origin}/#pair=synthetic-test-invite`;
const reactGlobal = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };

describe("remote companion settings", () => {
	let root: Root;
	let container: HTMLDivElement;
	let previous: boolean | undefined;
	beforeEach(() => {
		vi.resetAllMocks();
		previous = reactGlobal.IS_REACT_ACT_ENVIRONMENT;
		reactGlobal.IS_REACT_ACT_ENVIRONMENT = true;
		container = document.createElement("div");
		root = createRoot(container);
		methods.status.mockResolvedValue(disabled);
		methods.pair.mockImplementation(async () => {
			methods.status.mockResolvedValue(invited);
			return { url, generation: invited.generation };
		});
		methods.copy.mockResolvedValue(undefined);
	});
	afterEach(() => {
		act(() => root.unmount());
		reactGlobal.IS_REACT_ACT_ENVIRONMENT = previous;
		vi.useRealTimers();
	});
	async function render(projectId: string | null = "atlas") {
		await act(async () => root.render(<RemoteCompanionSection projectId={projectId} projectName="Atlas" />));
	}
	function button(text: string) {
		const result = Array.from(container.querySelectorAll("button")).find((b) => b.textContent === text);
		if (!result) throw Error(`Missing button: ${text}`);
		return result;
	}
	async function click(text: string) {
		await act(async () => button(text).click());
	}
	async function input(index: number, value: string) {
		const field = container.querySelectorAll("input")[index];
		if (!field) throw new Error(`Missing input: ${index}`);
		await act(async () => {
			Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(field, value);
			field.dispatchEvent(new Event("input", { bubbles: true }));
		});
	}
	it("shows private Serve setup guidance instead of a public sharing workflow", async () => {
		await render();
		expect(container.querySelector("a")?.textContent).toBe("Tailscale Serve");
		expect(container.textContent).toContain("Use Serve, not Funnel");
		expect(container.querySelector("input")?.placeholder).toBe("https://your-pc.your-tailnet.ts.net");
	});
	it("enables only the saved project with a valid HTTPS origin and unprivileged port", async () => {
		await render(null);
		expect(button("Enable companion").disabled).toBe(true);
		await render();
		expect(container.querySelectorAll("input")[1]?.value).toBe("43921");
		await input(0, `${enabled.origin}/not-origin`);
		await click("Enable companion");
		expect(methods.enable).not.toHaveBeenCalled();
		await input(0, enabled.origin);
		await input(1, "443");
		await click("Enable companion");
		expect(methods.enable).not.toHaveBeenCalled();
		await input(1, "49000");
		await click("Enable companion");
		expect(methods.enable).toHaveBeenCalledExactlyOnceWith({
			projectId: "atlas",
			generation: disabled.generation,
			origin: enabled.origin,
			port: 49000,
		});
	});
	it("renders the QR locally, copies only on request, and removes the ticket after two minutes", async () => {
		vi.useFakeTimers();
		methods.status.mockResolvedValue(enabled);
		await render();
		await click("Generate pairing link");
		expect(methods.pair).toHaveBeenCalledExactlyOnceWith({ generation: enabled.generation });
		expect(container.querySelector("svg title")?.textContent).toBe("Phone pairing QR code");
		expect(container.querySelector("img")).toBeNull();
		expect(container.innerHTML).not.toContain(url);
		expect(methods.copy).not.toHaveBeenCalled();
		await click("Copy pairing link");
		expect(methods.copy).toHaveBeenCalledWith(url);
		await act(async () => vi.advanceTimersByTime(120000));
		expect(container.querySelector("svg title")).toBeNull();
	});
	it("refreshes while waiting, hides a redeemed code and lets the user revoke or disable", async () => {
		vi.useFakeTimers();
		methods.status.mockResolvedValue(enabled);
		await render();
		await click("Generate pairing link");
		methods.status.mockResolvedValue({ ...enabled, paired: true, generation: "redeemed" });
		await act(async () => vi.advanceTimersByTime(3000));
		expect(container.textContent).toContain("Phone paired.");
		expect(container.querySelector("svg title")).toBeNull();
		methods.status.mockResolvedValue({ ...enabled, generation: "revoked" });
		await click("Revoke access");
		expect(methods.revoke).toHaveBeenCalledExactlyOnceWith({ generation: "redeemed" });
		await click("Disable companion");
		expect(methods.disable).toHaveBeenCalledExactlyOnceWith({ generation: "revoked" });
	});
	it.each([
		{ ...invited, generation: "replacement" },
		{ ...invited, projectId: "other" },
	])("hides a superseded invitation on refresh", async (replacement) => {
		methods.status.mockResolvedValue(enabled);
		await render();
		await click("Generate pairing link");
		expect(container.querySelector("svg title")).not.toBeNull();
		methods.status.mockResolvedValue(replacement);
		await click("Refresh status");
		expect(container.querySelector("svg title")).toBeNull();
	});
	it("does not adopt a competing generation during the post-pair read", async () => {
		methods.status.mockResolvedValueOnce(enabled).mockResolvedValue({ ...invited, generation: "replacement" });
		methods.pair.mockResolvedValue({ url, generation: invited.generation });
		await render();
		await click("Generate pairing link");
		expect(container.querySelector("svg title")).toBeNull();
	});
	it("requires an explicit refresh after a rejected action rather than retrying on fresh state", async () => {
		methods.status.mockResolvedValue(enabled);
		methods.disable.mockRejectedValueOnce(new Error("stale"));
		await render();
		await click("Disable companion");
		expect(button("Disable companion").disabled).toBe(true);
		expect(container.textContent).toContain("Refresh status and review");
		methods.status.mockResolvedValue({ ...enabled, generation: "replacement" });
		await click("Refresh status");
		expect(methods.disable).toHaveBeenCalledTimes(1);
		await click("Disable companion");
		expect(methods.disable).toHaveBeenLastCalledWith({ generation: "replacement" });
	});
	it("never issues a pairing request for another project's listener", async () => {
		methods.status.mockResolvedValue({ ...enabled, projectId: "other" });
		await render();
		await click("Generate pairing link");
		expect(methods.pair).not.toHaveBeenCalled();
	});
});
