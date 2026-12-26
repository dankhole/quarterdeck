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
const disabled = {
	generation: "off",
	preferenceGeneration: "pref-off",
	enabled: false,
	origin: null,
	paired: false,
	relayAvailable: false,
	readiness: "off",
};
const relay = {
	generation: "listener",
	preferenceGeneration: "pref-on",
	readiness: "ready",
	enabled: true,
	origin: "https://companion.example.test",
	paired: false,
	transport: "relay",
	relayAvailable: true,
};
const invited = { ...relay, generation: "invited", invitationPending: true };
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
	async function render(inSettingsPage = false) {
		await act(async () =>
			root.render(
				inSettingsPage ? (
					<div className="settings-content">
						<RemoteCompanionSection />
					</div>
				) : (
					<RemoteCompanionSection />
				),
			),
		);
	}
	function findButton(text: string) {
		return Array.from(container.querySelectorAll("button")).find((button) => button.textContent === text);
	}
	function button(text: string) {
		const result = findButton(text);
		if (!result) throw Error(`Missing button: ${text}`);
		return result;
	}
	function toggle() {
		return container.querySelector<HTMLButtonElement>('[role="switch"]')!;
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
		expect(findButton("Pair phone")).toBeUndefined();
		expect(toggle().getAttribute("aria-checked")).toBe("false");
		expect(container.querySelector("#companion-management-heading")).toBeNull();
		expect(container.textContent).not.toContain("Enable companion");
		expect(container.textContent).not.toContain("Generate pairing link");
		expect(container.querySelector("input")).toBeNull();
		expect(methods.clientScope).toHaveBeenCalledWith(null);
	});

	it("uses the full section width and keeps pairing controls with the heading until they need to wrap", async () => {
		methods.status.mockResolvedValue(relay);
		await render();
		const heading = container.querySelector("#companion-access-heading")!;
		const headingRow = heading.parentElement!.parentElement!;
		const explanation = Array.from(container.querySelectorAll("p")).find((paragraph) =>
			paragraph.textContent?.startsWith("A paired phone can read prompts and replies"),
		);
		expect(headingRow.className).toContain("flex-wrap");
		expect(headingRow).toContain(button("Pair phone"));
		expect(headingRow).toContain(button("Refresh status"));
		expect(button("Pair phone").className).toContain("h-7");
		expect(button("Refresh status").className).toContain("h-7");
		expect(explanation?.className).toContain("[max-inline-size:none]!");
	});

	it("saves opt-in independently; only an explicit Pair phone request mints a QR", async () => {
		methods.enable.mockImplementation(async () => {
			methods.status.mockResolvedValue(relay);
			return relay;
		});
		methods.pair.mockImplementation(async () => {
			methods.status.mockResolvedValue(invited);
			return { url, generation: invited.generation };
		});
		await render();
		await act(async () => toggle().click());
		expect(methods.enable).toHaveBeenCalledExactlyOnceWith({
			generation: disabled.preferenceGeneration,
			transport: "relay",
		});
		expect(methods.pair).not.toHaveBeenCalled();
		expect(container.querySelector("svg title")).toBeNull();
		await click("Pair phone");
		expect(methods.pair).toHaveBeenCalledExactlyOnceWith({ generation: relay.generation });
		expect(container.querySelector("svg title")?.textContent).toBe("Phone pairing QR code");
		expect(container.innerHTML).not.toContain(url);
		expect(container.textContent).not.toContain(relay.origin);
	});

	it.each(["connecting", "unavailable"])(
		"never treats configured origins or browser online as ready: %s",
		async (readiness) => {
			methods.status.mockResolvedValue({ ...relay, relayAvailable: false, readiness });
			await render();
			expect(button("Pair phone").disabled).toBe(true);
			await click("Pair phone");
			expect(methods.pair).not.toHaveBeenCalled();
			expect(toggle().disabled).toBe(false);
		},
	);

	it("lets Off interrupt a pending Pair and discards its late result", async () => {
		methods.status.mockResolvedValue(relay);
		let finish!: () => void;
		methods.pair.mockReturnValue(
			new Promise((resolve) => {
				finish = () => resolve({ url, generation: invited.generation });
			}),
		);
		methods.disable.mockImplementation(async () => {
			methods.status.mockResolvedValue(disabled);
			return disabled;
		});
		await render();
		await click("Pair phone");
		await act(async () => toggle().click());
		expect(methods.disable).toHaveBeenCalledExactlyOnceWith({ generation: relay.preferenceGeneration });
		await act(async () => finish());
		expect(toggle().getAttribute("aria-checked")).toBe("false");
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
		const qr = container.querySelector("svg")!;
		const pairingCard = container.querySelector('[aria-labelledby="companion-pairing-heading"]')!;
		expect(qr.getAttribute("width")).toBe("256");
		expect(qr.getAttribute("height")).toBe("256");
		expect(qr.getAttribute("class")).toContain("max-w-full");
		expect(pairingCard.getAttribute("class")).toContain("grid-cols-[minmax(0,1fr)_auto]");
		expect(container.querySelector("img")).toBeNull();
		expect(container.innerHTML).not.toContain(url);
		expect(methods.copy).not.toHaveBeenCalled();
		await click("Copy pairing link");
		expect(methods.copy).toHaveBeenCalledWith(url);
		methods.status.mockResolvedValue(relay);
		await act(async () => vi.advanceTimersByTime(120000));
		expect(container.querySelector("svg title")).toBeNull();
		expect(button("Pair phone").disabled).toBe(false);
	});

	it("reveals only the newly requested pairing card in Settings without stealing focus or jumping on refresh", async () => {
		methods.status.mockResolvedValue(relay);
		const rect = vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
			if (this.matches(".settings-content")) return { bottom: 600 } as DOMRect;
			if (this.matches('[aria-labelledby="companion-pairing-heading"]')) return { bottom: 642 } as DOMRect;
			return { bottom: 0 } as DOMRect;
		});
		try {
			await render(true);
			const page = container.querySelector<HTMLElement>(".settings-content")!;
			const refreshButton = button("Refresh status");
			refreshButton.focus();
			await click("Pair phone");
			expect(page.scrollTop).toBe(50);
			expect(document.activeElement).toBe(refreshButton);
			page.scrollTop = 12;
			await click("Refresh status");
			expect(page.scrollTop).toBe(12);
			await click("New code");
			expect(page.scrollTop).toBe(12);
			expect(methods.pair).toHaveBeenCalledTimes(2);
		} finally {
			rect.mockRestore();
		}
	});

	it("does not scroll when the requested card is already fully visible", async () => {
		methods.status.mockResolvedValue(relay);
		const rect = vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
			if (this.matches(".settings-content")) return { bottom: 600 } as DOMRect;
			if (this.matches('[aria-labelledby="companion-pairing-heading"]')) return { bottom: 550 } as DOMRect;
			return { bottom: 0 } as DOMRect;
		});
		try {
			await render(true);
			await click("Pair phone");
			expect(container.querySelector<HTMLElement>(".settings-content")?.scrollTop).toBe(0);
		} finally {
			rect.mockRestore();
		}
	});

	it("discards delayed clipboard feedback when Off supersedes the invitation", async () => {
		methods.status.mockResolvedValue(relay);
		let finish!: () => void;
		methods.copy.mockReturnValue(
			new Promise<void>((resolve) => {
				finish = resolve;
			}),
		);
		methods.disable.mockImplementation(async () => {
			methods.status.mockResolvedValue(disabled);
			return disabled;
		});
		await render();
		await click("Pair phone");
		await click("Copy pairing link");
		await act(async () => toggle().click());
		await act(async () => finish());
		expect(container.textContent).not.toContain("Pairing link copied.");
		expect(container.querySelector("svg title")).toBeNull();
		expect(toggle().getAttribute("aria-checked")).toBe("false");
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

	it("distinguishes an offline grant from an unpaired relay and keeps revocation available", async () => {
		methods.status.mockResolvedValue({ ...relay, paired: true, readiness: "unavailable", relayAvailable: false });
		await render();
		expect(container.textContent).toContain("Phone paired · relay unavailable");
		expect(container.textContent).toContain("/v1/ready");
		expect(button("Revoke access").disabled).toBe(false);
		expect(findButton("Pair phone")).toBeUndefined();
	});

	it("shows unknown, not Off, when reading a paired grant fails, then recovers", async () => {
		methods.status.mockResolvedValue({ ...relay, paired: true });
		await render();
		expect(button("Revoke access").disabled).toBe(false);
		methods.status.mockRejectedValueOnce(new Error("runtime disconnected"));
		await click("Refresh status");
		expect(container.querySelector('[role="switch"]')).toBeNull();
		expect(container.querySelector('[role="alert"]')?.textContent).toContain(
			"Phone access is unknown. Refresh status",
		);
		await click("Refresh status");
		expect(toggle().getAttribute("aria-checked")).toBe("true");
		expect(button("Revoke access").disabled).toBe(false);
		expect(methods.revoke).not.toHaveBeenCalled();
	});

	it("shows a specific room failure while the relay is reachable and retries only on request", async () => {
		methods.status.mockResolvedValue(relay);
		methods.pair.mockImplementationOnce(async () => {
			methods.status.mockResolvedValue({ ...relay, generation: "refused", pairingRoomUnavailable: true });
			throw new Error("room unavailable");
		});
		await render();
		await click("Pair phone");
		expect(container.textContent).toContain("Relay reachable");
		expect(container.textContent).toContain("didn’t open a pairing room");
		expect(container.textContent).not.toContain("Ready to pair");
		expect(methods.pair).toHaveBeenCalledTimes(1);
		await click("Retry pairing");
		expect(methods.pair).toHaveBeenLastCalledWith({ generation: "refused" });
		expect(container.querySelector("svg title")).not.toBeNull();
		expect(container.textContent).not.toContain("didn’t open a pairing room");
	});

	it("warns when Off was not saved and offers to save Off without enabling", async () => {
		methods.status.mockResolvedValue({ ...disabled, preferenceSaveFailed: true });
		await render();
		expect(container.textContent).toContain("previous setting may return after restart");
		expect(toggle().getAttribute("aria-checked")).toBe("false");
		await click("Save Off");
		expect(methods.disable).toHaveBeenCalledExactlyOnceWith({ generation: disabled.preferenceGeneration });
		expect(methods.enable).not.toHaveBeenCalled();
	});

	it("can cancel an invitation after reopening Settings without retrieving its link", async () => {
		methods.status.mockResolvedValue(invited);
		methods.revoke.mockImplementation(async () => {
			methods.status.mockResolvedValue(relay);
			return relay;
		});
		await render();
		expect(button("Replace pairing code").disabled).toBe(false);
		expect(container.querySelector("svg title")).toBeNull();
		await click("Cancel invitation");
		expect(methods.revoke).toHaveBeenCalledExactlyOnceWith({ generation: invited.generation });
		expect(container.querySelector("#companion-management-heading")).toBeNull();
		expect(methods.pair).not.toHaveBeenCalled();
	});

	it("requires an explicit refresh after a rejected action rather than retrying on fresh state", async () => {
		methods.status.mockResolvedValue({ ...relay, paired: true });
		methods.revoke.mockRejectedValueOnce(new Error("stale"));
		await render();
		await click("Revoke access");
		expect(button("Revoke access").disabled).toBe(true);
		expect(container.textContent).toContain("Refresh status and review");
		methods.status.mockResolvedValue({ ...relay, paired: true, generation: "replacement" });
		await click("Refresh status");
		expect(methods.revoke).toHaveBeenCalledTimes(1);
		await click("Revoke access");
		expect(methods.revoke).toHaveBeenLastCalledWith({ generation: "replacement" });
		expect(methods.disable).not.toHaveBeenCalled();
	});
});
