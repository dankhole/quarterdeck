import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RemoteCompanionSection } from "./remote-companion-section";

const methods = vi.hoisted(() => ({
	status: vi.fn(),
	clientScope: vi.fn(),
	enable: vi.fn(),
	pair: vi.fn(),
	revoke: vi.fn(),
	disable: vi.fn(),
	copy: vi.fn(),
}));
vi.mock("@/runtime/trpc-client", () => ({
	getRuntimeTrpcClient: (projectId: string | null) => {
		methods.clientScope(projectId);
		return {
			runtime: {
				companionStatus: { query: methods.status },
				companionEnable: { mutate: methods.enable },
				companionPair: { mutate: methods.pair },
				companionRevoke: { mutate: methods.revoke },
				companionDisable: { mutate: methods.disable },
			},
		};
	},
}));
vi.mock("@/runtime/browser-host-integrations", () => ({
	browserHostIntegrations: { writeClipboardText: methods.copy },
}));
const disabled = { generation: "off", enabled: false, origin: null, paired: false, relayAvailable: true };
const relay = {
	generation: "listener",
	enabled: true,
	origin: "https://companion.example.test",
	paired: false,
	transport: "relay",
	relayAvailable: true,
};
const invited = { ...relay, generation: "invited" };
const url = `${relay.origin}/#pair=synthetic-test-invite`;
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
		document.body.append(container);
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
		container.remove();
		reactGlobal.IS_REACT_ACT_ENVIRONMENT = previous;
		vi.useRealTimers();
	});
	async function render() {
		await act(async () => root.render(<RemoteCompanionSection />));
	}
	function findButton(text: string) {
		return Array.from(container.querySelectorAll("button")).find((button) => button.textContent === text);
	}
	function button(text: string) {
		const result = findButton(text);
		if (!result) throw Error(`Missing button: ${text}`);
		return result;
	}
	async function click(text: string) {
		await act(async () => button(text).click());
	}

	it("shows desktop-wide relay pairing without project-scoped proxy controls", async () => {
		await render();
		expect(container.querySelector("h3")?.textContent).toBe("Mobile companion");
		expect(container.querySelector('[role="status"]')?.textContent).toBe("Off");
		expect(container.textContent).toContain(
			"read prompts and replies for all saved projects, including projects added later",
		);
		expect(container.textContent).toContain("move tasks to Trash");
		expect(container.textContent).toContain("may resume an agent");
		expect(container.textContent).toContain("agent, model, and thinking level for new tasks");
		expect(button("Pair phone").disabled).toBe(false);
		expect(container.querySelector("#companion-management-heading")).toBeNull();
		expect(container.textContent).not.toContain("Enable companion");
		expect(container.textContent).not.toContain("Generate pairing link");
		expect(container.querySelector("input")).toBeNull();
		expect(methods.clientScope).toHaveBeenCalledWith(null);
	});

	it("enables and pairs only through the relay with the generation-fenced request", async () => {
		methods.enable.mockResolvedValue(relay);
		methods.pair.mockImplementation(async () => {
			methods.status.mockResolvedValue(invited);
			return { url, generation: invited.generation };
		});
		await render();
		await click("Pair phone");
		expect(methods.enable).toHaveBeenCalledExactlyOnceWith({ generation: disabled.generation, transport: "relay" });
		expect(methods.pair).toHaveBeenCalledExactlyOnceWith({ generation: relay.generation });
		expect(container.querySelector("svg title")?.textContent).toBe("Phone pairing QR code");
		expect(container.innerHTML).not.toContain(url);
		expect(container.textContent).not.toContain(relay.origin);
	});

	it("does not mint an invitation when the desktop goes offline during relay enable", async () => {
		let finish!: (value: typeof relay) => void;
		methods.enable.mockReturnValue(
			new Promise<typeof relay>((resolve) => {
				finish = resolve;
			}),
		);
		await render();
		await click("Pair phone");
		await act(async () => window.dispatchEvent(new Event("offline")));
		await act(async () => finish(relay));
		expect(methods.pair).not.toHaveBeenCalled();
		expect(container.querySelector("svg title")).toBeNull();
	});

	it("focuses the scan step and shows a local QR, privacy warning, and explicit copy until expiry", async () => {
		vi.useFakeTimers();
		methods.status.mockResolvedValue(relay);
		await render();
		button("Pair phone").focus();
		await click("Pair phone");
		expect(methods.pair).toHaveBeenCalledExactlyOnceWith({ generation: relay.generation });
		const heading = container.querySelector("#companion-pairing-heading");
		expect(heading?.textContent).toBe("Scan with your phone");
		expect(document.activeElement).toBe(heading);
		expect(findButton("Pair phone")).toBeUndefined();
		expect(container.textContent?.match(/expires in 2 minutes/gi)).toHaveLength(1);
		expect(container.textContent).toContain("Keep it and the pairing link private");
		expect(container.querySelector("svg title")?.textContent).toBe("Phone pairing QR code");
		expect(container.querySelector("img")).toBeNull();
		expect(container.innerHTML).not.toContain(url);
		expect(methods.copy).not.toHaveBeenCalled();
		await click("Copy pairing link");
		expect(methods.copy).toHaveBeenCalledWith(url);
		await act(async () => vi.advanceTimersByTime(120000));
		expect(container.querySelector("svg title")).toBeNull();
		expect(button("Pair phone").disabled).toBe(false);
	});

	it("generates a new code only on request and copies only the latest link", async () => {
		const renewed = { ...relay, generation: "renewed" };
		const renewedUrl = `${relay.origin}/#pair=synthetic-renewed-invite`;
		methods.status.mockResolvedValue(relay);
		await render();
		await click("Pair phone");
		await click("Refresh status");
		expect(methods.pair).toHaveBeenCalledTimes(1);
		methods.pair.mockImplementationOnce(async () => {
			methods.status.mockResolvedValue(renewed);
			return { url: renewedUrl, generation: renewed.generation };
		});
		await click("New code");
		expect(methods.pair).toHaveBeenNthCalledWith(2, { generation: invited.generation });
		expect(container.innerHTML).not.toContain(renewedUrl);
		await click("Copy pairing link");
		expect(methods.copy).toHaveBeenCalledExactlyOnceWith(renewedUrl);
	});

	it("keeps observing a paired relay and offers pairing again after the phone disconnects", async () => {
		vi.useFakeTimers();
		methods.status.mockResolvedValue({ ...relay, paired: true });
		await render();
		expect(container.querySelector('[role="status"]')?.textContent).toBe("Phone paired");
		expect(findButton("Pair phone")).toBeUndefined();
		expect(
			container.querySelector('[aria-labelledby="companion-management-heading"]')?.contains(button("Revoke access")),
		).toBe(true);
		await act(async () => vi.advanceTimersByTime(3000));
		methods.status.mockResolvedValue({ ...relay, generation: "disconnected" });
		await act(async () => vi.advanceTimersByTime(3000));
		expect(button("Pair phone").disabled).toBe(false);
		expect(container.querySelector('[role="status"]')?.textContent).toBe("Ready to pair");
		await click("Pair phone");
		expect(methods.pair).toHaveBeenCalledExactlyOnceWith({ generation: "disconnected" });
	});

	it("requires an explicit refresh after a rejected action rather than retrying on fresh state", async () => {
		methods.status.mockResolvedValue(relay);
		methods.disable.mockRejectedValueOnce(new Error("stale"));
		await render();
		await click("Disable companion");
		expect(button("Disable companion").disabled).toBe(true);
		expect(container.textContent).toContain("Refresh status and review");
		methods.status.mockResolvedValue({ ...relay, generation: "replacement" });
		await click("Refresh status");
		expect(methods.disable).toHaveBeenCalledTimes(1);
		await click("Disable companion");
		expect(methods.disable).toHaveBeenLastCalledWith({ generation: "replacement" });
	});
});
