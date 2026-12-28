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

describe("Appearance settings", () => {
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

	function styleSelect(labelText: string): HTMLSelectElement {
		const label = Array.from(container.querySelectorAll("label")).find((label) => label.textContent === labelText);
		const control = label?.control;
		if (!(control instanceof HTMLSelectElement)) throw new Error(`${labelText} selector not found`);
		return control;
	}

	function taskCardStyleSelect(): HTMLSelectElement {
		return styleSelect("Board card style");
	}

	function selectDescription(control: HTMLSelectElement): string | null | undefined {
		return document.getElementById(control.getAttribute("aria-describedby") ?? "")?.textContent;
	}

	it("applies the saved choice before mount and changes only the style preference", async () => {
		const prefs = JSON.stringify({ twoLineTitles: true, tintCardsByTask: false });
		window.localStorage.setItem(CARD_LIST_DISPLAY_STORAGE_KEY, prefs);
		const { setClassicStyle } = fakeAppearance(true);
		const toggle = mount();
		expect(document.documentElement.dataset.uiStyle).toBe("classic");
		const theme = container.querySelector(".settings-theme-option");
		expect(theme?.className).toContain("has-checked:shadow-");
		expect(toggle?.getAttribute("aria-checked")).toBe("true");
		await act(async () => toggle?.click());
		expect(setClassicStyle).toHaveBeenCalledWith(false);
		expect(document.documentElement.dataset.uiStyle).toBeUndefined();
		expect(toggle?.getAttribute("aria-checked")).toBe("false");
		expect(theme?.className).not.toContain("has-checked:shadow-");
		expect(theme?.className).toContain("has-checked:border-accent");
		expect(theme?.className).toContain("has-focus-visible:outline-2");
		expect(window.localStorage.getItem(CARD_LIST_DISPLAY_STORAGE_KEY)).toBe(prefs);
	});

	it("lists the available task card styles and saves a selection without enabling tint", () => {
		window.localStorage.setItem(CARD_LIST_DISPLAY_STORAGE_KEY, JSON.stringify({ tintCardsByTask: false }));
		mount();
		const control = taskCardStyleSelect();
		expect(Array.from(control.options, (option) => option.label)).toEqual(["Standard", "Color Wash", "Cast", "Dock"]);
		expect(control.value).toBe("wash");
		expect(control.disabled).toBe(false);
		expect(selectDescription(control)).toContain("Task colors are off");
		act(() => {
			control.value = "dock";
			control.dispatchEvent(new Event("change", { bubbles: true }));
		});
		expect(control.value).toBe("dock");
		expect(JSON.parse(window.localStorage.getItem(CARD_LIST_DISPLAY_STORAGE_KEY) ?? "{}")).toMatchObject({
			taskCardStyle: "dock",
			tintCardsByTask: false,
		});
	});

	it("lists sidebar styles and saves a selection without changing Board style or tint", () => {
		window.localStorage.setItem(
			CARD_LIST_DISPLAY_STORAGE_KEY,
			JSON.stringify({ taskCardStyle: "cast", tintSidebarCards: false }),
		);
		mount();
		const sidebar = styleSelect("Sidebar card style");
		expect(Array.from(sidebar.options, (option) => option.label)).toEqual([
			"Cut cap",
			"Inset pair",
			"Vertical shelf",
			"Horizontal shelf",
		]);
		expect(sidebar.value).toBe("corner-cap");
		expect(selectDescription(sidebar)).toContain("Hover or focus a card to show actions in a dark tray");
		expect(selectDescription(sidebar)).toContain("Tasks and Activity");
		expect(selectDescription(taskCardStyleSelect())).toContain("Board Trash");
		act(() => {
			sidebar.value = "horizontal-shelf";
			sidebar.dispatchEvent(new Event("change", { bubbles: true }));
		});
		expect(sidebar.value).toBe("horizontal-shelf");
		expect(JSON.parse(window.localStorage.getItem(CARD_LIST_DISPLAY_STORAGE_KEY) ?? "{}")).toMatchObject({
			sidebarCardStyle: "horizontal-shelf",
			taskCardStyle: "cast",
			tintSidebarCards: false,
		});
	});

	it("explains why the card styles are unavailable in Classic and keeps both saved selections", async () => {
		const prefs = JSON.stringify({ taskCardStyle: "cast", sidebarCardStyle: "horizontal-shelf" });
		window.localStorage.setItem(CARD_LIST_DISPLAY_STORAGE_KEY, prefs);
		fakeAppearance(true);
		const toggle = mount();
		const control = taskCardStyleSelect();
		expect(control.disabled).toBe(true);
		expect(selectDescription(control)).toContain("Classic style uses its own card layout");
		const sidebar = styleSelect("Sidebar card style");
		expect(sidebar.disabled).toBe(true);
		expect(selectDescription(sidebar)).toBe(selectDescription(control));
		await act(async () => toggle?.click());
		expect(control.disabled).toBe(false);
		expect(control.value).toBe("cast");
		expect(sidebar.disabled).toBe(false);
		expect(sidebar.value).toBe("horizontal-shelf");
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
