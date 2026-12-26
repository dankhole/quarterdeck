import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getAppTheme, initializeAppTheme, setAppTheme, subscribeAppTheme } from "./app-theme";
import { APP_THEMES } from "./theme-catalog";

const STORAGE_KEY = "quarterdeck.app-theme";

function dispatchStorageEvent(key: string | null, newValue: string | null, storageArea = window.localStorage): void {
	window.dispatchEvent(new StorageEvent("storage", { key, newValue, storageArea }));
}

beforeEach(() => {
	window.localStorage.clear();
	delete document.documentElement.dataset.theme;
});

afterEach(() => {
	vi.restoreAllMocks();
});

describe("app theme", () => {
	it.each([
		{ stored: null, expected: "quarterdeck" },
		{ stored: "unrecognized", expected: "quarterdeck" },
		...APP_THEMES.map(({ id }) => ({ stored: id, expected: id })),
	])("initializes from the stored value $stored", ({ stored, expected }) => {
		if (stored !== null) window.localStorage.setItem(STORAGE_KEY, stored);
		initializeAppTheme();

		expect(getAppTheme()).toBe(expected);
		expect(document.documentElement.dataset.theme).toBe(expected);
	});

	it.each(["quarterdeck-grey", "quarterdeck-deep"])("migrates a persisted %s theme to Quarterdeck", (stored) => {
		window.localStorage.setItem(STORAGE_KEY, stored);
		initializeAppTheme();
		expect(getAppTheme()).toBe("quarterdeck");
		expect(document.documentElement.dataset.theme).toBe("quarterdeck");
		expect(window.localStorage.getItem(STORAGE_KEY)).toBe("quarterdeck");
	});

	it("starts with Quarterdeck when obtaining local storage fails", () => {
		vi.spyOn(window, "localStorage", "get").mockImplementation(() => {
			throw new DOMException("Storage blocked", "SecurityError");
		});
		initializeAppTheme();

		expect(getAppTheme()).toBe("quarterdeck");
		expect(document.documentElement.dataset.theme).toBe("quarterdeck");
	});

	it.for(APP_THEMES)("persists and applies $label before notifying subscribers", ({ id }, { onTestFinished }) => {
		const initialTheme = id === "quarterdeck" ? "blue-gray" : "quarterdeck";
		window.localStorage.setItem(STORAGE_KEY, initialTheme);
		initializeAppTheme();
		const listener = vi.fn(() => ({
			snapshot: getAppTheme(),
			attribute: document.documentElement.dataset.theme,
			stored: window.localStorage.getItem(STORAGE_KEY),
		}));
		const unsubscribe = subscribeAppTheme(listener);
		onTestFinished(unsubscribe);

		expect(setAppTheme(id)).toBe(true);
		expect(setAppTheme(id)).toBe(true);
		expect(listener).toHaveBeenCalledTimes(1);
		expect(listener).toHaveReturnedWith({ snapshot: id, attribute: id, stored: id });

		unsubscribe();
		expect(setAppTheme(initialTheme)).toBe(true);
		expect(listener).toHaveBeenCalledTimes(1);
	});

	it("leaves the persisted and applied theme alone when a write fails", ({ onTestFinished }) => {
		window.localStorage.setItem(STORAGE_KEY, "blue-gray");
		initializeAppTheme();
		const listener = vi.fn();
		onTestFinished(subscribeAppTheme(listener));
		vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
			throw new DOMException("Storage quota exceeded", "QuotaExceededError");
		});

		expect(setAppTheme("quarterdeck")).toBe(false);
		expect(window.localStorage.getItem(STORAGE_KEY)).toBe("blue-gray");
		expect(getAppTheme()).toBe("blue-gray");
		expect(document.documentElement.dataset.theme).toBe("blue-gray");
		expect(listener).not.toHaveBeenCalled();
	});

	it("syncs to the stored snapshot rather than replaying late event values", ({ onTestFinished }) => {
		initializeAppTheme();
		const listener = vi.fn(getAppTheme);
		onTestFinished(subscribeAppTheme(listener));
		// Simulate shared storage already reflecting a newer write when the first event arrives.
		window.localStorage.setItem(STORAGE_KEY, "blue-gray");
		dispatchStorageEvent(STORAGE_KEY, "quarterdeck");
		expect(getAppTheme()).toBe("blue-gray");
		expect(document.documentElement.dataset.theme).toBe("blue-gray");

		dispatchStorageEvent(STORAGE_KEY, "blue-gray");
		expect(listener).toHaveBeenCalledTimes(1);
		expect(listener).toHaveReturnedWith("blue-gray");
	});

	it.each([
		["a removed theme", STORAGE_KEY, null, () => window.localStorage.removeItem(STORAGE_KEY)],
		["cleared storage", null, null, () => window.localStorage.clear()],
		["an invalid value", STORAGE_KEY, "unknown", () => window.localStorage.setItem(STORAGE_KEY, "unknown")],
	] as const)("restores Quarterdeck after %s", (_name, key, newValue, changeStorage) => {
		window.localStorage.setItem(STORAGE_KEY, "blue-gray");
		initializeAppTheme();
		changeStorage();
		dispatchStorageEvent(key, newValue);

		expect(getAppTheme()).toBe("quarterdeck");
		expect(document.documentElement.dataset.theme).toBe("quarterdeck");
	});

	it("ignores changes to other keys and other storage areas", () => {
		initializeAppTheme();
		window.localStorage.setItem(STORAGE_KEY, "blue-gray");
		dispatchStorageEvent("quarterdeck.unrelated", "blue-gray");
		dispatchStorageEvent(STORAGE_KEY, "blue-gray", window.sessionStorage);
		dispatchStorageEvent(null, null, window.sessionStorage);

		expect(getAppTheme()).toBe("quarterdeck");
		expect(document.documentElement.dataset.theme).toBe("quarterdeck");
	});

	it("keeps the applied theme when storage cannot be read during a change event", () => {
		window.localStorage.setItem(STORAGE_KEY, "blue-gray");
		initializeAppTheme();
		vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
			throw new DOMException("Storage blocked", "SecurityError");
		});
		dispatchStorageEvent(STORAGE_KEY, "quarterdeck");

		expect(getAppTheme()).toBe("blue-gray");
		expect(document.documentElement.dataset.theme).toBe("blue-gray");
	});
});
