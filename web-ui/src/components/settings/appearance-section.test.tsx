import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppearanceSection } from "@/components/settings/appearance-section";
import { CARD_LIST_DISPLAY_STORAGE_KEY } from "@/theme/card-list-display";
import { initializeClassicStyle } from "@/theme/classic-style";
import type { DesktopAppearanceBridge } from "../../../../src/shared/desktop-appearance-contract";

function fakeAppearance(initial: boolean, canSave = true) {
	let current = initial;
	let notify: ((enabled: boolean) => void) | undefined;
	const update = (next: boolean) => {
		current = next;
		notify?.(next);
	};
	const setClassicStyle = vi.fn(async (next: boolean) => {
		if (canSave) update(next);
		return canSave;
	});
	const bridge: DesktopAppearanceBridge = {
		getClassicStyle: () => current,
		onClassicStyleChanged: (listener) => {
			notify = listener;
			return () => {
				notify = undefined;
			};
		},
		setClassicStyle,
	};
	vi.stubGlobal("quarterdeckDesktopAppearance", bridge);
	return { update, setClassicStyle };
}

describe("Classic style in Appearance", () => {
	let container: HTMLDivElement;
	let root: Root;
	let dispose: (() => void) | undefined;

	beforeEach(() => {
		vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
		container = document.createElement("div");
		document.body.append(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => root.unmount());
		dispose?.();
		container.remove();
		window.localStorage.clear();
		vi.unstubAllGlobals();
		delete document.documentElement.dataset.uiStyle;
	});

	function mount() {
		dispose = initializeClassicStyle();
		act(() => root.render(<AppearanceSection />));
		return Array.from(container.querySelectorAll<HTMLButtonElement>('button[role="switch"]')).find(
			(button) =>
				document.getElementById(button.getAttribute("aria-labelledby") ?? "")?.textContent === "Classic style",
		);
	}

	it("applies the saved choice before mount and changes only the style preference", async () => {
		const prefs = JSON.stringify({ twoLineTitles: true, tintCardsByTask: false });
		window.localStorage.setItem(CARD_LIST_DISPLAY_STORAGE_KEY, prefs);
		const { setClassicStyle } = fakeAppearance(true);
		const toggle = mount();
		expect(document.documentElement.dataset.uiStyle).toBe("classic");
		expect(toggle?.getAttribute("aria-checked")).toBe("true");
		await act(async () => toggle?.click());
		expect(setClassicStyle).toHaveBeenCalledWith(false);
		expect(document.documentElement.dataset.uiStyle).toBeUndefined();
		expect(toggle?.getAttribute("aria-checked")).toBe("false");
		expect(window.localStorage.getItem(CARD_LIST_DISPLAY_STORAGE_KEY)).toBe(prefs);
	});

	it("keeps the current style and reports a refused save", async () => {
		fakeAppearance(false, false);
		const toggle = mount();
		expect(toggle?.getAttribute("aria-checked")).toBe("false");
		await act(async () => toggle?.click());
		expect(document.documentElement.dataset.uiStyle).toBeUndefined();
		expect(container.querySelector('[role="alert"]')?.textContent).toContain("Could not save Classic style");
	});

	it("uses the current style and omits the switch on a desktop shell without the capability", () => {
		expect(mount()).toBeUndefined();
		expect(document.documentElement.dataset.uiStyle).toBeUndefined();
	});
});
