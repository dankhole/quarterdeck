import { APP_THEMES, type AppThemeId, DEFAULT_APP_THEME } from "./theme-catalog";

// A desktop renderer profile preference, not a project or runtime UI preference.
const APP_THEME_STORAGE_KEY = "quarterdeck.app-theme";

let currentTheme: AppThemeId = DEFAULT_APP_THEME;
const listeners = new Set<() => void>();

function resolveStoredTheme(value: string | null): AppThemeId {
	return APP_THEMES.find(({ id }) => id === value)?.id ?? DEFAULT_APP_THEME;
}

function applyTheme(theme: AppThemeId): void {
	const { dataset } = document.documentElement;
	if (dataset.theme !== theme) dataset.theme = theme;
	if (currentTheme === theme) return;
	currentTheme = theme;
	for (const listener of listeners) listener();
}

function onStorage(event: StorageEvent): void {
	if (event.key !== APP_THEME_STORAGE_KEY && event.key !== null) return;
	let theme: AppThemeId;
	try {
		const storage = window.localStorage;
		if (event.storageArea !== storage) return;
		// Another renderer may have written again before this event arrived.
		theme = resolveStoredTheme(storage.getItem(APP_THEME_STORAGE_KEY));
	} catch {
		return; // Keep the applied theme when storage cannot be read.
	}
	applyTheme(theme);
}

export function initializeAppTheme(): void {
	window.addEventListener("storage", onStorage);
	let theme: AppThemeId = DEFAULT_APP_THEME;
	try {
		const storage = window.localStorage;
		const stored = storage.getItem(APP_THEME_STORAGE_KEY);
		theme = resolveStoredTheme(stored);
		if (stored === "quarterdeck-grey" || stored === "quarterdeck-deep") storage.setItem(APP_THEME_STORAGE_KEY, theme);
	} catch {
		// The renderer can still start with the default when storage is unavailable.
	}
	applyTheme(theme);
}

export function getAppTheme(): AppThemeId {
	return currentTheme;
}

export function subscribeAppTheme(listener: () => void): () => void {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}

export function setAppTheme(theme: AppThemeId): boolean {
	try {
		window.localStorage.setItem(APP_THEME_STORAGE_KEY, theme);
	} catch {
		return false;
	}
	applyTheme(theme);
	return true;
}
