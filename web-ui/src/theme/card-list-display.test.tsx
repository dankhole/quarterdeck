import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installTestClassicStyle } from "@/test-utils/classic-style";
import { CARD_LIST_DISPLAY_STORAGE_KEY, setCardListDisplay, useCardListDisplay } from "@/theme/card-list-display";

const defaults: ReturnType<typeof useCardListDisplay> = {
	taskCardStyle: "wash",
	sidebarCardStyle: "corner-cap",
	showLineCounts: false,
	showAgent: false,
	showStatusIcons: true,
	showNewResultNotifications: true,
	keepSeenTaskReviewIcon: false,
	keepSeenProjectReviewIcon: true,
	tintCardsByTask: true,
	tintSidebarCards: true,
	recessedCardText: false,
	twoLineTitles: false,
	showProjectLocation: false,
	codeFontForNames: true,
	showNavigationLabels: true,
	showDiagnosticsButton: true,
	showUsageButton: true,
	projectActivityPlacement: "beside",
};

function Snapshot(): React.ReactElement {
	return <output>{JSON.stringify(useCardListDisplay())}</output>;
}

describe("card and list display preferences", () => {
	let container: HTMLDivElement;
	let root: Root;

	beforeEach(() => {
		vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
		window.localStorage.clear();
		container = document.createElement("div");
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => root.unmount());
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
	});

	function mount(): void {
		act(() => root.render(<Snapshot />));
	}

	function expectDisplay(display: typeof defaults): void {
		expect(JSON.parse(container.textContent ?? "{}")).toEqual(display);
	}

	it("applies Classic defaults without storing them and honors explicit choices in both styles", ({
		onTestFinished,
	}) => {
		const style = installTestClassicStyle(false);
		onTestFinished(style.dispose);
		mount();
		expectDisplay(defaults);
		act(() => style.set(true));
		expectDisplay({ ...defaults, showAgent: true, recessedCardText: true, showProjectLocation: true });
		expect(window.localStorage.getItem(CARD_LIST_DISPLAY_STORAGE_KEY)).toBeNull();
		act(() => {
			setCardListDisplay("showAgent", false);
		});
		expectDisplay({ ...defaults, recessedCardText: true, showProjectLocation: true });
		const stored = JSON.parse(window.localStorage.getItem(CARD_LIST_DISPLAY_STORAGE_KEY) ?? "{}");
		expect(stored.showAgent).toBe(false);
		expect(stored).not.toHaveProperty("showLineCounts");
		act(() => style.set(false));
		expectDisplay(defaults);
		act(() => style.set(true));
		expectDisplay({ ...defaults, recessedCardText: true, showProjectLocation: true });
	});

	it.each([false, true])("keeps explicit line-count choices across styles (enabled=%s)", (enabled) => {
		const style = installTestClassicStyle(false);
		try {
			mount();
			act(() => expect(setCardListDisplay("showLineCounts", enabled)).toBe(true));
			expectDisplay({ ...defaults, showLineCounts: enabled });
			act(() => style.set(true));
			expectDisplay({
				...defaults,
				showLineCounts: enabled,
				showAgent: true,
				recessedCardText: true,
				showProjectLocation: true,
			});
			act(() => style.set(false));
			expectDisplay({ ...defaults, showLineCounts: enabled });
			act(() => expect(setCardListDisplay("showLineCounts", false)).toBe(true));
		} finally {
			style.dispose();
		}
	});

	it("uses the default display when local storage is unavailable", () => {
		vi.spyOn(window, "localStorage", "get").mockImplementation(() => {
			throw new Error("Storage is unavailable");
		});
		mount();
		expectDisplay(defaults);
		expect(setCardListDisplay("showAgent", false)).toBe(false);
	});

	it("uses the default display when nothing is stored or when the stored value is malformed", () => {
		mount();
		expectDisplay(defaults);
		window.localStorage.setItem(CARD_LIST_DISPLAY_STORAGE_KEY, "broken json");
		act(() =>
			window.dispatchEvent(
				new StorageEvent("storage", {
					key: CARD_LIST_DISPLAY_STORAGE_KEY,
					storageArea: window.localStorage,
				}),
			),
		);
		expectDisplay(defaults);
	});

	it("reads saved options on mount and persists a toggle without resetting other options", () => {
		window.localStorage.setItem(
			CARD_LIST_DISPLAY_STORAGE_KEY,
			JSON.stringify({
				taskCardStyle: "dock",
				showAgent: true,
				showProjectLocation: true,
				showStatusIcons: false,
				showNewResultNotifications: false,
				tintCardsByTask: false,
				tintSidebarCards: false,
				recessedCardText: true,
			}),
		);
		mount();
		const saved: typeof defaults = {
			...defaults,
			taskCardStyle: "dock",
			showAgent: true,
			showProjectLocation: true,
			showStatusIcons: false,
			showNewResultNotifications: false,
			tintCardsByTask: false,
			tintSidebarCards: false,
			recessedCardText: true,
		};
		expectDisplay(saved);
		act(() => expect(setCardListDisplay("projectActivityPlacement", "below")).toBe(true));
		const next: typeof defaults = { ...saved, projectActivityPlacement: "below" };
		expectDisplay(next);
		const { showLineCounts: _, ...explicit } = next;
		expect(JSON.parse(window.localStorage.getItem(CARD_LIST_DISPLAY_STORAGE_KEY) ?? "{}")).toEqual(explicit);
	});

	it("persists sidebar style independently of Board style and tint", () => {
		window.localStorage.setItem(
			CARD_LIST_DISPLAY_STORAGE_KEY,
			JSON.stringify({ taskCardStyle: "cast", tintSidebarCards: false }),
		);
		mount();
		expectDisplay({ ...defaults, taskCardStyle: "cast", tintSidebarCards: false });
		act(() => expect(setCardListDisplay("sidebarCardStyle", "horizontal-shelf")).toBe(true));
		expectDisplay({
			...defaults,
			taskCardStyle: "cast",
			sidebarCardStyle: "horizontal-shelf",
			tintSidebarCards: false,
		});
		expect(JSON.parse(window.localStorage.getItem(CARD_LIST_DISPLAY_STORAGE_KEY) ?? "{}")).toMatchObject({
			taskCardStyle: "cast",
			sidebarCardStyle: "horizontal-shelf",
			tintSidebarCards: false,
		});
		act(() => expect(setCardListDisplay("sidebarCardStyle", "vertical-shelf")).toBe(true));
		expectDisplay({
			...defaults,
			taskCardStyle: "cast",
			sidebarCardStyle: "vertical-shelf",
			tintSidebarCards: false,
		});
		act(() => expect(setCardListDisplay("sidebarCardStyle", "inset-pair")).toBe(true));
		expect(JSON.parse(window.localStorage.getItem(CARD_LIST_DISPLAY_STORAGE_KEY) ?? "{}")).toMatchObject({
			taskCardStyle: "cast",
			sidebarCardStyle: "inset-pair",
			tintSidebarCards: false,
		});
	});

	it("restores a saved Horizontal shelf selection on mount", () => {
		window.localStorage.setItem(
			CARD_LIST_DISPLAY_STORAGE_KEY,
			JSON.stringify({ sidebarCardStyle: "horizontal-shelf", taskCardStyle: "wash" }),
		);
		mount();
		expectDisplay({ ...defaults, sidebarCardStyle: "horizontal-shelf", taskCardStyle: "wash" });
	});

	it("falls back to Cut cap for an unknown sidebar style", () => {
		window.localStorage.setItem(
			CARD_LIST_DISPLAY_STORAGE_KEY,
			JSON.stringify({ sidebarCardStyle: "unknown", taskCardStyle: "wash" }),
		);
		mount();
		expectDisplay({ ...defaults, taskCardStyle: "wash" });
	});

	it("falls back to Color Wash for an unknown saved card style without resetting other preferences", () => {
		window.localStorage.setItem(
			CARD_LIST_DISPLAY_STORAGE_KEY,
			JSON.stringify({ taskCardStyle: "unknown", tintCardsByTask: false }),
		);
		mount();
		expectDisplay({ ...defaults, tintCardsByTask: false });
	});

	it("preserves an explicitly saved Standard selection when changing other preferences", () => {
		window.localStorage.setItem(
			CARD_LIST_DISPLAY_STORAGE_KEY,
			JSON.stringify({ taskCardStyle: "standard", tintCardsByTask: false }),
		);
		mount();
		expectDisplay({ ...defaults, taskCardStyle: "standard", tintCardsByTask: false });
		act(() => expect(setCardListDisplay("showAgent", true)).toBe(true));
		expectDisplay({ ...defaults, taskCardStyle: "standard", tintCardsByTask: false, showAgent: true });
		expect(JSON.parse(window.localStorage.getItem(CARD_LIST_DISPLAY_STORAGE_KEY) ?? "{}").taskCardStyle).toBe(
			"standard",
		);
	});

	it.each([false, true])("uses legacy grey eye value %s for projects only", (legacy) => {
		window.localStorage.setItem(CARD_LIST_DISPLAY_STORAGE_KEY, JSON.stringify({ keepSeenReviewIcon: legacy }));
		mount();
		const migrated = { ...defaults, keepSeenProjectReviewIcon: legacy };
		expectDisplay(migrated);
		act(() => expect(setCardListDisplay("showAgent", true)).toBe(true));
		expectDisplay({ ...migrated, showAgent: true });
		const stored = JSON.parse(window.localStorage.getItem(CARD_LIST_DISPLAY_STORAGE_KEY) ?? "{}");
		expect(stored).not.toHaveProperty("keepSeenReviewIcon");
		expect(stored.keepSeenProjectReviewIcon).toBe(legacy);
		expect(stored.keepSeenTaskReviewIcon).toBe(false);
	});

	it("honors explicit split choices over legacy values and changes each choice independently", () => {
		window.localStorage.setItem(
			CARD_LIST_DISPLAY_STORAGE_KEY,
			JSON.stringify({ keepSeenReviewIcon: false, keepSeenTaskReviewIcon: true, keepSeenProjectReviewIcon: true }),
		);
		mount();
		expectDisplay({ ...defaults, keepSeenTaskReviewIcon: true });
		act(() => expect(setCardListDisplay("keepSeenProjectReviewIcon", false)).toBe(true));
		expectDisplay({ ...defaults, keepSeenTaskReviewIcon: true, keepSeenProjectReviewIcon: false });
		act(() => expect(setCardListDisplay("keepSeenTaskReviewIcon", false)).toBe(true));
		expectDisplay({ ...defaults, keepSeenProjectReviewIcon: false });
	});

	it("ignores the legacy default-on field in Classic but keeps other saved preferences", ({ onTestFinished }) => {
		const style = installTestClassicStyle(true);
		onTestFinished(style.dispose);
		window.localStorage.setItem(
			CARD_LIST_DISPLAY_STORAGE_KEY,
			JSON.stringify({ showLinesChanged: true, showAgent: true }),
		);
		mount();
		expectDisplay({ ...defaults, showAgent: true, recessedCardText: true, showProjectLocation: true });
	});

	it("keeps the current value when a write fails", () => {
		mount();
		vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
			throw new Error("Storage is full");
		});
		expect(setCardListDisplay("showLineCounts", true)).toBe(false);
		expectDisplay(defaults);
	});

	it("reads the latest local storage values on another window's write or clear", () => {
		mount();
		window.localStorage.setItem(CARD_LIST_DISPLAY_STORAGE_KEY, JSON.stringify({ taskCardStyle: "cast" }));
		act(() =>
			window.dispatchEvent(
				new StorageEvent("storage", {
					key: CARD_LIST_DISPLAY_STORAGE_KEY,
					storageArea: window.sessionStorage,
				}),
			),
		);
		expectDisplay(defaults);
		act(() =>
			window.dispatchEvent(
				new StorageEvent("storage", {
					key: CARD_LIST_DISPLAY_STORAGE_KEY,
					newValue: '{"showAgent":false}', // Out of date by the time the event arrives.
					storageArea: window.localStorage,
				}),
			),
		);
		expectDisplay({ ...defaults, taskCardStyle: "cast" });
		window.localStorage.clear();
		act(() => window.dispatchEvent(new StorageEvent("storage", { storageArea: window.localStorage })));
		expectDisplay(defaults);
	});
});
