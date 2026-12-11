import { APP_THEMES, type AppThemeId } from "./theme-catalog";

// A desktop renderer profile preference, not a project or runtime UI preference.
const APP_THEME_STORAGE_KEY = "quarterdeck.app-theme";
const DEFAULT_APP_THEME: AppThemeId = "quarterdeck";

let currentTheme: AppThemeId = DEFAULT_APP_THEME;
const listeners = new Set<() => void>();

function readStoredTheme(storage: Storage): AppThemeId {
	const value = storage.getItem(APP_THEME_STORAGE_KEY);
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
		theme = readStoredTheme(storage);
	} catch {
		return; // Keep the applied theme when storage cannot be read.
	}
	applyTheme(theme);
}

export function initializeAppTheme(): void {
	window.addEventListener("storage", onStorage);
	let theme = DEFAULT_APP_THEME;
	try {
		theme = readStoredTheme(window.localStorage);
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
